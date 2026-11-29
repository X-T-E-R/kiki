import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, relative, sep } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DisposableStore } from '#/_base/di/lifecycle';
import { createServices } from '#/_base/di/test';
import type { ShellPathBridge } from '@kiki/kaos/exec-env';
import { IAgentRuntimeService } from '#/agent/runtimeBinding/agentRuntime';
import { IAgentPermissionModeService } from '#/agent/permissionMode/permissionMode';
import { ExternalLinkAccessAskPermissionPolicyService } from '#/agent/permissionPolicy/policies/external-link-access-ask';
import { DefaultToolApprovePermissionPolicyService } from '#/agent/permissionPolicy/policies/default-tool-approve';
import type { ResolvedToolExecutionHookContext } from '#/agent/toolExecutor/toolHooks';
import { IAgentToolPolicyService } from '#/agent/toolPolicy/toolPolicy';
import { IAgentToolRegistryService } from '#/agent/toolRegistry/toolRegistry';
import { IReadTool } from '#/agent/tools/os/read/read';
import { ReadTool } from '#/agent/tools/os/read/readTool';
import { IGlobTool } from '#/agent/tools/os/glob/glob';
import { GlobTool } from '#/agent/tools/os/glob/globTool';
import { IWriteTool } from '#/agent/tools/os/write/write';
import { WriteTool } from '#/agent/tools/os/write/writeTool';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import { kikiDefinitionReadRoots } from '#/app/bootstrap/definitionReadRoots';
import { InMemorySkillCatalog } from '#/app/skillCatalog/registry';
import { ITelemetryService, noopTelemetryService } from '#/app/telemetry/telemetry';
import { HostFileSystem } from '#/os/backends/node-local/hostFsService';
import { HostProcessService } from '#/os/backends/node-local/hostProcessService';
import { toHostFsError } from '#/os/interface/hostFsErrors';
import { FakeRuntime } from '#/runtime/fakeRuntime';
import { ISessionSkillCatalog } from '#/session/sessionSkillCatalog/skillCatalog';
import { ISessionContext } from '#/session/sessionContext/sessionContext';
import { ISessionWorkspaceContext } from '#/session/workspaceContext/workspaceContext';
import { ToolAccesses, type ToolExecution } from '#/tool/toolContract';
import { registerToolResultTruncationServices } from '../agent/toolResultTruncation/stubs';
import { stubBootstrap } from '../app/bootstrap/stubs';
import { stubWorkspaceContext } from '../session/workspaceContext/stub-workspace-context';
import {
  isSensitiveFile,
  resolveExternalWorkspaceRoots,
  resolveRealPathAccess,
  withDefinitionReadRoots,
  resolvePathAccess,
  resolvePathAccessPath,
  resolveRealPathAccessPath,
} from '#/tool/path-access';

function outputText(output: string | readonly unknown[]): string {
  return typeof output === 'string' ? output : JSON.stringify(output) ?? '';
}

