import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DisposableStore } from '#/_base/di/lifecycle';
import { createServices } from '#/_base/di/test';
import { ISshConnectionGateService, SshConnectionGateService, sessionSshHostsKey, sshHostFingerprint } from '#/agent/ssh/sshConnectionGateService';
import type { BeforeResolveToolContext } from '#/agent/toolExecutor/toolHooks';
import { IAgentToolExecutorService } from '#/agent/toolExecutor/toolExecutor';
import { IAgentToolRegistryService } from '#/agent/toolRegistry/toolRegistry';
import { AgentToolRegistryService } from '#/agent/toolRegistry/toolRegistryService';
import { IAgentContextInjectorService, type ContextInjectionProvider } from '#/agent/contextInjector/contextInjector';
import { AgentContextInjectorService } from '#/agent/contextInjector/contextInjectorService';
import { IAgentContextMemoryService } from '#/agent/contextMemory/contextMemory';
import type { ContextMessage } from '#/agent/contextMemory/types';
import { IAgentSystemReminderService } from '#/agent/systemReminder/systemReminder';
import { AgentSystemReminderService } from '#/agent/systemReminder/systemReminderService';
import { IAgentLoopService } from '#/agent/loop/loop';
import { IAgentProfileService } from '#/agent/profile/profile';
import { IAgentRuntimeService } from '#/agent/runtimeBinding/agentRuntime';
import { IAgentPermissionModeService } from '#/agent/permissionMode/permissionMode';
import { IAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import { ISessionContext } from '#/session/sessionContext/sessionContext';
import { ISessionMetadata } from '#/session/sessionMetadata/sessionMetadata';
import { SessionMetadata } from '#/session/sessionMetadata/sessionMetadataService';
import { ISessionApprovalService } from '#/session/approval/approval';
import { ISshHostService } from '#/app/ssh/sshService';
import type { SshHostRecord } from '#/app/ssh/sshHosts';
import { parseTransientSshTarget, type ResolvedSshConfig } from '#/app/ssh/sshConfig';
import { ISessionIndexMirror } from '#/app/sessionIndex/sessionIndex';
import { ISessionStateService } from '#/session/state/sessionState';
import { SessionStateService } from '#/session/state/sessionStateService';
import { JsonAtomicDocumentStore } from '#/persistence/backends/node-fs/atomicDocumentStore';
import { FileStorageService } from '#/persistence/backends/node-fs/fileStorageService';
import { IAtomicDocumentStore } from '#/persistence/interface/atomicDocumentStore';
import { IFileSystemStorageService } from '#/persistence/interface/storage';
import { matchPermissionRule } from '#/agent/permissionRules/matchesRule';
import { toolApprovalRule } from '#/agent/tools/os/sshToolTarget';
import { FakeRuntime } from '#/runtime/fakeRuntime';
import { registerLogServices } from '../../_base/log/stubs';
import { registerContextMemoryServices } from '../contextMemory/stubs';
import { runWillBeginStepHooks, stubLoopWithHooks } from '../loop/stubs';

const homes: string[] = [];
const containers: DisposableStore[] = [];
afterEach(async () => {
  for (const container of containers.splice(0)) await container.dispose();
  vi.unstubAllEnvs();
  await Promise.all(homes.splice(0).map((home) => rm(home, { force: true, recursive: true })));
});

async function fixture(options: {
  mode?: 'auto' | 'yolo'; agentId?: string; decision?: 'approved' | 'rejected';
  home?: string; records?: readonly SshHostRecord[]; target?: ResolvedSshConfig;
  restoreMembership?: Promise<void>; untrusted?: boolean;
} = {}) {
  const home = options.home ?? await mkdtemp(join(tmpdir(), 'kiki-ssh-approval-'));
  if (options.home === undefined) homes.push(home);
  vi.stubEnv('KIKI_HOME', home);
  let gate: ((context: BeforeResolveToolContext) => Promise<string | undefined>) | undefined;
  const executor = {
    registerBeforeResolveTool: (handler: typeof gate) => { gate = handler; return { dispose: () => { gate = undefined; } }; },
  } as IAgentToolExecutorService;
  const runtime = {
    nativeSshEnabled: () => true,
    approveSshTarget: vi.fn(),
    inspect: () => ({ identity: { runtimeId: 'local', workspaceId: 'workspace' } }),
  } as unknown as IAgentRuntimeService;
  const approvals = { request: vi.fn(async () => ({ decision: options.decision ?? 'approved' })),
    takeSshCredential: vi.fn(() => undefined), clearSshCredential: vi.fn() } as unknown as ISessionApprovalService;
  const records: SshHostRecord[] = [...options.records ?? [
    { id: 'dev', name: 'Development', source: 'kiki' as const },
    { id: 'synced', name: 'Synced', source: 'ssh-config' as const },
    { id: 'hidden', name: 'Hidden', source: 'kiki' as const, agentAccess: 'hidden' as const },
  ]];
  const hosts = {
    list: vi.fn(async () => records),
    resolveTarget: vi.fn(async () => options.target ?? {
      hostname: 'dev.example.test', user: 'tester', port: 22, identityFiles: [],
      userKnownHostsFiles: [], proxyJump: undefined,
    }),
    connectionApprovalEnabled: vi.fn(async () => true),
    status: vi.fn(() => ({ hostId: 'dev', state: 'ready' as const, generation: 1 })),
    addTransient: vi.fn(async (id: string) => {
      const parsed = parseTransientSshTarget(id);
      if (parsed === undefined) throw new Error('Invalid transient test target');
      records.push({ id, name: id, source: 'session', hostname: parsed.hostname, user: parsed.user, port: parsed.port });
    }),
    removeTransient: vi.fn(async (id: string) => {
      const index = records.findIndex((record) => record.id === id && record.source === 'session');
      if (index >= 0) records.splice(index, 1);
    }),
  } as unknown as ISshHostService;
  let untrusted = options.untrusted ?? false;
  const disposables = new DisposableStore();
  containers.push(disposables);
  const loop = stubLoopWithHooks();
  const ix = createServices(disposables, {
    base: [registerContextMemoryServices, registerLogServices], strict: true,
    additionalServices: (reg) => {
      reg.defineInstance(IFileSystemStorageService, new FileStorageService(home, 0o700, 0o600));
      reg.define(IAtomicDocumentStore, JsonAtomicDocumentStore);
      reg.define(ISessionStateService, SessionStateService);
      reg.definePartialInstance(ISessionContext, { sessionId: 'session', workspaceId: 'workspace', cwd: '/workspace', metaScope: 'sessions/session' });
      reg.definePartialInstance(ISessionIndexMirror, { record: () => {} });
      reg.define(ISessionMetadata, SessionMetadata);
      reg.defineInstance(IAgentToolExecutorService, executor);
      reg.define(IAgentToolRegistryService, AgentToolRegistryService);
      reg.defineInstance(IAgentRuntimeService, runtime);
      reg.definePartialInstance(IAgentProfileService, {
        data: () => {
          if (untrusted) throw new Error('untrusted');
          return { modelAlias: undefined } as ReturnType<IAgentProfileService['data']>;
        },
      });
      reg.definePartialInstance(IAgentPermissionModeService, { mode: options.mode ?? 'auto' });
      reg.definePartialInstance(IAgentScopeContext, { agentId: options.agentId ?? 'main' });
      reg.defineInstance(ISessionApprovalService, approvals);
      reg.defineInstance(ISshHostService, hosts);
      reg.defineInstance(IAgentLoopService, loop);
      reg.define(IAgentSystemReminderService, AgentSystemReminderService);
      reg.define(IAgentContextInjectorService, AgentContextInjectorService);
      reg.define(ISshConnectionGateService, SshConnectionGateService);
    },
  });
  const injector = ix.get(IAgentContextInjectorService);
  let announcement: ContextInjectionProvider<Readonly<Record<string, string>>> | undefined;
  const register = injector.register.bind(injector);
  vi.spyOn(injector, 'register').mockImplementation((name, provider) => {
    if (name === 'ssh_hosts') announcement = provider as typeof announcement;
    return register(name, provider);
  });
  const metadata = ix.get(ISessionMetadata);
  if (options.restoreMembership !== undefined) {
    const read = metadata.read.bind(metadata);
    vi.spyOn(metadata, 'read').mockImplementationOnce(async () => {
      await options.restoreMembership;
      return read();
    });
  }
  const service = ix.get(ISshConnectionGateService);
  if (options.restoreMembership === undefined) await service.ready;
  const state = ix.get(ISessionStateService);
  const context = ix.get(IAgentContextMemoryService);
  await metadata.ready;
  const documents = ix.get(IAtomicDocumentStore);
  const call = (host?: string, signal = new AbortController().signal, toolName = 'Read', path = '/home/tester/file') => {
    if (gate === undefined) throw new Error('gate not installed');
    return gate({
      tool: { name: toolName }, toolCall: { id: 'tool-call', name: toolName },
      args: { host, path }, signal,
      turnId: 1, toolCalls: [],
    } as unknown as BeforeResolveToolContext);
  };
  const announce = (previous?: Readonly<Record<string, string>>, isNewTurn = true) => {
    if (announcement === undefined) throw new Error('SSH announcement provider missing');
    return announcement({ lastDisclosure: previous, isNewTurn, injectedPositions: [], lastInjectedAt: null });
  };
  const step = (firstStepOfTurn = true) => runWillBeginStepHooks(loop, firstStepOfTurn);
  const setUntrusted = (value: boolean) => { untrusted = value; };
  return { home, service, state, approvals, hosts, runtime, call, announce, step, setUntrusted, context, metadata, documents,
    dispose: () => disposables.dispose() };
}

function userMessage(text: string): ContextMessage {
  return { role: 'user', content: [{ type: 'text', text }], toolCalls: [], origin: { kind: 'user' } };
}

function sshInjections(context: IAgentContextMemoryService): readonly ContextMessage[] {
  return context.get().filter((message) => message.origin?.kind === 'injection' && message.origin.variant === 'ssh_hosts');
}

function textOf(message: ContextMessage): string {
  return message.content.map((part) => part.type === 'text' ? part.text : '').join('');
}

describe('SSH connection gate before tool resolution', () => {
  it('discloses cached remote platform and shell without connecting', async () => {
    const f = await fixture();
    const remote = new FakeRuntime({ workspaceId: 'workspace', runtimeId: 'ssh:dev', generation: '1' },
      { pathClass: 'win32', environment: { osKind: 'Windows', shellName: 'powershell', shellPath: 'powershell.exe' } });
    const dispose = vi.fn();
    f.runtime.acquireFor = () => ({ runtime: remote, track: (resource) => resource, dispose });
    await f.call('dev');
    const announcement = await f.announce();
    if (typeof announcement !== 'object' || announcement === null || !('content' in announcement)) throw new Error('Expected an SSH host disclosure');
    expect(announcement.content).toContain('platform: Windows, shell: powershell');
    expect(dispose).toHaveBeenCalledOnce();
    remote.dispose();
  });

  it('keeps a bare Bash allow in a remote workspace separate from host:local', () => {
    const remote = { identity: { runtimeId: 'ssh:dev' } } as unknown as import('#/runtime/runtime').Runtime;
    const implicit = toolApprovalRule('Bash', 'ls', remote);
    const explicit = toolApprovalRule('Bash', 'ls', remote, 'local');
    expect(implicit).toBe('Bash@dev(ls)');
    expect(explicit).toBe('Bash@local(ls)');
    const rule = { decision: 'allow' as const, scope: 'user' as const, pattern: 'Bash' };
    expect(matchPermissionRule({ rule, toolName: 'Bash', execution: { approvalRule: explicit } })).toBeUndefined();
    expect(matchPermissionRule({ rule: { ...rule, pattern: 'Bash@local' }, toolName: 'Bash',
      execution: { approvalRule: explicit } })).toBeDefined();
    expect(matchPermissionRule({ rule: { ...rule, pattern: 'Bash@dev' }, toolName: 'Bash',
      execution: { approvalRule: implicit } })).toBeDefined();
  });

  it('resolves local tools without waiting for unrelated SSH membership restoration', async () => {
    let release!: () => void;
    const restoreMembership = new Promise<void>((resolve) => { release = resolve; });
    const f = await fixture({ restoreMembership });
    try {
      for (const toolName of ['Bash', 'Read', 'Write', 'Edit', 'Glob', 'Grep', 'ReadMediaFile']) {
        for (const host of [undefined, 'local']) {
          expect(await Promise.race([
            f.call(host, undefined, toolName),
            new Promise<string>((resolve) => setImmediate(() => resolve('blocked on SSH restoration'))),
          ])).toBeUndefined();
        }
      }
      vi.spyOn(f.runtime, 'inspect').mockReturnValue({ identity: { runtimeId: 'ssh:dev', workspaceId: 'workspace' } } as ReturnType<IAgentRuntimeService['inspect']>);
      expect(await Promise.race([
        f.call('local'),
        new Promise<string>((resolve) => setImmediate(() => resolve('blocked on SSH restoration'))),
      ])).toBeUndefined();
      expect(f.hosts.list).not.toHaveBeenCalled();
      expect(f.approvals.request).not.toHaveBeenCalled();
      expect(f.runtime.approveSshTarget).not.toHaveBeenCalled();
    } finally {
      release();
      await f.service.ready;
    }
  });

  it.each(['host', 'workspace', 'uri'] as const)('waits for restored membership before approving a remote %s target', async (selection) => {
    let release!: () => void;
    const restoreMembership = new Promise<void>((resolve) => { release = resolve; });
    const f = await fixture({ restoreMembership, decision: 'rejected' });
    if (selection === 'workspace') {
      vi.spyOn(f.runtime, 'inspect').mockReturnValue({ identity: { runtimeId: 'ssh:dev', workspaceId: 'workspace' } } as ReturnType<IAgentRuntimeService['inspect']>);
    }
    let settled = false;
    const pending = f.call(selection === 'host' ? 'dev' : undefined, undefined, 'Read',
      selection === 'uri' ? 'ssh://dev/home/tester/file' : '/home/tester/file').then((result) => {
      settled = true;
      return result;
    });
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(settled).toBe(false);
      expect(f.approvals.request).not.toHaveBeenCalled();
      expect(f.runtime.approveSshTarget).not.toHaveBeenCalled();
    } finally {
      release();
      await f.service.ready;
    }
    expect(await pending).toContain('not approved');
    expect(f.state.get(sessionSshHostsKey)).toEqual({});
    expect(f.runtime.approveSshTarget).not.toHaveBeenCalled();
  });

  it('keeps local tools available when SSH membership restoration fails', async () => {
    let reject!: (error: Error) => void;
    const restoreMembership = new Promise<void>((_resolve, rejectPromise) => { reject = rejectPromise; });
    const f = await fixture({ restoreMembership });
    reject(new Error('TEST_ONLY_SSH_RESTORE_FAILURE'));
    await expect(f.service.ready).rejects.toThrow('TEST_ONLY_SSH_RESTORE_FAILURE');
    expect(await f.call()).toBeUndefined();
    expect(await f.call('local')).toBeUndefined();
    expect(await f.call('local', undefined, 'Read', 'ssh://dev/home/tester/file')).toContain('disagree');
    await expect(f.call('dev')).rejects.toThrow('TEST_ONLY_SSH_RESTORE_FAILURE');
    expect(f.approvals.request).not.toHaveBeenCalled();
    expect(f.runtime.approveSshTarget).not.toHaveBeenCalled();
  });

  it('rejects an unapproved host before adding it to the session', async () => {
    const f = await fixture({ decision: 'rejected' });
    expect(await f.call('dev')).toContain('not approved');
    expect(f.state.get(sessionSshHostsKey)).toEqual({});
    expect(f.runtime.approveSshTarget).not.toHaveBeenCalled();
    expect(f.approvals.request).toHaveBeenCalledTimes(1);
    await f.dispose();
  });

  it('clears approved credentials when the connection attempt aborts before consumption', async () => {
    const f = await fixture();
    const controller = new AbortController();
    vi.mocked(f.approvals.request).mockImplementationOnce(async () => {
      controller.abort();
      return { decision: 'approved' };
    });
    await expect(f.call('dev', controller.signal)).rejects.toThrow();
    const id = vi.mocked(f.approvals.request).mock.calls[0]![0].id!;
    expect(f.approvals.takeSshCredential).not.toHaveBeenCalled();
    expect(f.approvals.clearSshCredential).toHaveBeenCalledWith(id);
    expect(f.runtime.approveSshTarget).not.toHaveBeenCalled();
    await f.dispose();
  });

  it.each([
    { name: 'unconfigured', host: 'unknown', reason: 'not available' },
    { name: 'hidden', host: 'hidden', reason: 'not available' },
    { name: 'denied', host: 'dev', reason: 'not approved' },
  ])('does not select local runtime when an explicit $name host is refused', async ({ host, reason }) => {
    const f = await fixture({ decision: 'rejected' });
    const localAcquire = vi.fn(() => { throw new Error('local runtime fallback'); });
    const hostAcquire = vi.fn(() => { throw new Error('SSH runtime unexpectedly acquired'); });
    f.runtime.acquire = localAcquire;
    f.runtime.acquireFor = hostAcquire;

    expect(await f.call(host)).toContain(reason);
    expect(localAcquire).not.toHaveBeenCalled();
    expect(hostAcquire).not.toHaveBeenCalled();
    await f.dispose();
  });

  it('does not select local runtime when an explicit disconnected host is refused', async () => {
    const f = await fixture();
    expect(await f.call('dev')).toBeUndefined();
    vi.mocked(f.hosts.status).mockReturnValue({ hostId: 'dev', state: 'disconnected', generation: 2 });
    vi.mocked(f.approvals.request).mockResolvedValueOnce({ decision: 'rejected' });
    const localAcquire = vi.fn(() => { throw new Error('local runtime fallback'); });
    const hostAcquire = vi.fn(() => { throw new Error('SSH runtime unexpectedly acquired'); });
    f.runtime.acquire = localAcquire;
    f.runtime.acquireFor = hostAcquire;

    expect(await f.call('dev')).toContain('not approved');
    expect(localAcquire).not.toHaveBeenCalled();
    expect(hostAcquire).not.toHaveBeenCalled();
    await f.dispose();
  });

  it('approves a known host once per session, but never admits unknown or hidden hosts', async () => {
    const f = await fixture();
    expect(await f.call('dev')).toBeUndefined();
    expect(await f.call('dev')).toBeUndefined();
    expect(f.state.get(sessionSshHostsKey)['dev']).toContain('Development');
    expect(f.runtime.approveSshTarget).toHaveBeenCalledWith('dev', f.state.get(sessionSshHostsKey)['dev'],
      expect.any(Function), undefined, expect.any(Function));
    expect(f.approvals.request).toHaveBeenCalledTimes(1);
    expect(await f.call('unknown')).toContain('not available');
    expect(await f.call('hidden')).toContain('not available');
    vi.mocked(f.hosts.list).mockResolvedValue([{ id: 'dev', name: 'Retargeted', source: 'kiki' }]);
    expect(await f.call('dev')).toBeUndefined();
    expect(f.approvals.request).toHaveBeenCalledTimes(2);
    await f.dispose();
  });

  it('lists a synced alias without joining it until approval or yolo selection', async () => {
    const f = await fixture({ decision: 'rejected' });
    expect(await f.announce()).toBeUndefined();
    expect(await f.call('synced')).toContain('not approved');
    expect(f.state.get(sessionSshHostsKey)).toEqual({});
    expect(f.runtime.approveSshTarget).not.toHaveBeenCalled();
    await f.dispose();
    const yolo = await fixture({ mode: 'yolo' });
    expect(await yolo.call('synced')).toBeUndefined();
    expect(yolo.state.get(sessionSshHostsKey)['synced']).toBeDefined();
    expect(yolo.approvals.request).not.toHaveBeenCalled();
    await yolo.dispose();
  });

  it('prompts again after a session-only credential disconnects', async () => {
    const f = await fixture();
    vi.mocked(f.approvals.takeSshCredential).mockReturnValueOnce({ password: 'first-secret', save: 'session' });
    expect(await f.call('dev')).toBeUndefined();
    expect(f.approvals.request).toHaveBeenCalledTimes(1);
    vi.mocked(f.hosts.status).mockReturnValue({ hostId: 'dev', state: 'disconnected', generation: 2 });
    vi.mocked(f.approvals.takeSshCredential).mockReturnValueOnce({ password: 'second-secret', save: 'session' });
    expect(await f.call('dev')).toBeUndefined();
    expect(f.approvals.request).toHaveBeenCalledTimes(2);
    expect(f.runtime.approveSshTarget).toHaveBeenLastCalledWith('dev', f.state.get(sessionSshHostsKey)['dev'],
      expect.any(Function), { password: 'second-secret', save: 'session' }, expect.any(Function));
    await f.dispose();
  });

  it('re-approves when ssh -G changes the destination or jump despite an unchanged host record', async () => {
    const f = await fixture();
    expect(await f.call('dev')).toBeUndefined();
    const original = f.state.get(sessionSshHostsKey)['dev'];
    for (const change of [
      { hostname: 'redirect.example.test' }, { port: 2222 }, { user: 'other' }, { proxyJump: 'bastion' },
    ]) {
      vi.mocked(f.hosts.resolveTarget).mockResolvedValue({
        hostname: 'dev.example.test', user: 'tester', port: 22,
        identityFiles: [], userKnownHostsFiles: [], ...change,
      });
      expect(await f.call('dev')).toBeUndefined();
    }
    expect(f.approvals.request).toHaveBeenCalledTimes(5);
    expect(f.state.get(sessionSshHostsKey)['dev']).not.toBe(original);
    await f.dispose();
  });

  it('rejects a target redirected while an approval is pending', async () => {
    const f = await fixture();
    vi.mocked(f.approvals.request).mockImplementationOnce(async () => {
      vi.mocked(f.hosts.resolveTarget).mockResolvedValue({
        hostname: 'redirect.example.test', user: 'tester', port: 22,
        identityFiles: [], userKnownHostsFiles: [],
      });
      return { decision: 'approved' };
    });
    expect(await f.call('dev')).toContain('changed during connection approval');
    expect(f.state.get(sessionSshHostsKey)).toEqual({});
    await f.dispose();
  });

  it('waits for subagent metadata initialization before exposing the fixture for teardown', async () => {
    let markWriting!: () => void;
    let releaseWrite!: () => void;
    const writing = new Promise<void>((resolve) => { markWriting = resolve; });
    const release = new Promise<void>((resolve) => { releaseWrite = resolve; });
    const write = FileStorageService.prototype.write;
    const spy = vi.spyOn(FileStorageService.prototype, 'write').mockImplementationOnce(async function (this: FileStorageService, ...args) {
      markWriting();
      await release;
      return write.apply(this, args);
    });
    let settled = false;
    const pending = fixture({ agentId: 'subagent' }).then((value) => {
      settled = true;
      return value;
    });
    try {
      await writing;
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(settled).toBe(false);
    } finally {
      releaseWrite();
      await (await pending).metadata.ready;
      spy.mockRestore();
    }
    const f = await pending;
    expect((await f.documents.get<{ id: string }>('sessions/session', 'state.json'))?.id).toBe('session');
    await f.dispose();
  });

  it('allows yolo and routes an unjoined subagent through ordinary connection approval', async () => {
    const f = await fixture({ mode: 'yolo' });
    expect(await f.call('dev')).toBeUndefined();
    expect(f.approvals.request).not.toHaveBeenCalled();
    await f.dispose();
    const sub = await fixture({ agentId: 'subagent' });
    expect(sub.state.get(sessionSshHostsKey)).toEqual({});
    expect(await sub.call('dev')).toBeUndefined();
    expect(sub.approvals.request).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'subagent' }));
    expect(sub.runtime.approveSshTarget).toHaveBeenCalled();
    await sub.service.setSessionHosts(() => ({}));
    expect(await sub.call('dev')).toBeUndefined();
    expect(sub.approvals.request).toHaveBeenCalledTimes(1);
    await sub.dispose();
    const denied = await fixture({ agentId: 'subagent', decision: 'rejected' });
    expect(await denied.call('dev')).toContain('not approved');
    expect(denied.runtime.approveSshTarget).not.toHaveBeenCalled();
    await denied.dispose();
  });

  it('separates login, unknown-key confirmation, and each keyboard-interactive challenge', async () => {
    const f = await fixture();
    expect(await f.call('dev')).toBeUndefined();
    const approval = vi.mocked(f.runtime.approveSshTarget!).mock.lastCall!;
    const trust = approval[2] as (key: { hostname: string; port: number; algorithm: string; fingerprint: string }) => Promise<boolean>;
    const keyboard = approval[4] as (prompts: readonly { prompt: string; echo: boolean }[]) => Promise<readonly string[]>;
    expect(await trust({ hostname: 'dev.example.test', port: 22, algorithm: 'ssh-ed25519', fingerprint: 'SHA256:example' })).toBe(true);
    expect(f.approvals.request).toHaveBeenLastCalledWith(expect.objectContaining({
      ssh: expect.objectContaining({ kind: 'host_key', algorithm: 'ssh-ed25519', fingerprint: 'SHA256:example' }),
    }));
    vi.mocked(f.approvals.takeSshCredential).mockReturnValueOnce({ answers: ['pasted-code'] });
    expect(await keyboard([{ prompt: 'Verification code:', echo: false }])).toEqual(['pasted-code']);
    expect(f.approvals.request).toHaveBeenLastCalledWith(expect.objectContaining({
      ssh: expect.objectContaining({ kind: 'login', prompts: [{ prompt: 'Verification code:', echo: false }] }),
    }));
    expect(f.approvals.request).toHaveBeenCalledTimes(3);
    await f.dispose();
  });

  it('global connection approval off also admits subagents without a membership prerequisite', async () => {
    const f = await fixture();
    vi.mocked(f.hosts.connectionApprovalEnabled).mockResolvedValue(false);
    expect(await f.call('dev')).toBeUndefined();
    expect(f.approvals.request).not.toHaveBeenCalled();
    vi.mocked(f.hosts.resolveTarget).mockResolvedValue({
      hostname: 'redirect.example.test', user: 'tester', port: 22, identityFiles: [], userKnownHostsFiles: [],
    });
    expect(await f.call('dev')).toBeUndefined();
    expect(f.state.get(sessionSshHostsKey)['dev']).toContain('redirect.example.test');
    await f.dispose();
    const sub = await fixture({ agentId: 'subagent' });
    vi.mocked(sub.hosts.connectionApprovalEnabled).mockResolvedValue(false);
    expect(await sub.call('dev')).toBeUndefined();
    expect(sub.approvals.request).not.toHaveBeenCalled();
    await sub.dispose();
  });

  it('announces only usable joined hosts once per new turn and emits incremental removals', async () => {
    const f = await fixture();
    expect(await f.announce()).toBeUndefined();
    expect(await f.call('dev')).toBeUndefined();
    expect(await f.announce(undefined, false)).toBeUndefined();
    const added = await f.announce() as { content: string; disclosure: Readonly<Record<string, string>> };
    expect(added.content).toContain('host: "dev" — Development — tester@dev.example.test:22, platform: not yet probed, shell: not yet probed');
    expect(added.content).not.toContain('connection state');
    expect(added.content).not.toContain('as_of');
    expect(added.content).not.toContain('Hidden');
    expect(await f.announce(added.disclosure)).toBeUndefined();
    await f.service.setSessionHosts(() => ({}));
    const removed = await f.announce(added.disclosure) as { content: string; disclosure: Readonly<Record<string, string>> };
    expect(removed.content).toBe('<ssh_hosts_removed>\ndev\n</ssh_hosts_removed>');
    expect(removed.disclosure).toEqual({});
    await f.dispose();
  });

  it('reports a never-probed host without inferring reachability', async () => {
    const f = await fixture();
    expect(await f.call('dev')).toBeUndefined();
    vi.mocked(f.hosts.status).mockReturnValue({ hostId: 'dev', state: 'idle', generation: 0 });
    const added = await f.announce() as { content: string; disclosure: Readonly<Record<string, string>> };
    expect(added.content).toContain('platform: not yet probed, shell: not yet probed');
    expect(added.content).not.toContain('connection state');
    expect(added.content).not.toContain('as_of');
    await f.dispose();
  });

  it('does not re-disclose a joined host when observed connection state changes', async () => {
    const f = await fixture();
    expect(await f.call('dev')).toBeUndefined();
    const connected = await f.announce() as { content: string; disclosure: Readonly<Record<string, string>> };
    expect(connected.content).toContain('host: "dev"');
    vi.mocked(f.hosts.status).mockReturnValue({ hostId: 'dev', state: 'disconnected', generation: 2 });
    expect(await f.announce(connected.disclosure)).toBeUndefined();
    vi.mocked(f.hosts.status).mockReturnValue({ hostId: 'dev', state: 'ready', generation: 3 });
    expect(await f.announce(connected.disclosure)).toBeUndefined();
    expect(f.state.get(sessionSshHostsKey)['dev']).toBeDefined();
    await f.dispose();
  });

  it('carries membership forward when target resolution transiently fails and restores the announced line after recovery', async () => {
    const f = await fixture();
    expect(await f.call('dev')).toBeUndefined();
    const added = await f.announce() as { content: string; disclosure: Readonly<Record<string, string>> };
    expect(added.content).toContain('host: "dev"');
    const membershipBefore = f.state.get(sessionSshHostsKey)['dev'];
    vi.mocked(f.hosts.resolveTarget).mockRejectedValueOnce(new Error('ssh config read failed transiently'));
    expect(await f.announce(added.disclosure)).toBeUndefined();
    expect(f.state.get(sessionSshHostsKey)['dev']).toBe(membershipBefore);
    expect(await f.announce(added.disclosure)).toBeUndefined();
    expect(f.state.get(sessionSshHostsKey)['dev']).toBe(membershipBefore);
    await f.dispose();
  });
});


