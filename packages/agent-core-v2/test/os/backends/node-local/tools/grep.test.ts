import { mkdir, rm, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable, type Writable } from 'node:stream';

import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { createTestTempDir } from '../../../../helpers/temp';
import { DisposableStore, toDisposable } from '#/_base/di/lifecycle';
import { Service } from '#/_base/di/service';
import { createServices } from '#/_base/di/test';
import type {
  ExecutableTool,
  ExecutableToolContext,
  ExecutableToolResult,
  ToolExecution,
} from '#/tool/toolContract';
import { IAgentToolActivationService } from '#/agent/toolActivation/toolActivation';
import { AgentToolActivationService } from '#/agent/toolActivation/toolActivationService';
import { IAgentToolPolicyService } from '#/agent/toolPolicy/toolPolicy';
import { IAgentProfileService, type ProfileData } from '#/agent/profile/profile';
import {
  _clearAgentToolContributionsForTests,
  AgentToolContribution,
  getAgentToolContributions,
  overrideAgentToolService,
} from '#/agent/toolRegistry/toolContribution';
import { IAgentToolRegistryService } from '#/agent/toolRegistry/toolRegistry';
import { AgentToolRegistryService } from '#/agent/toolRegistry/toolRegistryService';
import { IEventBus } from '#/app/event/eventBus';
import { IConfigService, type ConfigSectionChangedEvent } from '#/app/config/config';
import { ITelemetryService, noopTelemetryService } from '#/app/telemetry/telemetry';
import type { PathClass } from '@kiki/kaos/exec-env';
import {
  PathSecurityError,
  SENSITIVE_DOT_VARIANT_SUFFIXES,
  type WorkspaceConfig,
} from '#/tool/path-access';
import { IHostEnvironment } from '#/os/interface/hostEnvironment';
import { IHostFileSystem, type HostFileStat } from '#/os/interface/hostFileSystem';
import { IHostProcessService, type IHostProcess } from '#/os/interface/hostProcess';
import type { ILogService } from '#/_base/log/log';
import { HostProcessService } from '#/os/backends/node-local/hostProcessService';
import { HostFileSystem } from '#/os/backends/node-local/hostFsService';
import { SshHostProcessService } from '#/os/backends/ssh/sshHostServices';
import { ISessionSkillCatalog } from '#/session/sessionSkillCatalog/skillCatalog';
import { ISessionToolPolicyGate } from '#/session/sessionToolPolicyGate/sessionToolPolicyGate';
import { Event } from '#/_base/event';
import { ISessionWorkspaceContext } from '#/session/workspaceContext/workspaceContext';
import {
  type GrepInput,
  GrepInputSchema,
  IGrepTool,
} from '#/agent/tools/os/grep/grep';
import { GrepTool as ProductionGrepTool } from '#/agent/tools/os/grep/grepTool';
import { IAgentRuntimeService } from '#/agent/runtimeBinding/agentRuntime';
import { FakeRuntime } from '#/runtime/fakeRuntime';
import { ensureRgPath } from '#/os/backends/node-local/tools/rgLocator';
import { setSearchNativeLoaderForTest } from '#/os/backends/node-local/tools/searchNative';
import { stubWorkspaceContext } from '../../../../session/workspaceContext/stub-workspace-context';
import { recordingTelemetry, type TelemetryRecord } from '../../../../app/telemetry/stubs';
import { registerStateServices } from '../../../../state/stubs';
import { stubBootstrap } from '../../../../app/bootstrap/stubs';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import { IShippedAgentProfileManager } from '#/app/shippedAgentProfiles/shippedAgentProfileManager';
import { ISessionDeliveryService } from '#/session/delivery/delivery';
import { IAgentToolExecutorService } from '#/agent/toolExecutor/toolExecutor';
import { AgentToolExecutorService } from '#/agent/toolExecutor/toolExecutorService';
import { IAgentToolResultTruncationService } from '#/agent/toolResultTruncation/toolResultTruncation';
import { ToolResultTruncationService } from '#/agent/toolResultTruncation/toolResultTruncationService';
import { IAgentScopeContext, makeAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import { IFileSystemStorageService } from '#/persistence/interface/storage';
import { InMemoryStorageService } from '#/persistence/backends/memory/inMemoryStorageService';
import { registerLogServices, stubLog } from '../../../../_base/log/stubs';
import { registerTestAgentWireServices } from '../../../../wire/stubs';

vi.mock('#/os/backends/node-local/tools/rgLocator', () => ({
  ensureRgPath: vi.fn(async () => ({ path: '/mock/rg', source: 'system-path' })),
  invalidateRgPathCache: vi.fn(),
  rgUnavailableMessage: (cause: unknown) =>
    `rg unavailable: ${cause instanceof Error ? cause.message : String(cause)}`,
}));

const signal = new AbortController().signal;

class TestContributionAssembly extends Service {
  constructor() {
    super();
    for (const record of getAgentToolContributions()) {
      this.provide(AgentToolContribution, record);
    }
  }
}
const workspace: WorkspaceConfig = { workspaceDir: '/workspace', additionalDirs: ['/extra'] };
const MAX_COLUMNS_RG_ARGS = ['--max-columns', '500'] as const;
const COMMON_RG_ARGS = [
  '--null',
  '--glob',
  '!.git',
  '--glob',
  '!.svn',
  '--glob',
  '!.hg',
  '--glob',
  '!.bzr',
  '--glob',
  '!.jj',
  '--glob',
  '!.sl',
] as const;
const DEFAULT_RG_ARGS = ['--hidden', ...MAX_COLUMNS_RG_ARGS, ...COMMON_RG_ARGS] as const;
const CONTENT_RG_ARGS = ['--hidden', ...COMMON_RG_ARGS] as const;
const SENSITIVE_KEY_BASENAMES = ['id_rsa', 'id_ed25519', 'id_ecdsa'] as const;
const SENSITIVE_KEY_RG_ARGS = SENSITIVE_KEY_BASENAMES.flatMap((basename) => [
  '--glob',
  `!**/${basename}`,
  '--glob',
  `!**/${basename}[-_]*`,
  ...SENSITIVE_DOT_VARIANT_SUFFIXES.flatMap((suffix) => [
    '--glob',
    `!**/${basename}${suffix}`,
  ]),
]);
const SENSITIVE_RG_ARGS = [
  '--glob',
  '!**/.env',
  ...SENSITIVE_KEY_RG_ARGS,
  '--glob',
  '!**/.aws/credentials',
  '--glob',
  '!**/.aws/credentials/**',
  '--glob',
  '!**/.gcp/credentials',
  '--glob',
  '!**/.gcp/credentials/**',
] as const;

interface FakeKaos {
  pathClass(): PathClass;
  gethome(): string;
  stat(path: string): Promise<HostFileStat>;
  exec(...args: string[]): Promise<IHostProcess>;
  spawn?: IHostProcessService['spawn'];
  sshProcess?: boolean;
}

function notImplemented(method: string): never {
  throw new Error(`FakeKaos.${method} not implemented - override in the test`);
}

function createFakeKaos(overrides: Partial<FakeKaos> = {}): FakeKaos {
  return {
    pathClass: () => 'posix',
    gethome: () => '/home/test',
    stat: () => notImplemented('stat'),
    exec: () => notImplemented('exec'),
    ...overrides,
  };
}

function createTestEnv(kaos: FakeKaos): IHostEnvironment {
  return {
    _serviceBrand: undefined,
    osKind: 'Linux',
    osArch: 'x86_64',
    osVersion: 'test',
    shellName: 'bash',
    shellPath: '/bin/bash',
    pathClass: kaos.pathClass(),
    homeDir: kaos.gethome(),
    ready: Promise.resolve(),
  };
}

function createTestFs(kaos: FakeKaos): IHostFileSystem {
  return {
    _serviceBrand: undefined,
    readText: () => notImplemented('readText'),
    writeText: () => notImplemented('writeText'),
    appendText: () => notImplemented('appendText'),
    readBytes: () => notImplemented('readBytes'),
    writeBytes: () => notImplemented('writeBytes'),
    readLines: () => notImplemented('readLines'),
    createExclusive: () => notImplemented('createExclusive'),
    stat: (path) => kaos.stat(path),
    lstat: (path) => kaos.stat(path),
    readdir: () => notImplemented('readdir'),
    mkdir: () => notImplemented('mkdir'),
    remove: () => notImplemented('remove'),
    realpath: async (path) => path,
  };
}

function createTestProcessService(kaos: FakeKaos): IHostProcessService {
  const service: IHostProcessService = {
    _serviceBrand: undefined,
    spawn: kaos.spawn ?? ((command, args = []) => kaos.exec(command, ...args)),
  };
  return kaos.sshProcess === true
    ? Object.assign(Object.create(SshHostProcessService.prototype) as IHostProcessService, service)
    : service;
}

class GrepTool extends ProductionGrepTool {
  constructor(
    kaos: FakeKaos,
    workspaceConfig: WorkspaceConfig,
    telemetry: ITelemetryService = noopTelemetryService,
    log?: ILogService,
  ) {
    const environment = createTestEnv(kaos);
    const backend = Object.assign(
      new FakeRuntime(
        { workspaceId: 'workspace', runtimeId: 'local', generation: 'test' },
        { capabilities: ['fs', 'process'], pathClass: environment.pathClass },
      ),
      {
        process: createTestProcessService(kaos),
        fs: createTestFs(kaos),
        environment,
      },
    );
    const runtime: IAgentRuntimeService = {
      _serviceBrand: undefined,
      onDidChange: () => ({ dispose: () => {} }),
      isAvailable: () => true,
      inspect: () => backend,
      acquire: () => ({ runtime: backend, track: (resource) => resource, dispose: () => {} }),
    };
    super(
      runtime,
      stubWorkspaceContext(workspaceConfig.workspaceDir, workspaceConfig.additionalDirs),
      telemetry,
      undefined,
      undefined,
      log,
    );
  }
}

type LogRecord = {
  readonly level: 'debug' | 'warn';
  readonly message: string;
  readonly payload: unknown;
};

function recordingLog(): { readonly log: ILogService; readonly records: LogRecord[] } {
  const log = stubLog();
  const records: LogRecord[] = [];
  vi.spyOn(log, 'debug').mockImplementation((message, payload) => {
    records.push({ level: 'debug', message, payload });
  });
  vi.spyOn(log, 'warn').mockImplementation((message, payload) => {
    records.push({ level: 'warn', message, payload });
  });
  return { log, records };
}

function processWithOutput(stdout: string, stderr = '', exitCode = 0): IHostProcess {
  const stdoutStream = Readable.from([stdout]);
  const stderrStream = Readable.from([stderr]);
  return {
    _serviceBrand: undefined,
    stdin: { end: vi.fn(), write: vi.fn() } as unknown as Writable,
    stdout: stdoutStream,
    stderr: stderrStream,
    pid: 123,
    exitCode,
    wait: vi.fn().mockResolvedValue(exitCode),
    kill: vi.fn(async () => {}),
    dispose: vi.fn(() => {
      stdoutStream.destroy();
      stderrStream.destroy();
    }),
  };
}

function statResult(mtime: number): HostFileStat {
  return {
    isFile: true,
    isDirectory: false,
    size: 0,
    mtimeMs: mtime * 1000,
  };
}

function processThatExitsOnKill(stdout: string, stderr = '', exitCode = 143): IHostProcess {
  let currentExitCode: number | null = null;
  let resolveWait: (code: number) => void;
  const waitPromise = new Promise<number>((resolve) => {
    resolveWait = resolve;
  });
  const stdoutStream = Readable.from(stdout === '' ? [] : [stdout]);
  const stderrStream = Readable.from(stderr === '' ? [] : [stderr]);

  return {
    _serviceBrand: undefined,
    stdin: { end: vi.fn(), write: vi.fn() } as unknown as Writable,
    stdout: stdoutStream,
    stderr: stderrStream,
    pid: 123,
    get exitCode() {
      return currentExitCode;
    },
    wait: vi.fn(() => waitPromise),
    kill: vi.fn(async () => {
      currentExitCode = exitCode;
      resolveWait(exitCode);
    }),
    dispose: vi.fn(() => {
      stdoutStream.destroy();
      stderrStream.destroy();
    }),
  };
}

function context(args: GrepInput, abortSignal = signal) {
  return { turnId: 0, toolCallId: 'call_grep', args, signal: abortSignal };
}

function nullRecord(filePath: string, payload = ''): string {
  return `${filePath}\0${payload}`;
}

type TestExecutableToolContext<Input> = ExecutableToolContext & {
  readonly args: Input;
};

async function executeTool<Input>(
  tool: ExecutableTool<Input>,
  testContext: TestExecutableToolContext<Input>,
): Promise<ExecutableToolResult> {
  const { args, ...executionContext } = testContext;
  let execution: ToolExecution;
  try {
    const resolved = tool.resolveExecution(args);
    execution = isPromiseLike(resolved) ? await resolved : resolved;
  } catch (error) {
    const output =
      error instanceof PathSecurityError
        ? error.message
        : `Tool "${tool.name}" failed to resolve execution: ${
            error instanceof Error ? error.message : String(error)
          }`;
    return { isError: true, output };
  }
  if (execution.isError === true) return execution;
  return execution.execute(executionContext);
}

function isPromiseLike(
  value: ToolExecution | Promise<ToolExecution>,
): value is Promise<ToolExecution> {
  return typeof (value as Promise<ToolExecution>).then === 'function';
}

function toolContentString(result: ExecutableToolResult): string {
  const c = result.output;
  if (typeof c !== 'string') {
    throw new TypeError(`expected string content, got ${typeof c}`);
  }
  return c;
}

afterEach(() => {
  vi.useRealTimers();
});

describe('GrepTool', () => {
  it('registers contribution metadata through the production DI path', async () => {
    const savedContributions = [...getAgentToolContributions()];
    const disposables = new DisposableStore();
    try {
      _clearAgentToolContributionsForTests();
      overrideAgentToolService(IGrepTool, ProductionGrepTool, {
        name: 'Grep',
        source: 'user',
        disclosure: 'deferred',
      });

      const ix = createServices(disposables, {
        strict: true,
        additionalServices: (reg) => {
          const kaos = createFakeKaos();
          registerStateServices(reg);
          registerLogServices(reg);
          reg.defineInstance(IHostProcessService, createTestProcessService(kaos));
          reg.defineInstance(IHostFileSystem, createTestFs(kaos));
          const environment = createTestEnv(kaos);
          const processService = createTestProcessService(kaos);
          const fs = createTestFs(kaos);
          reg.defineInstance(IHostEnvironment, environment);
          const runtime = Object.assign(
            new FakeRuntime(
              { workspaceId: 'workspace', runtimeId: 'local', generation: 'test' },
              { capabilities: ['fs', 'process'], pathClass: environment.pathClass },
            ),
            { process: processService, fs, environment },
          );
          reg.defineInstance(IAgentRuntimeService, {
            _serviceBrand: undefined,
            onDidChange: () => ({ dispose: () => {} }),
            isAvailable: () => true,
            inspect: () => runtime,
            acquire: () => ({ runtime, track: (resource) => resource, dispose: () => {} }),
          });
          reg.defineInstance(ISessionWorkspaceContext, stubWorkspaceContext('/workspace'));
          reg.defineInstance(ITelemetryService, noopTelemetryService);
          reg.defineInstance(ISessionSkillCatalog, {
            _serviceBrand: undefined,
            catalog: { getSkillRoots: () => [] },
          } as unknown as ISessionSkillCatalog);
          reg.define(IGrepTool, ProductionGrepTool);
          reg.define(IAgentToolRegistryService, AgentToolRegistryService);
          reg.define(IAgentToolActivationService, AgentToolActivationService);
          reg.definePartialInstance(IAgentToolPolicyService, { isToolActiveForDisclosure: () => true });
          reg.defineInstance(ISessionToolPolicyGate, {
            _serviceBrand: undefined,
            disabledTools: [],
            onDidChange: Event.None as Event<void>,
          } satisfies ISessionToolPolicyGate);
          reg.definePartialInstance(IAgentProfileService, {
            data: () => ({}) as unknown as ProfileData,
          });
          reg.definePartialInstance(IEventBus, {
            subscribe: () => toDisposable(() => {}),
          });
          reg.definePartialInstance(IConfigService, {
            onDidSectionChange: Event.None as Event<ConfigSectionChangedEvent>,
          });
          reg.defineInstance(IBootstrapService, stubBootstrap());
          reg.definePartialInstance(IShippedAgentProfileManager, {
            ready: Promise.resolve(),
            isCleanActivePath: () => false,
          });
          reg.definePartialInstance(ISessionDeliveryService, {
            onDidChangeEffective: Event.None as ISessionDeliveryService['onDidChangeEffective'],
            effectiveMode: () => 'reply',
          });
        },
      });

      disposables.add(ix.createInstance(TestContributionAssembly));
      await ix.get(IAgentToolActivationService).activate();
      const tool = ix.get(IAgentToolRegistryService).resolve('Grep');
      const info = ix.get(IAgentToolRegistryService).list().find((entry) => entry.name === 'Grep');

      expect(tool).toBeInstanceOf(ProductionGrepTool);
      expect(tool?.name).toBe('Grep');
      expect(info).toMatchObject({ source: 'user', disclosure: 'deferred' });
    } finally {
      await disposables.dispose();
      _clearAgentToolContributionsForTests();
      for (const contribution of savedContributions) {
        overrideAgentToolService(contribution.id, contribution.ctor, contribution.options);
      }
    }
  });

  it('exposes current metadata and schema', () => {
    const tool = new GrepTool(createFakeKaos(), workspace);

    expect(tool.name).toBe('Grep');
    expect(tool.parameters).toMatchObject({
      type: 'object',
      properties: {
        pattern: { type: 'string' },
      },
    });
    expect(GrepInputSchema.safeParse({ pattern: 'needle' }).success).toBe(true);
    expect(GrepInputSchema.safeParse({ pattern: 'needle', output_mode: 'content' }).success).toBe(
      true,
    );
    expect(GrepInputSchema.safeParse({ pattern: 'needle', output_mode: 'bad' }).success).toBe(
      false,
    );
  });

  describe('output_mode enum value', () => {
    it('accepts count_matches as the third output mode', () => {
      expect(
        GrepInputSchema.safeParse({ pattern: 'needle', output_mode: 'count_matches' }).success,
      ).toBe(true);
    });

    it('rejects the legacy count value', () => {
      expect(
        GrepInputSchema.safeParse({ pattern: 'needle', output_mode: 'count' }).success,
      ).toBe(false);
    });

    it('exposes count_matches and not count in the JSON Schema enum', () => {
      const tool = new GrepTool(createFakeKaos(), workspace);
      const params = tool.parameters as {
        properties: { output_mode: { enum?: string[] } };
      };
      const enumValues = params.properties.output_mode.enum ?? [];
      expect(enumValues).toContain('count_matches');
      expect(enumValues).not.toContain('count');
    });
  });

  describe('parameter descriptions', () => {
    it('gives every documented parameter a non-empty description', () => {
      const tool = new GrepTool(createFakeKaos(), workspace);
      const params = tool.parameters as {
        properties: Record<string, { description?: string }>;
      };
      const documented = [
        'output_mode',
        '-i',
        '-n',
        '-A',
        '-B',
        '-C',
        'offset',
        'multiline',
        'include_ignored',
      ];
      for (const name of documented) {
        const description = params.properties[name]?.description;
        expect(description, `${name} should have a description`).toBeTruthy();
        expect(
          (description ?? '').trim().length,
          `${name} description should be non-empty`,
        ).toBeGreaterThan(0);
      }
    });
  });

  it('searches only the current workspace when path is omitted', async () => {
    const exec = vi.fn().mockResolvedValue(processWithOutput('/workspace/src/a.ts\n'));
    const tool = new GrepTool(createFakeKaos({ exec }), workspace);

    const result = await executeTool(tool, context({ pattern: 'hit' }));

    expect(exec).toHaveBeenCalledWith(
      '/mock/rg',
      ...DEFAULT_RG_ARGS,
      '-l',
      ...SENSITIVE_RG_ARGS,
      '--',
      'hit',
      '.',
    );
    expect(result.output).toBe('src/a.ts');
  });

  it('logs each grep phase with the tool call id and no user content', async () => {
    const { log, records } = recordingLog();
    const exec = vi.fn().mockResolvedValue(processWithOutput('/workspace/src/a.ts\n'));
    const tool = new GrepTool(createFakeKaos({ exec }), workspace, noopTelemetryService, log);

    const result = await executeTool(tool, context({ pattern: 'private-secret' }));

    expect(result.output).toBe('src/a.ts');
    expect(records).toHaveLength(3);
    expect(records.map(({ level, message, payload }) => ({
      level,
      message,
      payload,
    }))).toEqual([
      {
        level: 'debug',
        message: 'grep phase',
        payload: expect.objectContaining({ tool_call_id: 'call_grep', phase: 'rg_resolve' }),
      },
      {
        level: 'debug',
        message: 'grep phase',
        payload: expect.objectContaining({ tool_call_id: 'call_grep', phase: 'rg_execute', retry_count: 0 }),
      },
      {
        level: 'debug',
        message: 'grep phase',
        payload: expect.objectContaining({ tool_call_id: 'call_grep', phase: 'postprocess', result_count: 1 }),
      },
    ]);
    expect(JSON.stringify(records)).not.toContain('private-secret');
    expect(JSON.stringify(records)).not.toContain('/workspace');
  });

  it('warns for a slow phase and logs postprocess when rg fails', async () => {
    let clock = 0;
    const now = vi.spyOn(Date, 'now').mockImplementation(() => clock);
    vi.mocked(ensureRgPath).mockImplementationOnce(async () => {
      clock += 1000;
      return { path: '/mock/rg', source: 'system-path' };
    });
    const { log, records } = recordingLog();
    const exec = vi.fn().mockResolvedValue(processWithOutput('', '', 2));
    const tool = new GrepTool(createFakeKaos({ exec }), workspace, noopTelemetryService, log);

    try {
      const result = await executeTool(tool, context({ pattern: 'private-secret' }));

      expect(result).toEqual({ isError: true, output: 'Failed to grep: ripgrep exited with code 2', runtimeId: 'local' });
      expect(records.map(({ level, message, payload }) => ({ level, message, payload }))).toEqual([
        {
          level: 'warn',
          message: 'slow grep phase',
          payload: { tool_name: 'Grep', tool_call_id: 'call_grep', phase: 'rg_resolve', duration_ms: 1000 },
        },
        {
          level: 'debug',
          message: 'grep phase',
          payload: { tool_name: 'Grep', tool_call_id: 'call_grep', phase: 'rg_execute', duration_ms: 0, retry_count: 0 },
        },
        {
          level: 'debug',
          message: 'grep phase',
          payload: { tool_name: 'Grep', tool_call_id: 'call_grep', phase: 'postprocess', duration_ms: 0, result_count: 0 },
        },
      ]);
    } finally {
      now.mockRestore();
    }
  });

  it('can search an additional directory when path is explicit', async () => {
    const exec = vi.fn().mockResolvedValue(processWithOutput('/extra/pkg/b.ts\n'));
    const tool = new GrepTool(createFakeKaos({ exec }), workspace);

    const result = await executeTool(tool, context({ pattern: 'hit', path: '/extra' }));

    expect(exec).toHaveBeenCalledWith(
      '/mock/rg',
      ...DEFAULT_RG_ARGS,
      '-l',
      ...SENSITIVE_RG_ARGS,
      '--',
      'hit',
      '/extra',
    );
    expect(result.output).toBe('/extra/pkg/b.ts');
  });

  it('keeps non-workspace grep result paths absolute in content and count modes', async () => {
    const exec = vi
      .fn()
      .mockResolvedValueOnce(processWithOutput('/extra/pkg/b.ts:10:hit\n'))
      .mockResolvedValueOnce(processWithOutput('/extra/pkg/b.ts:2\n'));
    const tool = new GrepTool(createFakeKaos({ exec }), workspace);

    const contentResult = await executeTool(tool,
      context({ pattern: 'hit', path: '/extra', output_mode: 'content' }),
    );
    const countResult = await executeTool(tool,
      context({ pattern: 'hit', path: '/extra', output_mode: 'count_matches' }),
    );

    expect(toolContentString(contentResult)).toBe('/extra/pkg/b.ts:10:hit');
    expect(toolContentString(countResult)).toBe(
      ['Found 2 total occurrences across 1 file.', '/extra/pkg/b.ts:2'].join('\n'),
    );
  });

  it('returns an explicit non-sensitive message when ripgrep finds no matches', async () => {
    const exec = vi.fn().mockResolvedValue(processWithOutput('', '', 1));
    const tool = new GrepTool(createFakeKaos({ exec }), workspace);

    const result = await executeTool(tool, context({ pattern: 'missing' }));

    expect(result.output).toBe('No matches found');
  });

  it('sorts files_with_matches by mtime before pagination after sensitive filtering', async () => {
    const stdout = ['/workspace/src/old.ts', '/workspace/.env', '/workspace/src/new.ts', ''].join(
      '\n',
    );
    const stat = vi.fn(async (path: string) => {
      if (path === '/workspace/src/new.ts') return statResult(10);
      if (path === '/workspace/src/old.ts') return statResult(1);
      throw new Error(`unexpected stat: ${path}`);
    });
    const tool = new GrepTool(
      createFakeKaos({ exec: vi.fn().mockResolvedValue(processWithOutput(stdout)), stat }),
      { workspaceDir: '/workspace', additionalDirs: [] },
    );

    const result = await executeTool(tool, context({ pattern: 'hit', head_limit: 1 }));

    expect(toolContentString(result)).toBe(
      [
        'src/new.ts',
        'Filtered 1 sensitive file(s): .env',
        'Results truncated to 1 lines (total: 2). Use offset=1 to see more.',
      ].join('\n'),
    );
    expect(stat).toHaveBeenCalledTimes(2);
    expect(stat).toHaveBeenCalledWith('/workspace/src/old.ts');
    expect(stat).toHaveBeenCalledWith('/workspace/src/new.ts');
  });

  it('keeps v1 tie order for files modified within the same second', async () => {
    const stdout = ['/workspace/src/a.ts', '/workspace/src/b.ts', '/workspace/src/c.ts', ''].join(
      '\n',
    );
    const stat = vi.fn(async (path: string) => {
      if (path === '/workspace/src/a.ts') {
        return { ...statResult(1), mtimeMs: 1000 };
      }
      if (path === '/workspace/src/b.ts') {
        return { ...statResult(1), mtimeMs: 1500 };
      }
      if (path === '/workspace/src/c.ts') {
        return { ...statResult(2), mtimeMs: 2000 };
      }
      throw new Error(`unexpected stat: ${path}`);
    });
    const tool = new GrepTool(
      createFakeKaos({ exec: vi.fn().mockResolvedValue(processWithOutput(stdout)), stat }),
      { workspaceDir: '/workspace', additionalDirs: [] },
    );

    const result = await executeTool(tool, context({ pattern: 'hit', head_limit: 0 }));

    expect(toolContentString(result)).toBe(['src/c.ts', 'src/a.ts', 'src/b.ts'].join('\n'));
  });

  it('limits concurrent mtime stats while sorting files_with_matches', async () => {
    const filePaths = Array.from(
      { length: 40 },
      (_, index) => `/workspace/src/file-${String(index).padStart(2, '0')}.ts`,
    );
    let activeStats = 0;
    let maxActiveStats = 0;
    const stat = vi.fn(async (path: string) => {
      activeStats += 1;
      maxActiveStats = Math.max(maxActiveStats, activeStats);
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
      });
      activeStats -= 1;
      const mtime = Number(path.match(/file-(\d+)\.ts$/)?.[1] ?? 0);
      return statResult(mtime);
    });
    const tool = new GrepTool(
      createFakeKaos({
        exec: vi.fn().mockResolvedValue(processWithOutput(`${filePaths.join('\n')}\n`)),
        stat,
      }),
      { workspaceDir: '/workspace', additionalDirs: [] },
    );

    const result = await executeTool(tool, context({ pattern: 'hit', head_limit: 0 }));
    const lines = toolContentString(result).split('\n');

    expect(stat).toHaveBeenCalledTimes(filePaths.length);
    expect(maxActiveStats).toBeLessThanOrEqual(32);
    expect(lines.at(0)).toBe('src/file-39.ts');
    expect(lines.at(-1)).toBe('src/file-00.ts');
  });

  it('stops scheduling mtime stats when aborted during files_with_matches sorting', async () => {
    const filePaths = Array.from(
      { length: 40 },
      (_, index) => `/workspace/src/file-${String(index).padStart(2, '0')}.ts`,
    );
    const abortController = new AbortController();
    const stat = vi.fn(async () => {
      abortController.abort();
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
      });
      return statResult(1);
    });
    const tool = new GrepTool(
      createFakeKaos({
        exec: vi.fn().mockResolvedValue(processWithOutput(`${filePaths.join('\n')}\n`)),
        stat,
      }),
      { workspaceDir: '/workspace', additionalDirs: [] },
    );

    const result = await executeTool(tool,
      context({ pattern: 'hit', head_limit: 0 }, abortController.signal),
    );

    expect(result).toMatchObject({ isError: true, output: 'Grep aborted' });
    expect(stat.mock.calls.length).toBeLessThan(filePaths.length);
  });

  it('keeps files_with_matches entries when mtime stat fails', async () => {
    const stdout = [
      '/workspace/src/old.ts',
      '/workspace/src/missing.ts',
      '/workspace/src/new.ts',
      '',
    ].join('\n');
    const stat = vi.fn(async (path: string) => {
      if (path === '/workspace/src/new.ts') return statResult(10);
      if (path === '/workspace/src/old.ts') return statResult(1);
      throw new Error('stat failed');
    });
    const tool = new GrepTool(
      createFakeKaos({ exec: vi.fn().mockResolvedValue(processWithOutput(stdout)), stat }),
      { workspaceDir: '/workspace', additionalDirs: [] },
    );

    const result = await executeTool(tool, context({ pattern: 'hit', head_limit: 0 }));

    expect(toolContentString(result)).toBe(
      ['src/new.ts', 'src/old.ts', 'src/missing.ts'].join('\n'),
    );
  });

  it('uses count-matches and ignores context flags outside content output mode', async () => {
    const exec = vi.fn().mockResolvedValue(processWithOutput('/workspace/src/a.ts:2\n'));
    const tool = new GrepTool(createFakeKaos({ exec }), workspace);

    await executeTool(tool,
      context({ pattern: 'hit', output_mode: 'count_matches', '-A': 2, '-B': 3, '-C': 4 }),
    );

    expect(exec).toHaveBeenCalledWith(
      '/mock/rg',
      ...DEFAULT_RG_ARGS,
      '--count-matches',
      '--with-filename',
      ...SENSITIVE_RG_ARGS,
      '--',
      'hit',
      '.',
    );
  });

  it('retries EAGAIN ripgrep failures with a single-threaded search', async () => {
    const exec = vi
      .fn()
      .mockResolvedValueOnce(
        processWithOutput('', 'rg: failed to spawn worker: Resource temporarily unavailable\n', 2),
      )
      .mockResolvedValueOnce(processWithOutput('/workspace/src/a.ts\n'));
    const tool = new GrepTool(createFakeKaos({ exec }), workspace);

    const result = await executeTool(tool, context({ pattern: 'hit' }));

    expect(toolContentString(result)).toBe('src/a.ts');
    expect(exec).toHaveBeenCalledTimes(2);
    expect(exec.mock.calls[0]).not.toContain('-j');
    expect(exec).toHaveBeenNthCalledWith(
      2,
      '/mock/rg',
      '-j',
      '1',
      ...DEFAULT_RG_ARGS,
      '-l',
      ...SENSITIVE_RG_ARGS,
      '--',
      'hit',
      '.',
    );
  });

  it('passes public ripgrep flags through argv', async () => {
    const exec = vi.fn().mockResolvedValue(processWithOutput('/workspace/src/a.ts\n'));
    const tool = new GrepTool(createFakeKaos({ exec }), workspace);

    await executeTool(tool,
      context({
        pattern: 'hit',
        '-i': true,
        type: 'ts',
        multiline: true,
        include_ignored: true,
      }),
    );

    expect(exec).toHaveBeenCalledWith(
      '/mock/rg',
      ...DEFAULT_RG_ARGS,
      '-l',
      '-i',
      '--type',
      'ts',
      '-U',
      '--multiline-dotall',
      '--no-ignore',
      ...SENSITIVE_RG_ARGS,
      '--',
      'hit',
      '.',
    );
  });

  it('gives -C precedence over before and after context in content mode', async () => {
    const exec = vi.fn().mockResolvedValue(processWithOutput('/workspace/src/a.ts:2:hit\n'));
    const tool = new GrepTool(createFakeKaos({ exec }), workspace);

    await executeTool(tool,
      context({ pattern: 'hit', output_mode: 'content', '-A': 2, '-B': 3, '-C': 4 }),
    );

    expect(exec).toHaveBeenCalledWith(
      '/mock/rg',
      ...CONTENT_RG_ARGS,
      '--with-filename',
      '-n',
      '-C',
      '4',
      ...SENSITIVE_RG_ARGS,
      '--',
      'hit',
      '.',
    );
  });

  it('delivers a multi-megabyte matching line through the execution and spill pipeline', async () => {
    const payload = `revision:${'x'.repeat(9_000_000)}`;
    const processService = new HostProcessService();
    const exec = () => processService.spawn(process.execPath, [
      '-e',
      'process.stdout.write("/workspace/example.txt\\0" + "1:revision:" + "x".repeat(9_000_000) + "\\n")',
    ]);
    const tool = new GrepTool(createFakeKaos({ exec }), workspace);
    const disposables = new DisposableStore();
    const storage = new InMemoryStorageService();
    try {
      const ix = createServices(disposables, {
        base: [registerStateServices, registerLogServices],
        additionalServices: (reg) => {
          registerTestAgentWireServices(reg, 'wire/grep-large-line');
          reg.define(IAgentToolRegistryService, AgentToolRegistryService);
          reg.define(IAgentToolExecutorService, AgentToolExecutorService);
          reg.define(IAgentToolResultTruncationService, ToolResultTruncationService);
          reg.defineInstance(IAgentScopeContext, makeAgentScopeContext({ agentId: 'main', agentScope: 'agents/main' }));
          reg.defineInstance(IBootstrapService, stubBootstrap('/example-home'));
          reg.defineInstance(IFileSystemStorageService, storage);
          reg.defineInstance(ITelemetryService, noopTelemetryService);
          reg.defineInstance(IEventBus, { publish: () => {}, subscribe: () => toDisposable(() => {}) } as unknown as IEventBus);
        },
        strict: true,
      });
      ix.get(IAgentToolRegistryService).register(tool);
      const results = [];
      for await (const result of ix.get(IAgentToolExecutorService).execute([{
        type: 'function', id: 'grep-large-line', name: 'Grep', arguments: JSON.stringify({
          pattern: 'recipe|revision|binding|profile|model_alias', output_mode: 'content', head_limit: 12,
        }),
      }], { turnId: 0, signal })) results.push(result);
      expect(results).toHaveLength(1);
      const result = results[0]!.result;
      if (result.isError) throw new Error(toolContentString(result));
      expect(result.isError).not.toBe(true);
      expect(result.truncated).toBe(true);
      expect(toolContentString(result).length).toBeLessThan(5_000);
      const files = await storage.list('agents/main/tool-results');
      expect(files).toHaveLength(1);
      expect(new TextDecoder().decode(await storage.read('agents/main/tool-results', files[0]!))).toBe(`example.txt:1:${payload}`);
    } finally {
      await disposables.dispose();
      await processService.dispose();
    }
  });

  describe('column cap by output mode', () => {
    it('does not cap columns in content output mode so long matching lines are returned in full', async () => {
      const exec = vi.fn().mockResolvedValue(processWithOutput('/workspace/src/a.ts:1:hit\n'));
      const tool = new GrepTool(createFakeKaos({ exec }), workspace);

      await executeTool(tool, context({ pattern: 'hit', output_mode: 'content' }));

      const [, ...args] = exec.mock.calls[0] ?? [];
      expect(args).not.toContain('--max-columns');
    });

    it('caps columns in files_with_matches output mode', async () => {
      const exec = vi.fn().mockResolvedValue(processWithOutput('/workspace/src/a.ts\n'));
      const tool = new GrepTool(createFakeKaos({ exec }), workspace);

      await executeTool(tool, context({ pattern: 'hit' }));

      const [, ...args] = exec.mock.calls[0] ?? [];
      expect(args).toContain('--max-columns');
    });

    it('caps columns in count_matches output mode', async () => {
      const exec = vi.fn().mockResolvedValue(processWithOutput('/workspace/src/a.ts:2\n'));
      const tool = new GrepTool(createFakeKaos({ exec }), workspace);

      await executeTool(tool, context({ pattern: 'hit', output_mode: 'count_matches' }));

      const [, ...args] = exec.mock.calls[0] ?? [];
      expect(args).toContain('--max-columns');
    });
  });

  it('treats a relative path outside the workspace exactly like its absolute form', async () => {
    const exec = vi.fn().mockResolvedValue(processWithOutput('', '', 1));
    const tool = new GrepTool(createFakeKaos({ exec }), {
      workspaceDir: '/workspace/project',
      additionalDirs: [],
    });

    for (const [relative, absolute] of [['../outside', '/workspace/outside'], ['../.env', '/workspace/.env']] as const) {
      const fromRelative = await tool.resolveExecution({ pattern: 'hit', path: relative });
      const fromAbsolute = await tool.resolveExecution({ pattern: 'hit', path: absolute });
      expect(fromRelative.isError ?? false).toBe(false);
      expect((fromRelative as { accesses?: unknown }).accesses).toEqual((fromAbsolute as { accesses?: unknown }).accesses);
    }

    const result = await executeTool(tool, context({ pattern: 'hit', path: '../outside' }));

    expect(result.isError ?? false).toBe(false);
    expect(exec.mock.calls[0]?.at(-1)).toBe('/workspace/outside');
  });

  it('appends sensitive prefilter globs after user glob filters', async () => {
    const exec = vi.fn().mockResolvedValue(processWithOutput(nullRecord('/workspace/src/main.ts')));
    const tool = new GrepTool(createFakeKaos({ exec }), workspace);

    const result = await executeTool(tool, context({ pattern: 'hit', glob: '**/.env' }));

    expect(exec).toHaveBeenCalledWith(
      '/mock/rg',
      ...DEFAULT_RG_ARGS,
      '-l',
      '--glob',
      '**/.env',
      ...SENSITIVE_RG_ARGS,
      '--',
      'hit',
      '.',
    );
    expect(toolContentString(result)).toBe('src/main.ts');
  });

  it('does not prefilter public key files that the sensitive policy allows', async () => {
    const stdout = [
      '/workspace/id_rsa.pub:1:ssh-rsa hit',
      '/workspace/id_ed25519.pub:1:ssh-ed25519 hit',
      '/workspace/id_ecdsa.pub:1:ecdsa-sha2 hit',
      '',
    ].join('\n');
    const exec = vi.fn().mockResolvedValue(processWithOutput(stdout));
    const tool = new GrepTool(createFakeKaos({ exec }), workspace);

    const result = await executeTool(tool, context({ pattern: 'hit', output_mode: 'content' }));

    const [, ...args] = exec.mock.calls[0] ?? [];
    expect(args).not.toContain('--glob !**/id_rsa[-_.]*');
    expect(args).not.toContain('!**/id_rsa[-_.]*');
    expect(args).not.toContain('!**/id_ed25519[-_.]*');
    expect(args).not.toContain('!**/id_ecdsa[-_.]*');
    expect(args).not.toContain('!**/id_rsa.pub');
    expect(args).not.toContain('!**/id_ed25519.pub');
    expect(args).not.toContain('!**/id_ecdsa.pub');
    expect(toolContentString(result)).toContain('id_rsa.pub:1:ssh-rsa hit');
    expect(toolContentString(result)).toContain('id_ed25519.pub:1:ssh-ed25519 hit');
    expect(toolContentString(result)).toContain('id_ecdsa.pub:1:ecdsa-sha2 hit');
    expect(toolContentString(result)).not.toContain('Filtered ');
  });

  it('filters sensitive files from content output and appends a warning', async () => {
    const stdout = [
      '/workspace/src/main.ts:10:hit',
      '/workspace/.env:1:SECRET=hit',
      '/workspace/.env:2:SECRET=hit',
      '/workspace/./.env:3:SECRET=hit',
      '/workspace/src/main.ts:11:hit',
      '',
    ].join('\n');
    const exec = vi.fn().mockResolvedValue(processWithOutput(stdout));
    const tool = new GrepTool(createFakeKaos({ exec }), workspace);

    const result = await executeTool(tool, context({ pattern: 'hit', output_mode: 'content' }));

    expect(exec).toHaveBeenCalledWith(
      '/mock/rg',
      ...CONTENT_RG_ARGS,
      '--with-filename',
      '-n',
      ...SENSITIVE_RG_ARGS,
      '--',
      'hit',
      '.',
    );
    expect(result.output).toContain('src/main.ts:10:hit');
    expect(result.output).toContain('src/main.ts:11:hit');
    expect(result.output).not.toContain('SECRET=hit');
    expect(result.output).toContain('Filtered 1 sensitive file(s): .env');
  });

  it('uses null-delimited content paths for sensitive filtering', async () => {
    const stdout =
      [
        nullRecord('/workspace/foo-10-/.aws/credentials', '1:SECRET=hit'),
        nullRecord('/workspace/foo:10:/.aws/credentials', '1:SECRET=hit'),
        nullRecord('/workspace/src/main.ts', '1:hit'),
      ].join('\n') + '\n';
    const exec = vi.fn().mockResolvedValue(processWithOutput(stdout));
    const tool = new GrepTool(createFakeKaos({ exec }), workspace);

    const result = await executeTool(tool, context({ pattern: 'hit', output_mode: 'content' }));

    expect(toolContentString(result)).toBe(
      [
        'src/main.ts:1:hit',
        'Filtered 2 sensitive file(s): foo-10-/.aws/credentials, foo:10:/.aws/credentials',
      ].join('\n'),
    );
  });

  it('reconstructs null-delimited content context separators for display', async () => {
    const stdout =
      [
        nullRecord('/workspace/src/main.ts', '1-before'),
        nullRecord('/workspace/src/main.ts', '2:hit'),
        nullRecord('/workspace/src/main.ts', '3-after'),
      ].join('\n') + '\n';
    const exec = vi.fn().mockResolvedValue(processWithOutput(stdout));
    const tool = new GrepTool(createFakeKaos({ exec }), workspace);

    const result = await executeTool(tool, context({ pattern: 'hit', output_mode: 'content', '-C': 1 }));

    expect(toolContentString(result)).toBe(
      ['src/main.ts-1-before', 'src/main.ts:2:hit', 'src/main.ts-3-after'].join('\n'),
    );
  });

  it('uses a colon for null-delimited content display when line numbers are disabled', async () => {
    const stdout = `${nullRecord('/workspace/src/main.ts', '123-hello')}\n`;
    const exec = vi.fn().mockResolvedValue(processWithOutput(stdout));
    const tool = new GrepTool(createFakeKaos({ exec }), workspace);

    const result = await executeTool(tool,
      context({ pattern: '123', output_mode: 'content', '-n': false }),
    );

    expect(toolContentString(result)).toBe('src/main.ts:123-hello');
  });

  it('passes through bracketed payload text in content and context lines unchanged', async () => {
    const stdout = [
      '/workspace/src/main.ts:1:[a bracketed payload]',
      '/workspace/src/main.ts-2-[a bracketed context payload]',
      '',
    ].join('\n');
    const exec = vi.fn().mockResolvedValue(processWithOutput(stdout));
    const tool = new GrepTool(createFakeKaos({ exec }), workspace);

    const result = await executeTool(tool, context({ pattern: 'hit', output_mode: 'content', '-C': 1 }));

    expect(exec).toHaveBeenCalledWith(
      '/mock/rg',
      ...CONTENT_RG_ARGS,
      '--with-filename',
      '-n',
      '-C',
      '1',
      ...SENSITIVE_RG_ARGS,
      '--',
      'hit',
      '.',
    );
    expect(toolContentString(result)).toBe(
      [
        'src/main.ts:1:[a bracketed payload]',
        'src/main.ts-2-[a bracketed context payload]',
      ].join('\n'),
    );
  });

  it('filters sensitive files even when content payloads contain bracketed text', async () => {
    const stdout = [
      '/workspace/.env:1:[a bracketed payload]',
      '/workspace/.env-2-[a bracketed context payload]',
      '--',
      '/workspace/src/main.ts:1:hit',
      '',
    ].join('\n');
    const exec = vi.fn().mockResolvedValue(processWithOutput(stdout));
    const tool = new GrepTool(createFakeKaos({ exec }), workspace);

    const result = await executeTool(tool, context({ pattern: 'hit', output_mode: 'content', '-C': 1 }));

    expect(toolContentString(result)).toBe(
      ['src/main.ts:1:hit', 'Filtered 1 sensitive file(s): .env'].join('\n'),
    );
  });

  it('preserves content lines that look like workspace paths when no grep path prefix is present', async () => {
    const exec = vi.fn().mockResolvedValue(processWithOutput('/workspace/not-a-path\n'));
    const tool = new GrepTool(createFakeKaos({ exec }), workspace);

    const result = await executeTool(tool, context({ pattern: 'workspace', output_mode: 'content' }));

    expect(exec).toHaveBeenCalledWith(
      '/mock/rg',
      ...CONTENT_RG_ARGS,
      '--with-filename',
      '-n',
      ...SENSITIVE_RG_ARGS,
      '--',
      'workspace',
      '.',
    );
    expect(result.output).toBe('/workspace/not-a-path');
  });

  it('uses the backend path class when filtering sensitive grep results', async () => {
    const stdout = [
      'C:\\workspace\\src\\main.ts:10:hit',
      'C:\\workspace\\.env:1:SECRET=hit',
      '',
    ].join('\n');
    const exec = vi.fn().mockResolvedValue(processWithOutput(stdout));
    const tool = new GrepTool(createFakeKaos({ exec, pathClass: () => 'win32' }), {
      workspaceDir: 'C:\\workspace',
      additionalDirs: [],
    });

    const result = await executeTool(tool, context({ pattern: 'hit', output_mode: 'content' }));

    expect(result.output).toContain('src/main.ts:10:hit');
    expect(result.output).not.toContain('SECRET=hit');
    expect(result.output).toContain('Filtered 1 sensitive file(s): .env');
  });

  it('uses the backend path class for Windows content output without line numbers', async () => {
    const stdout = [
      'C:\\workspace\\src\\main.ts:hit',
      'C:\\workspace\\.aws\\credentials:SECRET=hit',
      '',
    ].join('\n');
    const exec = vi.fn().mockResolvedValue(processWithOutput(stdout));
    const tool = new GrepTool(createFakeKaos({ exec, pathClass: () => 'win32' }), {
      workspaceDir: 'C:\\workspace',
      additionalDirs: [],
    });

    const result = await executeTool(tool,
      context({ pattern: 'hit', output_mode: 'content', '-n': false }),
    );

    expect(exec).toHaveBeenCalledWith(
      '/mock/rg',
      ...CONTENT_RG_ARGS,
      '--with-filename',
      '--field-context-separator',
      ':',
      ...SENSITIVE_RG_ARGS,
      '--',
      'hit',
      '.',
    );
    expect(toolContentString(result)).toBe(
      ['src/main.ts:hit', 'Filtered 1 sensitive file(s): .aws/credentials'].join('\n'),
    );
  });

  it('uses null-delimited Windows content paths for sensitive filtering', async () => {
    const stdout =
      [
        nullRecord('C:\\workspace\\foo-10-\\.aws\\credentials', '1:SECRET=hit'),
        nullRecord('C:\\workspace\\src\\main.ts', '1:hit'),
      ].join('\n') + '\n';
    const exec = vi.fn().mockResolvedValue(processWithOutput(stdout));
    const tool = new GrepTool(createFakeKaos({ exec, pathClass: () => 'win32' }), {
      workspaceDir: 'C:\\workspace',
      additionalDirs: [],
    });

    const result = await executeTool(tool, context({ pattern: 'hit', output_mode: 'content' }));

    expect(toolContentString(result)).toBe(
      ['src/main.ts:1:hit', 'Filtered 1 sensitive file(s): foo-10-/.aws/credentials'].join('\n'),
    );
  });

  it('filters sensitive context lines when content output omits line numbers', async () => {
    const stdout = [
      '/workspace/.env:SECRET before',
      '/workspace/.env:SECRET=hit',
      '/workspace/.env:SECRET after',
      '--',
      '/workspace/src/main.ts:before',
      '/workspace/src/main.ts:hit',
      '/workspace/src/main.ts:after',
      '',
    ].join('\n');
    const exec = vi.fn().mockResolvedValue(processWithOutput(stdout));
    const tool = new GrepTool(createFakeKaos({ exec }), workspace);

    const result = await executeTool(tool,
      context({ pattern: 'hit', output_mode: 'content', '-n': false, '-C': 1 }),
    );

    expect(exec).toHaveBeenCalledWith(
      '/mock/rg',
      ...CONTENT_RG_ARGS,
      '--with-filename',
      '--field-context-separator',
      ':',
      '-C',
      '1',
      ...SENSITIVE_RG_ARGS,
      '--',
      'hit',
      '.',
    );
    expect(toolContentString(result)).toBe(
      [
        'src/main.ts:before',
        'src/main.ts:hit',
        'src/main.ts:after',
        'Filtered 1 sensitive file(s): .env',
      ].join('\n'),
    );
  });

  it('filters Windows sensitive context lines when content output omits line numbers', async () => {
    const stdout = [
      'C:\\workspace\\.aws\\credentials:SECRET before',
      'C:\\workspace\\.aws\\credentials:SECRET=hit',
      'C:\\workspace\\.aws\\credentials:SECRET after',
      '--',
      'C:\\workspace\\src\\main.ts:before',
      'C:\\workspace\\src\\main.ts:hit',
      'C:\\workspace\\src\\main.ts:after',
      '',
    ].join('\n');
    const exec = vi.fn().mockResolvedValue(processWithOutput(stdout));
    const tool = new GrepTool(createFakeKaos({ exec, pathClass: () => 'win32' }), {
      workspaceDir: 'C:\\workspace',
      additionalDirs: [],
    });

    const result = await executeTool(tool,
      context({ pattern: 'hit', output_mode: 'content', '-n': false, '-C': 1 }),
    );

    expect(exec).toHaveBeenCalledWith(
      '/mock/rg',
      ...CONTENT_RG_ARGS,
      '--with-filename',
      '--field-context-separator',
      ':',
      '-C',
      '1',
      ...SENSITIVE_RG_ARGS,
      '--',
      'hit',
      '.',
    );
    expect(toolContentString(result)).toBe(
      [
        'src/main.ts:before',
        'src/main.ts:hit',
        'src/main.ts:after',
        'Filtered 1 sensitive file(s): .aws/credentials',
      ].join('\n'),
    );
  });

  it('explains when every grep result is filtered as sensitive', async () => {
    const stdout = ['/workspace/.env:1:SECRET=hit', '/workspace/.aws/credentials:2:hit', ''].join(
      '\n',
    );
    const exec = vi.fn().mockResolvedValue(processWithOutput(stdout));
    const tool = new GrepTool(createFakeKaos({ exec }), {
      workspaceDir: '/workspace',
      additionalDirs: [],
    });

    const result = await executeTool(tool, context({ pattern: 'hit', output_mode: 'content' }));

    expect(toolContentString(result)).toBe(
      [
        'No matches found',
        'Filtered 2 sensitive file(s): .env, .aws/credentials',
      ].join('\n'),
    );
  });

  it('normalizes content separators after filtering sensitive grep results', async () => {
    const stdout = [
      '/workspace/.env:1:SECRET=hit',
      '--',
      '/workspace/src/main.ts:10:hit',
      '--',
      '/workspace/.aws/credentials:1:hit',
      '--',
      '/workspace/src/other.ts:7:hit',
      '--',
      '/workspace/credentials:1:hit',
      '',
    ].join('\n');
    const exec = vi.fn().mockResolvedValue(processWithOutput(stdout));
    const tool = new GrepTool(createFakeKaos({ exec }), {
      workspaceDir: '/workspace',
      additionalDirs: [],
    });

    const result = await executeTool(tool, context({ pattern: 'hit', output_mode: 'content' }));

    const output = toolContentString(result);
    const content = output.split('\nFiltered ')[0] ?? output;
    expect(content).toBe(['src/main.ts:10:hit', '--', 'src/other.ts:7:hit'].join('\n'));
    expect(output).not.toContain('SECRET=hit');
    expect(output).toContain('Filtered 3 sensitive file(s): .env, .aws/credentials, credentials');
  });

  it('applies offset and head_limit after rg output is collected', async () => {
    const stdout = ['a.ts:1:hit', 'b.ts:2:hit', 'c.ts:3:hit', 'd.ts:4:hit', ''].join('\n');
    const tool = new GrepTool(
      createFakeKaos({ exec: vi.fn().mockResolvedValue(processWithOutput(stdout)) }),
      { workspaceDir: '/workspace', additionalDirs: [] },
    );

    const result = await executeTool(tool,
      context({ pattern: 'hit', output_mode: 'content', offset: 1, head_limit: 2 }),
    );

    expect(result.output).toContain('b.ts:2:hit');
    expect(result.output).toContain('c.ts:3:hit');
    expect(result.output).not.toContain('a.ts:1:hit');
    expect(result.output).toContain('Use offset=3 to see more');
  });

  it('limits grep output to 250 lines by default', async () => {
    const paths = Array.from({ length: 251 }, (_, index) => `/workspace/src/${String(index)}.ts`);
    const displayPaths = Array.from({ length: 251 }, (_, index) => `src/${String(index)}.ts`);
    const stdout = [...paths, ''].join('\n');
    const tool = new GrepTool(
      createFakeKaos({ exec: vi.fn().mockResolvedValue(processWithOutput(stdout)) }),
      { workspaceDir: '/workspace', additionalDirs: [] },
    );

    const result = await executeTool(tool, context({ pattern: 'hit' }));
    const output = toolContentString(result);
    const lines = output.split('\n');

    expect(lines.slice(0, 250)).toEqual(displayPaths.slice(0, 250));
    expect(output).not.toContain(displayPaths[250]);
    expect(output).toContain(
      'Results truncated to 250 lines (total: 251). Use offset=250 to see more.',
    );
  });

  it('treats head_limit zero as unlimited', async () => {
    const paths = Array.from({ length: 251 }, (_, index) => `/workspace/src/${String(index)}.ts`);
    const displayPaths = Array.from({ length: 251 }, (_, index) => `src/${String(index)}.ts`);
    const stdout = [...paths, ''].join('\n');
    const tool = new GrepTool(
      createFakeKaos({ exec: vi.fn().mockResolvedValue(processWithOutput(stdout)) }),
      { workspaceDir: '/workspace', additionalDirs: [] },
    );

    const result = await executeTool(tool, context({ pattern: 'hit', head_limit: 0 }));
    const output = toolContentString(result);

    expect(output.split('\n')).toEqual(displayPaths);
    expect(output).not.toContain('Results truncated');
  });

  it('parses null-delimited files_with_matches output', async () => {
    const stdout = nullRecord('/workspace/src/main.ts') + nullRecord('/workspace/.env');
    const tool = new GrepTool(
      createFakeKaos({ exec: vi.fn().mockResolvedValue(processWithOutput(stdout)) }),
      { workspaceDir: '/workspace', additionalDirs: [] },
    );

    const result = await executeTool(tool, context({ pattern: 'hit' }));

    expect(toolContentString(result)).toBe(
      ['src/main.ts', 'Filtered 1 sensitive file(s): .env'].join('\n'),
    );
  });

  it('returns an error when grep times out without partial output', async () => {
    vi.useFakeTimers();
    const proc = processThatExitsOnKill('');
    const exec = vi.fn().mockResolvedValue(proc);
    const tool = new GrepTool(createFakeKaos({ exec }), workspace);

    const resultPromise = executeTool(tool, context({ pattern: 'slow' }));
    await vi.advanceTimersByTimeAsync(20_000);
    const result = await resultPromise;

    expect(result).toEqual({
      isError: true,
      output: 'Grep timed out after 20s. Try a more specific path or pattern.',
      runtimeId: 'local',
    });
    expect(proc.kill).toHaveBeenCalledWith('SIGTERM');
  });

  it('returns partial grep output when timeout produced usable stdout', async () => {
    vi.useFakeTimers();
    const proc = processThatExitsOnKill('/workspace/src/a.ts\n');
    const exec = vi.fn().mockResolvedValue(proc);
    const tool = new GrepTool(createFakeKaos({ exec }), workspace);

    const resultPromise = executeTool(tool, context({ pattern: 'slow' }));
    await vi.advanceTimersByTimeAsync(20_000);
    const result = await resultPromise;

    expect(toolContentString(result)).toBe(
      ['src/a.ts', 'Grep timed out after 20s; partial results returned.'].join('\n'),
    );
    expect(proc.kill).toHaveBeenCalledWith('SIGTERM');
  });

  it('drops incomplete trailing stdout records after timeout', async () => {
    vi.useFakeTimers();
    const proc = processThatExitsOnKill('/workspace/src/a.ts\n/workspace/src/partial.ts');
    const exec = vi.fn().mockResolvedValue(proc);
    const tool = new GrepTool(createFakeKaos({ exec }), workspace);

    const resultPromise = executeTool(tool, context({ pattern: 'slow' }));
    await vi.advanceTimersByTimeAsync(20_000);
    const result = await resultPromise;

    expect(toolContentString(result)).toBe(
      ['src/a.ts', 'Grep timed out after 20s; partial results returned.'].join('\n'),
    );
  });

  it('drops incomplete trailing null-delimited files_with_matches records after timeout', async () => {
    vi.useFakeTimers();
    const stdout = `${nullRecord('/workspace/src/a.ts')}/workspace/src/partial.ts`;
    const proc = processThatExitsOnKill(stdout);
    const exec = vi.fn().mockResolvedValue(proc);
    const tool = new GrepTool(createFakeKaos({ exec }), workspace);

    const resultPromise = executeTool(tool, context({ pattern: 'slow' }));
    await vi.advanceTimersByTimeAsync(20_000);
    const result = await resultPromise;

    expect(toolContentString(result)).toBe(
      ['src/a.ts', 'Grep timed out after 20s; partial results returned.'].join('\n'),
    );
  });

  it('drops incomplete trailing null-delimited content records after timeout', async () => {
    vi.useFakeTimers();
    const stdout = `${nullRecord('/workspace/src/a.ts', '1:hit')}\n${nullRecord(
      '/workspace/src/partial.ts',
      '2:hit',
    )}`;
    const proc = processThatExitsOnKill(stdout);
    const exec = vi.fn().mockResolvedValue(proc);
    const tool = new GrepTool(createFakeKaos({ exec }), workspace);

    const resultPromise = executeTool(tool, context({ pattern: 'slow', output_mode: 'content' }));
    await vi.advanceTimersByTimeAsync(20_000);
    const result = await resultPromise;

    expect(toolContentString(result)).toBe(
      ['src/a.ts:1:hit', 'Grep timed out after 20s; partial results returned.'].join('\n'),
    );
  });

  it('keeps complete null-delimited context separators when timeout drops a trailing record', async () => {
    vi.useFakeTimers();
    const stdout = [
      nullRecord('/workspace/src/a.ts', '1:hit'),
      '--\r',
      nullRecord('/workspace/src/b.ts', '2:hit'),
      '--',
      nullRecord('/workspace/src/c.ts', '3:hit'),
    ].join('\n');
    const proc = processThatExitsOnKill(
      `${stdout}\n${nullRecord('/workspace/src/partial.ts', '4:hit')}`,
    );
    const exec = vi.fn().mockResolvedValue(proc);
    const tool = new GrepTool(createFakeKaos({ exec }), workspace);

    const resultPromise = executeTool(tool, context({ pattern: 'slow', output_mode: 'content' }));
    await vi.advanceTimersByTimeAsync(20_000);
    const result = await resultPromise;

    expect(toolContentString(result)).toBe(
      [
        'src/a.ts:1:hit',
        '--',
        'src/b.ts:2:hit',
        '--',
        'src/c.ts:3:hit',
        'Grep timed out after 20s; partial results returned.',
      ].join('\n'),
    );
  });

  it('drops incomplete trailing stdout lines after buffer truncation', async () => {
    const maxOutputBytes = 10 * 1024 * 1024;
    const completeLine = '/workspace/src/a.ts:1:hit';
    const displayedCompleteLine = 'src/a.ts:1:hit';
    const partialLine = '/workspace/src/partial.ts:2:hit';
    const stdout = `${completeLine}\n${partialLine}${'x'.repeat(maxOutputBytes)}`;
    const tool = new GrepTool(
      createFakeKaos({ exec: vi.fn().mockResolvedValue(processWithOutput(stdout)) }),
      { workspaceDir: '/workspace', additionalDirs: [] },
    );

    const result = await executeTool(tool, context({ pattern: 'hit', output_mode: 'content' }));

    expect(toolContentString(result)).toBe(
      [
        displayedCompleteLine,
        '[Output truncated at 10485760 bytes of rg output; the result set is incomplete.]',
      ].join('\n'),
    );
  });

  it('does not report a miss when the first rg record exceeds the output cap', async () => {
    const stdout = `/workspace/src/a.ts:1:hit${'x'.repeat(10 * 1024 * 1024)}\n`;
    const tool = new GrepTool(createFakeKaos({ exec: async () => processWithOutput(stdout) }), workspace);
    const result = await executeTool(tool, context({ pattern: 'hit', output_mode: 'content' }));
    expect(result.output).toContain('Output truncated at');
    expect(result.output).not.toContain('No matches found');
  });

  it('marks pagination totals as partial when rg output hit the byte cap', async () => {
    const line = (i: number) => `/workspace/src/f${String(i)}.ts:1:${'x'.repeat(11_000)}`;
    const stdout = `${Array.from({ length: 1000 }, (_, i) => line(i)).join('\n')}\n`;
    const tool = new GrepTool(
      createFakeKaos({ exec: vi.fn().mockResolvedValue(processWithOutput(stdout)) }),
      { workspaceDir: '/workspace', additionalDirs: [] },
    );

    const result = await executeTool(tool,
      context({ pattern: 'hit', output_mode: 'content', head_limit: 2 }),
    );

    const output = toolContentString(result);
    expect(output).toMatch(
      /Results truncated to 2 lines \(total: \d+ of a partial result set\)\. Use offset=2 to see more\./,
    );
    expect(output).toContain('the result set is incomplete');
  });

  it('summarizes count output across all non-sensitive results', async () => {
    const stdout = ['/workspace/src/a.ts:3', '/workspace/src/b.ts:7', ''].join('\n');
    const tool = new GrepTool(
      createFakeKaos({ exec: vi.fn().mockResolvedValue(processWithOutput(stdout)) }),
      { workspaceDir: '/workspace', additionalDirs: [] },
    );

    const result = await executeTool(tool, context({ pattern: 'hit', output_mode: 'count_matches' }));

    expect(toolContentString(result)).toBe(
      ['Found 10 total occurrences across 2 files.', 'src/a.ts:3', 'src/b.ts:7'].join('\n'),
    );
  });

  it('parses null-delimited count output before sensitive filtering and summary', async () => {
    const stdout =
      [nullRecord('/workspace/src/a.ts', '3'), nullRecord('/workspace/.env', '99')].join('\n') +
      '\n';
    const tool = new GrepTool(
      createFakeKaos({ exec: vi.fn().mockResolvedValue(processWithOutput(stdout)) }),
      { workspaceDir: '/workspace', additionalDirs: [] },
    );

    const result = await executeTool(tool, context({ pattern: 'hit', output_mode: 'count_matches' }));

    expect(toolContentString(result)).toBe(
      [
        'Found 3 total non-sensitive occurrences across 1 file.',
        'src/a.ts:3',
        'Filtered 1 sensitive file(s): .env',
      ].join('\n'),
    );
  });

  it('summarizes count output before pagination and after sensitive filtering', async () => {
    const stdout = [
      '/workspace/src/a.ts:3',
      '/workspace/.env:99',
      '/workspace/src/b.ts:7',
      '/workspace/src/c.ts:1',
      '',
    ].join('\n');
    const tool = new GrepTool(
      createFakeKaos({ exec: vi.fn().mockResolvedValue(processWithOutput(stdout)) }),
      { workspaceDir: '/workspace', additionalDirs: [] },
    );

    const result = await executeTool(tool,
      context({ pattern: 'hit', output_mode: 'count_matches', head_limit: 2 }),
    );

    expect(toolContentString(result)).toBe(
      [
        'Found 11 total non-sensitive occurrences across 3 files.',
        'Results truncated to 2 lines (total: 3). Use offset=2 to see more.',
        'src/a.ts:3',
        'src/b.ts:7',
        'Filtered 1 sensitive file(s): .env',
      ].join('\n'),
    );
  });

  it('keeps the count summary as the first line so a later char cap cannot drop it', async () => {
    const fileCount = 5000;
    const stdout =
      Array.from({ length: fileCount }, (_, i) => `/workspace/f${String(i)}.txt:3`).join('\n') + '\n';
    const tool = new GrepTool(
      createFakeKaos({ exec: vi.fn().mockResolvedValue(processWithOutput(stdout)) }),
      { workspaceDir: '/workspace', additionalDirs: [] },
    );

    const result = await executeTool(tool,
      context({ pattern: 'hit', output_mode: 'count_matches', head_limit: 0 }),
    );

    const output = toolContentString(result);
    const summary = `Found ${String(fileCount * 3)} total occurrences across ${String(fileCount)} files.`;
    expect(output.startsWith(summary)).toBe(true);
    expect(output).toContain(`f${String(fileCount - 1)}.txt:3`);
  });

  it('does not add a zero count summary when every count result is sensitive', async () => {
    const stdout = ['/workspace/.env:3', '/workspace/.aws/credentials:7', ''].join('\n');
    const tool = new GrepTool(
      createFakeKaos({ exec: vi.fn().mockResolvedValue(processWithOutput(stdout)) }),
      { workspaceDir: '/workspace', additionalDirs: [] },
    );

    const result = await executeTool(tool, context({ pattern: 'hit', output_mode: 'count_matches' }));

    expect(toolContentString(result)).toBe(
      [
        'No matches found',
        'Filtered 2 sensitive file(s): .env, .aws/credentials',
      ].join('\n'),
    );
  });

  it('forces filename in count_matches argv so single-file searches stay consistent', async () => {
    const stdout = `${nullRecord('/workspace/src/only.ts', '25850')}\n`;
    const exec = vi.fn().mockResolvedValue(processWithOutput(stdout));
    const tool = new GrepTool(createFakeKaos({ exec }), workspace);

    const result = await executeTool(tool,
      context({
        pattern: 'yyyy',
        path: '/workspace/src/only.ts',
        output_mode: 'count_matches',
      }),
    );

    expect(exec).toHaveBeenCalledWith(
      '/mock/rg',
      ...DEFAULT_RG_ARGS,
      '--count-matches',
      '--with-filename',
      ...SENSITIVE_RG_ARGS,
      '--',
      'yyyy',
      '/workspace/src/only.ts',
    );
    expect(toolContentString(result)).toBe(
      ['Found 25850 total occurrences across 1 file.', 'src/only.ts:25850'].join('\n'),
    );
  });

  it('surfaces ripgrep parse errors with stderr detail', async () => {
    const stderr = 'rg: regex parse error:\nerror: unclosed character class\n';
    const exec = vi.fn().mockResolvedValue(processWithOutput('', stderr, 2));
    const tool = new GrepTool(createFakeKaos({ exec }), workspace);

    const result = await executeTool(tool, context({ pattern: '[' }));

    expect(result).toMatchObject({ isError: true });
    expect(result.output).toContain('Failed to grep: error: unclosed character class');
    expect(result.output).toContain('ripgrep stderr:');
    expect(exec).toHaveBeenCalledTimes(1);
  });

  it('surfaces ripgrep failures even when stderr is empty', async () => {
    const exec = vi.fn().mockResolvedValue(processWithOutput('', '', 2));
    const tool = new GrepTool(createFakeKaos({ exec }), workspace);

    const result = await executeTool(tool, context({ pattern: 'hit' }));

    expect(result).toEqual({ isError: true, output: 'Failed to grep: ripgrep exited with code 2', runtimeId: 'local' });
  });

  it('marks ripgrep stderr as truncated when error output exceeds the cap', async () => {
    const maxOutputBytes = 10 * 1024 * 1024;
    const stderr = `error: very large failure\n${'x'.repeat(maxOutputBytes)}`;
    const exec = vi.fn().mockResolvedValue(processWithOutput('', stderr, 2));
    const tool = new GrepTool(createFakeKaos({ exec }), workspace);

    const result = await executeTool(tool, context({ pattern: 'hit' }));

    expect(result).toMatchObject({ isError: true });
    expect(result.output).toContain('Failed to grep: error: very large failure');
    expect(result.output).toContain('[stderr truncated at 10485760 bytes]');
  });

  it('returns a locator error when ripgrep cannot be resolved', async () => {
    vi.mocked(ensureRgPath).mockRejectedValueOnce(new Error('download failed'));
    const exec = vi.fn();
    const tool = new GrepTool(createFakeKaos({ exec }), workspace);

    const result = await executeTool(tool, context({ pattern: 'hit' }));

    expect(result).toEqual({ isError: true, output: 'rg unavailable: download failed', runtimeId: 'local' });
    expect(exec).not.toHaveBeenCalled();
  });

  it('tracks when grep uses a non-system ripgrep fallback', async () => {
    vi.mocked(ensureRgPath).mockResolvedValueOnce({
      path: '/mock/rg',
      source: 'share-bin-downloaded',
    });
    const records: TelemetryRecord[] = [];
    const exec = vi.fn().mockResolvedValue(processWithOutput('/workspace/src/a.ts\n'));
    const tool = new GrepTool(createFakeKaos({ exec }), workspace, recordingTelemetry(records));

    const result = await executeTool(tool, context({ pattern: 'hit' }));

    expect(result.isError).not.toBe(true);
    expect(records).toEqual([
      {
        event: 'grep_tool_rg_fallback',
        properties: { source: 'share-bin-downloaded', outcome: 'resolved' },
      },
    ]);
  });

  it('returns an install hint when spawning the resolved ripgrep path hits ENOENT', async () => {
    const error = Object.assign(new Error('spawn /mock/rg ENOENT'), { code: 'ENOENT' });
    const exec = vi.fn().mockRejectedValue(error);
    const tool = new GrepTool(createFakeKaos({ exec }), workspace);

    const result = await executeTool(tool, context({ pattern: 'hit' }));

    expect(result).toEqual({
      isError: true,
      output: 'rg unavailable: spawn /mock/rg ENOENT',
      runtimeId: 'local',
    });
  });

  it('returns generic spawn errors from kaos.exec', async () => {
    const exec = vi.fn().mockRejectedValue(new Error('permission denied'));
    const tool = new GrepTool(createFakeKaos({ exec }), workspace);

    const result = await executeTool(tool, context({ pattern: 'hit' }));

    expect(result).toEqual({ isError: true, output: 'permission denied', runtimeId: 'local' });
  });

  it('aborts while resolving the ripgrep path without spawning', async () => {
    const controller = new AbortController();
    const exec = vi.fn();
    vi.mocked(ensureRgPath).mockImplementationOnce((_probe, { signal: locatorSignal } = {}) => {
      expect(locatorSignal).toBe(controller.signal);
      return new Promise((_resolve, reject) => {
        const rejectAbort = (): void => {
          const error = new Error('Aborted');
          error.name = 'AbortError';
          reject(error);
        };
        if (locatorSignal?.aborted === true) {
          rejectAbort();
          return;
        }
        locatorSignal?.addEventListener('abort', rejectAbort, { once: true });
      });
    });
    const tool = new GrepTool(createFakeKaos({ exec }), workspace);

    const execution = await tool.resolveExecution({ pattern: 'hit' });
    if (execution.isError === true) throw new Error('Expected runnable Grep tool');
    const resultPromise = execution.execute(context({ pattern: 'hit' }, controller.signal));
    controller.abort();
    const result = await Promise.race([
      resultPromise,
      new Promise<'timed out'>((resolve) => {
        setTimeout(() => {
          resolve('timed out');
        }, 50);
      }),
    ]);

    expect(result).toEqual({ isError: true, output: 'Grep aborted', runtimeId: 'local' });
    expect(exec).not.toHaveBeenCalled();
  });

  it('includes lines before the match for -B without -C', async () => {
    const stdout = [
      '/workspace/src/a.ts-1-pre1',
      '/workspace/src/a.ts-2-pre2',
      '/workspace/src/a.ts:3:TestClass match',
      '',
    ].join('\n');
    const exec = vi.fn().mockResolvedValue(processWithOutput(stdout));
    const tool = new GrepTool(createFakeKaos({ exec }), workspace);

    const result = await executeTool(tool,
      context({ pattern: 'TestClass', output_mode: 'content', '-B': 2 }),
    );

    expect(exec).toHaveBeenCalledWith(
      '/mock/rg',
      ...CONTENT_RG_ARGS,
      '--with-filename',
      '-n',
      '-B',
      '2',
      ...SENSITIVE_RG_ARGS,
      '--',
      'TestClass',
      '.',
    );
    expect(toolContentString(result)).toContain('TestClass');
    expect(toolContentString(result)).toContain('pre1');
    expect(toolContentString(result)).toContain('pre2');
  });

  it('includes lines after the match for -A without -C', async () => {
    const stdout = [
      '/workspace/src/a.ts:3:TestClass match',
      '/workspace/src/a.ts-4-post1',
      '/workspace/src/a.ts-5-post2',
      '',
    ].join('\n');
    const exec = vi.fn().mockResolvedValue(processWithOutput(stdout));
    const tool = new GrepTool(createFakeKaos({ exec }), workspace);

    const result = await executeTool(tool,
      context({ pattern: 'TestClass', output_mode: 'content', '-A': 2 }),
    );

    expect(exec).toHaveBeenCalledWith(
      '/mock/rg',
      ...CONTENT_RG_ARGS,
      '--with-filename',
      '-n',
      '-A',
      '2',
      ...SENSITIVE_RG_ARGS,
      '--',
      'TestClass',
      '.',
    );
    expect(toolContentString(result)).toContain('post1');
    expect(toolContentString(result)).toContain('post2');
  });

  it('appends the count-mode summary and pagination to the model-visible output', async () => {
    const counts = Array.from(
      { length: 10 },
      (_, i) => `/workspace/f${String(i)}.txt:3`,
    );
    const stdout = `${counts.join('\n')}\n`;
    const exec = vi.fn().mockResolvedValue(processWithOutput(stdout));
    const tool = new GrepTool(createFakeKaos({ exec }), {
      workspaceDir: '/workspace',
      additionalDirs: [],
    });

    const result = await executeTool(tool,
      context({ pattern: 'word', output_mode: 'count_matches', head_limit: 3 }),
    );

    const output = toolContentString(result);
    const dataLines = output.split('\n').filter((line) => /^f\d+\.txt:3$/.test(line));
    expect(dataLines).toHaveLength(3);
    expect(output).toContain('Found 30 total occurrences across 10 files.');
    expect(output).toContain('Results truncated to 3 lines (total: 10). Use offset=3 to see more.');
  });

  it('truncates extremely long rg output with a byte-level safety cap message', async () => {
    const longLine = '/workspace/big.txt:1:' + 'x'.repeat(100);
    const stdout = `${Array.from({ length: 100_000 }, () => longLine).join('\n')}\n`;
    const exec = vi.fn().mockResolvedValue(processWithOutput(stdout));
    const tool = new GrepTool(createFakeKaos({ exec }), workspace);

    const result = await executeTool(tool,
      context({ pattern: 'match', output_mode: 'content', head_limit: 0 }),
    );

    expect(result.output).toContain('the result set is incomplete');
    expect(result.output).toContain('Output truncated at');
  });

  it('matches a pattern spanning a newline when multiline is set', async () => {
    const stdout = [
      "/workspace/multiline.py:2:    '''This is a",
      "/workspace/multiline.py:3:    multiline docstring'''",
      '',
    ].join('\n');
    const exec = vi.fn().mockResolvedValue(processWithOutput(stdout));
    const tool = new GrepTool(createFakeKaos({ exec }), workspace);

    const result = await executeTool(tool,
      context({
        pattern: String.raw`This is a\n    multiline`,
        output_mode: 'content',
        multiline: true,
      }),
    );

    expect(exec).toHaveBeenCalledWith(
      '/mock/rg',
      ...CONTENT_RG_ARGS,
      '--with-filename',
      '-n',
      '-U',
      '--multiline-dotall',
      ...SENSITIVE_RG_ARGS,
      '--',
      String.raw`This is a\n    multiline`,
      '.',
    );
    expect(toolContentString(result)).toContain('This is a');
    expect(toolContentString(result)).toContain('multiline');
  });

  it('reports a descriptive failure when the regex is unparseable', async () => {
    const stderr =
      'rg: regex parse error:\n    "[invalid"\n     ^\nerror: unclosed character class\n';
    const exec = vi.fn().mockResolvedValue(processWithOutput('', stderr, 2));
    const tool = new GrepTool(createFakeKaos({ exec }), workspace);

    const result = await executeTool(tool,
      context({ pattern: '[invalid', output_mode: 'files_with_matches' }),
    );

    expect(result).toMatchObject({ isError: true });
    expect(result.output).toContain('Failed to grep');
  });

  it('returns content when searching a single file path', async () => {
    const exec = vi
      .fn()
      .mockResolvedValue(processWithOutput('/workspace/target.py:1:hello world\n'));
    const tool = new GrepTool(createFakeKaos({ exec }), workspace);

    const result = await executeTool(tool,
      context({ pattern: 'hello', path: '/workspace/target.py', output_mode: 'content' }),
    );

    expect(exec).toHaveBeenCalledWith(
      '/mock/rg',
      ...CONTENT_RG_ARGS,
      '--with-filename',
      '-n',
      ...SENSITIVE_RG_ARGS,
      '--',
      'hello',
      '/workspace/target.py',
    );
    expect(toolContentString(result)).toContain('hello');
    expect(toolContentString(result).trim().length).toBeGreaterThan(0);
  });

  it('returns a clean no-match result when offset exceeds total entries', async () => {
    const exec = vi.fn().mockResolvedValue(processWithOutput('/workspace/only.txt\n'));
    const tool = new GrepTool(createFakeKaos({ exec }), workspace);

    const result = await executeTool(tool,
      context({ pattern: 'data', output_mode: 'files_with_matches', offset: 100 }),
    );

    expect(result.isError).toBeFalsy();
    expect(toolContentString(result)).toContain('No');
    expect(toolContentString(result)).toContain('matches found');
  });

  it('emits line numbers by default in content mode', async () => {
    const exec = vi.fn().mockResolvedValue(processWithOutput('/workspace/a.txt:1:hello\n'));
    const tool = new GrepTool(createFakeKaos({ exec }), workspace);

    await executeTool(tool, context({ pattern: 'hello', output_mode: 'content' }));

    const flags = exec.mock.calls[0] as string[];
    expect(flags).toContain('-n');
  });

  it('drops the line-number column when "-n" is explicitly false', async () => {
    const exec = vi.fn().mockResolvedValue(processWithOutput('/workspace/a.txt:hello\n'));
    const tool = new GrepTool(createFakeKaos({ exec }), workspace);

    const result = await executeTool(tool,
      context({ pattern: 'hello', output_mode: 'content', '-n': false }),
    );

    const flags = exec.mock.calls[0] as string[];
    expect(flags).not.toContain('-n');
    const output = toolContentString(result);
    for (const line of output.split('\n')) {
      if (line.trim() === '' || line.startsWith('--')) continue;
      expect(line.split(':')).toHaveLength(2);
    }
  });

  it('maps schema flags onto ripgrep equivalents and tilde-expands ~ in path', async () => {
    const exec = vi.fn().mockResolvedValue(processWithOutput('/workspace/a.ts:1:hello\n'));
    const tool = new GrepTool(createFakeKaos({ exec }), workspace);

    await executeTool(tool,
      context({
        pattern: 'test',
        path: '/workspace',
        output_mode: 'content',
        '-i': true,
        multiline: true,
        '-B': 2,
        '-A': 3,
        '-C': 1,
        '-n': true,
        glob: '*.py',
        type: 'py',
      }),
    );

    const flags = exec.mock.calls[0] as string[];
    expect(flags).toContain('-i');
    expect(flags).toContain('-U');
    expect(flags).toContain('--multiline-dotall');
    expect(flags).toContain('-C');
    expect(flags).toContain('-n');
    expect(flags).toContain('--glob');
    expect(flags).toContain('*.py');
    expect(flags).toContain('--type');
    expect(flags).toContain('py');
    const ddIdx = flags.indexOf('--');
    expect(flags[ddIdx + 1]).toBe('test');
    expect(flags[ddIdx + 2]).toBe('/workspace');

    const homeTool = new GrepTool(
      createFakeKaos({ exec, gethome: () => '/home/test' }),
      { workspaceDir: '/home/test', additionalDirs: [] },
    );
    exec.mockClear();
    await executeTool(homeTool, context({ pattern: 'x', path: '~/foo' }));
    const expanded = exec.mock.calls[0] as string[];
    expect(expanded.at(-1)).toBe('/home/test/foo');
  });

  it('preserves the sensitive-filter warning when every match is sensitive', async () => {
    const exec = vi
      .fn()
      .mockResolvedValue(processWithOutput('/workspace/.env\n'));
    const tool = new GrepTool(createFakeKaos({ exec }), {
      workspaceDir: '/workspace',
      additionalDirs: [],
    });

    const result = await executeTool(tool,
      context({ pattern: 'ONLY_IN_ENV', output_mode: 'files_with_matches' }),
    );

    const output = toolContentString(result);
    expect(output).toContain('No matches found');
    expect(output).toContain('Filtered 1 sensitive file(s): .env');
  });

  it('does not flag .env.example as sensitive', async () => {
    const exec = vi
      .fn()
      .mockResolvedValue(processWithOutput('/workspace/.env.example\n'));
    const tool = new GrepTool(createFakeKaos({ exec }), {
      workspaceDir: '/workspace',
      additionalDirs: [],
    });

    const result = await executeTool(tool,
      context({ pattern: 'API_KEY', output_mode: 'files_with_matches' }),
    );

    const output = toolContentString(result);
    expect(output).toContain('.env.example');
    expect(output).not.toContain('Filtered');
  });

  it('strips workspace prefix from rg output across record kinds (posix)', async () => {
    const stdout = [
      '/workspace/src/a.py:42:code',
      '/workspace/src/b.py-41-context',
      '--',
      '',
    ].join('\n');
    const exec = vi.fn().mockResolvedValue(processWithOutput(stdout));
    const tool = new GrepTool(createFakeKaos({ exec }), {
      workspaceDir: '/workspace',
      additionalDirs: [],
    });

    const result = await executeTool(tool, context({ pattern: 'code', output_mode: 'content' }));

    const lines = toolContentString(result).split('\n');
    expect(lines[0]).toBe('src/a.py:42:code');
    expect(lines[1]).toBe('src/b.py-41-context');
  });

  it('strips workspace prefix from rg output across record kinds (win32)', async () => {
    const stdout = [
      'C:\\repo\\src\\a.py:42:code',
      'C:\\repo\\src\\b.py-41-context',
      '--',
      '',
    ].join('\n');
    const exec = vi.fn().mockResolvedValue(processWithOutput(stdout));
    const tool = new GrepTool(
      createFakeKaos({ exec, pathClass: () => 'win32' }),
      { workspaceDir: 'C:\\repo', additionalDirs: [] },
    );

    const result = await executeTool(tool, context({ pattern: 'code', output_mode: 'content' }));

    const lines = toolContentString(result).split('\n');
    expect(lines[0]).toBe('src/a.py:42:code');
    expect(lines[1]).toBe('src/b.py-41-context');
  });

  it('passes lines through unchanged when path is not under the workspace', async () => {
    const stdout = '/other/path/file.py:1:hit\n--\n';
    const exec = vi.fn().mockResolvedValue(processWithOutput(stdout));
    const tool = new GrepTool(createFakeKaos({ exec }), {
      workspaceDir: '/home/user/project',
      additionalDirs: [],
    });

    const result = await executeTool(tool, context({ pattern: 'hit', output_mode: 'content' }));

    const lines = toolContentString(result).split('\n');
    expect(lines[0]).toBe('/other/path/file.py:1:hit');
  });

  it('treats a trailing-slash workspace dir the same as one without', async () => {
    const withSep = new GrepTool(
      createFakeKaos({ exec: vi.fn().mockResolvedValue(processWithOutput('/tmp/dir/file.py\n')) }),
      { workspaceDir: '/tmp/dir/', additionalDirs: [] },
    );
    const noSep = new GrepTool(
      createFakeKaos({ exec: vi.fn().mockResolvedValue(processWithOutput('/tmp/dir/file.py\n')) }),
      { workspaceDir: '/tmp/dir', additionalDirs: [] },
    );

    const withSepResult = await executeTool(withSep,
      context({ pattern: 'x', output_mode: 'files_with_matches' }),
    );
    const noSepResult = await executeTool(noSep,
      context({ pattern: 'x', output_mode: 'files_with_matches' }),
    );

    expect(toolContentString(withSepResult)).toContain('file.py');
    expect(toolContentString(noSepResult)).toContain('file.py');
    expect(toolContentString(withSepResult)).not.toContain('/tmp/dir/file.py');
    expect(toolContentString(noSepResult)).not.toContain('/tmp/dir/file.py');
  });

  it('does not strip a workspace dir prefix when it would match a sibling name', async () => {
    const stdout = ['/tmp/abc/file.py', '/tmp/a/file.py', ''].join('\n');
    const exec = vi.fn().mockResolvedValue(processWithOutput(stdout));
    const tool = new GrepTool(createFakeKaos({ exec }), {
      workspaceDir: '/tmp/a',
      additionalDirs: [],
    });

    const result = await executeTool(tool,
      context({ pattern: 'x', output_mode: 'files_with_matches' }),
    );
    const output = toolContentString(result);
    expect(output).toContain('/tmp/abc/file.py');
    expect(output).toContain('file.py');
    expect(output.split('\n')).toEqual(expect.arrayContaining(['file.py', '/tmp/abc/file.py']));
  });

  it('relativizes a single-file absolute path against the workspace dir', async () => {
    const exec = vi
      .fn()
      .mockResolvedValue(processWithOutput('/workspace/target.py:1:foo\n'));
    const tool = new GrepTool(createFakeKaos({ exec }), {
      workspaceDir: '/workspace',
      additionalDirs: [],
    });

    const result = await executeTool(tool,
      context({ pattern: 'foo', path: '/workspace/target.py', output_mode: 'content' }),
    );

    const output = toolContentString(result);
    for (const line of output.split('\n')) {
      if (line.trim() === '' || line.startsWith('--')) continue;
      expect(line.startsWith('/')).toBe(false);
    }
    expect(output).toContain('target.py');
  });

  it('filters sensitive .env inside a hyphenated subdirectory in content mode', async () => {
    const stdout = [
      '/workspace/my-project/.env:1:SECRET=leaked',
      '/workspace/my-project/.env-2-context',
      '--',
      '/workspace/safe.txt:1:SECRET=ok',
      '',
    ].join('\n');
    const exec = vi.fn().mockResolvedValue(processWithOutput(stdout));
    const tool = new GrepTool(createFakeKaos({ exec }), {
      workspaceDir: '/workspace',
      additionalDirs: [],
    });

    const result = await executeTool(tool,
      context({ pattern: 'SECRET', output_mode: 'content', '-C': 1 }),
    );

    const output = toolContentString(result);
    expect(output).toContain('safe.txt');
    expect(output).not.toContain('leaked');
    expect(output).toContain('Filtered');
    expect(output).toContain('my-project/.env');
  });

  it('aborts and kills ripgrep after the process has spawned', async () => {
    const controller = new AbortController();
    const proc = processThatExitsOnKill('/workspace/src/a.ts\n');
    const exec = vi.fn(async () => {
      controller.abort();
      return proc;
    });
    const tool = new GrepTool(createFakeKaos({ exec }), workspace);

    const result = await executeTool(tool, context({ pattern: 'hit' }, controller.signal));

    expect(result).toEqual({ isError: true, output: 'Grep aborted', runtimeId: 'local' });
    expect(exec).toHaveBeenCalledTimes(1);
    expect(proc.kill).toHaveBeenCalledWith('SIGTERM');
  });

  it('returns an abort error without spawning when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const exec = vi.fn();
    const tool = new GrepTool(createFakeKaos({ exec }), workspace);

    const result = await executeTool(tool, context({ pattern: 'hit' }, controller.signal));

    expect(result).toEqual({ isError: true, output: 'Aborted before search started', runtimeId: 'local' });
    expect(exec).not.toHaveBeenCalled();
  });

  it('runs ripgrep inside a searched directory and reports paths relative to the working directory', async () => {
    const spawn = vi.fn(async () => processWithOutput(nullRecord('./src/a.ts')));
    const stat = vi.fn(async (): Promise<HostFileStat> => ({ isFile: false, isDirectory: true, size: 0 }));
    const tool = new GrepTool(createFakeKaos({ spawn, stat }), workspace);

    const result = await executeTool(tool, context({ pattern: 'hit', path: 'pkg', glob: '/workspace/pkg/src/**' }));

    expect(spawn).toHaveBeenCalledWith(
      '/mock/rg',
      expect.arrayContaining(['--glob', 'src/**', '--', 'hit', '.']),
      { cwd: '/workspace/pkg', signal: expect.any(AbortSignal) },
    );
    expect(result.output).toBe('pkg/src/a.ts');
  });

  it('passes -F for a literal pattern', async () => {
    const exec = vi.fn().mockResolvedValue(processWithOutput(''));
    const tool = new GrepTool(createFakeKaos({ exec }), workspace);

    await executeTool(tool, context({ pattern: 'foo(', literal: true }));

    expect(exec.mock.calls[0]).toContain('-F');
    expect(exec.mock.calls[0]?.slice(-3)).toEqual(['--', 'foo(', '.']);
  });

  it('escapes a literal pattern for the Windows SSH search, which has no -F', async () => {
    const spawn = vi.fn(async () => processWithOutput(''));
    const tool = new GrepTool(
      createFakeKaos({ pathClass: () => 'win32', spawn, sshProcess: true }),
      { workspaceDir: 'C:/workspace', additionalDirs: [] },
    );

    await executeTool(tool, context({ pattern: 'a.b(c)', literal: true }));

    const args = (spawn.mock.calls[0] as unknown as [string, string[]])[1];
    expect(args).not.toContain('-F');
    expect(args.slice(-3)).toEqual(['--', String.raw`a\.b\(c\)`, '.']);
  });
});

