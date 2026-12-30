import { PassThrough, Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { KaosFileNotFoundError, type SSHKaos } from '@kiki/kaos/ssh';

import { BrowserControlService } from '#/app/browser/browserControlService';
import type { BrowserBackend, IBrowserBackendFactory } from '#/app/browser/browserBackend';
import type { IBrowserConnectionStore } from '#/app/browser/browserConnectionStore';
import { browserConnectionRecord, type BrowserConnectionInput, type BrowserResolvedConnection } from '#/app/browser/browserConfig';
import { BrowserError } from '#/app/browser/errors';
import { egoSpaceName } from '#/app/browser/ego/resolveCli';
import { egoProgram } from '#/app/browser/ego/runtime';
import { SessionApprovalHistoryPermissionPolicyService, sessionApprovalKey } from '#/agent/permissionPolicy/policies/session-approval-history';
import { toolApprovalRule } from '#/agent/tools/os/sshToolTarget';
import type { IAgentPermissionRulesService } from '#/agent/permissionRules/permissionRules';
import type { IGitService } from '#/app/git/git';
import type { ResolvedToolExecutionHookContext } from '#/agent/toolExecutor/toolHooks';
import type { BrowserRequestContext } from '#/app/browser/codexBrowser';
import type { IFlagService } from '#/app/flag/flag';
import type { IHostFileSystem } from '#/os/interface/hostFileSystem';
import { HostFsError } from '#/os/interface/hostFsErrors';
import type { IHostProcessService } from '#/os/interface/hostProcess';
import { ISshHostService } from '#/app/ssh/sshService';
import { AgentBrowserService, BrowserConnectionsTool, BrowserEgoRunTool, BrowserTabsTool } from '#/agent/tools/browser/browserTools';
import type { ExecutableToolContext, ExecutableToolResult, ToolExecution } from '#/tool/toolContract';
import { ToolAccesses } from '#/tool/toolContract';
import type { Runtime } from '#/runtime/runtime';
import { DisposableStore } from '#/_base/di/lifecycle';
import type { IInstantiationService } from '#/_base/di/instantiation';
import type { IEventBus } from '#/app/event/eventBus';
import type { IConfigService } from '#/app/config/config';
import type { IAgentToolPolicyService } from '#/agent/toolPolicy/toolPolicy';
import type { IAgentToolRegistryService } from '#/agent/toolRegistry/toolRegistry';
import type { ISessionMediaStore } from '#/agent/media/sessionMediaStore';
import type { IAgentRuntimeService } from '#/agent/runtimeBinding/agentRuntime';
import type { ISessionWorkspaceContext } from '#/session/workspaceContext/workspaceContext';
import type { ISessionInteractionService } from '#/session/interaction/interaction';

type HostSpawnedProcess = Awaited<ReturnType<IHostProcessService['spawn']>>;

function textOf(output: ExecutableToolResult['output']): string {
  if (typeof output === 'string') return output;
  return output.map((part) => (part.type === 'text' ? part.text : JSON.stringify(part))).join('\n');
}

function expectExecutable(execution: ToolExecution): Exclude<ToolExecution, ExecutableToolResult> {
  if (!('execute' in execution)) {
    throw new Error(`Expected executable tool result, got error: ${textOf(execution.output)}`);
  }
  return execution;
}

async function runExec(execution: ToolExecution | Promise<ToolExecution>, ctx: ExecutableToolContext): Promise<ExecutableToolResult> {
  const resolved = await execution;
  if (!('execute' in resolved)) return resolved;
  return resolved.execute(ctx);
}

interface SimProfile {
  id: string;
  name: string;
  isDefault: boolean;
  active: boolean;
  writes: string[];
  bodyText: string;
}

interface SimTab {
  targetId: string;
  pageInstance?: string;
  label?: string;
  url: string;
  title?: string;
  openedBy: 'agent' | 'unknown';
  bodyText: string;
  writes: string[];
}

interface SimSpace {
  id: number;
  name: string;
  profileId?: string;
  ownership: 'agent' | 'agentDelegatedToUser';
  closed: boolean;
  tabs: SimTab[];
}

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
  ...args: string[]
) => (...values: unknown[]) => Promise<unknown>;

function partialService<T>(impl: Partial<T>): T {
  return impl as T;
}

function createMemoryFs(initialFiles: readonly string[] = []): { files: Map<string, string>; fs: IHostFileSystem } {
  const files = new Map<string, string>(initialFiles.map((file) => [file.replaceAll('\\', '/'), 'binary']));
  const key = (path: string) => path.replaceAll('\\', '/');
  const readText = async (path: string): Promise<string> => {
    const value = files.get(key(path));
    if (value === undefined) throw new HostFsError('os.fs.not_found', `Missing ${path}`);
    return value;
  };
  const writeText = async (path: string, content: string): Promise<void> => {
    files.set(key(path), content);
  };
  const fs = partialService<IHostFileSystem>({
    readText,
    readBytes: async (path) => Buffer.from(await readText(path), 'utf8'),
    writeText,
    replaceText: writeText,
    writeBytes: async (path, bytes) => { files.set(key(path), Buffer.from(bytes).toString('utf8')); },
    mkdir: async () => undefined,
    remove: async (path) => { files.delete(key(path)); },
    stat: async (path) => {
      const found = files.get(key(path));
      if (found === undefined) throw new HostFsError('os.fs.not_found', `Missing ${path}`);
      return { isFile: true, isDirectory: false, isSymbolicLink: false, size: Buffer.byteLength(found), mtimeMs: 0, mode: 0o644, birthtimeMs: 0, ctimeMs: 0 };
    },
    readdir: async (dir) => {
      const prefix = `${key(dir).replace(/\/$/, '')}/`;
      const names = new Set<string>();
      for (const path of files.keys()) {
        if (!path.startsWith(prefix)) continue;
        const rest = path.slice(prefix.length);
        const name = rest.split('/')[0];
        if (name !== undefined && name !== '' && !rest.includes('/')) names.add(name);
      }
      return [...names].map((name) => ({ name, isFile: true, isDirectory: false, isSymbolicLink: false }));
    },
  });
  return { files, fs };
}