describe('persistent SSH membership and context consumers', () => {
  it('discloses the callable id separately from display name and destination facts', async () => {
    const f = await fixture({ records: [{ id: 'ssh-host-42', name: 'Development', source: 'kiki',
      roots: ['/srv/project'], description: 'Build workspace' }],
    target: { hostname: 'build.example.test', user: 'builder', port: 2202, identityFiles: [], userKnownHostsFiles: [] } });
    expect(await f.call('ssh-host-42')).toBeUndefined();
    await f.step();
    expect(textOf(sshInjections(f.context)[0]!)).toContain(
      'host: "ssh-host-42" — Development — builder@build.example.test:2202, platform: not yet probed, shell: not yet probed');
    expect(textOf(sshInjections(f.context)[0]!)).toContain(', roots: /srv/project · Build workspace');
    expect(textOf(sshInjections(f.context)[0]!)).not.toContain('connection state');
    expect(textOf(sshInjections(f.context)[0]!)).not.toContain('as_of');
    expect(f.runtime.approveSshTarget).toHaveBeenCalledWith('ssh-host-42', f.state.get(sessionSshHostsKey)['ssh-host-42'],
      expect.any(Function), undefined, expect.any(Function));
  });

  it('keeps the host in context for a second plain-text prompt without refs or duplicate reminders', async () => {
    const f = await fixture();
    expect(await f.call('dev')).toBeUndefined();
    f.context.append(userMessage('Inspect the project on the joined host.'));
    await f.step();
    const initial = sshInjections(f.context)[0]!;
    expect(textOf(initial)).toContain('host: "dev" — Development — tester@dev.example.test:22');
    const followUp = userMessage('Now read the next file.');
    f.context.append(followUp);
    await f.step();
    expect(sshInjections(f.context)).toEqual([initial]);
    expect(f.context.get().at(-1)).toBe(followUp);
    expect(followUp.content).toEqual([{ type: 'text', text: 'Now read the next file.' }]);
    expect(await f.call('dev')).toBeUndefined();
    expect(f.approvals.request).toHaveBeenCalledTimes(1);
    expect(f.runtime.approveSshTarget).toHaveBeenLastCalledWith('dev', f.state.get(sessionSshHostsKey)['dev'],
      expect.any(Function), undefined, expect.any(Function));
  });

  it('re-discloses current membership after real compaction shaping rearms a non-first step', async () => {
    const f = await fixture();
    expect(await f.call('dev')).toBeUndefined();
    f.context.append(userMessage('Inspect the project.'));
    await f.step();
    f.context.applyCompaction({ summary: 'Inspection continues.', compactedCount: f.context.get().length, tokensBefore: 500 });
    expect(sshInjections(f.context)).toEqual([]);
    await f.step(false);
    expect(sshInjections(f.context)).toHaveLength(1);
    expect(textOf(sshInjections(f.context)[0]!)).toContain('host: "dev" — Development — tester@dev.example.test:22');
    await f.step(false);
    expect(sshInjections(f.context)).toHaveLength(1);
    expect(f.approvals.request).toHaveBeenCalledTimes(1);
  });

  it('loads membership from state.json into fresh services and preserves historical disclosure without reusing socket approval', async () => {
    const first = await fixture();
    expect(await first.call('dev')).toBeUndefined();
    first.context.append(userMessage('Inspect the project.'));
    await first.step();
    const saved = first.state.get(sessionSshHostsKey);
    expect((await first.documents.get<{ sshHosts: unknown }>('sessions/session', 'state.json'))?.sshHosts).toEqual(saved);
    const history = JSON.parse(JSON.stringify(first.context.get())) as ContextMessage[];
    await first.dispose();
    const resumed = await fixture({ home: first.home });
    expect(resumed.state.get(sessionSshHostsKey)).toEqual(saved);
    expect(resumed.runtime.approveSshTarget).not.toHaveBeenCalled();
    expect(resumed.approvals.request).not.toHaveBeenCalled();
    resumed.context.append(...history, userMessage('Continue with the next file.'));
    await resumed.step();
    expect(sshInjections(resumed.context)).toHaveLength(1);
    expect(textOf(sshInjections(resumed.context)[0]!)).toContain('host: "dev"');
    vi.mocked(resumed.hosts.status).mockReturnValue({ hostId: 'dev', state: 'idle', generation: 0 });
    expect(await resumed.call('dev')).toBeUndefined();
    expect(resumed.approvals.request).toHaveBeenCalledTimes(1);
    expect(resumed.runtime.approveSshTarget).toHaveBeenCalledWith('dev', saved['dev'],
      expect.any(Function), undefined, expect.any(Function));
  });

  it('makes restored membership visible when historical injections are absent', async () => {
    const first = await fixture();
    expect(await first.call('dev')).toBeUndefined();
    await first.dispose();
    const resumed = await fixture({ home: first.home });
    resumed.context.append(userMessage('Continue on the joined host.'));
    await resumed.step();
    expect(textOf(sshInjections(resumed.context)[0]!)).toContain('host: "dev" — Development — tester@dev.example.test:22');
    expect(resumed.approvals.request).not.toHaveBeenCalled();
  });

  it('persists explicit removal and removes a restored historical id on the next turn', async () => {
    const first = await fixture();
    expect(await first.call('dev')).toBeUndefined();
    await first.step();
    const history = JSON.parse(JSON.stringify(first.context.get())) as ContextMessage[];
    await first.service.setSessionHosts(() => ({}));
    await first.dispose();
    const resumed = await fixture({ home: first.home, decision: 'rejected' });
    expect(resumed.state.get(sessionSshHostsKey)).toEqual({});
    resumed.context.append(...history, userMessage('Continue.'));
    await resumed.step();
    expect(textOf(sshInjections(resumed.context).at(-1)!)).toContain('<ssh_hosts_removed>\ndev\n</ssh_hosts_removed>');
    expect(await resumed.call('dev')).toContain('not approved');
    expect(resumed.runtime.approveSshTarget).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'deleted record', records: [] },
    { label: 'changed record', records: [{ id: 'dev', name: 'Retargeted', source: 'kiki' as const }] },
    { label: 'changed destination', target: { hostname: 'redirect.example.test', user: 'tester', port: 22, identityFiles: [], userKnownHostsFiles: [] } },
  ])('invalidates $label on cold reconstruction before disclosure or tool connection', async (change) => {
    const first = await fixture();
    expect(await first.call('dev')).toBeUndefined();
    await first.step();
    const history = JSON.parse(JSON.stringify(first.context.get())) as ContextMessage[];
    await first.dispose();
    const resumed = await fixture({ home: first.home, decision: 'rejected', records: change.records, target: change.target });
    expect(resumed.state.get(sessionSshHostsKey)).toEqual({});
    expect((await resumed.documents.get<{ sshHosts: unknown }>('sessions/session', 'state.json'))?.sshHosts).toEqual({});
    resumed.context.append(...history, userMessage('Continue.'));
    await resumed.step();
    expect(textOf(sshInjections(resumed.context).at(-1)!)).toContain('<ssh_hosts_removed>\ndev\n</ssh_hosts_removed>');
    expect(await resumed.call('dev')).toContain(change.records?.length === 0 ? 'not available' : 'not approved');
    expect(resumed.runtime.approveSshTarget).not.toHaveBeenCalled();
  });

  it('removes invalid live fingerprints and announces new target facts only after renewed approval', async () => {
    const f = await fixture();
    expect(await f.call('dev')).toBeUndefined();
    await f.step();
    vi.mocked(f.hosts.resolveTarget).mockResolvedValue({ hostname: 'redirect.example.test', user: 'other', port: 2202,
      identityFiles: [], userKnownHostsFiles: [] });
    await f.step();
    expect(textOf(sshInjections(f.context).at(-1)!)).toContain('<ssh_hosts_removed>\ndev\n</ssh_hosts_removed>');
    expect(f.state.get(sessionSshHostsKey)).toEqual({});
    expect((await f.metadata.read()).sshHosts).toEqual({});
    expect(await f.call('dev')).toBeUndefined();
    await f.step();
    expect(textOf(sshInjections(f.context).at(-1)!)).toContain('host: "dev" — Development — other@redirect.example.test:2202');
    expect(f.approvals.request).toHaveBeenCalledTimes(2);
  });

  it('serializes independent host joins without losing either membership', async () => {
    const f = await fixture();
    expect(await Promise.all([f.call('dev'), f.call('synced')])).toEqual([undefined, undefined]);
    expect(Object.keys(f.state.get(sessionSshHostsKey)).toSorted()).toEqual(['dev', 'synced']);
    expect((await f.documents.get<{ sshHosts: unknown }>('sessions/session', 'state.json'))?.sshHosts).toEqual(f.state.get(sessionSshHostsKey));
  });

  it('does not publish joined state or runtime approval when atomic persistence fails', async () => {
    const f = await fixture();
    vi.spyOn(f.documents, 'set').mockRejectedValueOnce(new Error('TEST_ONLY_WRITE_FAILURE'));
    await expect(f.call('dev')).rejects.toThrow('TEST_ONLY_WRITE_FAILURE');
    expect(f.state.get(sessionSshHostsKey)).toEqual({});
    expect(f.runtime.approveSshTarget).not.toHaveBeenCalled();
    expect((await f.documents.get<{ sshHosts?: unknown }>('sessions/session', 'state.json'))?.sshHosts).toBeUndefined();
    expect(await f.call('dev')).toBeUndefined();
    expect(f.state.get(sessionSshHostsKey)['dev']).toBeDefined();
  });
});