describe('GrepTool with real ripgrep', () => {
  let realRg: string | undefined;
  let dir: string | undefined;

  beforeAll(async () => {
    const actual = await vi.importActual<typeof import('#/os/backends/node-local/tools/rgLocator')>(
      '#/os/backends/node-local/tools/rgLocator',
    );
    const processService = new HostProcessService();
    try {
      realRg = (await actual.ensureRgPath({
        exec: async ([command, ...rest]) => {
          const proc = await processService.spawn(command!, rest);
          proc.stdin.end();
          proc.stdout.resume();
          proc.stderr.resume();
          const exitCode = await proc.wait();
          void proc.dispose();
          return { exitCode };
        },
      }, { allowCachedFallback: false })).path;
    } catch {
      realRg = undefined;
    }
  });

  afterEach(async () => {
    if (dir !== undefined) await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    dir = undefined;
  });

  async function realTool(): Promise<GrepTool> {
    dir = await createTestTempDir();
    await mkdir(join(dir, 'pkg', 'src'), { recursive: true });
    await mkdir(join(dir, 'other'), { recursive: true });
    await writeFile(join(dir, 'pkg', 'src', 'a.ts'), 'foo(1)\n');
    await writeFile(join(dir, 'other', 'b.ts'), 'foo(2)\n');
    const fs = new HostFileSystem();
    const processService = new HostProcessService();
    return new GrepTool(
      createFakeKaos({
        pathClass: () => process.platform === 'win32' ? 'win32' : 'posix',
        stat: (path) => fs.stat(path),
        spawn: (_command, args, options) => processService.spawn(realRg!, args, options),
      }),
      { workspaceDir: dir, additionalDirs: [] },
    );
  }

  it('applies a glob with a directory prefix relative to the search directory', async (testCtx) => {
    if (realRg === undefined) testCtx.skip();
    const tool = await realTool();

    const fromRoot = await executeTool(tool, context({ pattern: 'foo', glob: 'pkg/**/*.ts' }));
    const fromSubdir = await executeTool(tool, context({ pattern: 'foo', path: 'pkg', glob: 'src/**/*.ts' }));
    const absolute = await executeTool(tool, context({ pattern: 'foo', glob: `${dir!.replaceAll('\\', '/')}/pkg/**/*.ts` }));

    expect(fromRoot.output).toBe('pkg/src/a.ts');
    expect(fromSubdir.output).toBe('pkg/src/a.ts');
    expect(absolute.output).toBe('pkg/src/a.ts');
  });

  it('matches regex metacharacters as plain text when literal is set', async (testCtx) => {
    if (realRg === undefined) testCtx.skip();
    const tool = await realTool();

    const result = await executeTool(tool, context({ pattern: 'foo(', literal: true, output_mode: 'content' }));

    expect(result.isError).not.toBe(true);
    expect(toolContentString(result).split('\n').toSorted()).toEqual(['other/b.ts:1:foo(2)', 'pkg/src/a.ts:1:foo(1)']);
  });
});