describe('isSensitiveFile', () => {
  it('flags base .env files in any directory', () => {
    for (const path of ['.env', '/app/.env', 'project/.env']) {
      expect(isSensitiveFile(path), path).toBe(true);
    }
  });

  it('flags .env.<environment> variants', () => {
    for (const path of ['.env.local', '.env.production', '/app/.env.staging']) {
      expect(isSensitiveFile(path), path).toBe(true);
    }
  });

  it('flags cloud credential file locations', () => {
    for (const path of [
      '/home/user/.aws/credentials',
      '/home/user/.gcp/credentials',
      '.aws/credentials',
      '.gcp/credentials',
      'credentials',
    ]) {
      expect(isSensitiveFile(path), path).toBe(true);
    }
  });

  it('matches sensitive patterns case-insensitively on posix paths', () => {
    for (const path of [
      '.ENV',
      '/app/.Env.Local',
      '/home/user/.AWS/Credentials',
      '/home/user/.GCP/CREDENTIALS',
      '/home/user/.ssh/ID_RSA',
      '/home/user/.ssh/ID_ED25519.OLD',
    ]) {
      expect(isSensitiveFile(path), path).toBe(true);
    }
  });

  it('flags common developer credential files and paths', () => {
    for (const path of [
      '/home/user/.git-credentials',
      '.git-credentials',
      '/home/user/.netrc',
      '.netrc',
      '/home/user/.npmrc',
      '.npmrc',
      '/home/user/.pypirc',
      '.pypirc',
      '/home/user/.docker/config.json',
      'C:\\Users\\alice\\.docker\\config.json',
      '.docker/config.json',
      '/home/user/.kube/config',
      'C:\\Users\\alice\\.kube\\config',
      '.kube/config',
      '/home/user/.config/gh/hosts.yml',
      'C:\\Users\\alice\\.config\\gh\\hosts.yml',
      'gh/hosts.yml',
      '/home/user/.NPMRC',
      '/home/user/.docker/CONFIG.JSON::$DATA',
    ]) {
      expect(isSensitiveFile(path), path).toBe(true);
    }
  });

  it('does not flag normal source / config files or env exemplars', () => {
    for (const path of [
      'app.py',
      'config.yml',
      'config.json',
      'hosts.yml',
      '/repo/config',
      'README.md',
      'package.json',
      'server.key.example',
      'id_rsa.pub',
      'credentials.json',
      '.envrc',
      'environment.py',
      '.env_example',
      '.env.example',
      '.ENV.EXAMPLE',
      '.env.sample',
      '.ENV.SAMPLE',
      '.env.template',
      '.ENV.TEMPLATE',
      '/app/.env.example',
      '/app/.ENV.EXAMPLE',
    ]) {
      expect(isSensitiveFile(path), path).toBe(false);
    }
  });
});

describe('withDefinitionReadRoots', () => {
  const workspace = { workspaceDir: '/repo', additionalDirs: ['/extra'] };

  it('projects current definitions and inherited agents without admitting base docs or the whole home', () => {
    const roots = kikiDefinitionReadRoots({ homeDir: '/spaces/current', userAgentProfileHomeDir: '/profiles', baseHomeDir: '/spaces/base' });
    expect(roots).toContain('/spaces/current/docs');
    expect(roots).toContain('/profiles/agents');
    expect(roots).toContain('/spaces/base/agents');
    expect(roots).not.toContain('/spaces/base/docs');
    expect(roots).not.toContain('/spaces/current');
    expect(withDefinitionReadRoots(workspace, [], '/remote/user').definitionReadRoots).not.toContain('/remote/user/.kiki/docs');
  });

  it('keeps project write roots separate from registered user definitions and docs', () => {
    const configured = withDefinitionReadRoots(workspace, ['/other/skills'], '/home/user', ['/spaces/current/agents', '/spaces/current/skills', '/spaces/current/commands', '/spaces/current/docs', '/spaces/base/agents']);
    expect(configured.additionalDirs).toEqual(['/extra']);
    expect(configured.definitionReadRoots).toEqual(expect.arrayContaining([
      '/other/skills', '/home/user/.agents/skills', '/home/user/.agents/agents',
      '/spaces/current/agents', '/spaces/current/skills', '/spaces/current/commands',
      '/spaces/current/docs', '/spaces/base/agents',
    ]));
    expect(configured.definitionReadRoots).not.toContain('/home/user/.kiki');
    expect(configured.definitionReadRoots).not.toContain('/home/user/.kiki/docs');
    expect(configured.definitionReadRoots).not.toContain('/spaces/base/docs');
    expect(configured.definitionReadRoots).not.toContain('/spaces/current');
    expect(configured.definitionReadRoots).not.toContain('/spaces/base');
  });
});