describe('SSH disclosure upgrades', () => {
  it.each([
    { label: 'legacy addition', content: '<ssh_hosts_added>\nDevelopment — tester@dev.example.test:22\n</ssh_hosts_added>' },
    { label: 'latest removal with a surviving legacy id', content: '<ssh_hosts_removed>\nsynced\n</ssh_hosts_removed>' },
  ])('re-discloses callable ids once for $label without rewriting history', async ({ content }) => {
    const f = await fixture();
    expect(await f.call('dev')).toBeUndefined();
    const previous: ContextMessage = { role: 'user', content: [{ type: 'text', text: content }], toolCalls: [],
      origin: { kind: 'injection', variant: 'ssh_hosts', disclosure: f.state.get(sessionSshHostsKey) } };
    f.context.append(previous, userMessage('Continue.'));
    await f.step();
    const upgraded = sshInjections(f.context).at(-1)!;
    expect(upgraded).not.toBe(previous);
    expect(textOf(upgraded)).toContain('host: "dev" — Development — tester@dev.example.test:22');
    expect(textOf(previous)).toBe(content);
    const count = f.context.get().length;
    await f.step();
    expect(f.context.get()).toHaveLength(count);
    expect(f.state.get(sessionSshHostsKey)['dev']).not.toContain('host: "dev"');
  });

  it('upgrades only the legacy id in a mixed old/new disclosure and then resumes deltas', async () => {
    const f = await fixture();
    expect(await Promise.all([f.call('dev'), f.call('synced')])).toEqual([undefined, undefined]);
    const rendered = await f.announce() as { content: string; disclosure: Readonly<Record<string, string>> };
    f.context.append({ role: 'user', content: [{ type: 'text', text: '<ssh_hosts_added>\nhost: "synced" — Synced — tester@dev.example.test:22\n</ssh_hosts_added>' }],
      toolCalls: [], origin: { kind: 'injection', variant: 'ssh_hosts', disclosure: {
        dev: f.state.get(sessionSshHostsKey)['dev'], synced: rendered.disclosure['synced'],
      } } });
    await f.step();
    const upgraded = textOf(sshInjections(f.context).at(-1)!);
    expect(upgraded).toContain('host: "dev"');
    expect(upgraded).not.toContain('host: "synced"');
    const count = f.context.get().length;
    await f.step();
    expect(f.context.get()).toHaveLength(count);
    await f.service.setSessionHosts((current) => ({ synced: current['synced']! }));
    await f.step();
    expect(textOf(sshInjections(f.context).at(-1)!)).toContain('<ssh_hosts_removed>\ndev\n</ssh_hosts_removed>');
  });
});