function createProfileSimulator(input: {
  profiles?: readonly SimProfile[];
  supportsProfiles?: boolean;
  initialSpaces?: readonly SimSpace[];
  defaultTabsByProfile?: Readonly<Record<string, readonly Omit<SimTab, 'writes'>[]>>;
}) {
  const supportsProfiles = input.supportsProfiles !== false;
  const profiles: SimProfile[] = (input.profiles ?? []).map((item) => ({ ...item, writes: [...item.writes] }));
  const spaces = new Map<number, SimSpace>((input.initialSpaces ?? []).map((space) => [space.id, {
    ...space,
    tabs: space.tabs.map((tab) => ({ ...tab, writes: [...tab.writes] })),
  }]));
  let nextSpaceId = Math.max(200, ...[...spaces.keys(), 0]) + 1;
  let nextPageSeq = 100;
  const taskSpaceCalls: { target: string | number; options?: { profileId?: string } }[] = [];
  const profileCalls: number[] = [];
  const spawnArgvs: (readonly string[])[] = [];

  const foregroundProfile = (): SimProfile | undefined => profiles.find((item) => item.active) ?? profiles[0];

  const setForeground = (profileId: string): void => {
    for (const item of profiles) item.active = item.id === profileId;
  };

  const makePageApi = (space: SimSpace, tab: SimTab) => ({
    label: tab.label,
    targetId: tab.targetId,
    pageInstance: tab.pageInstance,
    url: () => tab.url,
    goto: async (url: string) => { tab.url = url; },
    bodyText: async () => tab.bodyText,
    write: async (payload: string) => {
      tab.writes.push(payload);
      const prof = profiles.find((item) => item.id === space.profileId);
      prof?.writes.push(payload);
      return { profileId: space.profileId, bodyText: tab.bodyText, count: tab.writes.length };
    },
    close: async () => {
      const idx = space.tabs.indexOf(tab);
      if (idx >= 0) space.tabs.splice(idx, 1);
    },
  });

  const makeSpaceApi = (space: SimSpace) => ({
    get spaceId() { return space.id; },
    get id() { return space.id; },
    get name() { return space.name; },
    get profileId() { return space.profileId; },
    get closed() { return space.closed; },
    tabs: async () => space.tabs.map((tab) => ({
      targetId: tab.targetId,
      pageInstance: tab.pageInstance,
      label: tab.label,
      url: tab.url,
      title: tab.title ?? tab.bodyText,
      openedBy: tab.openedBy,
    })),
    pages: async () => space.tabs.filter((tab) => tab.label !== undefined).map((tab) => ({
      targetId: tab.targetId,
      pageInstance: tab.pageInstance,
      label: tab.label,
      url: tab.url,
      title: tab.title ?? tab.bodyText,
    })),
    page: (label: string) => {
      const found = space.tabs.find((tab) => tab.label === label);
      if (found === undefined) throw new Error(`Missing page "${label}" in space ${String(space.id)}`);
      return makePageApi(space, found);
    },
    newPage: async () => {
      nextPageSeq += 1;
      const prof = profiles.find((item) => item.id === space.profileId);
      const tab: SimTab = {
        targetId: `t-${String(nextPageSeq)}`,
        pageInstance: `pi-${String(nextPageSeq)}`,
        label: `p${String(nextPageSeq)}`,
        url: 'about:blank',
        openedBy: 'agent',
        bodyText: prof?.bodyText ?? 'blank',
        writes: [],
      };
      space.tabs.push(tab);
      return makePageApi(space, tab);
    },
    cdp: async () => undefined,
    finish: async (options?: { keep?: readonly string[] }) => {
      if (Array.isArray(options?.keep) && options.keep.length === 0) {
        space.closed = true;
        return { closed: true };
      }
      return { closed: false };
    },
  });

  const executeScript = async (source: string): Promise<{ code: number; stdout: string; stderr: string }> => {
    const out: string[] = [];
    const err: string[] = [];
    const fakeConsole = {
      log: (...args: unknown[]) => out.push(args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' ')),
      error: (...args: unknown[]) => err.push(args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' ')),
    };
    const listTaskSpaces = async () => [...spaces.values()].map((space) => ({
      spaceId: space.id,
      id: space.id,
      name: space.name,
      profileId: space.profileId,
      ownership: space.ownership,
      closed: space.closed,
    }));
    const taskSpace = async (target: string | number, options?: { profileId?: string }) => {
      taskSpaceCalls.push({ target, options });
      if (typeof target === 'number') {
        const found = spaces.get(target);
        if (found === undefined || found.closed) throw new Error(`Space ${String(target)} not found`);
        if (found.ownership === 'agentDelegatedToUser') throw new Error('EGO_TASK_SPACE_USER_IN_CONTROL');
        return makeSpaceApi(found);
      }
      const existing = [...spaces.values()].find((space) => !space.closed && space.name === target);
      if (existing !== undefined) {
        if (existing.ownership === 'agentDelegatedToUser') throw new Error('EGO_TASK_SPACE_USER_IN_CONTROL');
        return makeSpaceApi(existing);
      }
      const assignedProfile = options?.profileId ?? foregroundProfile()?.id;
      const seedTabs = (assignedProfile !== undefined ? input.defaultTabsByProfile?.[assignedProfile] : undefined) ?? [];
      const created: SimSpace = {
        id: nextSpaceId++,
        name: target,
        profileId: assignedProfile,
        ownership: 'agent',
        closed: false,
        tabs: seedTabs.map((tab) => ({ ...tab, writes: [] })),
      };
      spaces.set(created.id, created);
      return makeSpaceApi(created);
    };
    const profilesFn = supportsProfiles
      ? async () => {
          profileCalls.push(Date.now());
          return profiles.map((item) => ({
            id: item.id,
            name: item.name,
            isDefault: item.isDefault,
            active: item.active,
          }));
        }
      : undefined;

    const createTaskSpace = async (name: string, options?: { profileId?: string }) => taskSpace(name, options);
    const prevGlobal = {
      profiles: (globalThis as Record<string, unknown>)['profiles'],
      taskSpace: (globalThis as Record<string, unknown>)['taskSpace'],
      createTaskSpace: (globalThis as Record<string, unknown>)['createTaskSpace'],
      listTaskSpaces: (globalThis as Record<string, unknown>)['listTaskSpaces'],
    };
    (globalThis as Record<string, unknown>)['profiles'] = profilesFn;
    (globalThis as Record<string, unknown>)['taskSpace'] = taskSpace;
    (globalThis as Record<string, unknown>)['createTaskSpace'] = createTaskSpace;
    (globalThis as Record<string, unknown>)['listTaskSpaces'] = listTaskSpaces;
    try {
      const fn = new AsyncFunction('console', 'taskSpace', 'createTaskSpace', 'listTaskSpaces', 'profiles', source);
      await fn(fakeConsole, taskSpace, createTaskSpace, listTaskSpaces, profilesFn);
      return { code: 0, stdout: `${out.join('\n')}\n`, stderr: err.join('\n') };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      err.push(message);
      return { code: 1, stdout: out.join('\n'), stderr: `${err.join('\n')}\n` };
    } finally {
      (globalThis as Record<string, unknown>)['profiles'] = prevGlobal.profiles;
      (globalThis as Record<string, unknown>)['taskSpace'] = prevGlobal.taskSpace;
      (globalThis as Record<string, unknown>)['createTaskSpace'] = prevGlobal.createTaskSpace;
      (globalThis as Record<string, unknown>)['listTaskSpaces'] = prevGlobal.listTaskSpaces;
    }
  };

  const processService = (files: Map<string, string>): IHostProcessService => partialService<IHostProcessService>({
    spawn: async (_cmd: string, args: readonly string[]) => {
      spawnArgvs.push([...args]);
      const evalArg = args.at(-1) ?? '';
      const match = /import\('file:\/\/\/?([^']+)'\)/.exec(evalArg);
      let source = '';
      if (match !== null) {
        const decoded = decodeURIComponent(match[1]!);
        const normalized = decoded.replaceAll('\\', '/');
        source = files.get(normalized) ?? files.get(`/${normalized}`) ?? '';
      }
      const outcome = await executeScript(source);
      const makeStream = (text: string) => Readable.from(text === '' ? [] : [Buffer.from(text, 'utf8')]);
      return partialService<HostSpawnedProcess>({
        pid: 1234,
        stdout: makeStream(outcome.stdout),
        stderr: makeStream(outcome.stderr),
        wait: async () => outcome.code,
        kill: async () => undefined,
        dispose: async () => undefined,
      });
    },
  });

  return { profiles, spaces, taskSpaceCalls, profileCalls, spawnArgvs, setForeground, executeScript, processService };
}

function createFakeRemoteSsh(input: {
  sshHost: string;
  osKind: 'macOS' | 'Linux' | 'Windows';
  homeDir: string;
  cliPath: string;
  sim: ReturnType<typeof createProfileSimulator>;
}): { sshHost: string; ssh: SSHKaos } {
  const remoteFiles = new Map<string, Buffer>([[input.cliPath, Buffer.from('binary')]]);
  const remoteDirs = new Set<string>(['/', input.homeDir]);
  const addParents = (p: string): void => {
    const parts = p.split('/').filter(Boolean);
    let cur = '';
    for (let i = 0; i < parts.length - 1; i++) {
      cur += `/${parts[i]!}`;
      remoteDirs.add(cur);
    }
  };
  addParents(input.cliPath);
  const osEnv = {
    osKind: input.osKind,
    osArch: 'arm64',
    osVersion: '24.0',
    shellName: 'sh' as const,
    shellPath: '/bin/sh',
    pathClass: 'posix' as const,
    homeDir: input.homeDir,
  };
  const makeStat = (stMode: number, stSize: number) => ({
    stMode,
    stSize,
    stMtime: 1,
    stAtime: 1,
    stCtime: 1,
    stIno: 1,
    stDev: 1,
    stNlink: 1,
    stUid: 0,
    stGid: 0,
  });
  const ssh: SSHKaos = partialService<SSHKaos>({
    osEnv,
    probeEnvironment: async () => osEnv,
    gethome: () => input.homeDir,
    getcwd: () => input.homeDir,
    withCwd: () => ssh,
    stat: async (p: string) => {
      const file = remoteFiles.get(p);
      if (file !== undefined) return makeStat(0o100644, file.byteLength);
      if (remoteDirs.has(p)) return makeStat(0o040755, 0);
      throw new KaosFileNotFoundError(`missing ${p}`);
    },
    readdir: async (p: string) => {
      if (!remoteDirs.has(p)) throw new KaosFileNotFoundError(`missing ${p}`);
      const prefix = p === '/' ? '/' : `${p}/`;
      const entries = new Map<string, number>();
      for (const fileKey of remoteFiles.keys()) {
        if (!fileKey.startsWith(prefix)) continue;
        const rest = fileKey.slice(prefix.length);
        const slash = rest.indexOf('/');
        if (slash === -1) entries.set(rest, 0o100644);
        else entries.set(rest.slice(0, slash), 0o040755);
      }
      for (const dirKey of remoteDirs) {
        if (!dirKey.startsWith(prefix)) continue;
        const rest = dirKey.slice(prefix.length);
        if (rest === '') continue;
        const slash = rest.indexOf('/');
        entries.set(slash === -1 ? rest : rest.slice(0, slash), 0o040755);
      }
      return [...entries.entries()].map(([name, mode]) => ({ name, mode }));
    },
    mkdir: async (p: string) => {
      addParents(`${p}/_`);
      remoteDirs.add(p);
    },
    writeText: async (p: string, data: string) => {
      addParents(p);
      const buf = Buffer.from(data, 'utf8');
      remoteFiles.set(p, buf);
      return buf.byteLength;
    },
    writeBytes: async (p: string, data: Buffer) => {
      addParents(p);
      const buf = Buffer.from(data);
      remoteFiles.set(p, buf);
      return buf.byteLength;
    },
    readBytes: async (p: string) => {
      const data = remoteFiles.get(p);
      if (data === undefined) throw new KaosFileNotFoundError(`missing ${p}`);
      return data;
    },
    remove: async (p: string) => {
      if (remoteFiles.delete(p)) return;
      if (remoteDirs.delete(p)) return;
      throw new KaosFileNotFoundError(`missing ${p}`);
    },
    execWithEnv: async (argv: readonly string[]) => {
      input.sim.spawnArgvs.push([...argv.slice(1)]);
      const evalArg = argv.at(-1) ?? '';
      const match = /import\('file:\/\/(\/[^']+)'\)/.exec(evalArg);
      const scriptPath = match !== null ? decodeURIComponent(match[1]!) : '';
      const source = remoteFiles.get(scriptPath)?.toString('utf8') ?? '';
      const outcome = await input.sim.executeScript(source);
      return {
        pid: 42,
        exitCode: null,
        stdin: new PassThrough(),
        stdout: Readable.from(outcome.stdout === '' ? [] : [outcome.stdout]),
        stderr: Readable.from(outcome.stderr === '' ? [] : [outcome.stderr]),
        wait: async () => outcome.code,
        kill: async () => undefined,
        dispose: async () => undefined,
      };
    },
  });
  return { sshHost: input.sshHost, ssh };
}