describe('resolvePathAccess shell path bridge', () => {
  const WIN_ENV = {
    pathClass: 'win32' as const,
    homeDir: 'C:\\Users\\test',
    osKind: 'Windows',
    shellName: 'bash' as const,
    shellPath: 'C:\\kimi-test-nonexistent\\Git\\bin\\bash.exe',
  };

  it('routes win32 file-tool paths through the shell path bridge', () => {
    const result = resolvePathAccessPath('/c/workspace/file.txt', {
      env: WIN_ENV,
      workspace: { workspaceDir: 'C:\\workspace', additionalDirs: [] },
      operation: 'read',
    });
    expect(result).toBe('C:/workspace/file.txt');
  });

  it('resolves a relative path outside the workspace to the same target as its absolute form', () => {
    const workspace = { workspaceDir: 'C:/workspace', additionalDirs: [] };
    const relative = resolvePathAccess('..\\outside.txt', 'C:/workspace', workspace, { operation: 'write', pathClass: 'win32' });
    expect(relative).toEqual({ path: 'C:/outside.txt', outsideWorkspace: true });
    expect(resolvePathAccess('C:\\outside.txt', 'C:/workspace', workspace, { operation: 'write', pathClass: 'win32' })).toEqual(relative);
  });

  it('passes root-relative POSIX paths through when cygpath is unavailable', () => {
    const result = resolvePathAccessPath('/tmp/scratch.txt', {
      env: WIN_ENV,
      workspace: { workspaceDir: 'C:\\workspace', additionalDirs: [] },
      operation: 'read',
    });
    expect(result).toBe('/tmp/scratch.txt');
  });

  it('does not reinterpret a POSIX root under non-bash shells as a Windows drive', () => {
    const result = resolvePathAccessPath('/a/project/file.txt', {
      env: { ...WIN_ENV, shellName: 'sh' as const },
      workspace: { workspaceDir: 'C:\\workspace', additionalDirs: [] },
      operation: 'read',
    });
    expect(result).toBe('/a/project/file.txt');
    expect(resolvePathAccessPath('/cygdrive/c/workspace/file.txt', {
      env: { ...WIN_ENV, shellName: 'sh' as const },
      workspace: { workspaceDir: 'C:\\workspace', additionalDirs: [] },
      operation: 'read',
    })).toBe('C:/workspace/file.txt');
  });

  it('normalizes through an explicitly injected shell path bridge', () => {
    const bridge: ShellPathBridge = {
      toShellPath: (p) => p,
      fromShellPath: (p) => (p.startsWith('/tmp/') ? `C:/Temp/${p.slice('/tmp/'.length)}` : p),
    };
    const result = resolvePathAccess(
      '/tmp/notes.txt',
      'C:\\workspace',
      { workspaceDir: 'C:\\workspace', additionalDirs: [] },
      {
        operation: 'read',
        pathClass: 'win32',
        shellPathBridge: bridge,
      },
    );
    expect(result).toEqual({ path: 'C:/Temp/notes.txt', outsideWorkspace: true });
  });
});