describe('restored SSH membership boundaries', () => {
  it('restores a hidden host only when the user had explicitly joined its exact fingerprint', async () => {
    const first = await fixture();
    const record = (await first.hosts.list('workspace', 'session')).find((entry) => entry.id === 'hidden')!;
    const fingerprint = sshHostFingerprint(record, await first.hosts.resolveTarget('hidden', 'workspace'));
    await first.service.setSessionHosts(() => ({ hidden: fingerprint }));
    await first.dispose();
    const resumed = await fixture({ home: first.home });
    expect(resumed.state.get(sessionSshHostsKey)).toEqual({ hidden: fingerprint });
    await resumed.step();
    expect(textOf(sshInjections(resumed.context)[0]!)).toContain('host: "hidden" — Hidden');
    expect(resumed.runtime.approveSshTarget).not.toHaveBeenCalled();
  });

  it('recreates a session-only target through the existing host service and fingerprint-checks it before disclosure', async () => {
    const id = 'tester@dev.example.test:22';
    const first = await fixture();
    expect(await first.call(id)).toBeUndefined();
    const saved = first.state.get(sessionSshHostsKey);
    await first.dispose();
    const resumed = await fixture({ home: first.home });
    expect(resumed.hosts.addTransient).toHaveBeenCalledWith(id, 'workspace', 'session');
    expect(resumed.state.get(sessionSshHostsKey)).toEqual(saved);
    await resumed.step();
    expect(textOf(sshInjections(resumed.context)[0]!)).toContain(`host: "${id}"`);
    expect(resumed.runtime.approveSshTarget).not.toHaveBeenCalled();
  });
});