function createHarness(input: {
  connections: readonly BrowserResolvedConnection[];
  defaultBrowser?: string;
  sim?: ReturnType<typeof createProfileSimulator>;
  initialFiles?: readonly string[];
  remoteSsh?: { readonly sshHost: string; readonly ssh: SSHKaos };
  backendFactory?: IBrowserBackendFactory;
}) {
  const map = new Map<string, BrowserResolvedConnection>(input.connections.map((item) => [item.id, item]));
  const { files, fs } = createMemoryFs(input.initialFiles);
  const store = partialService<IBrowserConnectionStore>({
    _serviceBrand: undefined,
    list: async () => ({
      connections: [...map.values()].map((conn) => browserConnectionRecord(conn)),
      defaultBrowser: input.defaultBrowser,
    }),
    resolve: async (id: string) => {
      const found = map.get(id);
      if (found === undefined) throw new BrowserError('browser.not_found', `Unknown browser connection "${id}"`);
      return found;
    },
    upsert: async (id: string, cfg: BrowserConnectionInput) => {
      const next = { id, ...cfg } as BrowserResolvedConnection;
      map.set(id, next);
      return browserConnectionRecord(next);
    },
    remove: async (id: string) => { map.delete(id); },
  });
  const flags = partialService<IFlagService>({
    _serviceBrand: undefined,
    enabled: () => true,
  });
  const processes = input.sim !== undefined ? input.sim.processService(files) : partialService<IHostProcessService>({
    spawn: async () => { throw new Error('Unexpected process spawn'); },
  });
  const factory: IBrowserBackendFactory = input.backendFactory ?? ({
    _serviceBrand: undefined,
    open: async (): Promise<BrowserBackend> => {
      throw new Error('Unexpected non-ego backend open');
    },
  });
  const sshHostService: ISshHostService | undefined = input.remoteSsh === undefined ? undefined : partialService<ISshHostService>({
    _serviceBrand: undefined,
    connect: async (host: string) => {
      if (host !== input.remoteSsh!.sshHost) throw new Error(`Unknown ssh host ${host}`);
      return input.remoteSsh!.ssh;
    },
  });

  const instantiation = partialService<IInstantiationService>({
    _serviceBrand: undefined,
    invokeFunction: (<T>(fn: (accessor: { get: (id: unknown) => unknown }) => T): T => fn({
      get: (id: unknown) => {
        if (id === ISshHostService && sshHostService !== undefined) return sshHostService;
        throw new Error('missing service');
      },
    })) as IInstantiationService['invokeFunction'],
  });

  const control = new BrowserControlService(store, factory, flags, processes, fs, instantiation);

  const makeAgent = (agentId: string, sessionId = 'sess-1', sessionDir = 'C:/session') => {
    const runtime = partialService<Runtime>({
      identity: { runtimeId: 'local:test', workspaceId: 'ws-1', generation: 'gen-1' },
      environment: partialService<Runtime['environment']>({ osKind: 'Windows', homeDir: 'C:/Users/test' }),
    });
    const service = new AgentBrowserService(
      control,
      store,
      { _serviceBrand: undefined, ready: Promise.resolve(input.defaultBrowser) },
      { _serviceBrand: undefined, agentId, isBranch: false } as never,
      { _serviceBrand: undefined, sessionId, workspaceId: 'ws-1', sessionDir } as never,
      partialService<IAgentToolRegistryService>({ _serviceBrand: undefined, resolve: () => undefined, register: () => ({ dispose: () => undefined }) }),
      partialService<ISessionMediaStore>({ _serviceBrand: undefined }),
      partialService<IAgentRuntimeService>({ _serviceBrand: undefined, inspect: () => runtime }),
      partialService<ISessionWorkspaceContext>({ _serviceBrand: undefined }),
      partialService<ISessionInteractionService>({ _serviceBrand: undefined }),
      partialService<IEventBus>({ _serviceBrand: undefined, subscribe: () => ({ dispose: () => undefined }) }),
      flags,
      partialService<IConfigService>({ _serviceBrand: undefined, get: () => undefined as never }),
      partialService<IAgentToolPolicyService>({ _serviceBrand: undefined, isToolActiveForDisclosure: () => true }),
      instantiation,
    );
    const ctx: ExecutableToolContext = {
      turnId: 1,
      toolCallId: `tc-${agentId}`,
      signal: new AbortController().signal,
    } as ExecutableToolContext;
    return {
      service,
      ctx,
      connectionsTool: new BrowserConnectionsTool(service),
      tabsTool: new BrowserTabsTool(service),
      egoRunTool: new BrowserEgoRunTool(service),
      reqCtx: (extra?: { profileId?: string; selectedProfileId?: string }): BrowserRequestContext => ({
        caller: { sessionId, agentId },
        turnId: 1,
        toolCallId: `tc-${agentId}`,
        sessionDir,
        ...(extra?.profileId !== undefined ? { profileId: extra.profileId } : {}),
        ...(extra?.selectedProfileId !== undefined ? { selectedProfileId: extra.selectedProfileId } : {}),
        elicit: async () => ({ action: 'decline' }),
      }),
    };
  };

  return { map, files, fs, store, control, makeAgent, disposables: new DisposableStore() };
}

const EGO_EXE = 'C:/ego/ego-browser.exe';