describe('resolveRealPathAccessPath', () => {
  let root: string;
  let workspaceDir: string;
  let outsideDir: string;
  let additionalDir: string;
  const fs = new HostFileSystem();
  let disposables: DisposableStore;
  const env = {
    pathClass: process.platform === 'win32' ? 'win32' as const : 'posix' as const,
    homeDir: tmpdir(),
    osKind: process.platform === 'win32' ? 'Windows' : 'Linux',
    shellName: 'bash' as const,
    shellPath: '/bin/bash',
  };

  beforeEach(async () => {
    disposables = new DisposableStore();
    root = await mkdtemp(join(tmpdir(), 'kiki-path-admission-'));
    workspaceDir = join(root, 'repo');
    outsideDir = join(root, 'outside');
    additionalDir = join(root, 'extra');
    await Promise.all([workspaceDir, outsideDir, additionalDir].map((dir) => mkdir(dir)));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await disposables.dispose();
    await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  });

  function options(
    operation: 'read' | 'write' | 'search' = 'read',
    sessionAttachmentsReadRoot?: string,
  ) {
    return {
      env,
      workspace: { workspaceDir, additionalDirs: [additionalDir], sessionAttachmentsReadRoot },
      operation,
    };
  }

  function fileTools(additionalDirs: readonly string[], sessionDir = join(root, 'current-session')) {
    const backend = disposables.add(new FakeRuntime(
      { workspaceId: 'workspace', runtimeId: 'local', generation: 'test' },
      { capabilities: ['fs', 'process'], pathClass: env.pathClass, environment: { ...env, homeDir: root } },
    ));
    Object.assign(backend, { fs, process: new HostProcessService() });
    const acquire = () => ({ runtime: backend, track: <T>(resource: T) => resource, dispose() {} });
    return createServices(disposables, {
      strict: true,
      base: [registerToolResultTruncationServices],
      additionalServices: (reg) => {
        reg.definePartialInstance(IAgentRuntimeService, {
          inspect: () => backend,
          workspaceRoots: () => ({ workDir: workspaceDir, additionalDirs }),
          acquire,
          prepareFor: async () => backend,
          acquireFor: acquire,
        });
        reg.defineInstance(ISessionWorkspaceContext, stubWorkspaceContext(workspaceDir));
        reg.definePartialInstance(ISessionContext, { sessionDir });
        reg.definePartialInstance(ISessionSkillCatalog, {
          catalog: new InMemorySkillCatalog(),
        });
        reg.defineInstance(IBootstrapService, stubBootstrap(root));
        reg.defineInstance(ITelemetryService, noopTelemetryService);
        reg.definePartialInstance(IAgentToolRegistryService, { resolve: () => undefined });
        reg.definePartialInstance(IAgentToolPolicyService, { isToolActive: () => true });
        reg.definePartialInstance(IAgentPermissionModeService, { mode: 'manual' });
        reg.define(IReadTool, ReadTool);
        reg.define(IGlobTool, GlobTool);
        reg.define(IWriteTool, WriteTool);
      },
    });
  }

  async function execute(execution: ToolExecution | Promise<ToolExecution>) {
    const resolved = await execution;
    if (resolved.isError === true) throw new Error(JSON.stringify(resolved.output));
    return resolved.execute({ turnId: 1, toolCallId: 'file-admission', signal: new AbortController().signal });
  }

  it('reads current-home docs through Read without granting writes or default-main docs access', async () => {
    const services = fileTools([]);
    const docs = join(root, 'docs');
    await mkdir(docs);
    const current = join(docs, 'guide.md');
    await writeFile(current, 'current Space docs');
    const read = await services.get(IReadTool).resolveExecution({ path: '../docs/guide.md' });
    if (read.isError === true) throw new Error(outputText(read.output));
    expect(read.accesses).toMatchObject([{ implicitExternal: false }]);
    expect(await execute(read)).toMatchObject({ output: expect.stringContaining('current Space docs') });
    const write = await services.get(IWriteTool).resolveExecution({ path: current, content: 'changed' });
    if (write.isError === true) throw new Error(outputText(write.output));
    expect(write.accesses).toMatchObject([{ kind: 'file', operation: 'write', path: current.replaceAll('\\', '/') }]);
    await expect(resolveRealPathAccess(current, { ...options('write'), workspace: withDefinitionReadRoots(options().workspace, [], root, kikiDefinitionReadRoots(services.get(IBootstrapService))) }, fs)).resolves.toMatchObject({ outsideWorkspace: true });
    expect(await readFile(current, 'utf8')).toBe('current Space docs');
    const defaultDocs = join(root, '.kiki', 'docs');
    await mkdir(defaultDocs, { recursive: true });
    const old = join(defaultDocs, 'guide.md');
    await writeFile(old, 'unselected main');
    const relativeDefault = await services.get(IReadTool).resolveExecution({ path: '../.kiki/docs/guide.md' });
    const absoluteDefault = await services.get(IReadTool).resolveExecution({ path: old });
    if (relativeDefault.isError === true || absoluteDefault.isError === true) throw new Error('expected runnable reads');
    expect(relativeDefault.accesses).toEqual(absoluteDefault.accesses);
    const relativeWrite = await services.get(IWriteTool).resolveExecution({ path: '../docs/guide.md', content: 'changed' });
    if (relativeWrite.isError === true) throw new Error(outputText(relativeWrite.output));
    expect(relativeWrite.accesses).toEqual(write.accesses);
    expect(await readFile(current, 'utf8')).toBe('current Space docs');
  });

  it('reads only the current local session attachments root and preserves its read-only boundary', async () => {
    const sessionDir = join(root, 'sessions', 'current');
    const attachmentsDir = join(sessionDir, 'attachments');
    const otherAttachmentsDir = join(root, 'sessions', 'other', 'attachments');
    await Promise.all([mkdir(attachmentsDir, { recursive: true }), mkdir(otherAttachmentsDir, { recursive: true })]);
    const attachment = join(attachmentsDir, 'image.md');
    const sensitiveAttachment = join(attachmentsDir, '.env');
    const visibleExample = join(attachmentsDir, '.env.example');
    const externalFile = join(outsideDir, 'leak.txt');
    const otherAttachment = join(otherAttachmentsDir, 'other.md');
    await Promise.all([
      writeFile(attachment, 'current session attachment'),
      writeFile(sensitiveAttachment, 'SECRET=value'),
      writeFile(visibleExample, 'example only'),
      writeFile(externalFile, 'must stay outside'),
      writeFile(otherAttachment, 'other session attachment'),
    ]);
    await symlink(outsideDir, join(attachmentsDir, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
    await symlink(otherAttachmentsDir, join(attachmentsDir, 'other-session'), process.platform === 'win32' ? 'junction' : 'dir');
    await symlink(otherAttachmentsDir, join(workspaceDir, 'other-session-attachments'), process.platform === 'win32' ? 'junction' : 'dir');

    const services = fileTools([], sessionDir);
    const read = services.get(IReadTool);
    const execution = await read.resolveExecution({ path: attachment });
    if (execution.isError === true) throw new Error(outputText(execution.output));
    expect(execution.accesses).toEqual(ToolAccesses.readFile(attachment.replaceAll('\\', '/')));
    const access = await resolveRealPathAccess(attachment, options('read', attachmentsDir), fs);
    expect(access).toMatchObject({ outsideWorkspace: true, implicitExternal: false });
    const toolCall = {
      type: 'function' as const,
      id: 'read-current-session-attachment',
      name: 'Read',
      arguments: JSON.stringify({ path: attachment }),
    };
    const permissionContext: ResolvedToolExecutionHookContext = {
      turnId: 1,
      signal: new AbortController().signal,
      toolCall,
      toolCalls: [toolCall],
      args: { path: attachment },
      execution,
    };
    expect(services.createInstance(ExternalLinkAccessAskPermissionPolicyService).evaluate(permissionContext)).toBeUndefined();
    expect(new DefaultToolApprovePermissionPolicyService().evaluate(permissionContext)).toEqual({ kind: 'approve' });
    expect(await execute(execution)).toMatchObject({ output: expect.stringContaining('current session attachment') });

    const listing = await execute(read.resolveExecution({ path: attachmentsDir }));
    expect(outputText(listing.output)).toContain('.env.example');
    expect(outputText(listing.output)).not.toContain('.env\n');
    expect(isSensitiveFile(sensitiveAttachment)).toBe(true);

    await expect(read.resolveExecution({ path: join(attachmentsDir, 'escape', 'leak.txt') }))
      .rejects.toMatchObject({ code: 'PATH_INVALID', message: expect.stringContaining('outside the current session attachments directory') });
    await expect(read.resolveExecution({ path: join(attachmentsDir, 'other-session', 'other.md') }))
      .rejects.toMatchObject({ code: 'PATH_INVALID', message: expect.stringContaining('outside the current session attachments directory') });

    const internalDir = join(attachmentsDir, 'internal');
    await mkdir(internalDir);
    await writeFile(join(internalDir, 'linked.md'), 'link target');
    const mutableLink = join(attachmentsDir, 'mutable');
    await symlink(internalDir, mutableLink, process.platform === 'win32' ? 'junction' : 'dir');
    const admittedLinkRead = await read.resolveExecution({ path: join(mutableLink, 'linked.md') });
    if (admittedLinkRead.isError === true) throw new Error(outputText(admittedLinkRead.output));
    await rm(mutableLink, { recursive: true, force: true });
    await symlink(outsideDir, mutableLink, process.platform === 'win32' ? 'junction' : 'dir');
    await expect(execute(admittedLinkRead)).resolves.toMatchObject({
      isError: true,
      output: expect.stringContaining('outside the current session attachments directory'),
    });

    const otherSessionAlias = await resolveRealPathAccess(join(workspaceDir, 'other-session-attachments', 'other.md'),
      options('read', attachmentsDir), fs);
    expect(otherSessionAlias.implicitExternal).toBe(true);
    const writeWithRoot = await resolveRealPathAccess(attachment, options('write', attachmentsDir), fs);
    const writeWithoutRoot = await resolveRealPathAccess(attachment, options('write'), fs);
    const searchWithRoot = await resolveRealPathAccess(attachment, options('search', attachmentsDir), fs);
    const searchWithoutRoot = await resolveRealPathAccess(attachment, options('search'), fs);
    expect(writeWithRoot).toEqual(writeWithoutRoot);
    expect(searchWithRoot).toEqual(searchWithoutRoot);

    const redirectedSessionDir = join(root, 'sessions', 'redirected');
    await mkdir(redirectedSessionDir, { recursive: true });
    await symlink(outsideDir, join(redirectedSessionDir, 'attachments'), process.platform === 'win32' ? 'junction' : 'dir');
    await expect(resolveRealPathAccess(join(redirectedSessionDir, 'attachments', 'leak.txt'),
      options('read', join(redirectedSessionDir, 'attachments')), fs))
      .rejects.toMatchObject({ code: 'PATH_INVALID', message: expect.stringContaining("does not resolve to its session's attachments directory") });
  });

  it('keeps native Read, Glob and Write usable with an uncreated additional root', async () => {
    const missingRoot = join(root, 'future', 'nested');
    const services = fileTools([additionalDir, missingRoot, join(root, 'another-future')]);
    const read = services.get(IReadTool);
    const glob = services.get(IGlobTool);
    const write = services.get(IWriteTool);
    const notes = join(workspaceDir, 'notes.txt');
    await writeFile(notes, 'inside workspace');

    for (const args of [{ path: 'notes.txt' }, { path: notes }, { path: notes, host: 'local' }]) {
      await expect(execute(read.resolveExecution(args))).resolves.toMatchObject({ output: expect.stringContaining('inside workspace') });
    }
    await expect(execute(glob.resolveExecution({ pattern: '*.txt', path: '.' })))
      .resolves.toMatchObject({ output: expect.stringContaining('notes.txt') });
    const localWrite = await execute(write.resolveExecution({ path: 'new.txt', content: 'written' }));
    expect(localWrite.isError).not.toBe(true);
    expect(await readFile(join(workspaceDir, 'new.txt'), 'utf8')).toBe('written');
    await expect(fs.stat(missingRoot)).rejects.toMatchObject({ code: 'os.fs.not_found' });

    const futureFile = join(missingRoot, 'deeper', 'created.txt');
    const futureWrite = await write.resolveExecution({ path: futureFile, content: 'future workspace' });
    if (futureWrite.isError === true) throw new Error(JSON.stringify(futureWrite.output));
    expect(futureWrite.accesses).toMatchObject([{ kind: 'file', operation: 'write', path: futureFile.replaceAll('\\', '/') }]);
    expect((await execute(futureWrite)).isError).not.toBe(true);
    expect(await readFile(futureFile, 'utf8')).toBe('future workspace');
  });

  it('rejects a future root replaced by an external link after Write admission', async () => {
    const missingRoot = join(root, 'future');
    const write = fileTools([missingRoot]).get(IWriteTool);
    const admitted = await write.resolveExecution({ path: join(missingRoot, 'notes.txt'), content: 'must not escape' });
    await symlink(outsideDir, missingRoot, process.platform === 'win32' ? 'junction' : 'dir');
    await expect(execute(admitted)).resolves.toMatchObject({ isError: true, output: expect.stringContaining('changed after path admission') });
    await expect(fs.stat(join(outsideDir, 'notes.txt'))).rejects.toMatchObject({ code: 'os.fs.not_found' });
  });

  it('resolves a missing additional root through its existing linked ancestor without admitting siblings', async () => {
    const linkedParent = join(root, 'linked-parent');
    await symlink(outsideDir, linkedParent, process.platform === 'win32' ? 'junction' : 'dir');
    const missingRoot = join(linkedParent, 'future', 'nested');
    const workspace = { workspaceDir, additionalDirs: [missingRoot] };
    const expectedRoot = join(await realpath(outsideDir), 'future', 'nested');
    await expect(resolveRealPathAccess(join(missingRoot, 'new.txt'), { env, workspace, operation: 'write' }, fs))
      .resolves.toMatchObject({ path: join(expectedRoot, 'new.txt').replaceAll('\\', '/'), outsideWorkspace: false, implicitExternal: false });
    await expect(resolveRealPathAccess(join(linkedParent, 'sibling.txt'), { env, workspace, operation: 'write' }, fs))
      .resolves.toMatchObject({ outsideWorkspace: true });
    await expect(resolveRealPathAccess('../linked-parent/sibling.txt', { env, workspace, operation: 'write' }, fs))
      .resolves.toEqual(await resolveRealPathAccess(join(linkedParent, 'sibling.txt'), { env, workspace, operation: 'write' }, fs));
  });

  it('still requires the main workspace directory to exist', async () => {
    await writeFile(join(workspaceDir, 'notes.txt'), 'inside');
    await expect(resolveRealPathAccess(join(workspaceDir, 'notes.txt'), {
      ...options(), workspace: { workspaceDir: join(root, 'missing-main'), additionalDirs: [workspaceDir] },
    }, fs)).rejects.toMatchObject({ code: 'os.fs.not_found' });
  });

  it.each(['', '/nested'])('rejects dangling additional-root links%s rather than treating them as missing directories', async (suffix) => {
    const dangling = join(root, 'dangling');
    await symlink(join(outsideDir, 'missing'), dangling, process.platform === 'win32' ? 'junction' : 'dir');
    await writeFile(join(workspaceDir, 'notes.txt'), 'inside');
    await expect(resolveRealPathAccess('notes.txt', {
      ...options(), workspace: { workspaceDir, additionalDirs: [`${dangling}${suffix}`] },
    }, fs)).rejects.toMatchObject({ code: 'PATH_INVALID', message: expect.stringContaining('unresolved link target') });
  });

  it.each(['EACCES', 'EPERM', 'EIO', 'ELOOP', 'ENOTDIR'])('preserves additional-root realpath errors (%s)', async (code) => {
    const missingRoot = join(root, 'future');
    const error = toHostFsError(Object.assign(new Error(code), { code }), { path: missingRoot, op: 'realpath' });
    const original = fs.realpath.bind(fs);
    vi.spyOn(fs, 'realpath').mockImplementation(async (path) => {
      if (path === missingRoot) throw error;
      return original(path);
    });
    await expect(resolveRealPathAccess('.', {
      ...options(), workspace: { workspaceDir, additionalDirs: [missingRoot] },
    }, fs)).rejects.toBe(error);
  });

  it('preserves lstat permission errors while resolving a missing additional root', async () => {
    const missingRoot = join(root, 'future');
    const error = toHostFsError(Object.assign(new Error('EACCES'), { code: 'EACCES' }), { path: missingRoot, op: 'lstat' });
    const original = fs.lstat.bind(fs);
    vi.spyOn(fs, 'lstat').mockImplementation(async (path) => {
      if (path === missingRoot) throw error;
      return original(path);
    });
    await expect(resolveRealPathAccess('.', {
      ...options(), workspace: { workspaceDir, additionalDirs: [missingRoot] },
    }, fs)).rejects.toBe(error);
  });

  it('classifies workspace links by their actual external target for approval', async () => {
    const externalFile = join(outsideDir, 'notes.txt');
    await writeFile(externalFile, 'outside');
    const linkDir = join(workspaceDir, 'escape');
    await symlink(outsideDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
    for (const operation of ['read', 'write', 'search'] as const) {
      const pathOptions = options(operation);
      pathOptions.workspace.additionalDirs.push(join(root, 'future'));
      for (const candidate of ['escape/notes.txt', join(linkDir, 'notes.txt')]) {
        await expect(resolveRealPathAccess(candidate, pathOptions, fs))
          .resolves.toMatchObject({ path: (await realpath(externalFile)).replaceAll('\\', '/'), outsideWorkspace: true, implicitExternal: true });
      }
    }
    expect((await resolveRealPathAccess('escape/new/sub.txt', options('write'), fs)).implicitExternal).toBe(true);
    expect(await readFile(externalFile, 'utf8')).toBe('outside');
  });

  it('allows ordinary workspace files and trusted additional directories, including new files', async () => {
    await writeFile(join(workspaceDir, 'notes.txt'), 'inside');
    await writeFile(join(additionalDir, 'extra.txt'), 'extra');
    const admittedRead = await resolveRealPathAccessPath('notes.txt', options(), fs);
    expect(admittedRead).toBe((await realpath(join(workspaceDir, 'notes.txt'))).replaceAll('\\', '/'));
    expect(await fs.readText(admittedRead)).toBe('inside');
    const admittedWrite = await resolveRealPathAccessPath('new.txt', options('write'), fs);
    await fs.writeText(admittedWrite, 'written');
    expect(await readFile(join(workspaceDir, 'new.txt'), 'utf8')).toBe('written');
    expect(await resolveRealPathAccessPath(join(additionalDir, 'extra.txt'), options(), fs))
      .toBe((await realpath(join(additionalDir, 'extra.txt'))).replaceAll('\\', '/'));
  });

  it('admits linked skill definitions as reads and sends external writes to target approval', async () => {
    const skillRoot = join(root, '.agents', 'skills');
    const installed = join(skillRoot, 'example');
    const actual = join(outsideDir, 'example');
    await mkdir(skillRoot, { recursive: true });
    await mkdir(actual);
    await writeFile(join(actual, 'SKILL.md'), 'name: example');
    await symlink(actual, installed, process.platform === 'win32' ? 'junction' : 'dir');
    const workspace = withDefinitionReadRoots(options().workspace, [skillRoot], root);
    const requested = join(installed, 'SKILL.md');
    const admitted = await resolveRealPathAccess(requested, { env, workspace, operation: 'read' }, fs);
    expect(await fs.readText(admitted.path)).toBe('name: example');
    expect(admitted.implicitExternal).toBe(false);
    const write = await resolveRealPathAccess(requested, { env, workspace, operation: 'write' }, fs);
    expect(write.path).toBe(admitted.path);
    expect(write.outsideWorkspace).toBe(true);
    expect(write.implicitExternal).toBe(false);
  });

  it('resolves an innocuous alias to a sensitive target before permission evaluation', async () => {
    const sensitive = join(outsideDir, '.env');
    await writeFile(sensitive, 'SECRET=example');
    const aliasDir = join(workspaceDir, 'linked');
    await symlink(outsideDir, aliasDir, process.platform === 'win32' ? 'junction' : 'dir');
    const alias = join(aliasDir, '.env');
    const access = await resolveRealPathAccess(alias, options(), fs);
    expect(access.path).toBe((await realpath(sensitive)).replaceAll('\\', '/'));
    expect(isSensitiveFile(access.path)).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('does not follow a dangling file symlink when creating a file', async () => {
    await symlink(join(outsideDir, 'new.txt'), join(workspaceDir, 'alias.txt'));
    await expect(resolveRealPathAccessPath('alias.txt', options('write'), fs))
      .rejects.toMatchObject({ code: 'PATH_INVALID' });
  });

  it.skipIf(process.platform !== 'win32')('recognizes Windows default-stream and 8.3 aliases after resolution', async () => {
    const keyPath = join(workspaceDir, 'id_rsa');
    const longPath = join(workspaceDir, 'id_ed25519');
    await writeFile(keyPath, 'private-key');
    await writeFile(longPath, 'private-key');
    const dirListing = execFileSync('cmd.exe', ['/d', '/c', 'dir', '/x', workspaceDir], { encoding: 'utf8' });
    const aliasName = dirListing.split(/\r?\n/)
      .find((line) => line.toLowerCase().endsWith('id_ed25519'))
      ?.match(/\b([A-Z0-9_~]+)\s+id_ed25519\s*$/i)?.[1];
    expect(aliasName).toBeDefined();
    const shortPath = join(workspaceDir, aliasName!);
    expect(basename(shortPath).toLowerCase()).not.toBe('id_ed25519');
    for (const operation of ['read', 'write'] as const) {
      for (const alias of [`${keyPath}::$DATA`, shortPath]) {
        expect(isSensitiveFile(await resolveRealPathAccessPath(alias, options(operation), fs))).toBe(true);
      }
    }
    expect(await readFile(`${keyPath}::$DATA`, 'utf8')).toBe('private-key');
    expect(await readFile(shortPath, 'utf8')).toBe('private-key');
  });

  it('flags a workspace-internal symlink targeting outside the workspace as an external workspace root', async () => {
    const insideSubdir = join(workspaceDir, 'sub');
    await mkdir(insideSubdir, { recursive: true });
    const escapeLink = join(workspaceDir, 'escape-link');
    await symlink(outsideDir, escapeLink, process.platform === 'win32' ? 'junction' : 'dir');
    const contains = (root: string, candidate: string): boolean => {
      const rel = relative(root, candidate);
      return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
    };

    const internalResult = await resolveExternalWorkspaceRoots(fs, [workspaceDir], [insideSubdir], contains);
    expect(internalResult.externalPaths).toEqual([]);

    const escapedResult = await resolveExternalWorkspaceRoots(fs, [workspaceDir], [escapeLink], contains);
    const realOutside = await realpath(outsideDir);
    expect(escapedResult.externalPaths).toEqual([realOutside]);
    expect(escapedResult.resolvedCandidates).toEqual([realOutside]);
  });
});