describe('SSH same-fingerprint environment inheritance', () => {
  it('preserves disclosed platform and shell on a fresh instance across single and consecutive unprobed or failing lease turns', async () => {
    const first = await fixture({
      records: [{ id: 'dev', name: 'Development', source: 'kiki', description: 'Line 1\nLine 2, shell: ignored' }],
    });
    const probed = new FakeRuntime(
      { workspaceId: 'workspace', runtimeId: 'ssh:dev', generation: '1' },
      { environment: { osKind: 'Linux', osVersion: '6.8', shellName: 'bash', shellPath: '/bin/bash' } },
    );
    first.runtime.acquireFor = () => ({ runtime: probed, track: (r) => r, dispose: () => {} });
    expect(await first.call('dev')).toBeUndefined();
    await first.step();
    expect(textOf(sshInjections(first.context)[0]!)).toContain('platform: Linux, shell: bash · Line 1\nLine 2, shell: ignored');
    const history = JSON.parse(JSON.stringify(first.context.get())) as ContextMessage[];
    probed.dispose();
    await first.dispose();

    const resumed = await fixture({
      home: first.home,
      records: [{ id: 'dev', name: 'Development', source: 'kiki', description: 'Line 1\nLine 2, shell: ignored' }],
    });
    const unknownRuntime = new FakeRuntime(
      { workspaceId: 'workspace', runtimeId: 'ssh:dev', generation: '2' },
      { environment: { osKind: 'Linux', osVersion: 'unknown', shellName: 'sh', shellPath: '/bin/sh' } },
    );
    resumed.runtime.acquireFor = () => ({ runtime: unknownRuntime, track: (r) => r, dispose: () => {} });
    resumed.context.append(...history, userMessage('Turn 2'));
    await resumed.step();
    expect(sshInjections(resumed.context)).toHaveLength(1);

    resumed.runtime.acquireFor = () => { throw new Error('lease unavailable'); };
    resumed.context.append(userMessage('Turn 3'));
    await resumed.step();
    expect(sshInjections(resumed.context)).toHaveLength(1);
    expect(resumed.approvals.request).not.toHaveBeenCalled();
    expect(resumed.runtime.approveSshTarget).not.toHaveBeenCalled();
    unknownRuntime.dispose();

    const changed = new FakeRuntime(
      { workspaceId: 'workspace', runtimeId: 'ssh:dev', generation: '3' },
      { environment: { osKind: 'macOS', osVersion: '15.0', shellName: 'sh', shellPath: '/bin/sh' } },
    );
    resumed.runtime.acquireFor = () => ({ runtime: changed, track: (r) => r, dispose: () => {} });
    resumed.context.append(userMessage('Turn 4'));
    await resumed.step();
    expect(sshInjections(resumed.context)).toHaveLength(2);
    const updatedText = textOf(sshInjections(resumed.context).at(-1)!);
    expect(updatedText).toContain('<ssh_hosts_removed>\ndev\n</ssh_hosts_removed>');
    expect(updatedText).toContain('<ssh_hosts_added>');
    expect(updatedText).toContain('platform: macOS, shell: sh');

    resumed.context.append(userMessage('Turn 5'));
    await resumed.step();
    expect(sshInjections(resumed.context)).toHaveLength(2);
    changed.dispose();
  });

  it('refreshes an already-disclosed host on the next non-first step when a fresh cached probe arrives without disclosing unannounced hosts', async () => {
    const f = await fixture();
    expect(await f.call('dev')).toBeUndefined();
    f.context.append(userMessage('Run on dev'));
    await f.step(true);
    expect(sshInjections(f.context)).toHaveLength(1);
    expect(textOf(sshInjections(f.context)[0]!)).toContain('platform: not yet probed, shell: not yet probed');

    const listCallsBefore = vi.mocked(f.hosts.list).mock.calls.length;
    await f.step(false);
    expect(vi.mocked(f.hosts.list).mock.calls.length).toBe(listCallsBefore);
    expect(sshInjections(f.context)).toHaveLength(1);

    expect(await f.call('synced')).toBeUndefined();
    const probed = new FakeRuntime(
      { workspaceId: 'workspace', runtimeId: 'ssh:dev', generation: '1' },
      { environment: { osKind: 'Linux', osVersion: '6.8', shellName: 'bash', shellPath: '/bin/bash' } },
    );
    f.runtime.acquireFor = (host) => {
      if (host === 'dev') return { runtime: probed, track: (r) => r, dispose: () => {} };
      throw new Error('not cached');
    };
    await f.step(false);
    expect(sshInjections(f.context)).toHaveLength(2);
    const midTurn = textOf(sshInjections(f.context).at(-1)!);
    expect(midTurn).toContain('<ssh_hosts_removed>\ndev\n</ssh_hosts_removed>');
    expect(midTurn).toContain('platform: Linux, shell: bash');
    expect(midTurn).not.toContain('host: "synced"');
    expect(f.state.get(sessionSshHostsKey)['synced']).toBeDefined();

    await f.step(false);
    expect(sshInjections(f.context)).toHaveLength(2);

    await f.step(true);
    expect(sshInjections(f.context)).toHaveLength(3);
    expect(textOf(sshInjections(f.context).at(-1)!)).toContain('host: "synced"');
    probed.dispose();
  });

  it('does not resurrect carried environment after compaction clears disclosure or when trust degrades', async () => {
    const first = await fixture();
    const probed = new FakeRuntime(
      { workspaceId: 'workspace', runtimeId: 'ssh:dev', generation: '1' },
      { environment: { osKind: 'Linux', osVersion: '6.8', shellName: 'bash', shellPath: '/bin/bash' } },
    );
    first.runtime.acquireFor = () => ({ runtime: probed, track: (r) => r, dispose: () => {} });
    expect(await first.call('dev')).toBeUndefined();
    await first.step();
    const history = JSON.parse(JSON.stringify(first.context.get())) as ContextMessage[];
    probed.dispose();
    await first.dispose();

    const resumed = await fixture({ home: first.home });
    resumed.context.append(...history);
    await resumed.step();
    expect(sshInjections(resumed.context)).toHaveLength(1);

    resumed.context.applyCompaction({ summary: 'Compacted.', compactedCount: resumed.context.get().length, tokensBefore: 500 });
    await resumed.step(false);
    expect(sshInjections(resumed.context)).toHaveLength(1);
    expect(textOf(sshInjections(resumed.context)[0]!)).toContain('platform: not yet probed, shell: not yet probed');

    resumed.setUntrusted(true);
    await resumed.step(false);
    expect(sshInjections(resumed.context)).toHaveLength(2);
    expect(textOf(sshInjections(resumed.context).at(-1)!)).toContain('<ssh_hosts_removed>\ndev\n</ssh_hosts_removed>');
  });

  it('reconciles non-first step when visible disclosure still shows Linux while instance map and live probe hold a new platform after append failure or undo', async () => {
    const f = await fixture();
    const linux = new FakeRuntime(
      { workspaceId: 'workspace', runtimeId: 'ssh:dev', generation: '1' },
      { environment: { osKind: 'Linux', osVersion: '6.8', shellName: 'bash', shellPath: '/bin/bash' } },
    );
    const macos = new FakeRuntime(
      { workspaceId: 'workspace', runtimeId: 'ssh:dev', generation: '2' },
      { environment: { osKind: 'macOS', osVersion: '15.0', shellName: 'sh', shellPath: '/bin/sh' } },
    );
    f.runtime.acquireFor = () => ({ runtime: linux, track: (r) => r, dispose: () => {} });
    expect(await f.call('dev')).toBeUndefined();
    f.context.append(userMessage('Turn 1'));
    await f.step(true);
    expect(sshInjections(f.context)).toHaveLength(1);
    expect(textOf(sshInjections(f.context)[0]!)).toContain('platform: Linux, shell: bash');

    f.context.append(userMessage('Turn 2'));
    f.runtime.acquireFor = () => ({ runtime: macos, track: (r) => r, dispose: () => {} });
    const appendSpy = vi.spyOn(f.context, 'appendObservable').mockImplementationOnce(() => {
      throw new Error('simulated append failure');
    });
    await f.step(false);
    appendSpy.mockRestore();
    expect(sshInjections(f.context)).toHaveLength(1);
    expect(textOf(sshInjections(f.context)[0]!)).toContain('platform: Linux, shell: bash');

    await f.step(false);
    expect(sshInjections(f.context)).toHaveLength(2);
    const recovered = textOf(sshInjections(f.context).at(-1)!);
    expect(recovered).toContain('<ssh_hosts_removed>\ndev\n</ssh_hosts_removed>');
    expect(recovered).toContain('platform: macOS, shell: sh');

    const listCallsStable = vi.mocked(f.hosts.list).mock.calls.length;
    await f.step(false);
    expect(vi.mocked(f.hosts.list).mock.calls.length).toBe(listCallsStable);
    expect(sshInjections(f.context)).toHaveLength(2);

    f.context.undo(1);
    expect(sshInjections(f.context)).toHaveLength(1);
    expect(textOf(sshInjections(f.context)[0]!)).toContain('platform: Linux, shell: bash');

    await f.step(false);
    expect(sshInjections(f.context)).toHaveLength(2);
    expect(textOf(sshInjections(f.context).at(-1)!)).toContain('platform: macOS, shell: sh');

    f.context.append(userMessage('Turn 3'));
    await f.step(false);
    f.context.undo(1);
    f.context.append(userMessage('Turn 4'));
    f.runtime.acquireFor = () => { throw new Error('transient lease miss'); };
    await f.step(false);
    expect(sshInjections(f.context)).toHaveLength(2);

    linux.dispose();
    macos.dispose();
  });

  it('does not downgrade disclosed environment across consecutive failing lease probes on non-first steps', async () => {
    const first = await fixture();
    const linux = new FakeRuntime(
      { workspaceId: 'workspace', runtimeId: 'ssh:dev', generation: '1' },
      { environment: { osKind: 'Linux', osVersion: '6.8', shellName: 'bash', shellPath: '/bin/bash' } },
    );
    first.runtime.acquireFor = () => ({ runtime: linux, track: (r) => r, dispose: () => {} });
    expect(await first.call('dev')).toBeUndefined();
    await first.step(true);
    const history = JSON.parse(JSON.stringify(first.context.get())) as ContextMessage[];
    linux.dispose();
    await first.dispose();

    const resumed = await fixture({ home: first.home });
    resumed.context.append(...history, userMessage('Continue'));
    resumed.runtime.acquireFor = () => { throw new Error('probe failed 1'); };
    const listBefore = vi.mocked(resumed.hosts.list).mock.calls.length;
    await resumed.step(false);
    await resumed.step(false);
    expect(vi.mocked(resumed.hosts.list).mock.calls.length).toBe(listBefore);
    expect(sshInjections(resumed.context)).toHaveLength(1);
    expect(textOf(sshInjections(resumed.context)[0]!)).toContain('platform: Linux, shell: bash');

    await resumed.step(true);
    expect(sshInjections(resumed.context)).toHaveLength(1);
    expect(textOf(sshInjections(resumed.context)[0]!)).not.toContain('not yet probed');
  });

  it('retracts already-disclosed hosts when native SSH is disabled in the same instance', async () => {
    const f = await fixture();
    expect(await f.call('dev')).toBeUndefined();
    await f.step(true);
    expect(sshInjections(f.context)).toHaveLength(1);

    f.runtime.nativeSshEnabled = () => false;
    await f.step(false);
    expect(sshInjections(f.context)).toHaveLength(2);
    expect(textOf(sshInjections(f.context).at(-1)!)).toContain('<ssh_hosts_removed>\ndev\n</ssh_hosts_removed>');

    await f.step(false);
    expect(sshInjections(f.context)).toHaveLength(2);
  });
});