describe('GrepTool native search engine integration', () => {
  let dir: string | undefined;

  afterEach(async () => {
    setSearchNativeLoaderForTest(undefined);
    vi.restoreAllMocks();
    if (dir !== undefined) await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    dir = undefined;
  });

  function createNativeLocalTool(rootDir: string): {
    readonly tool: ProductionGrepTool;
    readonly processService: HostProcessService;
  } {
    const hostFs = new HostFileSystem();
    const processService = new HostProcessService();
    const environment: IHostEnvironment = {
      _serviceBrand: undefined,
      osKind: process.platform === 'win32' ? 'Windows' : 'Linux',
      osArch: process.arch,
      osVersion: 'test',
      shellName: 'bash',
      shellPath: '/bin/bash',
      pathClass: process.platform === 'win32' ? 'win32' : 'posix',
      homeDir: rootDir,
      ready: Promise.resolve(),
    };
    const wrappedFs = Object.create(hostFs) as IHostFileSystem;
    const backend = Object.assign(
      new FakeRuntime(
        { workspaceId: 'workspace', runtimeId: 'local', generation: 'test' },
        { capabilities: ['fs', 'process'], pathClass: environment.pathClass },
      ),
      {
        fs: wrappedFs,
        process: processService,
        environment,
      },
    );
    const runtime: IAgentRuntimeService = {
      _serviceBrand: undefined,
      onDidChange: () => ({ dispose: () => {} }),
      isAvailable: () => true,
      inspect: () => backend,
      acquire: () => ({ runtime: backend, track: (resource) => resource, dispose: () => {} }),
    };
    return {
      tool: new ProductionGrepTool(runtime, stubWorkspaceContext(rootDir), noopTelemetryService),
      processService,
    };
  }

  it('executes in-process without spawning rg, preserves mtime/count/context/.env.example semantics, and never falls back on invalid regex', async () => {
    dir = await createTestTempDir();
    await mkdir(join(dir, 'src'), { recursive: true });
    await writeFile(join(dir, 'src', 'older.ts'), 'alpha\nneedle needle\nomega\n');
    await utimes(join(dir, 'src', 'older.ts'), 1_700_000_010, 1_700_000_010);
    await writeFile(join(dir, 'src', 'newer.ts'), 'needle\n');
    await utimes(join(dir, 'src', 'newer.ts'), 1_700_000_090, 1_700_000_090);
    await writeFile(join(dir, '.env'), 'needle\n');
    await writeFile(join(dir, '.env.example'), 'needle\n');
    await utimes(join(dir, '.env.example'), 1_700_000_050, 1_700_000_050);

    const { tool, processService } = createNativeLocalTool(dir);
    const spawnSpy = vi.spyOn(processService, 'spawn');

    const filesRes = await executeTool(tool, context({ pattern: 'needle', output_mode: 'files_with_matches' }));
    expect(filesRes.isError).not.toBe(true);
    expect(filesRes.output).toBe(['src/newer.ts', '.env.example', 'src/older.ts'].join('\n'));
    expect(spawnSpy).not.toHaveBeenCalled();

    const countRes = await executeTool(tool, context({ pattern: 'needle', output_mode: 'count_matches' }));
    expect(countRes.isError).not.toBe(true);
    expect(toolContentString(countRes)).toContain('Found 4 total occurrences across 3 files.');

    const contextZero = await executeTool(tool, context({ pattern: 'needle', path: 'src/older.ts', output_mode: 'content', '-C': 0 }));
    expect(contextZero.output).toBe('src/older.ts:2:needle needle');

    const contextOne = await executeTool(tool, context({ pattern: 'needle', path: 'src/older.ts', output_mode: 'content', '-C': 1 }));
    expect(contextOne.output).toBe([
      'src/older.ts-1-alpha',
      'src/older.ts:2:needle needle',
      'src/older.ts-3-omega',
    ].join('\n'));

    const invalidRegex = await executeTool(tool, context({ pattern: '(unclosed', output_mode: 'files_with_matches' }));
    expect(invalidRegex.isError).toBe(true);
    expect(toolContentString(invalidRegex)).toContain('Failed to grep:');
    expect(spawnSpy).not.toHaveBeenCalled();
  });

  it('falls back to real rg on native scan exhaustion without losing the tail match', async () => {
    dir = await createTestTempDir();
    await writeFile(join(dir, 'sample.ts'), 'x'.repeat(128 * 1024) + '\nfirst\nsecond\n');
    const { tool, processService } = createNativeLocalTool(dir);
    const spawnSpy = vi.spyOn(processService, 'spawn');
    vi.mocked(ensureRgPath).mockResolvedValueOnce({ path: 'rg', source: 'system-path' });
    const args = { pattern: 'first.*second', multiline: true, output_mode: 'files_with_matches' } as const;
    try {
      vi.stubEnv('KIKI_GREP_HEAP_BYTES', '65536');
      const result = await executeTool(tool, context(args));
      expect(result.output).toBe('sample.ts');
      expect(spawnSpy.mock.calls[0]?.[1]).toContain('-j');
      vi.stubEnv('KIKI_GREP_HEAP_BYTES', '0');
      expect((await executeTool(tool, context(args))).output).toBe('sample.ts');
      await writeFile(join(dir, 'sample.ts'), 'x'.repeat(9 * 1024 * 1024) + '\nfirst\nsecond\n');
      vi.stubEnv('KIKI_GREP_HEAP_BYTES', String(16 * 1024 * 1024));
      expect((await executeTool(tool, context(args))).output).toBe('sample.ts');
      expect(spawnSpy).toHaveBeenCalledTimes(1);
    } finally { vi.unstubAllEnvs(); }
  });

  it('falls back transparently to rg when the native binding is unavailable', async () => {
    dir = await createTestTempDir();
    await writeFile(join(dir, 'sample.ts'), 'fallback_marker\n');
    setSearchNativeLoaderForTest(() => undefined);

    const { tool, processService } = createNativeLocalTool(dir);
    const spawnSpy = vi.spyOn(processService, 'spawn').mockResolvedValue(
      processWithOutput(nullRecord(join(dir, 'sample.ts'))),
    );

    const result = await executeTool(tool, context({ pattern: 'fallback_marker', output_mode: 'files_with_matches' }));
    expect(result.isError).not.toBe(true);
    expect(result.output).toBe('sample.ts');
    expect(spawnSpy).toHaveBeenCalledTimes(1);
  });

  it('matches ripgrep glob + .gitignore + sensitive exclusion semantics across whitelist and negated globs', async () => {
    dir = await createTestTempDir();
    await mkdir(join(dir, '.git'), { recursive: true });
    await mkdir(join(dir, 'node_modules', 'pkg'), { recursive: true });
    await mkdir(join(dir, 'dist'), { recursive: true });
    await mkdir(join(dir, 'src'), { recursive: true });
    await writeFile(join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    await writeFile(join(dir, '.gitignore'), 'node_modules/\ndist\nignored.ts\n');
    await writeFile(join(dir, 'node_modules', 'pkg', 'a.ts'), 'GLOB_IGN_NEEDLE\n');
    await writeFile(join(dir, 'dist', 'bundle.ts'), 'GLOB_IGN_NEEDLE\n');
    await writeFile(join(dir, 'ignored.ts'), 'GLOB_IGN_NEEDLE\n');
    await writeFile(join(dir, 'src', 'keep.ts'), 'GLOB_IGN_NEEDLE\n');
    await writeFile(join(dir, 'src', 'other.js'), 'GLOB_IGN_NEEDLE\n');
    await writeFile(join(dir, '.env'), 'GLOB_IGN_NEEDLE\n');
    await writeFile(join(dir, '.env.example'), 'GLOB_IGN_NEEDLE\n');

    const { tool, processService } = createNativeLocalTool(dir);
    let realRg: string | undefined;
    try {
      const actual = await vi.importActual<typeof import('#/os/backends/node-local/tools/rgLocator')>(
        '#/os/backends/node-local/tools/rgLocator',
      );
      realRg = (await actual.ensureRgPath({
        exec: async ([command, ...rest]) => {
          const proc = await processService.spawn(command!, rest);
          proc.stdin.end();
          proc.stdout.resume();
          proc.stderr.resume();
          const exitCode = await proc.wait();
          void proc.dispose();
          return { exitCode };
        },
      }, { allowCachedFallback: false })).path;
    } catch {
      realRg = undefined;
    }

    const cases: ReadonlyArray<readonly [string, readonly string[]]> = [
      ['*.ts', ['ignored.ts', 'src/keep.ts']],
      ['**/*.ts', ['ignored.ts', 'src/keep.ts']],
      ['src/**/*.ts', ['src/keep.ts']],
      ['!*.js', ['.env.example', 'src/keep.ts']],
      ['**/.env', ['No matches found']],
      ['node_modules/**/*.ts', ['No matches found']],
    ];
    for (const [glob, expected] of cases) {
      setSearchNativeLoaderForTest(undefined);
      const nativeRes = await executeTool(tool, context({ pattern: 'GLOB_IGN_NEEDLE', glob, output_mode: 'files_with_matches' }));
      expect(nativeRes.isError).not.toBe(true);
      const nativeLines = toolContentString(nativeRes).split('\n').toSorted();
      expect(nativeLines).toEqual([...expected].toSorted());
      expect(nativeLines).not.toContain('node_modules/pkg/a.ts');
      expect(nativeLines).not.toContain('dist/bundle.ts');
      expect(nativeLines).not.toContain('.env');

      if (realRg !== undefined) {
        vi.mocked(ensureRgPath).mockResolvedValueOnce({ path: realRg, source: 'system-path' });
        setSearchNativeLoaderForTest(() => undefined);
        const rgRes = await executeTool(tool, context({ pattern: 'GLOB_IGN_NEEDLE', glob, output_mode: 'files_with_matches' }));
        setSearchNativeLoaderForTest(undefined);
        expect(rgRes.isError).not.toBe(true);
        const rgLines = toolContentString(rgRes).split('\n').toSorted();
        expect(nativeLines).toEqual(rgLines);
      }
    }
  }, 15_000);

  it('hands oversized multiline files to rg and reports unrelated native read errors without retrying', async () => {
    dir = await createTestTempDir();
    const largePath = join(dir, 'large.txt');
    await writeFile(largePath, 'x'.repeat(128 * 1024 * 1024) + '\nneedle\nsecond\n');
    await writeFile(join(dir, 'normal.txt'), 'needle\nsecond\n');

    const { tool, processService } = createNativeLocalTool(dir);
    const spawnSpy = vi.spyOn(processService, 'spawn');

    vi.mocked(ensureRgPath).mockResolvedValueOnce({ path: 'rg', source: 'system-path' });
    const largeRes = await executeTool(
      tool,
      context({ path: 'large.txt', pattern: 'needle.*?second', multiline: true, output_mode: 'files_with_matches' }),
    );
    expect(largeRes.isError).not.toBe(true);
    expect(largeRes.output).toBe('large.txt');
    expect(spawnSpy).toHaveBeenCalledTimes(1);

    vi.mocked(ensureRgPath).mockResolvedValueOnce({ path: 'rg', source: 'system-path' });
    const mixedRes = await executeTool(
      tool,
      context({ pattern: 'needle.*?second', multiline: true, output_mode: 'files_with_matches' }),
    );
    expect(mixedRes.isError).not.toBe(true);
    expect(toolContentString(mixedRes).split('\n').toSorted()).toEqual(['large.txt', 'normal.txt']);
    expect(spawnSpy).toHaveBeenCalledTimes(2);
    spawnSpy.mockClear();

    setSearchNativeLoaderForTest(() => ({
      isNativeSearchAvailable: () => true,
      getNativeSearchLoadError: () => null,
      grepNative: async () => ({
        aborted: false,
        timedOut: false,
        bufferTruncated: false,
        stderr: 'large.txt: simulated read failure',
        files: [],
      }),
      globNative: async () => ({ aborted: false, timedOut: false, paths: [] }),
    }));
    const allFailed = await executeTool(tool, context({ pattern: 'needle', output_mode: 'files_with_matches' }));
    expect(allFailed.isError).toBe(true);
    expect(toolContentString(allFailed)).toContain('Failed to grep:');
    expect(toolContentString(allFailed)).toContain('simulated read failure');
    expect(spawnSpy).not.toHaveBeenCalled();

    setSearchNativeLoaderForTest(() => ({
      isNativeSearchAvailable: () => true,
      getNativeSearchLoadError: () => null,
      grepNative: async () => ({
        aborted: false,
        timedOut: false,
        bufferTruncated: false,
        stderr: 'broken.txt: permission denied',
        files: [{ path: join(dir!, 'ok.txt'), mtimeSecs: 100 }],
      }),
      globNative: async () => ({ aborted: false, timedOut: false, paths: [] }),
    }));
    const partial = await executeTool(tool, context({ pattern: 'needle', output_mode: 'files_with_matches' }));
    expect(partial.isError).not.toBe(true);
    expect(toolContentString(partial)).toContain('ok.txt');
    expect(toolContentString(partial)).toContain('Some files could not be searched; results may be incomplete');
    expect(spawnSpy).not.toHaveBeenCalled();
  }, 30_000);

  it('paginates static 1520-file content results without missing or duplicating entries', async () => {
    dir = await createTestTempDir();
    const totalDirs = 30;
    const filesPerDir = 50;
    const extraFiles = 20;
    await Promise.all(
      Array.from({ length: totalDirs }, async (_, d) => {
        const sub = join(dir!, `d${String(d).padStart(2, '0')}`);
        await mkdir(sub, { recursive: true });
        const count = d === 0 ? filesPerDir + extraFiles : filesPerDir;
        await Promise.all(
          Array.from({ length: count }, (_, f) =>
            writeFile(join(sub, `f${String(f).padStart(3, '0')}.txt`), `STATIC_PAGE_HIT_${d}_${f}\n`),
          ),
        );
      }),
    );

    const { tool, processService } = createNativeLocalTool(dir);
    const spawnSpy = vi.spyOn(processService, 'spawn');
    const fullRes = await executeTool(
      tool,
      context({ pattern: 'STATIC_PAGE_HIT_', output_mode: 'content', head_limit: 0 }),
    );
    expect(fullRes.isError).not.toBe(true);
    const fullLines = toolContentString(fullRes).split('\n').filter(Boolean);
    expect(fullLines).toHaveLength(1520);

    const pagedLines: string[] = [];
    for (let offset = 0; offset < 1520; offset += 250) {
      const pageRes = await executeTool(
        tool,
        context({ pattern: 'STATIC_PAGE_HIT_', output_mode: 'content', head_limit: 250, offset }),
      );
      expect(pageRes.isError).not.toBe(true);
      const lines = toolContentString(pageRes)
        .split('\n')
        .filter((line) => line !== '' && !line.startsWith('Results truncated to '));
      pagedLines.push(...lines);
    }
    expect(pagedLines).toEqual(fullLines);
    expect(new Set(pagedLines).size).toBe(1520);
    expect(spawnSpy).not.toHaveBeenCalled();
  }, 30_000);

  it('honors .rgignore, blocks explicit .git roots and pointer files, counts line anchors accurately, and validates single-file type/glob', async () => {
    dir = await createTestTempDir();
    await mkdir(join(dir, '.git'), { recursive: true });
    await mkdir(join(dir, '.github'), { recursive: true });
    await mkdir(join(dir, 'sub'), { recursive: true });
    await mkdir(join(dir, 'cache'), { recursive: true });
    await writeFile(join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    await writeFile(join(dir, '.git', 'inside.ts'), 'VCS_HIT\n');
    await writeFile(join(dir, 'sub', '.git'), 'gitdir: ../.git/modules/sub\nVCS_HIT\n');
    await writeFile(join(dir, '.github', 'ci.ts'), 'VCS_HIT\n');
    await writeFile(join(dir, '.rgignore'), 'drop_rg.ts\ncache/\n');
    await writeFile(join(dir, 'drop_rg.ts'), 'RGIGN_HIT\n');
    await writeFile(join(dir, 'cache', 'build.ts'), 'RGIGN_HIT\n');
    await writeFile(join(dir, 'keep.ts'), 'RGIGN_HIT\n');
    await writeFile(join(dir, 'single.txt'), 'foo bar\nfoo foo\n');

    const { tool, processService } = createNativeLocalTool(dir);
    const spawnSpy = vi.spyOn(processService, 'spawn');

    const rgignRes = await executeTool(tool, context({ pattern: 'RGIGN_HIT', output_mode: 'files_with_matches' }));
    expect(rgignRes.output).toBe('keep.ts');

    const rgignGlobRes = await executeTool(tool, context({ pattern: 'RGIGN_HIT', glob: '*.ts', output_mode: 'files_with_matches' }));
    expect(toolContentString(rgignGlobRes).split('\n').toSorted()).toEqual(['drop_rg.ts', 'keep.ts']);

    const vcsRootRes = await executeTool(
      tool,
      context({ path: '.git', pattern: 'VCS_HIT', include_ignored: true, output_mode: 'files_with_matches' }),
    );
    expect(vcsRootRes.isError).not.toBe(true);
    expect(vcsRootRes.output).toBe('No matches found');

    const vcsAllRes = await executeTool(
      tool,
      context({ pattern: 'VCS_HIT', include_ignored: true, output_mode: 'files_with_matches' }),
    );
    expect(vcsAllRes.output).toBe('.github/ci.ts');

    for (const pattern of ['^', '$', '.*', '^.*$']) {
      const countRes = await executeTool(
        tool,
        context({ path: 'single.txt', pattern, output_mode: 'count_matches' }),
      );
      expect(countRes.isError).not.toBe(true);
      expect(toolContentString(countRes)).toContain('Found 2 total occurrences across 1 file.');
    }

    const badType = await executeTool(
      tool,
      context({ path: 'single.txt', pattern: 'foo', type: 'nosuchlang', output_mode: 'files_with_matches' }),
    );
    expect(badType.isError).toBe(true);
    expect(toolContentString(badType)).toContain('Failed to grep:');

    const badGlob = await executeTool(
      tool,
      context({ path: 'single.txt', pattern: 'foo', glob: '[abc', output_mode: 'files_with_matches' }),
    );
    expect(badGlob.isError).toBe(true);
    expect(toolContentString(badGlob)).toContain('Failed to grep:');
    expect(spawnSpy).not.toHaveBeenCalled();
  });
});