describe('P1-C Browser profiles discovery, profile-aware Space binding, and approval pinning', () => {
  it('isolates Profile A and Profile B with identical inbox tab labels/URLs even across foreground switches without mutating defaults', async () => {
    const sim = createProfileSimulator({
      profiles: [
        { id: 'Profile 6', name: 'Alpha', isDefault: false, active: false, writes: [], bodyText: 'Account A inbox' },
        { id: 'Profile 11', name: 'Beta', isDefault: false, active: true, writes: [], bodyText: 'Account B inbox' },
      ],
      defaultTabsByProfile: {
        'Profile 6': [{ targetId: 't-a-1', pageInstance: 'pi-a-1', label: 'inbox', url: 'https://mail.example.test/inbox', openedBy: 'agent', bodyText: 'Account A inbox' }],
        'Profile 11': [{ targetId: 't-b-1', pageInstance: 'pi-b-1', label: 'inbox', url: 'https://mail.example.test/inbox', openedBy: 'agent', bodyText: 'Account B inbox' }],
      },
    });
    const h = createHarness({
      connections: [{ id: 'ego-work', type: 'ego-lite', name: 'Work Ego', enabled: true, cliPath: EGO_EXE, serverName: 'desk' }],
      defaultBrowser: 'ego-work',
      sim,
      initialFiles: [EGO_EXE],
    });
    const agent = h.makeAgent('main');

    const profilesExec = expectExecutable(agent.connectionsTool.resolveExecution({ action: 'profiles', browser: 'ego-work' }));
    expect(profilesExec.accesses).toEqual(ToolAccesses.none());
    const discoveredRes = await profilesExec.execute(agent.ctx);
    expect(discoveredRes.isError).toBeFalsy();
    const discovered = JSON.parse(textOf(discoveredRes.output));
    expect(discovered.discovery).toBe('supported');
    expect(discovered.profiles).toEqual([
      { profileId: 'Profile 6', label: 'Alpha', isDefault: false, active: false },
      { profileId: 'Profile 11', label: 'Beta', isDefault: false, active: true },
    ]);
    expect(sim.taskSpaceCalls).toHaveLength(0);
    expect((await h.control.status('ego-work')).state).toBe('idle');

    await h.control.connect('ego-work');
    const ambiguous = await runExec(agent.tabsTool.resolveExecution({ action: 'list', browser: 'ego-work' }), agent.ctx);
    expect(ambiguous.isError).toBe(true);
    expect(textOf(ambiguous.output)).toContain('Profile 6');
    expect(textOf(ambiguous.output)).toContain('Profile 11');
    expect(sim.taskSpaceCalls).toHaveLength(0);

    const selectA = await runExec(agent.connectionsTool.resolveExecution({ action: 'select', browser: 'ego-work', profileId: 'Profile 6' }), agent.ctx);
    expect(selectA.isError).toBeFalsy();
    expect(JSON.parse(textOf(selectA.output)).selectedProfileId).toBe('Profile 6');

    const listA = await runExec(agent.tabsTool.resolveExecution({ action: 'list', browser: 'ego-work' }), agent.ctx);
    expect(listA.isError).toBeFalsy();
    const listAData = JSON.parse(textOf(listA.output));
    expect(listAData.profileId).toBe('Profile 6');
    expect(listAData.tabs[0]).toMatchObject({ label: 'inbox', pageInstance: 'pi-a-1', profileId: 'Profile 6' });

    const selTabA = await runExec(agent.tabsTool.resolveExecution({ action: 'select', browser: 'ego-work', target: 'inbox' }), agent.ctx);
    expect(selTabA.isError).toBeFalsy();

    const writeAExec = await agent.egoRunTool.resolveExecution({
      browser: 'ego-work',
      script: 'const r = await page.write("msg-A-1"); console.log(JSON.stringify(r));',
    });
    const writeARes = await runExec(writeAExec, agent.ctx);
    expect(writeARes.isError).toBeFalsy();
    expect(JSON.stringify(writeARes.output)).toContain('Account A inbox');
    expect(sim.profiles[0]!.writes).toEqual(['msg-A-1']);
    expect(sim.profiles[1]!.writes).toEqual([]);

    const listBExplicit = await runExec(agent.tabsTool.resolveExecution({ action: 'list', browser: 'ego-work', profileId: 'Profile 11' }), agent.ctx);
    expect(listBExplicit.isError).toBeFalsy();
    const selTabB = await runExec(agent.tabsTool.resolveExecution({ action: 'select', browser: 'ego-work', profileId: 'Profile 11', target: 'inbox' }), agent.ctx);
    expect(selTabB.isError).toBeFalsy();

    const writeBExplicitExec = await agent.egoRunTool.resolveExecution({
      browser: 'ego-work',
      profileId: 'Profile 11',
      script: 'const r = await page.write("msg-B-1"); console.log(JSON.stringify(r));',
    });
    const writeBExplicitRes = await runExec(writeBExplicitExec, agent.ctx);
    expect(writeBExplicitRes.isError).toBeFalsy();
    expect(JSON.stringify(writeBExplicitRes.output)).toContain('Account B inbox');
    expect(sim.profiles[0]!.writes).toEqual(['msg-A-1']);
    expect(sim.profiles[1]!.writes).toEqual(['msg-B-1']);

    const checkSelectedStillA = await runExec(agent.connectionsTool.resolveExecution({ action: 'select', browser: 'ego-work' }), agent.ctx);
    expect(JSON.parse(textOf(checkSelectedStillA.output)).selectedProfileId).toBe('Profile 6');
    const savedConn = h.map.get('ego-work');
    expect(savedConn !== undefined && savedConn.type === 'ego-lite' ? savedConn.profileId : undefined).toBeUndefined();

    await runExec(agent.connectionsTool.resolveExecution({ action: 'select', browser: 'ego-work', profileId: 'Profile 11' }), agent.ctx);
    sim.setForeground('Profile 6');

    const profilesAfterFg = JSON.parse(textOf((await runExec(agent.connectionsTool.resolveExecution({ action: 'profiles', browser: 'ego-work' }), agent.ctx)).output));
    expect(profilesAfterFg.boundProfileId).toBe('Profile 11');
    expect(profilesAfterFg.foregroundProfileId).toBe('Profile 6');
    expect(profilesAfterFg.note).toContain('Profile 11');
    expect(profilesAfterFg.note).toContain('Profile 6');

    const writeBAfterFg = await runExec(agent.egoRunTool.resolveExecution({
      browser: 'ego-work',
      script: 'const r = await page.write("msg-B-2"); console.log(JSON.stringify(r));',
    }), agent.ctx);
    expect(writeBAfterFg.isError).toBeFalsy();
    expect(JSON.stringify(writeBAfterFg.output)).toContain('Account B inbox');
    expect(sim.profiles[0]!.writes).toEqual(['msg-A-1']);
    expect(sim.profiles[1]!.writes).toEqual(['msg-B-1', 'msg-B-2']);

    const persisted = JSON.parse(h.files.get('C:/session/browser-ego-spaces.json') ?? '{}') as Record<string, { name: string; profileId?: string; connectionId?: string }>;
    const entries = Object.entries(persisted);
    expect(entries).toHaveLength(2);
    const entryA = entries.find(([, v]) => v.profileId === 'Profile 6');
    const entryB = entries.find(([, v]) => v.profileId === 'Profile 11');
    expect(entryA).toBeDefined();
    expect(entryB).toBeDefined();
    expect(entryA![0]).not.toBe(entryB![0]);
    expect(entryA![1].name).toMatch(/^kiki-[0-9a-f]{64}$/);
    expect(entryB![1].name).toMatch(/^kiki-[0-9a-f]{64}$/);
    expect(entryA![1].name).not.toBe(entryB![1].name);
    expect(entryA![1].name).toBe(egoSpaceName('sess-1', 'main', 'Profile 6', { connectionId: 'ego-work' }));
    expect(entryB![1].name).toBe(egoSpaceName('sess-1', 'main', 'Profile 11', { connectionId: 'ego-work' }));
  });

  it('degrades to discovery unsupported on old Ego, rejects nonexistent explicit profileId, and forwards SSH host + serverName read-only', async () => {
    const oldSim = createProfileSimulator({ supportsProfiles: false });
    const hOld = createHarness({
      connections: [{ id: 'ego-old', type: 'ego-lite', name: 'Old Ego', enabled: true, cliPath: EGO_EXE, profileId: 'Profile 3' }],
      defaultBrowser: 'ego-old',
      sim: oldSim,
      initialFiles: [EGO_EXE],
    });
    const oldAgent = hOld.makeAgent('main');
    const oldRes = JSON.parse(textOf((await runExec(oldAgent.connectionsTool.resolveExecution({ action: 'profiles', browser: 'ego-old' }), oldAgent.ctx)).output));
    expect(oldRes).toMatchObject({
      browser: 'ego-old',
      discovery: 'unsupported',
      profiles: [],
      configuredProfileId: 'Profile 3',
    });
    expect(oldSim.taskSpaceCalls).toHaveLength(0);

    const remoteSim = createProfileSimulator({
      profiles: [{ id: 'Profile 1', name: 'Remote', isDefault: true, active: true, writes: [], bodyText: 'Remote page' }],
    });
    const remoteSsh = createFakeRemoteSsh({
      sshHost: 'macbook-air',
      osKind: 'macOS',
      homeDir: '/Users/dev',
      cliPath: '/opt/ego/ego-browser',
      sim: remoteSim,
    });
    const hRemote = createHarness({
      connections: [{ id: 'ego-ssh', type: 'ego-lite', name: 'Mac Ego', enabled: true, cliPath: '/opt/ego/ego-browser', sshHost: 'macbook-air', serverName: 'work-srv' }],
      defaultBrowser: 'ego-ssh',
      remoteSsh,
    });
    const remoteAgent = hRemote.makeAgent('main');
    const remoteProfiles = JSON.parse(textOf((await runExec(remoteAgent.connectionsTool.resolveExecution({ action: 'profiles', browser: 'ego-ssh' }), remoteAgent.ctx)).output));
    expect(remoteProfiles).toMatchObject({
      browser: 'ego-ssh',
      executionHost: 'ssh:macbook-air',
      discovery: 'supported',
      profiles: [{ profileId: 'Profile 1', label: 'Remote', isDefault: true, active: true }],
    });
    expect(remoteSim.spawnArgvs[0]).toEqual(expect.arrayContaining(['--ego-server-name', 'work-srv', 'nodejs']));
    expect(remoteSim.taskSpaceCalls).toHaveLength(0);

    const missingSelect = await runExec(remoteAgent.connectionsTool.resolveExecution({ action: 'select', browser: 'ego-ssh', profileId: 'Profile 999' }), remoteAgent.ctx);
    expect(missingSelect.isError).toBe(true);
    expect(textOf(missingSelect.output)).toContain('Profile 999');
    expect(textOf(missingSelect.output)).toContain('Profile 1');
  });

  it('preserves unproven legacy single-slot records without merging and drops selection on pageInstance drift', async () => {
    const legacyName = egoSpaceName('sess-1', 'main');
    const sim = createProfileSimulator({
      profiles: [
        { id: 'Profile 6', name: 'Alpha', isDefault: true, active: true, writes: [], bodyText: 'Alpha inbox' },
        { id: 'Profile 11', name: 'Beta', isDefault: false, active: false, writes: [], bodyText: 'Beta inbox' },
      ],
      initialSpaces: [
        {
          id: 77,
          name: legacyName,
          profileId: 'Profile 6',
          ownership: 'agent',
          closed: false,
          tabs: [{ targetId: 't-legacy', pageInstance: 'pi-legacy', label: 'inbox', url: 'https://mail.example.test/inbox', openedBy: 'agent', bodyText: 'Legacy space', writes: [] }],
        },
      ],
      defaultTabsByProfile: {
        'Profile 11': [{ targetId: 't-b-1', pageInstance: 'pi-b-1', label: 'inbox', url: 'https://mail.example.test/inbox', openedBy: 'agent', bodyText: 'Beta inbox' }],
      },
    });
    const h = createHarness({
      connections: [{ id: 'ego-lite', type: 'ego-lite', name: 'Ego Lite', enabled: true, cliPath: EGO_EXE }],
      defaultBrowser: 'ego-lite',
      sim,
      initialFiles: [EGO_EXE],
    });
    const legacyRecord = { connectionId: 'ego-lite', name: legacyName, spaceId: '77' };
    h.files.set('C:/session/browser-ego-spaces.json', `${JSON.stringify({ main: legacyRecord })}\n`);
    await h.control.connect('ego-lite');
    const agent = h.makeAgent('main');

    await runExec(agent.connectionsTool.resolveExecution({ action: 'select', browser: 'ego-lite', profileId: 'Profile 11' }), agent.ctx);
    const listed = await runExec(agent.tabsTool.resolveExecution({ action: 'list', browser: 'ego-lite' }), agent.ctx);
    expect(listed.isError).toBeFalsy();
    const persisted = JSON.parse(h.files.get('C:/session/browser-ego-spaces.json') ?? '{}') as Record<string, unknown>;
    expect(persisted['main']).toEqual(legacyRecord);
    expect(sim.spaces.get(77)?.closed).toBe(false);

    await runExec(agent.tabsTool.resolveExecution({ action: 'select', browser: 'ego-lite', target: 'inbox' }), agent.ctx);
    const betaSpace = [...sim.spaces.values()].find((space) => space.profileId === 'Profile 11')!;
    betaSpace.tabs = [{
      targetId: 't-b-2',
      pageInstance: 'pi-b-2',
      label: 'inbox',
      url: 'https://mail.example.test/inbox',
      openedBy: 'agent',
      bodyText: 'Recreated tab',
      writes: [],
    }];

    const staleExec = await agent.egoRunTool.resolveExecution({
      browser: 'ego-lite',
      script: 'await page.write("should-not-land");',
    });
    const staleRes = await runExec(staleExec, agent.ctx);
    expect(staleRes.isError).toBe(true);
    expect(textOf(staleRes.output)).toContain('page instance');
    expect(sim.profiles[1]!.writes).toEqual([]);

    const relisted = JSON.parse(textOf((await runExec(agent.tabsTool.resolveExecution({ action: 'list', browser: 'ego-lite' }), agent.ctx)).output));
    expect(relisted.selected).toBeNull();
    expect(relisted.selection).toContain('not replaced');
  });

  it('invalidates prior browser__ego_run approvals when profileId, sshHost, or generation drifts before execution', async () => {
    const sim = createProfileSimulator({
      profiles: [
        { id: 'Profile 6', name: 'Alpha', isDefault: true, active: true, writes: [], bodyText: 'Alpha' },
        { id: 'Profile 11', name: 'Beta', isDefault: false, active: false, writes: [], bodyText: 'Beta' },
      ],
      defaultTabsByProfile: {
        'Profile 6': [{ targetId: 't-a', pageInstance: 'pi-a', label: 'inbox', url: 'https://mail.example.test/inbox', openedBy: 'agent', bodyText: 'Alpha' }],
        'Profile 11': [{ targetId: 't-b', pageInstance: 'pi-b', label: 'inbox', url: 'https://mail.example.test/inbox', openedBy: 'agent', bodyText: 'Beta' }],
      },
    });
    const h = createHarness({
      connections: [{ id: 'ego-work', type: 'ego-lite', name: 'Work', enabled: true, cliPath: EGO_EXE, profileId: 'Profile 6' }],
      defaultBrowser: 'ego-work',
      sim,
      initialFiles: [EGO_EXE],
    });
    await h.control.connect('ego-work');
    const agent = h.makeAgent('main');
    await runExec(agent.tabsTool.resolveExecution({ action: 'list', browser: 'ego-work' }), agent.ctx);
    await runExec(agent.tabsTool.resolveExecution({ action: 'select', browser: 'ego-work', target: 'inbox' }), agent.ctx);

    const execBeforeProfileChange = await agent.egoRunTool.resolveExecution({
      browser: 'ego-work',
      script: 'await page.write("drift-profile");',
    });
    h.map.set('ego-work', { id: 'ego-work', type: 'ego-lite', name: 'Work', enabled: true, cliPath: EGO_EXE, profileId: 'Profile 11' });
    const profileDriftRes = await runExec(execBeforeProfileChange, agent.ctx);
    expect(profileDriftRes.isError).toBe(true);
    expect(textOf(profileDriftRes.output)).toContain('changed after approval');
    expect(sim.profiles[0]!.writes).toEqual([]);
    expect(sim.profiles[1]!.writes).toEqual([]);

    h.map.set('ego-work', { id: 'ego-work', type: 'ego-lite', name: 'Work', enabled: true, cliPath: EGO_EXE, profileId: 'Profile 6' });
    await runExec(agent.tabsTool.resolveExecution({ action: 'select', browser: 'ego-work', target: 'inbox' }), agent.ctx);
    const execBeforeHostChange = await agent.egoRunTool.resolveExecution({
      browser: 'ego-work',
      script: 'await page.write("drift-host");',
    });
    h.map.set('ego-work', { id: 'ego-work', type: 'ego-lite', name: 'Work', enabled: true, cliPath: EGO_EXE, profileId: 'Profile 6', sshHost: 'remote-box' });
    const hostDriftRes = await runExec(execBeforeHostChange, agent.ctx);
    expect(hostDriftRes.isError).toBe(true);
    expect(textOf(hostDriftRes.output)).toContain('changed after approval');

    h.map.set('ego-work', { id: 'ego-work', type: 'ego-lite', name: 'Work', enabled: true, cliPath: EGO_EXE, profileId: 'Profile 6' });
    await runExec(agent.tabsTool.resolveExecution({ action: 'select', browser: 'ego-work', target: 'inbox' }), agent.ctx);
    const execBeforeReconnect = await agent.egoRunTool.resolveExecution({
      browser: 'ego-work',
      script: 'await page.write("drift-gen");',
    });
    await h.control.disconnect('ego-work');
    await h.control.connect('ego-work');
    const genDriftRes = await runExec(execBeforeReconnect, agent.ctx);
    expect(genDriftRes.isError).toBe(true);
    expect(textOf(genDriftRes.output)).toContain('changed after approval');
    expect(sim.profiles[0]!.writes).toEqual([]);
  });

  it('cleans up all profile Spaces created by a subagent on release while preserving main and user Spaces', async () => {
    const sim = createProfileSimulator({
      profiles: [
        { id: 'Profile 6', name: 'Alpha', isDefault: true, active: true, writes: [], bodyText: 'Alpha' },
        { id: 'Profile 11', name: 'Beta', isDefault: false, active: false, writes: [], bodyText: 'Beta' },
      ],
      initialSpaces: [
        {
          id: 90,
          name: 'user-own-space',
          profileId: 'Profile 6',
          ownership: 'agentDelegatedToUser',
          closed: false,
          tabs: [{ targetId: 't-u', pageInstance: 'pi-u', url: 'https://user.example.test', openedBy: 'unknown', bodyText: 'User', writes: [] }],
        },
      ],
    });
    const h = createHarness({
      connections: [{ id: 'ego-lite', type: 'ego-lite', name: 'Ego Lite', enabled: true, cliPath: EGO_EXE }],
      defaultBrowser: 'ego-lite',
      sim,
      initialFiles: [EGO_EXE],
    });
    await h.control.connect('ego-lite');

    const mainAgent = h.makeAgent('main');
    const subAgent = h.makeAgent('sub-1');

    await runExec(mainAgent.tabsTool.resolveExecution({ action: 'list', browser: 'ego-lite', profileId: 'Profile 6' }), mainAgent.ctx);
    await runExec(subAgent.tabsTool.resolveExecution({ action: 'list', browser: 'ego-lite', profileId: 'Profile 6' }), subAgent.ctx);
    await runExec(subAgent.tabsTool.resolveExecution({ action: 'list', browser: 'ego-lite', profileId: 'Profile 11' }), subAgent.ctx);

    const mainSpace = [...sim.spaces.values()].find((space) => space.name === egoSpaceName('sess-1', 'main', 'Profile 6'))!;
    const subSpaceA = [...sim.spaces.values()].find((space) => space.name === egoSpaceName('sess-1', 'sub-1', 'Profile 6'))!;
    const subSpaceB = [...sim.spaces.values()].find((space) => space.name === egoSpaceName('sess-1', 'sub-1', 'Profile 11'))!;
    expect(mainSpace.closed).toBe(false);
    expect(subSpaceA.closed).toBe(false);
    expect(subSpaceB.closed).toBe(false);

    await h.control.releaseAgent({ sessionId: 'sess-1', agentId: 'sub-1' }, 'C:/session');

    expect(subSpaceA.closed).toBe(true);
    expect(subSpaceB.closed).toBe(true);
    expect(mainSpace.closed).toBe(false);
    expect(sim.spaces.get(90)?.closed).toBe(false);

    const remaining = JSON.parse(h.files.get('C:/session/browser-ego-spaces.json') ?? '{}') as Record<string, { agentId?: string }>;
    expect(Object.values(remaining).some((entry) => entry.agentId === 'sub-1')).toBe(false);
    expect(Object.values(remaining).some((entry) => entry.agentId === 'main')).toBe(true);
  });

  it('rejects Ego profileId parameters explicitly on non-Ego CDP and managed-profile backends while preserving positive CDP operations', async () => {
    const callTool = vi.fn(async (tool: string) => {
      if (tool === 'agent_browser_connect') {
        return { isError: false, content: [], structuredContent: { response: { success: true, data: {} } } };
      }
      if (tool === 'agent_browser_session_info') {
        return { isError: false, content: [], structuredContent: { response: { success: true, data: { active: true } } } };
      }
      if (tool === 'agent_browser_tab_list') {
        return { isError: false, content: [], structuredContent: { response: { success: true, data: { tabs: [{ tabId: 'cdp-t1', targetId: 'cdp-target-1', title: 'CDP Page', url: 'https://cdp.example.test' }] } } } };
      }
      return { isError: false, content: [], structuredContent: { response: { success: true, data: {} } } };
    });
    const openSpy = vi.fn(async (): Promise<BrowserBackend> => partialService<BrowserBackend>({
      session: 'cdp-sess',
      namespace: 'cdp-ns',
      version: '1.0.0',
      client: {
        listTools: async () => [],
        callTool,
      } as unknown as BrowserBackend['client'],
      close: async () => undefined,
    }));
    const h = createHarness({
      connections: [
        { id: 'cdp-1', type: 'agent-browser-cdp', name: 'Local CDP', enabled: true, endpointSecret: 'http://127.0.0.1:9222' },
        { id: 'managed-1', type: 'agent-browser-profile', name: 'Managed Profile', enabled: true, profilePath: 'C:/profiles/managed' },
      ],
      defaultBrowser: 'cdp-1',
      backendFactory: { _serviceBrand: undefined, open: openSpy },
    });
    const agent = h.makeAgent('main');

    const cdpProfiles = JSON.parse(textOf((await runExec(agent.connectionsTool.resolveExecution({ action: 'profiles', browser: 'cdp-1' }), agent.ctx)).output));
    expect(cdpProfiles).toMatchObject({ browser: 'cdp-1', discovery: 'unsupported', profiles: [] });

    const selectCdp = await runExec(agent.connectionsTool.resolveExecution({ action: 'select', browser: 'cdp-1', profileId: 'Profile 6' }), agent.ctx);
    expect(selectCdp.isError).toBe(true);
    expect(textOf(selectCdp.output)).toContain('does not support Ego Lite profileId');

    const tabsManaged = await runExec(agent.tabsTool.resolveExecution({ action: 'list', browser: 'managed-1', profileId: 'Profile 6' }), agent.ctx);
    expect(tabsManaged.isError).toBe(true);
    expect(textOf(tabsManaged.output)).toContain('does not support Ego Lite profileId');

    const egoRunOnCdp = await runExec(agent.egoRunTool.resolveExecution({ browser: 'cdp-1', profileId: 'Profile 6', script: 'console.log(1)' }), agent.ctx);
    expect(egoRunOnCdp.isError).toBe(true);
    expect(textOf(egoRunOnCdp.output)).toContain('does not support Ego Lite profileId');

    await expect(h.control.tabs('cdp-1', undefined, agent.reqCtx({ profileId: 'Profile 6' }))).rejects.toMatchObject({ code: 'browser.unsupported' });
    await expect(h.control.invoke({
      browser: 'managed-1',
      tool: 'agent_browser_snapshot',
      args: {},
      profileId: 'Profile 6',
      caller: { sessionId: 'sess-1', agentId: 'main' },
    })).rejects.toMatchObject({ code: 'browser.unsupported' });
    expect(openSpy).not.toHaveBeenCalled();

    const connectedCdp = await runExec(agent.connectionsTool.resolveExecution({ action: 'connect', browser: 'cdp-1' }), agent.ctx);
    expect(connectedCdp.isError).toBeFalsy();
    const listedCdp = JSON.parse(textOf((await runExec(agent.tabsTool.resolveExecution({ action: 'list', browser: 'cdp-1' }), agent.ctx)).output));
    expect(listedCdp.tabs).toEqual([expect.objectContaining({ targetId: 'cdp-target-1', title: 'CDP Page' })]);
    expect(openSpy).toHaveBeenCalledOnce();
  });

  it('C01: read-only profiles discovery, failed select, and one-shot overrides never mutate agent selectedBrowser', async () => {
    const sim = createProfileSimulator({
      profiles: [
        { id: 'A', name: 'Alpha', isDefault: true, active: true, writes: [], bodyText: 'inbox A' },
        { id: 'B', name: 'Beta', isDefault: false, active: false, writes: [], bodyText: 'inbox B' },
      ],
      defaultTabsByProfile: {
        A: [{ targetId: 't-A', pageInstance: 'pi-A', label: 'inbox', url: 'https://example.test/', openedBy: 'agent', bodyText: 'inbox A' }],
        B: [{ targetId: 't-B', pageInstance: 'pi-B', label: 'inbox', url: 'https://example.test/', openedBy: 'agent', bodyText: 'inbox B' }],
      },
    });
    const h = createHarness({
      connections: [
        { id: 'c', type: 'ego-lite', name: 'Conn C', enabled: true, cliPath: EGO_EXE, profileId: 'A' },
        { id: 'd', type: 'ego-lite', name: 'Conn D', enabled: true, cliPath: EGO_EXE, profileId: 'B' },
      ],
      defaultBrowser: 'c',
      sim,
      initialFiles: [EGO_EXE],
    });
    await h.control.connect('c');
    await h.control.connect('d');
    const agent = h.makeAgent('main');

    expect((await runExec(agent.connectionsTool.resolveExecution({ action: 'select', browser: 'c' }), agent.ctx)).isError).toBeFalsy();
    expect((await runExec(agent.connectionsTool.resolveExecution({ action: 'profiles', browser: 'd' }), agent.ctx)).isError).toBeFalsy();
    const afterProfiles = JSON.parse(textOf((await runExec(agent.connectionsTool.resolveExecution({ action: 'list' }), agent.ctx)).output)).selectedBrowser;
    expect(afterProfiles).toBe('c');

    const failedSelect = await runExec(agent.connectionsTool.resolveExecution({ action: 'select', browser: 'd', profileId: 'missing' }), agent.ctx);
    expect(failedSelect.isError).toBe(true);
    const afterFailedSelect = JSON.parse(textOf((await runExec(agent.connectionsTool.resolveExecution({ action: 'list' }), agent.ctx)).output)).selectedBrowser;
    expect(afterFailedSelect).toBe('c');

    expect((await runExec(agent.egoRunTool.resolveExecution({ script: 'await task.page("inbox").write("after-profiles")' }), agent.ctx)).isError).toBeFalsy();
    expect(sim.profiles[0]!.writes).toEqual(['after-profiles']);
    expect(sim.profiles[1]!.writes).toEqual([]);

    expect((await runExec(agent.egoRunTool.resolveExecution({ browser: 'd', profileId: 'B', script: 'await task.page("inbox").write("one-off")' }), agent.ctx)).isError).toBeFalsy();
    const afterOneOff = JSON.parse(textOf((await runExec(agent.connectionsTool.resolveExecution({ action: 'list' }), agent.ctx)).output)).selectedBrowser;
    expect(afterOneOff).toBe('c');
    expect((await runExec(agent.egoRunTool.resolveExecution({ script: 'await task.page("inbox").write("still-c")' }), agent.ctx)).isError).toBeFalsy();
    expect(sim.profiles[0]!.writes).toEqual(['after-profiles', 'still-c']);
    expect(sim.profiles[1]!.writes).toEqual(['one-off']);
  });

  it('C02: pins unique default profile, null tab, existing Space without tab, and fails closed on unsaved connection before approval', async () => {
    const sim = createProfileSimulator({
      profiles: [
        { id: 'A', name: 'Alpha', isDefault: true, active: true, writes: [], bodyText: 'inbox A' },
        { id: 'B', name: 'Beta', isDefault: false, active: false, writes: [], bodyText: 'inbox B' },
      ],
      defaultTabsByProfile: {
        A: [{ targetId: 't-A', pageInstance: 'pi-A', label: 'inbox', url: 'https://example.test/', openedBy: 'agent', bodyText: 'inbox A' }],
        B: [{ targetId: 't-B', pageInstance: 'pi-B', label: 'inbox', url: 'https://example.test/', openedBy: 'agent', bodyText: 'inbox B' }],
      },
    });
    const h = createHarness({
      connections: [{ id: 'c', type: 'ego-lite', name: 'Conn C', enabled: true, cliPath: EGO_EXE }],
      defaultBrowser: 'c',
      sim,
      initialFiles: [EGO_EXE],
    });
    await h.control.connect('c');
    const agent = h.makeAgent('main');

    expect((await runExec(agent.tabsTool.resolveExecution({ action: 'list' }), agent.ctx)).isError).toBeFalsy();
    const spaceA = [...sim.spaces.values()][0]!;

    const execDefaultA = expectExecutable(await agent.egoRunTool.resolveExecution({ script: 'await task.page("inbox").write("wrong-default")' }));
    expect((await runExec(agent.connectionsTool.resolveExecution({ action: 'select', profileId: 'B' }), agent.ctx)).isError).toBeFalsy();
    const resDefaultDrift = await execDefaultA.execute(agent.ctx);
    expect(resDefaultDrift.isError).toBe(true);
    expect(sim.profiles.map((p) => p.writes)).toEqual([[], []]);

    expect((await runExec(agent.connectionsTool.resolveExecution({ action: 'select', profileId: 'A' }), agent.ctx)).isError).toBeFalsy();
    const execNoTab = expectExecutable(await agent.egoRunTool.resolveExecution({ script: 'await page.write("late-tab")' }));
    expect((await runExec(agent.tabsTool.resolveExecution({ action: 'select', target: 'inbox' }), agent.ctx)).isError).toBeFalsy();
    const resLateTab = await execNoTab.execute(agent.ctx);
    expect(resLateTab.isError).toBe(true);
    expect(sim.profiles.map((p) => p.writes)).toEqual([[], []]);

    const agentNoTab = h.makeAgent('agent-notab');
    expect((await runExec(agentNoTab.tabsTool.resolveExecution({ action: 'list', profileId: 'A' }), agentNoTab.ctx)).isError).toBeFalsy();
    const spaceNoTab = [...sim.spaces.values()].find((space) => space.id !== spaceA.id)!;
    const execPinnedSpace = expectExecutable(await agentNoTab.egoRunTool.resolveExecution({ profileId: 'A', script: 'await task.page("inbox").write("new-space")' }));
    spaceNoTab.closed = true;
    const spaceCountBefore = sim.spaces.size;
    const resClosedSpace = await execPinnedSpace.execute(agentNoTab.ctx);
    expect(resClosedSpace.isError).toBe(true);
    expect(sim.spaces.size).toBe(spaceCountBefore);
    expect(sim.profiles.map((p) => p.writes)).toEqual([[], []]);

    const unsavedExec = await agent.egoRunTool.resolveExecution({ browser: 'not-yet-saved', script: 'await task.page("inbox").write("fail-closed")' });
    expect(unsavedExec.isError).toBe(true);
    expect('execute' in unsavedExec).toBe(false);
    await h.control.upsert('not-yet-saved', { type: 'ego-lite', name: 'New', profileId: 'B', enabled: true, cliPath: EGO_EXE });
    await h.control.connect('not-yet-saved');
    expect(sim.profiles.map((p) => p.writes)).toEqual([[], []]);
  });

  it('C03: isolates session approval history by concrete Ego target while preserving approvalRule and same-target reuse', async () => {
    const sim = createProfileSimulator({
      profiles: [
        { id: 'A', name: 'Alpha', isDefault: true, active: true, writes: [], bodyText: 'inbox A' },
        { id: 'B', name: 'Beta', isDefault: false, active: false, writes: [], bodyText: 'inbox B' },
      ],
      defaultTabsByProfile: {
        A: [{ targetId: 't-A', pageInstance: 'pi-A', label: 'inbox', url: 'https://example.test/', openedBy: 'agent', bodyText: 'inbox A' }],
        B: [{ targetId: 't-B', pageInstance: 'pi-B', label: 'inbox', url: 'https://example.test/', openedBy: 'agent', bodyText: 'inbox B' }],
      },
    });
    const h = createHarness({
      connections: [{ id: 'c', type: 'ego-lite', name: 'Conn C', enabled: true, cliPath: EGO_EXE, profileId: 'A' }],
      defaultBrowser: 'c',
      sim,
      initialFiles: [EGO_EXE],
    });
    await h.control.connect('c');
    const agent = h.makeAgent('main');
    for (const id of ['A', 'B']) {
      expect((await runExec(agent.tabsTool.resolveExecution({ action: 'select', profileId: id, target: 'inbox' }), agent.ctx)).isError).toBeFalsy();
    }

    const script = 'await page.write("same-script")';
    const wrapCtx = (execution: Exclude<ToolExecution, ExecutableToolResult>): ResolvedToolExecutionHookContext => ({
      execution,
      toolCall: { id: 'tc-1', name: 'browser__ego_run', arguments: '{}' },
      turnId: 1,
      signal: new AbortController().signal,
      allToolCalls: [],
      permissionAuthority: 'policy',
    } as unknown as ResolvedToolExecutionHookContext);

    const execA = expectExecutable(await agent.egoRunTool.resolveExecution({ profileId: 'A', script }));
    expect(execA.approvalRule).toBe(toolApprovalRule('browser__ego_run', script, { identity: { runtimeId: 'local' } } as Runtime));
    const keyA = sessionApprovalKey(wrapCtx(execA), []);
    expect(keyA).toBeDefined();

    const policy = new SessionApprovalHistoryPermissionPolicyService(
      { sessionApprovalRulePatterns: [keyA!] } as unknown as IAgentPermissionRulesService,
      {} as IAgentRuntimeService,
      {} as ISessionWorkspaceContext,
      {} as IGitService,
    );

    const execASame = expectExecutable(await agent.egoRunTool.resolveExecution({ profileId: 'A', script }));
    expect(await policy.evaluate(wrapCtx(execASame))).toEqual({ kind: 'approve' });
    expect((await execASame.execute(agent.ctx)).isError).toBeFalsy();

    const execB = expectExecutable(await agent.egoRunTool.resolveExecution({ profileId: 'B', script }));
    expect(await policy.evaluate(wrapCtx(execB))).toBeUndefined();

    await h.control.disconnect('c');
    await h.control.connect('c');
    const execAAfterReconnect = expectExecutable(await agent.egoRunTool.resolveExecution({ profileId: 'A', script }));
    expect(await policy.evaluate(wrapCtx(execAAfterReconnect))).toBeUndefined();
    expect(sim.profiles.map((p) => p.writes)).toEqual([['same-script'], []]);
  });

  it('C04: drops stale selection across reconnect and aborts in-flight CLI resolution on disconnect+reconnect with zero writes', async () => {
    const sim = createProfileSimulator({
      profiles: [{ id: 'A', name: 'Alpha', isDefault: true, active: true, writes: [], bodyText: 'inbox A' }],
      defaultTabsByProfile: {
        A: [{ targetId: 't-A', pageInstance: 'pi-A', label: 'inbox', url: 'https://example.test/', openedBy: 'agent', bodyText: 'inbox A' }],
      },
    });
    const h = createHarness({
      connections: [{ id: 'c', type: 'ego-lite', name: 'Conn C', enabled: true, cliPath: EGO_EXE, profileId: 'A' }],
      defaultBrowser: 'c',
      sim,
      initialFiles: [EGO_EXE],
    });
    await h.control.connect('c');
    const agent = h.makeAgent('main');

    expect((await runExec(agent.tabsTool.resolveExecution({ action: 'select', target: 'inbox' }), agent.ctx)).isError).toBeFalsy();
    await h.control.disconnect('c');
    await h.control.connect('c');
    const afterReconnectRes = await runExec(agent.egoRunTool.resolveExecution({ script: 'await page.write("stale-gen")' }), agent.ctx);
    expect(afterReconnectRes.isError).toBe(true);
    expect(sim.profiles[0]!.writes).toEqual([]);

    expect((await runExec(agent.tabsTool.resolveExecution({ action: 'select', target: 'inbox' }), agent.ctx)).isError).toBeFalsy();
    const prepared = expectExecutable(await agent.egoRunTool.resolveExecution({ script: 'await page.write("late-io")' }));
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const origStat = h.fs.stat;
    let paused = false;
    h.fs.stat = async (p: string) => {
      if (!paused && p === EGO_EXE) {
        paused = true;
        entered.resolve();
        await release.promise;
      }
      return origStat(p);
    };
    const pending = prepared.execute(agent.ctx);
    await entered.promise;
    await h.control.disconnect('c');
    await h.control.connect('c');
    release.resolve();
    const lateIoRes = await pending;
    expect(lateIoRes.isError).toBe(true);
    expect(textOf(lateIoRes.output)).toContain('disconnected');
    expect(sim.profiles[0]!.writes).toEqual([]);
  });

  it('C05: verifies pageInstance even when script uses task.page(), during BrowserTabs.close, and with native targetId only', async () => {
    const sim = createProfileSimulator({
      profiles: [{ id: 'A', name: 'Alpha', isDefault: true, active: true, writes: [], bodyText: 'inbox A' }],
      defaultTabsByProfile: {
        A: [{ targetId: 't-A', pageInstance: 'pi-A', label: 'inbox', url: 'https://example.test/', openedBy: 'agent', bodyText: 'inbox A' }],
      },
    });
    const h = createHarness({
      connections: [{ id: 'c', type: 'ego-lite', name: 'Conn C', enabled: true, cliPath: EGO_EXE, profileId: 'A' }],
      defaultBrowser: 'c',
      sim,
      initialFiles: [EGO_EXE],
    });
    await h.control.connect('c');
    const agent = h.makeAgent('main');

    expect((await runExec(agent.tabsTool.resolveExecution({ action: 'select', target: 'inbox' }), agent.ctx)).isError).toBeFalsy();
    const execTaskPage = expectExecutable(await agent.egoRunTool.resolveExecution({ script: 'const p = task.page("inbox"); await p.write("replaced");' }));
    const space = [...sim.spaces.values()][0]!;
    space.tabs = [{ targetId: 't-new', pageInstance: 'pi-new', label: 'inbox', url: 'https://example.test/', openedBy: 'agent', bodyText: 'new', writes: [] }];
    const taskPageRes = await execTaskPage.execute(agent.ctx);
    expect(taskPageRes.isError).toBe(true);
    expect(textOf(taskPageRes.output)).toContain('page instance');
    expect(sim.profiles[0]!.writes).toEqual([]);

    const origStat = h.fs.stat;
    let statCount = 0;
    h.fs.stat = async (p: string) => {
      if (p === EGO_EXE && ++statCount === 2) {
        space.tabs = [{ targetId: 't-new-2', pageInstance: 'pi-new-2', label: 'inbox', url: 'https://example.test/', openedBy: 'agent', bodyText: 'new2', writes: [] }];
      }
      return origStat(p);
    };
    const closeRes = await runExec(agent.tabsTool.resolveExecution({ action: 'close', target: 'inbox' }), agent.ctx);
    h.fs.stat = origStat;
    expect(closeRes.isError).toBe(true);
    expect(space.tabs).toHaveLength(1);

    delete space.tabs[0]!.pageInstance;
    expect((await runExec(agent.tabsTool.resolveExecution({ action: 'select', target: 'inbox' }), agent.ctx)).isError).toBeFalsy();
    const execTargetId = expectExecutable(await agent.egoRunTool.resolveExecution({ script: 'await page.write("targetid-drift")' }));
    space.tabs[0]!.targetId = 't-new-3';
    const targetIdRes = await execTargetId.execute(agent.ctx);
    expect(targetIdRes.isError).toBe(true);
    expect(textOf(targetIdRes.output)).toContain('page instance');
    expect(sim.profiles[0]!.writes).toEqual([]);
  });

  it('C06: unifies unique default profile for tab selection and FIFO queue, keeps old Ego paths working, and isolates Space names per connection', async () => {
    const sim = createProfileSimulator({
      profiles: [
        { id: 'A', name: 'Alpha', isDefault: true, active: true, writes: [], bodyText: 'inbox A' },
        { id: 'B', name: 'Beta', isDefault: false, active: false, writes: [], bodyText: 'inbox B' },
      ],
      defaultTabsByProfile: {
        A: [{ targetId: 't-A', pageInstance: 'pi-A', label: 'inbox', url: 'https://example.test/', openedBy: 'agent', bodyText: 'inbox A' }],
        B: [{ targetId: 't-B', pageInstance: 'pi-B', label: 'inbox', url: 'https://example.test/', openedBy: 'agent', bodyText: 'inbox B' }],
      },
    });
    const h = createHarness({
      connections: [
        { id: 'c', type: 'ego-lite', name: 'Conn C', enabled: true, cliPath: EGO_EXE },
        { id: 'd', type: 'ego-lite', name: 'Conn D', enabled: true, cliPath: EGO_EXE },
      ],
      defaultBrowser: 'c',
      sim,
      initialFiles: [EGO_EXE],
    });
    await h.control.connect('c');
    await h.control.connect('d');
    const agent = h.makeAgent('main');

    expect((await runExec(agent.tabsTool.resolveExecution({ action: 'select', target: 'inbox' }), agent.ctx)).isError).toBeFalsy();
    expect((await runExec(agent.egoRunTool.resolveExecution({ script: 'await page.write("default-page")' }), agent.ctx)).isError).toBeFalsy();
    expect(sim.profiles[0]!.writes).toEqual(['default-page']);

    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const g = globalThis as Record<string, unknown>;
    g['__p1cQueueEntered'] = entered.resolve;
    g['__p1cQueueContinue'] = release.promise;
    try {
      const implicitRun = runExec(agent.egoRunTool.resolveExecution({
        script: 'globalThis.__p1cQueueEntered(); await globalThis.__p1cQueueContinue; await task.page("inbox").write("first");',
      }), agent.ctx);
      await entered.promise;
      const explicitRun = runExec(agent.egoRunTool.resolveExecution({
        profileId: 'A',
        script: 'await task.page("inbox").write("second");',
      }), agent.ctx);
      await new Promise((resolve) => setImmediate(resolve));
      expect(sim.profiles[0]!.writes).toEqual(['default-page']);
      release.resolve();
      expect((await implicitRun).isError).toBeFalsy();
      expect((await explicitRun).isError).toBeFalsy();
      expect(sim.profiles[0]!.writes).toEqual(['default-page', 'first', 'second']);
    } finally {
      delete g['__p1cQueueEntered'];
      delete g['__p1cQueueContinue'];
    }

    const tabC = JSON.parse(textOf((await runExec(agent.tabsTool.resolveExecution({ action: 'list', browser: 'c', profileId: 'B' }), agent.ctx)).output)).tabs[0];
    const tabD = JSON.parse(textOf((await runExec(agent.tabsTool.resolveExecution({ action: 'list', browser: 'd', profileId: 'B' }), agent.ctx)).output)).tabs[0];
    expect(tabC.spaceId).not.toBe(tabD.spaceId);

    const oldSimWithSpaceProfile = createProfileSimulator({
      supportsProfiles: false,
      profiles: [{ id: 'A', name: 'Alpha', isDefault: true, active: true, writes: [], bodyText: 'old A' }],
      defaultTabsByProfile: {
        A: [{ targetId: 't-old', pageInstance: 'pi-old', label: 'inbox', url: 'https://example.test/', openedBy: 'agent', bodyText: 'old A' }],
      },
    });
    const hOld = createHarness({
      connections: [{ id: 'c', type: 'ego-lite', name: 'Old Ego', enabled: true, cliPath: EGO_EXE }],
      defaultBrowser: 'c',
      sim: oldSimWithSpaceProfile,
      initialFiles: [EGO_EXE],
    });
    await hOld.control.connect('c');
    const oldAgent = hOld.makeAgent('main');
    expect((await runExec(oldAgent.egoRunTool.resolveExecution({ script: 'await task.page("inbox").write("task")' }), oldAgent.ctx)).isError).toBeFalsy();
    expect((await runExec(oldAgent.tabsTool.resolveExecution({ action: 'select', target: 'inbox' }), oldAgent.ctx)).isError).toBeFalsy();
    expect((await runExec(oldAgent.egoRunTool.resolveExecution({ script: 'await page.write("old")' }), oldAgent.ctx)).isError).toBeFalsy();
    expect(oldSimWithSpaceProfile.profiles[0]!.writes).toEqual(['task', 'old']);

    const oldSimNoProfile = createProfileSimulator({ supportsProfiles: false });
    const hOldBare = createHarness({
      connections: [{ id: 'c', type: 'ego-lite', name: 'Old Bare', enabled: true, cliPath: EGO_EXE }],
      defaultBrowser: 'c',
      sim: oldSimNoProfile,
      initialFiles: [EGO_EXE],
    });
    await hOldBare.control.connect('c');
    const bareAgent = hOldBare.makeAgent('main');
    expect((await runExec(bareAgent.tabsTool.resolveExecution({ action: 'open' }), bareAgent.ctx)).isError).toBeFalsy();
    expect((await runExec(bareAgent.egoRunTool.resolveExecution({ script: 'await page.write("old-bare")' }), bareAgent.ctx)).isError).toBeFalsy();
    expect([...oldSimNoProfile.spaces.values()][0]!.tabs[0]!.writes).toEqual(['old-bare']);
  });

  it('C07: fails closed with profile_unverified when requested profile cannot be read back from host', async () => {
    const observed: string[] = [];
    const space = { spaceId: 1, name: 'K', tabs: async () => [], write: () => observed.push('A') };
    const source = egoProgram({ name: 'K', profileId: 'B', explicitProfileId: 'B', connectionId: 'c' }, 'task.write()');
    const logs: string[] = [];
    const AsyncFunction = Object.getPrototypeOf(async () => undefined).constructor as new (...args: string[]) => (...values: unknown[]) => Promise<void>;
    const fn = new AsyncFunction('console', 'taskSpace', 'listTaskSpaces', source);
    await expect(fn({ log: (m: string) => logs.push(m) }, async () => space, async () => [])).rejects.toThrow('could not verify');
    expect(observed).toEqual([]);
    expect(logs.some((line) => line.includes('profile_unverified'))).toBe(true);
  });

  it('C08: never closes unproven legacy single-slot records or main Space on subagent release', async () => {
    const sim = createProfileSimulator({
      profiles: [
        { id: 'A', name: 'Alpha', isDefault: true, active: true, writes: [], bodyText: 'inbox A' },
        { id: 'B', name: 'Beta', isDefault: false, active: false, writes: [], bodyText: 'inbox B' },
      ],
    });
    const h = createHarness({
      connections: [{ id: 'c', type: 'ego-lite', name: 'Conn C', enabled: true, cliPath: EGO_EXE, profileId: 'A' }],
      defaultBrowser: 'c',
      sim,
      initialFiles: [EGO_EXE],
    });
    await h.control.connect('c');
    const mainAgent = h.makeAgent('main');
    const subAgent = h.makeAgent('sub');

    expect((await runExec(mainAgent.tabsTool.resolveExecution({ action: 'list' }), mainAgent.ctx)).isError).toBeFalsy();
    const mainSpace = [...sim.spaces.values()][0]!;
    const legacyName = egoSpaceName('sess-1', 'sub');
    sim.spaces.set(19, { id: 19, name: legacyName, ownership: 'agent', closed: false, tabs: [] });

    const file = 'C:/session/browser-ego-spaces.json';
    const saved = JSON.parse(h.files.get(file) ?? '{}') as Record<string, unknown>;
    h.files.set(file, `${JSON.stringify({
      ...saved,
      sub: { name: legacyName, spaceId: '19', connectionId: 'c' },
      'sub-colliding': { name: egoSpaceName('sess-1', 'sub-colliding'), spaceId: String(mainSpace.id), connectionId: 'c' },
    })}\n`);

    expect((await runExec(subAgent.tabsTool.resolveExecution({ action: 'list', profileId: 'B' }), subAgent.ctx)).isError).toBeFalsy();
    const subSpaceB = [...sim.spaces.values()].find((space) => space.profileId === 'B')!;

    await h.control.releaseAgent({ sessionId: 'sess-1', agentId: 'sub' }, 'C:/session');
    expect(subSpaceB.closed).toBe(true);
    expect(sim.spaces.get(19)?.closed).toBe(false);
    expect(mainSpace.closed).toBe(false);
    const afterSub = JSON.parse(h.files.get(file) ?? '{}') as Record<string, unknown>;
    expect(afterSub['sub']).toEqual({ name: legacyName, spaceId: '19', connectionId: 'c' });

    await h.control.releaseAgent({ sessionId: 'sess-1', agentId: 'sub-colliding' }, 'C:/session');
    expect(mainSpace.closed).toBe(false);
  });

  it('C09: tracks official createTaskSpace() in manual scripts and cleans up subagent spaces after disconnect', async () => {
    const sim = createProfileSimulator({
      profiles: [
        { id: 'A', name: 'Alpha', isDefault: true, active: true, writes: [], bodyText: 'inbox A' },
        { id: 'B', name: 'Beta', isDefault: false, active: false, writes: [], bodyText: 'inbox B' },
      ],
    });
    const h = createHarness({
      connections: [{ id: 'c', type: 'ego-lite', name: 'Conn C', enabled: true, cliPath: EGO_EXE, profileId: 'A' }],
      defaultBrowser: 'c',
      sim,
      initialFiles: [EGO_EXE],
    });
    await h.control.connect('c');
    const sub = h.makeAgent('sub');

    const manualRes = await runExec(sub.egoRunTool.resolveExecution({
      profileId: 'B',
      script: 'const custom = await createTaskSpace("custom-manual", { profileId: "B" }); console.log(custom.spaceId);',
    }), sub.ctx);
    expect(manualRes.isError).toBeFalsy();
    const customSpace = [...sim.spaces.values()].find((space) => space.name === 'custom-manual')!;
    expect(customSpace).toBeDefined();
    expect(sim.spaces.size).toBe(1);

    await h.control.disconnect('c');
    await h.control.releaseAgent({ sessionId: 'sess-1', agentId: 'sub' }, 'C:/session');
    expect(customSpace.closed).toBe(true);
    expect(JSON.parse(h.files.get('C:/session/browser-ego-spaces.json') ?? '{}')).toEqual({});
  });

  it('allows read-only profiles discovery under allowedBrowsers: [] while still blocking operations', async () => {
    const sim = createProfileSimulator({
      profiles: [{ id: 'A', name: 'Alpha', isDefault: true, active: true, writes: [], bodyText: 'inbox A' }],
    });
    const h = createHarness({
      connections: [{ id: 'c', type: 'ego-lite', name: 'Conn C', enabled: true, cliPath: EGO_EXE, profileId: 'A' }],
      defaultBrowser: 'c',
      sim,
      initialFiles: [EGO_EXE],
    });
    const origList = h.store.list;
    h.store.list = async () => ({ ...(await origList()), allowedBrowsers: [] });
    const agent = h.makeAgent('main');

    const profRes = await runExec(agent.connectionsTool.resolveExecution({ action: 'profiles', browser: 'c' }), agent.ctx);
    expect(profRes.isError).toBeFalsy();
    expect(sim.profileCalls.length).toBeGreaterThan(0);
    expect(JSON.parse(textOf(profRes.output)).profiles).toEqual([
      { profileId: 'A', label: 'Alpha', isDefault: true, active: true },
    ]);

    const connectRes = await runExec(agent.connectionsTool.resolveExecution({ action: 'connect', browser: 'c' }), agent.ctx);
    expect(connectRes.isError).toBe(true);
    expect(textOf(connectRes.output)).toContain('not in the allowed set');

    const runRes = await runExec(agent.egoRunTool.resolveExecution({ browser: 'c', script: 'console.log(1)' }), agent.ctx);
    expect(runRes.isError).toBe(true);
    expect(textOf(runRes.output)).toContain('not in the allowed set');
  });
});
