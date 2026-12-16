import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { PassThrough, Readable, type Writable } from 'node:stream';
import { removeInjectedHeapOption } from '#/_base/node/workerHeapPolicy';
import type { ICpuWorkerService } from '#/app/cpuWorker/cpuWorkerService';
import { HostProcessService } from '#/os/backends/node-local/hostProcessService';
import { WorkspacePathIndex } from '#/os/backends/node-local/workspacePathIndex';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { DisposableStore } from '#/_base/di/lifecycle';
import { OrderedHookSlot } from '#/hooks';
import type { AgentTaskNotificationDeliveryContext } from '#/agent/task/task';
import { createServices, createScopedTestHost, stubPair } from '#/_base/di/test';
import { _clearScopedRegistryForTests, registerScopedService, ScopeActivation } from '#/_base/di/scope';
import { LifecycleScope } from '#/app/scopes';
import { IAgentPermissionModeService } from '#/agent/permissionMode/permissionMode';
import { IAgentGoalService } from '#/agent/goal/goal';
import { ILogService } from '#/_base/log/log';
import { IAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import { MAIN_FOREGROUND_AUTO_DETACH_MS } from '#/agent/task/foregroundPolicy';
import { IFlagService } from '#/app/flag/flag';
import type { PermissionMode } from '#/agent/permissionPolicy/types';
import { LocalRuntime } from '#/runtime/localRuntime';
import type { Runtime } from '#/runtime/runtime';
import { ISessionWorkspaceContext } from '#/session/workspaceContext/workspaceContext';
import { stubPermissionModeService } from '../../../../agent/permissionMode/stubs';
import { stubFlag } from '../../../../app/flag/stubs';

import {
  IAgentTaskService,
  type AgentTask,
  type AgentTaskInfo,
  type AgentTaskOutputSnapshot,
  type AgentTaskStatus,
  type ForegroundTaskReleaseReason,
  type RegisterAgentTaskOptions,
} from '#/agent/task/task';
import type { AgentTaskSettlement } from '#/agent/task/types';
import { userCancellationReason } from '#/_base/utils/abort';
import { IConfigService } from '#/app/config/config';
import { createProcessExecutor, ProcessTask } from '#/agent/tools/os/bash/process-task';
import type { IHostEnvironment } from '#/os/interface/hostEnvironment';
import { IAgentRuntimeService } from '#/agent/runtimeBinding/agentRuntime';
import { FakeRuntime } from '#/runtime/fakeRuntime';
import { stubWorkspaceContext } from '../../../../session/workspaceContext/stub-workspace-context';
import { IAgentToolPolicyService } from '#/agent/toolPolicy/toolPolicy';
import { ISessionContext, makeSessionContext } from '#/session/sessionContext/sessionContext';
import type { IHostProcess, IHostProcessService } from '#/os/interface/hostProcess';
import { IBashTool, type BashInput, BashInputSchema } from '#/agent/tools/os/bash/bash';
import { BashTool } from '#/agent/tools/os/bash/bashTool';
import { isConcurrencySafeBash } from '#/agent/tools/os/bash/bashConcurrency';
import type { ExecutableToolContext, ExecutableToolResult, ToolExecution } from '#/tool/toolContract';

const disposables = new DisposableStore();
afterEach(async () => { await disposables.clear(); });

const posixEnv: IHostEnvironment = {
  _serviceBrand: undefined,
  osKind: 'Linux',
  osArch: 'arm64',
  osVersion: 'test',
  shellPath: '/bin/bash',
  shellName: 'bash',
  pathClass: 'posix',
  homeDir: '/home/test',
  ready: Promise.resolve(),
};

const windowsBashEnv: IHostEnvironment = {
  _serviceBrand: undefined,
  osKind: 'Windows',
  osArch: 'x64',
  osVersion: 'test',
  shellPath: 'C:\\Program Files\\Git\\bin\\bash.exe',
  shellName: 'bash',
  pathClass: 'win32',
  homeDir: 'C:\\Users\\test',
  ready: Promise.resolve(),
};

function processWithOutput(
  options: {
    readonly stdout?: string | Buffer;
    readonly stderr?: string | Buffer;
    readonly exitCode?: number | null;
    readonly wait?: () => Promise<number>;
    readonly kill?: (signal?: NodeJS.Signals) => Promise<void>;
  } = {},
): IHostProcess {
  const exitCode = options.exitCode ?? 0;
  const stdout = Readable.from(options.stdout === undefined ? [] : [options.stdout]);
  const stderr = Readable.from(options.stderr === undefined ? [] : [options.stderr]);
  return {
    _serviceBrand: undefined,
    stdin: { end: vi.fn(), write: vi.fn() } as unknown as Writable,
    stdout,
    stderr,
    pid: 123,
    exitCode,
    wait: vi.fn(options.wait ?? (async () => exitCode)),
    kill: vi.fn(options.kill ?? (async () => {})),
    dispose: vi.fn(async () => {
      stdout.destroy();
      stderr.destroy();
    }),
  };
}

function processWithInterleavedOutput(
  events: ReadonlyArray<{
    readonly stream: 'stdout' | 'stderr';
    readonly text: string;
    readonly delayMs: number;
  }>,
  exitCode = 0,
): IHostProcess {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const lastDelay = Math.max(...events.map((event) => event.delayMs), 0);
  const waitPromise = new Promise<number>((resolve) => {
    for (const event of events) {
      setTimeout(() => {
        const target = event.stream === 'stdout' ? stdout : stderr;
        target.write(event.text);
      }, event.delayMs);
    }
    setTimeout(() => {
      stdout.end();
      stderr.end();
      resolve(exitCode);
    }, lastDelay + 1);
  });

  return {
    _serviceBrand: undefined,
    stdin: { end: vi.fn(), write: vi.fn() } as unknown as Writable,
    stdout,
    stderr,
    pid: 124,
    exitCode,
    wait: vi.fn(async () => waitPromise),
    kill: vi.fn(async () => {}),
    dispose: vi.fn(async () => {
      stdout.destroy();
      stderr.destroy();
    }),
  };
}

function pendingProcess(): {
  readonly proc: IHostProcess;
  readonly finish: (exitCode?: number) => void;
} {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let resolveWait: (exitCode: number) => void = () => {};
  let currentExitCode: number | null = null;
  const waitPromise = new Promise<number>((resolve) => {
    resolveWait = resolve;
  });
  const finish = (exitCode = 0): void => {
    if (currentExitCode !== null) return;
    currentExitCode = exitCode;
    stdout.end();
    stderr.end();
    resolveWait(exitCode);
  };
  return {
    proc: {
      _serviceBrand: undefined,
      stdin: { end: vi.fn(), write: vi.fn() } as unknown as Writable,
      stdout,
      stderr,
      pid: 125,
      get exitCode(): number | null {
        return currentExitCode;
      },
      wait: vi.fn(async () => waitPromise),
      kill: vi.fn(async () => {
        finish(143);
      }) as IHostProcess['kill'],
      dispose: vi.fn(async () => {}),
    },
    finish,
  };
}

function processWithVisibleExitBeforeWait(exitCode = 0): {
  proc: IHostProcess;
  finishWait: () => void;
  markExited: () => void;
} {
  let currentExitCode: number | null = null;
  let resolveWait: (code: number) => void = () => {};
  const waitPromise = new Promise<number>((resolve) => {
    resolveWait = resolve;
  });
  const proc: IHostProcess = {
    _serviceBrand: undefined,
    stdin: { end: vi.fn(), write: vi.fn() } as unknown as Writable,
    stdout: Readable.from([]),
    stderr: Readable.from([]),
    pid: 125,
    get exitCode(): number | null {
      return currentExitCode;
    },
    wait: vi.fn(async () => waitPromise),
    kill: vi.fn(async () => {}),
    dispose: vi.fn(async () => {}),
  };

  return {
    proc,
    finishWait: () => {
      resolveWait(exitCode);
    },
    markExited: () => {
      currentExitCode = exitCode;
    },
  };
}

function processThatNeverExits(): IHostProcess {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  return {
    _serviceBrand: undefined,
    stdin: { end: vi.fn(), write: vi.fn() } as unknown as Writable,
    stdout,
    stderr,
    pid: 126,
    exitCode: null,
    wait: vi.fn(async () => new Promise<number>(() => {})),
    kill: vi.fn(async () => {}),
    dispose: vi.fn(async () => {
      stdout.destroy();
      stderr.destroy();
    }),
  };
}

function processWithStreamError(options: {
  readonly stdoutError?: Error;
  readonly stderrError?: Error;
  readonly exitCode?: number;
} = {}): IHostProcess {
  const exitCode = options.exitCode ?? 0;
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const waitPromise = new Promise<number>((resolve) => {
    setTimeout(() => {
      if (options.stdoutError !== undefined) {
        stdout.emit('error', options.stdoutError);
      } else {
        stdout.end();
      }
      if (options.stderrError !== undefined) {
        stderr.emit('error', options.stderrError);
      } else {
        stderr.end();
      }
      resolve(exitCode);
    }, 1);
  });
  return {
    _serviceBrand: undefined,
    stdin: { end: vi.fn(), write: vi.fn() } as unknown as Writable,
    stdout,
    stderr,
    pid: 128,
    exitCode,
    wait: vi.fn(async () => waitPromise),
    kill: vi.fn(async () => {}),
    dispose: vi.fn(async () => {}),
  };
}

function processWithOpenStreamsThatExitOnKill(): IHostProcess {
  let currentExitCode: number | null = null;
  let resolveWait: (code: number) => void = () => {};
  const waitPromise = new Promise<number>((resolve) => {
    resolveWait = resolve;
  });
  const stdout = new PassThrough();
  const stderr = new PassThrough();

  return {
    _serviceBrand: undefined,
    stdin: { end: vi.fn(), write: vi.fn() } as unknown as Writable,
    stdout,
    stderr,
    pid: 127,
    get exitCode(): number | null {
      return currentExitCode;
    },
    wait: vi.fn(async () => waitPromise),
    kill: vi.fn(async () => {
      currentExitCode = 143;
      resolveWait(143);
    }),
    dispose: vi.fn(async () => {
      stdout.destroy();
      stderr.destroy();
    }),
  };
}

function createTestEnv(env: IHostEnvironment = posixEnv): IHostEnvironment {
  return env;
}

function createTestCtx(cwd = '/workspace'): ISessionContext {
  return makeSessionContext({
    sessionId: 's',
    workspaceId: 'w',
    sessionDir: cwd,
    sessionScope: 'sessions/w/s',
    cwd,
  });
}

function createTestRunner(proc: IHostProcess | ReturnType<typeof vi.fn>) {
  const exec = typeof proc === 'function' ? proc : vi.fn().mockResolvedValue(proc);
  const runner = { _serviceBrand: undefined, spawn: exec } as IHostProcessService;
  return { runner, exec };
}

const TERMINAL_STATUSES: ReadonlySet<AgentTaskStatus> = new Set([
  'completed',
  'failed',
  'timed_out',
  'killed',
  'lost',
]);
const SIGTERM_GRACE_MS = 5_000;
const TASK_ID_ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyz';

interface ForegroundRelease {
  readonly promise: Promise<ForegroundTaskReleaseReason>;
  resolve(reason: ForegroundTaskReleaseReason): void;
}

interface ManagedEntry {
  readonly taskId: string;
  readonly task: AgentTask;
  readonly startedDetached: boolean;
  readonly options: RegisterAgentTaskOptions;
  readonly outputChunks: string[];
  readonly abortController: AbortController;
  readonly startedAt: number;
  readonly waiters: Array<() => void>;
  status: AgentTaskStatus;
  stopReason?: string;
  endedAt: number | null;
  foregroundRelease?: ForegroundRelease;
  timeoutHandle?: ReturnType<typeof setTimeout>;
  lifecyclePromise: Promise<void>;
  signalCleanup?: () => void;
}

function createRelease(): ForegroundRelease {
  let resolve!: (reason: ForegroundTaskReleaseReason) => void;
  const promise = new Promise<ForegroundTaskReleaseReason>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function isTerminal(status: AgentTaskStatus): boolean {
  return TERMINAL_STATUSES.has(status);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function createFakeTaskService(
  options: { maxRunningTasks?: number; outputPersistenceAvailable?: boolean } = {},
): {
  readonly service: IAgentTaskService;
  readonly tasks: Map<string, ManagedEntry>;
  readonly persisted: Set<string>;
} {
  const tasks = new Map<string, ManagedEntry>();
  const persisted = new Set<string>();
  let counter = 0;

  const nextId = (prefix: string): string => {
    counter += 1;
    const suffix = counter.toString(TASK_ID_ALPHABET.length).padStart(8, '0');
    return `${prefix}-${suffix}`;
  };

  const entryToInfo = (entry: ManagedEntry): AgentTaskInfo => {
    return entry.task.toInfo({
      taskId: entry.taskId,
      description: entry.task.description,
      status: entry.status,
      detached: entry.foregroundRelease === undefined,
      startedAt: entry.startedAt,
      endedAt: entry.endedAt,
      stopReason: entry.stopReason,
      lifetime: entry.options.lifetime,
    });
  };

  const settleTask = (entry: ManagedEntry, settlement: AgentTaskSettlement): boolean => {
    if (isTerminal(entry.status)) return false;
    entry.status = settlement.status;
    entry.endedAt = Date.now();
    entry.stopReason =
      settlement.stopReason ?? (settlement.status === 'killed' ? entry.stopReason : undefined);
    entry.signalCleanup?.();
    entry.signalCleanup = undefined;
    if (entry.timeoutHandle !== undefined) {
      clearTimeout(entry.timeoutHandle);
      entry.timeoutHandle = undefined;
    }
    entry.foregroundRelease?.resolve('terminal');
    const waiters = entry.waiters.splice(0);
    for (const waiter of waiters) waiter();
    return true;
  };

  const stopEntry = async (
    entry: ManagedEntry,
    reason: string | undefined,
  ): Promise<AgentTaskInfo> => {
    if (isTerminal(entry.status)) return entryToInfo(entry);
    entry.stopReason = reason;
    entry.abortController.abort(reason);

    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    const graceful = await Promise.race([
      entry.lifecyclePromise.then(
        () => true,
        () => true,
      ),
      new Promise<false>((resolve) => {
        graceTimer = setTimeout(() => {
          resolve(false);
        }, SIGTERM_GRACE_MS);
        graceTimer.unref?.();
      }),
    ]);
    if (graceTimer !== undefined) clearTimeout(graceTimer);

    if (isTerminal(entry.status)) return entryToInfo(entry);
    if (!graceful) {
      try {
        await entry.task.forceStop?.();
      } catch {
      }
    }
    if (isTerminal(entry.status)) return entryToInfo(entry);
    settleTask(entry, { status: 'killed', stopReason: reason });
    return entryToInfo(entry);
  };

  const detachEntry = (entry: ManagedEntry, viaTimeout: boolean): AgentTaskInfo => {
    if (isTerminal(entry.status)) return entryToInfo(entry);
    const release = entry.foregroundRelease;
    if (release === undefined) return entryToInfo(entry);
    entry.foregroundRelease = undefined;
    entry.signalCleanup?.();
    entry.signalCleanup = undefined;
    const detachTimeoutMs = entry.options.detachTimeoutMs;
    if (detachTimeoutMs !== undefined) {
      if (entry.timeoutHandle !== undefined) {
        clearTimeout(entry.timeoutHandle);
        entry.timeoutHandle = undefined;
      }
      if (detachTimeoutMs > 0) {
        entry.timeoutHandle = setTimeout(() => {
          entry.abortController.abort('Timed out');
          void settleTask(entry, { status: 'timed_out' });
        }, detachTimeoutMs);
        entry.timeoutHandle.unref?.();
      }
    }
    try {
      entry.task.onDetach?.();
    } catch {
    }
    release.resolve(viaTimeout ? 'timeout_detached' : 'detached');
    return entryToInfo(entry);
  };

  const activeDetachedCount = (): number => {
    let count = 0;
    for (const entry of tasks.values()) {
      if (entry.startedDetached && !isTerminal(entry.status)) count += 1;
    }
    return count;
  };

  const service: IAgentTaskService = {
    _serviceBrand: undefined,
    hooks: { onWillConsumeNotification: new OrderedHookSlot<AgentTaskNotificationDeliveryContext>() },
    hasUnfinishedWork: () => service.list().some((info) => info.lifetime !== 'service'),
    checkpointExecutionWait: async () => {},
    restoreExecutionWait: async () => {},
    findPausedAgentTask: async () => undefined,
    track(): never {
      throw new Error('fake IAgentTaskService.track is not implemented');
    },
    async recordCompletedTask(): Promise<void> {
      throw new Error('fake IAgentTaskService.recordCompletedTask is not implemented');
    },

    registerTask(task: AgentTask, registerOptions: RegisterAgentTaskOptions = {}): string {
      const detached = registerOptions.detached ?? true;
      if (detached && options.maxRunningTasks !== undefined) {
        if (activeDetachedCount() >= options.maxRunningTasks) {
          throw new Error('Too many background tasks are already running.');
        }
      }

      const taskId = nextId(task.idPrefix);
      const abortController = new AbortController();
      const entry: ManagedEntry = {
        taskId,
        task,
        startedDetached: detached,
        options: registerOptions,
        outputChunks: [],
        abortController,
        startedAt: Date.now(),
        waiters: [],
        status: 'running',
        endedAt: null,
        foregroundRelease: detached ? undefined : createRelease(),
        lifecyclePromise: Promise.resolve(),
      };
      tasks.set(taskId, entry);

      const timeoutMs = registerOptions.timeoutMs;
      if (timeoutMs !== undefined && timeoutMs > 0) {
        entry.timeoutHandle = setTimeout(() => {
          if (
            registerOptions.autoBackgroundOnTimeout === true &&
            entry.foregroundRelease !== undefined
          ) {
            detachEntry(entry, true);
            return;
          }
          entry.abortController.abort('Timed out');
          void settleTask(entry, { status: 'timed_out' });
        }, timeoutMs);
        entry.timeoutHandle.unref?.();
      }

      entry.lifecyclePromise = Promise.resolve()
        .then(() =>
          task.start({
            signal: abortController.signal,
            appendOutput: (chunk: string) => {
              entry.outputChunks.push(chunk);
            },
            settle: async (settlement: AgentTaskSettlement) => settleTask(entry, settlement),
          }),
        )
        .catch((error: unknown) => {
          const status = abortController.signal.aborted ? 'killed' : 'failed';
          void settleTask(entry, {
            status,
            stopReason: status === 'failed' ? errorMessage(error) : undefined,
          });
        });

      if (!detached && registerOptions.signal !== undefined) {
        const signal = registerOptions.signal;
        const abortFromSignal = (): void => {
          if (entry.foregroundRelease === undefined) return;
          void stopEntry(entry, userCancellationReason().message);
        };
        if (signal.aborted) {
          abortFromSignal();
        } else {
          signal.addEventListener('abort', abortFromSignal, { once: true });
          entry.signalCleanup = () => {
            signal.removeEventListener('abort', abortFromSignal);
          };
        }
      }

      return taskId;
    },

    getTask(taskId: string): AgentTaskInfo | undefined {
      const entry = tasks.get(taskId);
      return entry === undefined ? undefined : entryToInfo(entry);
    },

    async getTaskSnapshot(taskId: string): Promise<AgentTaskInfo | undefined> {
      return service.getTask(taskId);
    },

    list(activeOnly = true): readonly AgentTaskInfo[] {
      const result: AgentTaskInfo[] = [];
      for (const entry of tasks.values()) {
        const info = entryToInfo(entry);
        if (activeOnly && isTerminal(info.status)) continue;
        result.push(info);
      }
      return result;
    },

    persistOutput(taskId: string): void {
      if (options.outputPersistenceAvailable !== false) persisted.add(taskId);
    },

    async getOutputSnapshot(taskId: string): Promise<AgentTaskOutputSnapshot> {
      const entry = tasks.get(taskId);
      const preview = entry === undefined ? '' : entry.outputChunks.join('');
      const fullOutputAvailable = persisted.has(taskId);
      return {
        outputPath: fullOutputAvailable ? `/fake/tasks/${taskId}/output.log` : undefined,
        outputSizeBytes: preview.length,
        previewBytes: preview.length,
        truncated: false,
        fullOutputAvailable,
        preview,
      };
    },

    async getOutputPage(): Promise<undefined> {
      return undefined;
    },

    async readOutput(taskId: string, tail?: number): Promise<string> {
      const entry = tasks.get(taskId);
      const output = entry === undefined ? '' : entry.outputChunks.join('');
      if (tail === undefined) return output;
      return output.slice(-Math.max(0, Math.trunc(tail)));
    },

    async suppressTerminalNotification(): Promise<void> {
    },

    async suppressAllTerminalNotifications(): Promise<void> {
    },

    markTasksDeliveredViaWait(): void {
    },

    detach(taskId: string): AgentTaskInfo | undefined {
      const entry = tasks.get(taskId);
      if (entry === undefined) return undefined;
      return detachEntry(entry, false);
    },

    async stop(taskId: string, reason?: string): Promise<AgentTaskInfo | undefined> {
      const entry = tasks.get(taskId);
      if (entry === undefined) return undefined;
      return stopEntry(entry, reason);
    },

    async stopByUser(taskId: string): Promise<AgentTaskInfo | undefined> {
      return service.stop(taskId, userCancellationReason().message);
    },

    async stopAll(reason?: string): Promise<readonly AgentTaskInfo[]> {
      const results = await Promise.all(
        Array.from(tasks.keys()).map((taskId) => service.stop(taskId, reason)),
      );
      return results.filter((info): info is AgentTaskInfo => info !== undefined);
    },

    async stopAllOnExit(reason: string): Promise<readonly AgentTaskInfo[]> {
      return service.stopAll(reason);
    },

    async wait(taskId: string, timeoutMs = 30_000): Promise<AgentTaskInfo | undefined> {
      const entry = tasks.get(taskId);
      if (entry === undefined) return undefined;
      if (isTerminal(entry.status)) return entryToInfo(entry);
      let waiter: (() => void) | undefined;
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          new Promise<void>((resolve) => {
            waiter = resolve;
            entry.waiters.push(resolve);
          }),
          new Promise<void>((resolve) => {
            timeout = setTimeout(resolve, timeoutMs);
            timeout.unref?.();
          }),
        ]);
      } finally {
        if (timeout !== undefined) clearTimeout(timeout);
        if (waiter !== undefined) {
          const index = entry.waiters.indexOf(waiter);
          if (index !== -1) entry.waiters.splice(index, 1);
        }
      }
      return entryToInfo(entry);
    },

    async waitForForegroundRelease(
      taskId: string,
    ): Promise<ForegroundTaskReleaseReason | undefined> {
      const entry = tasks.get(taskId);
      if (entry === undefined) return undefined;
      if (isTerminal(entry.status)) return 'terminal';
      const release = entry.foregroundRelease;
      if (release === undefined) return 'detached';
      return Promise.race([
        release.promise,
        entry.lifecyclePromise.then(() => 'terminal' as const),
      ]);
    },
  };

  return { service, tasks, persisted };
}

function context(
  args: BashInput,
  signal = new AbortController().signal,
  onForegroundTaskStart?: (taskId: string) => void,
  steerSignal?: AbortSignal,
) {
  return { turnId: 0, toolCallId: 'call_bash', args, signal, onForegroundTaskStart, steerSignal };
}

function isPromiseLike(value: ToolExecution | Promise<ToolExecution>): value is Promise<ToolExecution> {
  return typeof (value as Promise<ToolExecution>).then === 'function';
}

async function executeTool(
  tool: IBashTool,
  ctx: ReturnType<typeof context>,
): Promise<ExecutableToolResult> {
  const { args, ...executionContext } = ctx;
  const resolved = tool.resolveExecution(args);
  const execution = isPromiseLike(resolved) ? await resolved : resolved;
  if (execution.isError === true) return execution;
  return execution.execute(executionContext as ExecutableToolContext);
}

function stubToolPolicy(
  isToolActive: (name: string) => boolean = () => true,
): IAgentToolPolicyService {
  return {
    _serviceBrand: undefined,
    isToolActive,
  } as unknown as IAgentToolPolicyService;
}

function stubConfig(values: Record<string, unknown> = {}): IConfigService {
  return {
    _serviceBrand: undefined,
    get: (section: string) => values[section],
  } as unknown as IConfigService;
}

function bashTool(
  runner: IHostProcessService,
  env: IHostEnvironment = createTestEnv(),
  ctx: ISessionContext = createTestCtx(),
  background: IAgentTaskService = createFakeTaskService().service,
  toolPolicy: IAgentToolPolicyService = stubToolPolicy(),
  config: IConfigService = stubConfig(),
  options: {
    permissionMode?: IAgentPermissionModeService;
    runtime?: Runtime;
    disposeLease?: () => void;
    scope?: IAgentScopeContext;
    goals?: IAgentGoalService;
    log?: ILogService;
    prepareFor?: IAgentRuntimeService['prepareFor'];
  } = {},
): IBashTool {
  const backend = options.runtime ?? disposables.add(
    new LocalRuntime(ctx.workspaceId, env, undefined, runner, undefined, undefined),
  );
  const runtime: IAgentRuntimeService = {
    _serviceBrand: undefined,
    onDidChange: () => ({ dispose: () => {} }),
    isAvailable: () => true,
    inspect: () => backend,
    prepareFor: options.prepareFor ?? (async () => backend),
    acquire: () => ({
      runtime: backend,
      track: (resource) => resource,
      dispose: options.disposeLease ?? (() => {}),
    }),
  };
  const services = createServices(disposables, {
    additionalServices: (reg) => {
      reg.define(IBashTool, BashTool);
      reg.defineInstance(IAgentRuntimeService, runtime);
      reg.defineInstance(ISessionContext, ctx);
      reg.defineInstance(ISessionWorkspaceContext, stubWorkspaceContext(ctx.cwd));
      reg.defineInstance(IAgentTaskService, background);
      reg.defineInstance(IAgentToolPolicyService, toolPolicy);
      reg.defineInstance(IConfigService, config);
      reg.defineInstance(IFlagService, stubFlag());
      reg.defineInstance(IAgentPermissionModeService, options.permissionMode ?? stubPermissionModeService(() => 'manual'));
      if (options.scope !== undefined) reg.defineInstance(IAgentScopeContext, options.scope);
      if (options.goals !== undefined) reg.defineInstance(IAgentGoalService, options.goals);
      if (options.log !== undefined) reg.defineInstance(ILogService, options.log);
    },
  });
  return services.get(IBashTool);
}

describe('BashTool', () => {
  it.each([false, true])('runs real Node with only the user heap options after Kiki entry cleanup (user override: %s)', async (userHeap) => {
    const original = process.env['NODE_OPTIONS'];
    const marker = process.env['KIKI_INJECTED_HEAP_OPTION'];
    const probe = 'console.log(require("node:v8").getHeapStatistics().heap_size_limit/1048576)';
    const expected = Number(execFileSync(process.execPath, ['-e', probe], { encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: userHeap ? '--max-old-space-size=1024' : '' } }).trim());
    try {
      process.env['NODE_OPTIONS'] = userHeap ? '--max-old-space-size=1024' : ' --max-old-space-size=16384';
      if (userHeap) delete process.env['KIKI_INJECTED_HEAP_OPTION'];
      else process.env['KIKI_INJECTED_HEAP_OPTION'] = '--max-old-space-size=16384';
      removeInjectedHeapOption(process.env);
      const runner = disposables.add(new HostProcessService());
      const env = process.platform === 'win32' ? windowsBashEnv : posixEnv;
      const node = process.execPath.replaceAll('\\', '/').replaceAll("'", "'\\''");
      const result = await executeTool(bashTool(runner, env, createTestCtx(process.cwd())), context({ command: `'${node}' -e '${probe}'` }));
      expect(result.isError).toBe(false);
      if (typeof result.output !== 'string') throw new Error('Expected Bash text output');
      expect(Number(result.output.trim())).toBe(expected);
    } finally {
      if (original === undefined) delete process.env['NODE_OPTIONS']; else process.env['NODE_OPTIONS'] = original;
      if (marker === undefined) delete process.env['KIKI_INJECTED_HEAP_OPTION']; else process.env['KIKI_INJECTED_HEAP_OPTION'] = marker;
    }
  });

  it.each(['sleep 2; cat file.txt', 'ls -al | head -20', 'printf "%s" "literal"', "echo '$(literal)'", 'pwd && whoami'])('allows a proven read-only shell command to share readers: %s', async (command) => {
    const { runner } = createTestRunner(processWithOutput());
    const execution = await bashTool(runner).resolveExecution({ command });
    if (execution.isError) throw new Error('Expected runnable Bash');
    expect(execution.accesses).toEqual([{ kind: 'all', operation: 'read' }]);
  });

  it.each(['node tool.mjs status', 'cat file > output', 'echo $(touch output)', 'echo "$(touch output)"', 'ls; rm file', 'find . -delete', 'sed -i s/a/b/ file', 'git status', 'ls <(touch output)', 'echo ${x:=changed}', 'alias cat=touch; cat file'])('keeps uncertain or mutating commands exclusive: %s', async (command) => {
    const { runner } = createTestRunner(processWithOutput());
    const execution = await bashTool(runner).resolveExecution({ command });
    if (execution.isError) throw new Error('Expected runnable Bash');
    expect(execution.accesses).toEqual([{ kind: 'all' }]);
  });

  it('resolves effective cwd and caches the complete shell action independently of persistent rules', async () => {
    const { runner } = createTestRunner(processWithOutput());
    const tool = bashTool(runner, posixEnv, createTestCtx('/workspace'));
    const first = await tool.resolveExecution({ command: 'printf first; printf second', cwd: './src/../src' });
    const equivalent = await tool.resolveExecution({ command: 'printf first; printf second', cwd: '/workspace/src' });
    const other = await tool.resolveExecution({ command: 'printf first; printf second', cwd: '/workspace/other' });
    if (first.isError || equivalent.isError || other.isError) throw new Error('Expected runnable Bash');
    expect(first.shellContext).toEqual({ runtimeId: 'local', cwd: '/workspace/src', pathClass: 'posix' });
    expect(first.sessionApprovalRule).toBe(equivalent.sessionApprovalRule);
    expect(first.sessionApprovalRule).not.toBe(other.sessionApprovalRule);
    expect(first.approvalRule).toBe(other.approvalRule);
    expect(first.sessionApprovalRule).toBe(JSON.stringify(['Bash', 'local', '/workspace/src', 'printf first; printf second']));
  });
  it.each([
    [posixEnv, '/workspace', '/other/repository', '/other/repository'],
    [windowsBashEnv, 'C:\\workspace', 'D:\\other\\repository', '/d/other/repository'],
    [windowsBashEnv, 'C:\\workspace', '/d/other/repository', '/d/other/repository'],
  ])('allows explicit external cwd in effective yolo on local runtimes: %s %s %s', async (env, root, cwd, shellCwd) => {
    const { runner, exec: spawn } = createTestRunner(processWithOutput());
    const tool = bashTool(runner, env, createTestCtx(root), undefined, undefined, undefined, {
      permissionMode: stubPermissionModeService(() => 'yolo'),
    });
    const result = await executeTool(tool, context({ command: 'git status --short', cwd }));
    expect(result.isError).toBe(false);
    expect(spawn).toHaveBeenCalledWith(env.shellPath, ['-c', `cd '${shellCwd}' && git status --short`], expect.anything());
  });

  it.each(['manual', 'auto'] as const)('rejects external cwd in %s and releases the runtime lease', async (mode) => {
    const { runner, exec: spawn } = createTestRunner(processWithOutput());
    const disposeLease = vi.fn();
    const tool = bashTool(runner, undefined, undefined, undefined, undefined, undefined, {
      permissionMode: stubPermissionModeService(() => mode),
      disposeLease,
    });
    const result = await executeTool(tool, context({ command: 'git status --short', cwd: '/other/repository' }));
    expect(result).toMatchObject({ isError: true, output: expect.stringContaining('outside runtime workspace') });
    expect(spawn).not.toHaveBeenCalled();
    expect(disposeLease).toHaveBeenCalledOnce();
  });

  it('reads the effective agent mode at execution rather than caching it when resolving', async () => {
    const { runner, exec: spawn } = createTestRunner(vi.fn(async () => processWithOutput()));
    let mode: PermissionMode = 'yolo';
    const tool = bashTool(runner, undefined, undefined, undefined, undefined, undefined, {
      permissionMode: stubPermissionModeService(() => mode),
    });
    const execution = await tool.resolveExecution({ command: 'git status --short', cwd: '/other/repository' });
    if (execution.isError === true) throw new Error('Expected executable Bash call');
    mode = 'manual';
    expect(await execution.execute(context({ command: 'unused' }))).toMatchObject({ isError: true });
    expect(spawn).not.toHaveBeenCalled();
    mode = 'yolo';
    expect(await execution.execute(context({ command: 'unused' }))).toMatchObject({ isError: false });
  });

  it('does not give mapped runtimes external cwd access even when named local in yolo', async () => {
    const { runner, exec: spawn } = createTestRunner(processWithOutput());
    const runtime = new FakeRuntime(
      { workspaceId: 'test', runtimeId: 'local', generation: 'mapped' },
      { mapWorkspaceRoots: () => ({ workDir: '/container/project' }) },
    );
    const disposeLease = vi.fn();
    const tool = bashTool(runner, undefined, undefined, undefined, undefined, undefined, {
      runtime,
      permissionMode: stubPermissionModeService(() => 'yolo'),
      disposeLease,
    });
    const result = await executeTool(tool, context({ command: 'git status --short', cwd: '/other/repository' }));
    expect(result).toMatchObject({ isError: true, output: expect.stringContaining('outside runtime workspace') });
    expect(spawn).not.toHaveBeenCalled();
    expect(disposeLease).toHaveBeenCalledOnce();
  });

  it('uses each agent scope effective mode without elevating a restricted child from main yolo', async () => {
    _clearScopedRegistryForTests();
    registerScopedService(LifecycleScope.Agent, IBashTool, BashTool, ScopeActivation.OnDemand, 'os/backends');
    const { runner, exec } = createTestRunner(vi.fn(async () => processWithOutput()));
    const backend = disposables.add(new LocalRuntime('test', posixEnv, undefined, runner, undefined, undefined));
    const runtime: IAgentRuntimeService = {
      _serviceBrand: undefined,
      onDidChange: () => ({ dispose: () => {} }),
      isAvailable: () => true,
      inspect: () => backend,
      acquire: () => ({ runtime: backend, track: (resource) => resource, dispose: () => {} }),
    };
    const host = disposables.add(createScopedTestHost([
      stubPair(IConfigService, stubConfig()),
      stubPair(IFlagService, stubFlag()),
      stubPair(IAgentRuntimeService, runtime),
      stubPair(IAgentToolPolicyService, stubToolPolicy()),
    ]));
    const session = host.child(LifecycleScope.Session, 'session', [
      stubPair(ISessionContext, createTestCtx()),
      stubPair(ISessionWorkspaceContext, stubWorkspaceContext('/workspace')),
    ]);
    for (const [id, mode] of [['main', 'yolo'], ['child', 'yolo'], ['restricted-child', 'manual']] as const) {
      const agent = host.childOf(session, LifecycleScope.Agent, id, [
        stubPair(IAgentPermissionModeService, stubPermissionModeService(() => mode)),
        stubPair(IAgentTaskService, createFakeTaskService().service),
      ]);
      const result = await executeTool(agent.accessor.get(IBashTool), context({ command: 'git status --short', cwd: '/other/repository' }));
      expect(result.isError, id).toBe(mode !== 'yolo');
    }
    expect(exec).toHaveBeenCalledTimes(2);
  });

  it('keeps relative cwd traversal restricted in yolo', async () => {
    const { runner, exec } = createTestRunner(processWithOutput());
    const tool = bashTool(runner, undefined, undefined, undefined, undefined, undefined, {
      permissionMode: stubPermissionModeService(() => 'yolo'),
    });
    expect(await executeTool(tool, context({ command: 'pwd', cwd: '../other' }))).toMatchObject({ isError: true });
    expect(exec).not.toHaveBeenCalled();
  });

  it('reports workspace mapping failure before a runtime lease is acquired', async () => {
    const { runner } = createTestRunner(vi.fn(async () => { throw new Error('spawn failed'); }));
    const disposeLease = vi.fn();
    const runtime = new FakeRuntime({ workspaceId: 'test', runtimeId: 'remote', generation: 'test' }, {
      mapWorkspaceRoots: () => { throw new Error('mapping failed'); },
    });
    const tool = bashTool(runner, undefined, undefined, undefined, undefined, undefined, { runtime, disposeLease });
    expect(await executeTool(tool, context({ command: 'pwd' }))).toMatchObject({ isError: true, output: 'mapping failed' });
    expect(disposeLease).not.toHaveBeenCalled();
  });

  it('releases the runtime lease after spawn failure', async () => {
    const { runner } = createTestRunner(vi.fn(async () => { throw new Error('spawn failed'); }));
    const disposeLease = vi.fn();
    const tool = bashTool(runner, undefined, undefined, undefined, undefined, undefined, { disposeLease });
    expect(await executeTool(tool, context({ command: 'pwd' }))).toMatchObject({ isError: true, output: 'spawn failed' });
    expect(disposeLease).toHaveBeenCalledOnce();
  });

  it('exposes current metadata and schema', () => {
    const { runner } = createTestRunner(processWithOutput());
    const tool = bashTool(runner);

    expect(tool.name).toBe('Bash');
    expect(tool.parameters).toMatchObject({
      type: 'object',
      properties: { command: { type: 'string' } },
    });
    expect(BashInputSchema.safeParse({ command: 'echo hello' }).success).toBe(true);
    expect(BashInputSchema.safeParse({ command: '' }).success).toBe(false);
    expect(BashInputSchema.safeParse({ command: 'echo x', timeout: 0 }).success).toBe(false);
    expect(BashInputSchema.safeParse({ command: 'echo x', timeout: 300 }).success).toBe(true);
    expect(
      BashInputSchema.safeParse({
        command: 'watch',
        run_in_background: true,
        description: 'watch files',
        lifetime: 'service',
        disable_timeout: true,
      }).success,
    ).toBe(true);
  });

  it('describes the cwd, command, run_in_background, description, and disable_timeout parameters', () => {
    const { runner } = createTestRunner(processWithOutput());
    const tool = bashTool(runner);
    const properties = (tool.parameters as { properties: Record<string, { description?: string }> })
      .properties;

    for (const name of [
      'cwd',
      'command',
      'run_in_background',
      'description',
      'disable_timeout',
    ] as const) {
      const description = properties[name]?.description;
      expect(description, `${name} should have a non-empty description`).toBeTruthy();
      expect((description ?? '').trim().length).toBeGreaterThan(0);
    }
  });

  it('exposes a default timeout in the JSON Schema', () => {
    const { runner } = createTestRunner(processWithOutput());
    const tool = bashTool(runner);
    const properties = (tool.parameters as { properties: Record<string, { default?: number }> })
      .properties;

    expect(properties['timeout']?.default).toBe(60);
  });

  it('strips background instructions when background tools are disabled', () => {
    const { runner } = createTestRunner(processWithOutput());
    const tool = bashTool(
      runner,
      createTestEnv(),
      createTestCtx(),
      createFakeTaskService().service,
      stubToolPolicy(() => false),
    );

    expect(tool.description).toContain('Background execution is disabled for this agent; omit run_in_background.');
    expect(tool.description).not.toContain('Use `run_in_background=true`');
    expect(tool.description).not.toContain('TaskOutput');
    expect(tool.description).not.toContain('/tasks');
  });

  it('runs through runner.spawn, injects cwd, noninteractive env, and closes stdin', async () => {
    const proc = processWithOutput({ stdout: 'ok\n' });
    const { runner, exec } = createTestRunner(proc);
    const tool = bashTool(runner);

    const result = await executeTool(tool, context({ command: 'printf ok', timeout: 60 }));

    expect(exec).toHaveBeenCalledTimes(1);
    const [command, args, execOptions] = exec.mock.calls[0]!;
    expect(command).toBe('/bin/bash');
    expect(args).toEqual(['-c', "cd '/workspace' && printf ok"]);
    expect(execOptions?.env).toMatchObject({
      NO_COLOR: '1',
      TERM: 'dumb',
    });
    expect(proc.stdin.end).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      output: 'ok\n',
      isError: false,
    });
  });

  it('uses args.cwd when provided', async () => {
    const { runner, exec } = createTestRunner(processWithOutput({ stdout: 'sub\n' }));
    const tool = bashTool(runner);

    await executeTool(tool, context({ command: 'pwd', cwd: '/workspace/project', timeout: 60 }));

    expect(exec.mock.calls[0]?.[0]).toBe('/bin/bash');
    expect(exec.mock.calls[0]?.[1]).toEqual(['-c', "cd '/workspace/project' && pwd"]);
  });

  it('uses the kaos cwd as the default working directory', async () => {
    const { runner, exec } = createTestRunner(processWithOutput({ stdout: '' }));
    const tool = bashTool(runner, posixEnv, createTestCtx('/var/app'));

    await executeTool(tool, context({ command: 'pwd', timeout: 60 }));

    expect(exec.mock.calls[0]?.[0]).toBe('/bin/bash');
    expect(exec.mock.calls[0]?.[1]).toEqual(['-c', "cd '/var/app' && pwd"]);
  });

  it('uses Git Bash semantics on Windows', async () => {
    const proc = processWithOutput({ stdout: 'ok\n' });
    const { runner, exec } = createTestRunner(proc);
    const tool = bashTool(runner, windowsBashEnv, createTestCtx('C:\\Users\\me\\project'));

    const result = await executeTool(tool, context({ command: 'echo ok 2>nul', timeout: 60 }));

    expect(exec).toHaveBeenCalledTimes(1);
    const [command, args, execOptions] = exec.mock.calls[0]!;
    expect(command).toBe('C:\\Program Files\\Git\\bin\\bash.exe');
    expect(args).toEqual(['-c', "cd '/c/Users/me/project' && echo ok 2>/dev/null"]);
    expect(execOptions?.env).toMatchObject({ SHELL: 'C:\\Program Files\\Git\\bin\\bash.exe' });
    expect(execOptions?.ownedProcessTree).toBe(true);
    expect(execOptions?.ownedProcessLifetime).toBe('owner');
    expect(result).toMatchObject({
      output: 'ok\n',
      isError: false,
    });
  });

  it('does not attach remote Windows commands to the local backend owner lifetime', async () => {
    const { runner, exec } = createTestRunner(processWithOutput({ stdout: 'remote\n' }));
    const runtime = Object.assign(new FakeRuntime({ workspaceId: 'test', runtimeId: 'ssh:example', generation: 'test' }, {
      capabilities: ['process'], pathClass: 'win32', environment: windowsBashEnv,
    }), { process: runner });
    const tool = bashTool(runner, windowsBashEnv, createTestCtx('C:\\workspace'), undefined, undefined, undefined, { runtime });
    expect(await executeTool(tool, context({ command: 'echo remote' }))).toMatchObject({ isError: false });
    expect(exec.mock.calls[0]?.[2]?.ownedProcessLifetime).toBeUndefined();
  });

  it('notifies pathIndex at settlement for mutating Bash and skips read-only Bash', async () => {
    const notifyExternalChange = vi.fn();
    const invalidate = vi.fn();
    const { runner, exec } = createTestRunner(vi.fn(async () => {
      expect(notifyExternalChange).not.toHaveBeenCalled();
      expect(invalidate).not.toHaveBeenCalled();
      return processWithOutput({ stdout: 'created\n' });
    }));
    const env = createTestEnv();
    const session = createTestCtx();
    const runtime = disposables.add(new LocalRuntime(session.workspaceId, env, undefined, runner, undefined, undefined));
    Object.assign(runtime, { pathIndex: { notifyExternalChange, invalidate, dispose: async () => {} } });
    const tool = bashTool(runner, env, session, undefined, undefined, undefined, { runtime });

    expect(await executeTool(tool, context({ command: 'ls -al' }))).toMatchObject({ isError: false });
    expect(notifyExternalChange).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();

    expect(await executeTool(tool, context({ command: 'touch created.txt' }))).toMatchObject({ isError: false });
    expect(exec).toHaveBeenCalledTimes(2);
    expect(notifyExternalChange).toHaveBeenCalledTimes(1);
    expect(invalidate).not.toHaveBeenCalled();
  });

  it('causes zero full rebuilds across N Bash calls with a healthy watcher and one coalesced reconcile without a watcher', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bash-path-index-'));
    const root = join(dir, 'repo');
    await mkdir(root, { recursive: true });
    let inventoryCalls = 0;
    const cpu: ICpuWorkerService = {
      _serviceBrand: undefined,
      request: async <T>(operation: unknown) => {
        if ((operation as { readonly type: string }).type === 'workspace.paths') {
          inventoryCalls += 1;
          return {
            overflow: false,
            entries: [{ path: 'a.ts', name: 'a.ts', kind: 'file', mtimeMs: 10, ctimeMs: 10, size: 8, ino: 1 }],
          } as T;
        }
        return undefined as T;
      },
    };
    const env = createTestEnv();
    const session = createTestCtx(root);
    try {
      const watchedIndex = new WorkspacePathIndex(root, cpu, undefined, { reconcileDebounceMs: 25 });
      const { runner: watchedRunner } = createTestRunner(vi.fn(async () => processWithOutput({ stdout: 'ok\n' })));
      const watchedRuntime = disposables.add(new LocalRuntime(session.workspaceId, env, undefined, watchedRunner, undefined, undefined, watchedIndex));
      const watchedTool = bashTool(watchedRunner, env, session, undefined, undefined, undefined, { runtime: watchedRuntime });
      await watchedIndex.refresh();
      expect(watchedIndex.isWatching).toBe(true);
      expect(inventoryCalls).toBe(1);

      for (let i = 0; i < 5; i += 1) {
        expect(await executeTool(watchedTool, context({ command: `touch file-${i}.txt` }))).toMatchObject({ isError: false });
      }
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 80));
      expect(inventoryCalls).toBe(1);

      inventoryCalls = 0;
      const unwatchedIndex = new WorkspacePathIndex(root, cpu, undefined, {
        watch: (() => { throw new Error('unsupported'); }) as unknown as typeof import('node:fs').watch,
        reconcileDebounceMs: 30,
      });
      const { runner: unwatchedRunner } = createTestRunner(vi.fn(async () => processWithOutput({ stdout: 'ok\n' })));
      const unwatchedRuntime = disposables.add(new LocalRuntime(session.workspaceId, env, undefined, unwatchedRunner, undefined, undefined, unwatchedIndex));
      const unwatchedTool = bashTool(unwatchedRunner, env, session, undefined, undefined, undefined, { runtime: unwatchedRuntime });
      await unwatchedIndex.refresh();
      expect(unwatchedIndex.isWatching).toBe(false);
      expect(inventoryCalls).toBe(1);

      for (let i = 0; i < 5; i += 1) {
        expect(await executeTool(unwatchedTool, context({ command: `touch file-${i}.txt` }))).toMatchObject({ isError: false });
      }
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
      expect(inventoryCalls).toBe(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('returns stderr and marks non-zero exit codes as tool errors', async () => {
    const { runner } = createTestRunner(processWithOutput({ stderr: 'boom\n', exitCode: 2 }));
    const tool = bashTool(runner);

    const result = await executeTool(tool, context({ command: 'exit 2', timeout: 60 }));

    expect(result).toMatchObject({
      isError: true,
      brief: 'Failed with exit code: 2',
    });
    expect(result.output).toContain('boom\n');
    expect(result.output).toContain('Command failed with exit code: 2.');
  });

  it('returns both stdout and stderr when a command succeeds', async () => {
    const { runner } = createTestRunner(processWithOutput({ stdout: 'out\n', stderr: 'warn\n' }));
    const tool = bashTool(runner);

    const result = await executeTool(tool, context({ command: 'mixed', timeout: 60 }));

    expect(result).toMatchObject({
      output: 'out\nwarn\n',
      isError: false,
    });
  });

  it('appends a Read hint after a file read only when enabled in config', async () => {
    const ctx = createTestCtx();
    const byDefault = bashTool(createTestRunner(processWithOutput({ stdout: 'contents\n' })).runner,
      undefined, ctx);
    const plain = await executeTool(byDefault, context({ command: 'cat README.md' }));
    expect(plain.output).toBe('contents\n');

    const enabled = bashTool(createTestRunner(processWithOutput({ stdout: 'contents\n' })).runner,
      undefined, ctx, undefined, undefined, stubConfig({ background: { bashFileToolHints: true } }));
    const result = await executeTool(enabled, context({ command: 'cat README.md' }));
    expect(result.output).toBe('contents\n\nHint: to read a file, use Read (supports line ranges) instead of Bash.');
  });

  it('returns both stdout and stderr when a command fails', async () => {
    const { runner } = createTestRunner(
      processWithOutput({ stdout: 'partial\n', stderr: 'boom\n', exitCode: 2 }),
    );
    const tool = bashTool(runner);

    const result = await executeTool(tool, context({ command: 'mixed fail', timeout: 60 }));

    expect(result).toMatchObject({
      isError: true,
      brief: 'Failed with exit code: 2',
    });
    expect(result.output).toContain('partial\nboom\n');
    expect(result.output).toContain('Command failed with exit code: 2.');
  });

  it('returns the service failure reason when foreground process wait rejects', async () => {
    const { runner } = createTestRunner(
      processWithOutput({
        stdout: 'partial output\n',
        exitCode: null,
        wait: async () => {
          throw new Error('wait failed');
        },
      }),
    );
    const tool = bashTool(runner);

    const result = await executeTool(tool, context({ command: 'wait fails', timeout: 60 }));

    expect(result).toMatchObject({
      isError: true,
      brief: 'wait failed',
    });
    expect(result.output).toContain('partial output\nwait failed');
    expect(result.output).not.toContain('exit code: null');
  });

  it('preserves foreground stdout and stderr arrival order', async () => {
    vi.useFakeTimers();
    try {
      const proc = processWithInterleavedOutput([
        { stream: 'stderr', text: 'err-first\n', delayMs: 0 },
        { stream: 'stdout', text: 'out-second\n', delayMs: 5 },
        { stream: 'stderr', text: 'err-third\n', delayMs: 10 },
      ]);
      const { runner } = createTestRunner(proc);
      const tool = bashTool(runner);

      const resultPromise = executeTool(tool, context({ command: 'mixed', timeout: 60 }));
      await vi.advanceTimersByTimeAsync(11);

      const result = await resultPromise;
      expect(result).toMatchObject({
        isError: false,
        output: 'err-first\nout-second\nerr-third\n',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('interprets small timeout values as seconds at runtime', async () => {
    vi.useFakeTimers();
    try {
      let resolveWait: (code: number) => void = () => {};
      const waitPromise = new Promise<number>((resolve) => {
        resolveWait = resolve;
      });
      const proc = processWithOutput({
        wait: async () => waitPromise,
        kill: async () => {
          resolveWait(143);
        },
      });
      const { runner } = createTestRunner(proc);
      const tool = bashTool(runner);

      const running = executeTool(tool, context({ command: 'sleep 3', timeout: 2 }));
      await vi.advanceTimersByTimeAsync(1_999);
      expect(proc.kill).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      const result = await running;

      expect(proc.kill).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        isError: false,
      });
      expect(result.output).toContain('task_id: bash-');
      resolveWait(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports a timed-out command with the timeout message when auto-background is disabled', async () => {
    vi.useFakeTimers();
    try {
      let resolveWait: (code: number) => void = () => {};
      const waitPromise = new Promise<number>((resolve) => {
        resolveWait = resolve;
      });
      const proc = processWithOutput({
        wait: async () => waitPromise,
        kill: async () => {
          resolveWait(143);
        },
      });
      const { runner } = createTestRunner(proc);
      const tool = bashTool(
        runner,
        createTestEnv(),
        createTestCtx(),
        createFakeTaskService().service,
        stubToolPolicy(),
        stubConfig({ task: { bashAutoBackgroundOnTimeout: false } }),
      );

      const running = executeTool(tool, context({ command: 'sleep 2', timeout: 1 }));
      await vi.advanceTimersByTimeAsync(1000);
      await vi.advanceTimersByTimeAsync(250);
      const result = await running;

      expect(result).toMatchObject({ isError: true, brief: 'Killed by timeout (1s)' });
      expect(result.output).toContain('Command killed by timeout (1s)');
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports timeout instead of premature close when cleanup destroys open output streams', async () => {
    vi.useFakeTimers();
    try {
      const proc = processWithOpenStreamsThatExitOnKill();
      const { runner } = createTestRunner(proc);
      const tool = bashTool(
        runner,
        createTestEnv(),
        createTestCtx(),
        createFakeTaskService().service,
        stubToolPolicy(),
        stubConfig({ task: { bashAutoBackgroundOnTimeout: false } }),
      );

      const running = executeTool(tool, context({ command: 'sleep 2', timeout: 1 }));
      await vi.advanceTimersByTimeAsync(1000);
      await vi.advanceTimersByTimeAsync(250);
      const result = await running;

      expect(proc.kill).toHaveBeenCalledWith('SIGTERM');
      expect(result).toMatchObject({ isError: true, brief: 'Killed by timeout (1s)' });
      expect(result.output).toContain('Command killed by timeout (1s)');
      expect(result.output).not.toContain('Premature close');
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports a stream read error as a tool error even when the process exits with code 0', async () => {
    const proc = processWithStreamError({
      stdoutError: new Error('SSH channel read failed'),
      exitCode: 0,
    });
    const { runner } = createTestRunner(proc);
    const tool = bashTool(runner);

    const result = await executeTool(tool, context({ command: 'remote-cmd', timeout: 60 }));

    expect(result).toMatchObject({ isError: true });
    expect(result.output).toContain('SSH channel read failed');
  });

  it('does not spawn when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const { runner, exec } = createTestRunner(processWithOutput());
    const tool = bashTool(runner);

    const result = await executeTool(tool, context({ command: 'echo nope' }, controller.signal));

    expect(result).toMatchObject({ isError: true, output: 'Aborted before command started' });
    expect(exec).not.toHaveBeenCalled();
  });

  it('kills the process and returns an abort result when aborted while running', async () => {
    let resolveWait: (code: number) => void = () => {};
    const waitPromise = new Promise<number>((resolve) => {
      resolveWait = resolve;
    });
    const proc = processWithOutput({
      wait: async () => waitPromise,
      kill: async () => {
        resolveWait(143);
      },
    });
    const { runner } = createTestRunner(proc);
    const controller = new AbortController();
    const tool = bashTool(runner);

    const running = executeTool(tool, context({ command: 'sleep 10' }, controller.signal));
    await vi.waitFor(() => {
      expect(proc.stdin.end).toHaveBeenCalled();
    });
    controller.abort();
    const result = await running;

    expect(proc.kill).toHaveBeenCalledWith('SIGTERM');
    expect(result).toMatchObject({ isError: true });
    expect(result.output).toContain('Interrupted by user');
  });

  it('caps retained output and reports the true total via spill when stdout exceeds the retention cap', async () => {
    const huge = Buffer.alloc(10 * 1024 * 1024 + 1, 'x');
    const { runner } = createTestRunner(processWithOutput({ stdout: huge }));
    const tool = bashTool(runner);

    const result = await executeTool(tool, context({ command: 'yes', timeout: 60 }));

    expect(result.output).toBe('x'.repeat(10_000_000));
    expect(result.spill?.totalChars).toBe(10 * 1024 * 1024 + 1);
  });

  it('does not shape output inline at the tool layer', async () => {
    const huge = Buffer.alloc(10 * 1024 * 1024 + 1, 'x');
    const { runner } = createTestRunner(processWithOutput({ stdout: huge }));
    const { service } = createFakeTaskService({ outputPersistenceAvailable: false });
    const tool = bashTool(runner, createTestEnv(), createTestCtx(), service);

    const result = await executeTool(tool, context({ command: 'yes', timeout: 60 }));

    expect(typeof result.output).toBe('string');
    const output = result.output as string;
    expect(output).not.toContain('[...truncated]');
    expect(output).not.toContain('Output is truncated');
    expect(result.spill?.suffix).toBe('Command executed successfully.');
  });

  it('appends the failure message after retained output when the command fails', async () => {
    const huge = Buffer.alloc(10 * 1024 * 1024 + 1, 'E');
    const { runner } = createTestRunner(processWithOutput({ stdout: huge, exitCode: 1 }));
    const tool = bashTool(runner);

    const result = await executeTool(tool, context({ command: 'fail-and-flood', timeout: 60 }));

    expect(result).toMatchObject({ isError: true });
    expect(typeof result.output).toBe('string');
    const output = result.output as string;
    expect(output.startsWith('E'.repeat(10_000_000))).toBe(true);
    expect(output).toContain('Command failed with exit code: 1.');
    expect(result.spill?.totalChars).toBe(10 * 1024 * 1024 + 1);
  });

  it('points the spill at the persisted task log without duplicating TaskOutput guidance', async () => {
    const fullOutput = `${'short line\n'.repeat(6_000)}tail survives\n`;
    const { runner } = createTestRunner(processWithOutput({ stdout: fullOutput }));
    const { service, persisted } = createFakeTaskService();
    const tool = bashTool(runner, createTestEnv(), createTestCtx(), service);

    const result = await executeTool(tool, context({ command: 'flood', timeout: 60 }));

    expect(result.output).toBe(fullOutput);
    const spill = result.spill;
    expect(spill).toBeDefined();
    const taskId = /^\/fake\/tasks\/(bash-[0-9a-z]{8})\/output\.log$/.exec(
      spill!.outputPath!,
    )?.[1];
    expect(taskId).toBeTruthy();
    expect(persisted.has(taskId!)).toBe(true);
    expect(spill!.totalChars).toBe(fullOutput.length);
    expect(spill!.suffix).toContain(`task_id: ${taskId}`);
    expect(spill!.suffix).toContain('output_size_bytes:');
    expect(spill!.suffix).not.toContain('TaskOutput');
  });

  it('leaves the result for generic pipeline spill when task-log persistence is unavailable', async () => {
    const fullOutput = `${'short line\n'.repeat(6_000)}tail survives\n`;
    const { runner } = createTestRunner(processWithOutput({ stdout: fullOutput }));
    const { service, persisted } = createFakeTaskService({ outputPersistenceAvailable: false });
    const tool = bashTool(runner, createTestEnv(), createTestCtx(), service);

    const result = await executeTool(tool, context({ command: 'flood', timeout: 60 }));

    expect(result.output).toBe(fullOutput);
    expect(result.spill).toEqual({ suffix: 'Command executed successfully.' });
    expect(persisted.size).toBe(0);
  });

  it('leaves the result untouched at exactly the delivery cap boundary', async () => {
    const fullOutput = 'x'.repeat(50_000);
    const { runner } = createTestRunner(processWithOutput({ stdout: fullOutput }));
    const { service, persisted } = createFakeTaskService();
    const tool = bashTool(runner, createTestEnv(), createTestCtx(), service);

    const result = await executeTool(tool, context({ command: 'edge', timeout: 60 }));

    expect(result.output).toBe(fullOutput);
    expect(result.spill).toBeUndefined();
    expect(persisted.size).toBe(0);
  });

  it('reuses the persisted task log even when output exceeds the retention budget', async () => {
    const huge = Buffer.alloc(10 * 1024 * 1024 + 1, 'x');
    const { runner } = createTestRunner(processWithOutput({ stdout: huge }));
    const { service, persisted } = createFakeTaskService();
    const tool = bashTool(runner, createTestEnv(), createTestCtx(), service);

    const result = await executeTool(tool, context({ command: 'yes', timeout: 60 }));

    expect(persisted.size).toBe(1);
    const taskId = /^\/fake\/tasks\/(bash-[0-9a-z]{8})\/output\.log$/.exec(
      result.spill!.outputPath!,
    )?.[1];
    expect(taskId).toBeTruthy();
    expect(persisted.has(taskId!)).toBe(true);
    expect(result.spill?.totalChars).toBe(10 * 1024 * 1024 + 1);
  });

  it('carries the failure message in the spill suffix when retention capped the output', async () => {
    const huge = Buffer.alloc(10 * 1024 * 1024 + 1, 'E');
    const { runner } = createTestRunner(processWithOutput({ stdout: huge, exitCode: 1 }));
    const { service } = createFakeTaskService();
    const tool = bashTool(runner, createTestEnv(), createTestCtx(), service);

    const result = await executeTool(tool, context({ command: 'fail-and-flood', timeout: 60 }));

    expect(result).toMatchObject({ isError: true });
    expect(result.spill?.suffix).toContain('Command failed with exit code: 1.');
  });

  it('does not add TaskOutput guidance to persisted spill metadata', async () => {
    const fullOutput = 'short line\n'.repeat(6_000);
    const { runner } = createTestRunner(processWithOutput({ stdout: fullOutput }));
    const { service } = createFakeTaskService();
    const tool = bashTool(runner, createTestEnv(), createTestCtx(), service, stubToolPolicy(() => false));

    const result = await executeTool(tool, context({ command: 'flood', timeout: 60 }));

    expect(result.spill?.outputPath).toContain('/fake/tasks/');
    expect(result.spill?.suffix).toContain('task_id:');
    expect(result.spill?.suffix).not.toContain('TaskOutput');
  });

  it('rejects empty-string commands at the schema layer', () => {
    expect(BashInputSchema.safeParse({ command: '' }).success).toBe(false);
  });

  it('does not inject GIT_SSH_COMMAND into the spawn environment', async () => {
    const previous = process.env['GIT_SSH_COMMAND'];
    delete process.env['GIT_SSH_COMMAND'];
    try {
      const { runner, exec } = createTestRunner(processWithOutput({ stdout: 'ok\n' }));
      const tool = bashTool(runner);

      await executeTool(tool, context({ command: 'true', timeout: 60 }));

      const env = exec.mock.calls[0]?.[2]?.env as Record<string, string>;
      expect(Object.prototype.hasOwnProperty.call(env, 'GIT_SSH_COMMAND')).toBe(false);
    } finally {
      if (previous !== undefined) process.env['GIT_SSH_COMMAND'] = previous;
    }
  });

  it('rewrites nul-redirect on Windows so the spawned argv has /dev/null', async () => {
    const { runner, exec } = createTestRunner(processWithOutput({ stdout: '' }));
    const tool = bashTool(runner, windowsBashEnv, createTestCtx('C:\\Users\\me\\project'));

    await executeTool(tool, context({ command: 'ls 2>nul', timeout: 60 }));

    const args = exec.mock.calls[0]?.[1] as readonly string[];
    expect(args[1]).toBe("cd '/c/Users/me/project' && ls 2>/dev/null");
  });

  it('passes nul-redirect through unchanged on Linux so the argv keeps the literal file target', async () => {
    const { runner, exec } = createTestRunner(processWithOutput({ stdout: '' }));
    const tool = bashTool(runner);

    await executeTool(tool, context({ command: 'ls 2>nul', timeout: 60 }));

    const args = exec.mock.calls[0]?.[1] as readonly string[];
    expect(args[1]).toBe("cd '/workspace' && ls 2>nul");
  });

  it('exposes concise shell safety and background guidance', () => {
    const { runner } = createTestRunner(processWithOutput());
    const tool = bashTool(runner);

    const description = tool.description;
    expect(description).toContain('`bash`');
    expect(description).toContain('by default 60 and at most 300');
    expect(description).toContain('may move to background on timeout');
    expect(description).toContain('run_in_background=true');
    expect(description).not.toContain('${');
  });

  it('describes killed-on-timeout foreground commands when automatic backgrounding is off', () => {
    const { runner } = createTestRunner(processWithOutput());
    const tool = bashTool(runner, undefined, undefined, undefined, undefined, stubConfig({ background: { bashAutoBackgroundOnTimeout: false } }));

    expect(tool.description).toContain('Foreground commands are killed on timeout.');
    expect(tool.description).not.toContain('may move to background on timeout');
  });

  it('disables background execution when TaskList is inactive even if TaskOutput/TaskStop are active', async () => {
    const { runner, exec } = createTestRunner(processWithOutput());
    const tool = bashTool(
      runner,
      createTestEnv(),
      createTestCtx(),
      createFakeTaskService().service,
      stubToolPolicy((name) => name !== 'TaskList'),
    );

    const result = await executeTool(
      tool,
      context({ command: 'sleep 10', run_in_background: true, description: 'watch' }),
    );

    expect(result).toMatchObject({ isError: true });
    expect(result.output).toContain('Background execution is not available');
    expect(exec).not.toHaveBeenCalled();
  });

  it('resolves the detach timeout from the bashTaskTimeoutS config', async () => {
    async function detachTimeoutMsFor(
      configValues: Record<string, unknown>,
    ): Promise<number | undefined> {
      const { runner } = createTestRunner(processWithOutput());
      const { service, tasks } = createFakeTaskService();
      const tool = bashTool(
        runner,
        createTestEnv(),
        createTestCtx(),
        service,
        stubToolPolicy(),
        stubConfig(configValues),
      );

      const result = await executeTool(
        tool,
        context({ command: 'watch', run_in_background: true, description: 'watch files' }),
      );
      expect(result).toMatchObject({ isError: false });

      const taskId = service.list(false)[0]!.taskId;
      return tasks.get(taskId)?.options.detachTimeoutMs;
    }

    await expect(detachTimeoutMsFor({})).resolves.toBe(600_000);
    await expect(detachTimeoutMsFor({ task: { bashTaskTimeoutS: 30 } })).resolves.toBe(30_000);
    await expect(detachTimeoutMsFor({ background: { bashTaskTimeoutS: 45 } })).resolves.toBe(
      45_000,
    );
    await expect(detachTimeoutMsFor({ task: { bashTaskTimeoutS: 0 } })).resolves.toBe(0);
  });
});

describe('BashTool background mode', () => {
  it('can detach a foreground command through the background service', async () => {
    const { proc, finish } = pendingProcess();
    const { runner } = createTestRunner(proc);
    const { service } = createFakeTaskService();
    const tool = bashTool(runner, createTestEnv(), createTestCtx(), service);

    const running = executeTool(tool, context({ command: 'sleep 10', timeout: 60 }));
    await vi.waitFor(() => {
      expect(service.list(false)).toHaveLength(1);
    });
    const task = service.list(false)[0]!;
    await vi.waitFor(() => {
      expect((proc.stdout as PassThrough).listenerCount('data')).toBeGreaterThanOrEqual(1);
    });
    (proc.stdout as PassThrough).write('before detach\n');

    expect(task).toMatchObject({
      kind: 'process',
      detached: false,
      command: 'sleep 10',
    });

    service.detach(task.taskId);
    const result = await running;
    (proc.stdout as PassThrough).write('after detach\n');

    expect(result).toMatchObject({ isError: false });
    expect(result.output).toContain('before detach\n');
    expect(result.output).not.toContain('after detach\n');
    expect(result).toMatchObject({ allowsTurnEndWithSendMessage: undefined });
    expect(result.output).toContain(`task_id: ${task.taskId}`);
    expect(result.output).toContain('automatic_notification: true');
    expect(result.output).toContain('next_step: Continue your current work; completion arrives automatically.');
    expect(result.output).not.toContain('TaskOutput');
    expect(result.output).not.toContain('TaskStop');
    expect(result.output).not.toContain('/tasks');
    expect((result as { brief?: string }).brief).toBe(`Backgrounded ${task.taskId}`);
    expect(service.getTask(task.taskId)).toMatchObject({ detached: true });
    await vi.waitFor(async () => {
      await expect(service.readOutput(task.taskId)).resolves.toContain('after detach\n');
    });

    finish();
    await expect(service.wait(task.taskId)).resolves.toMatchObject({
      status: 'completed',
    });
  });

  it('detaches a running foreground command to background on steer without killing it', async () => {
    const { proc, finish } = pendingProcess();
    const { runner } = createTestRunner(proc);
    const { service } = createFakeTaskService();
    const tool = bashTool(runner, createTestEnv(), createTestCtx(), service);
    const steer = new AbortController();
    const cancel = new AbortController();

    const running = executeTool(tool, context({ command: 'sleep 30', timeout: 60 }, cancel.signal, undefined, steer.signal));
    await vi.waitFor(() => {
      expect(service.list(false)).toHaveLength(1);
    });
    const task = service.list(false)[0]!;
    await vi.waitFor(() => {
      expect((proc.stdout as PassThrough).listenerCount('data')).toBeGreaterThanOrEqual(1);
    });
    (proc.stdout as PassThrough).write('partial output\n');
    steer.abort(new Error('new input'));

    const result = await running;
    expect(result).toMatchObject({ isError: false, brief: `Backgrounded ${task.taskId} on new input` });
    expect(result.output).toContain(`task_id: ${task.taskId}`);
    expect(result.output).toContain('New input ended this foreground wait');
    expect(result.output).toContain('partial output\n');
    expect(proc.kill).not.toHaveBeenCalled();
    expect(service.getTask(task.taskId)).toMatchObject({ detached: true, status: 'running' });

    cancel.abort(userCancellationReason());
    expect(proc.kill).not.toHaveBeenCalled();

    finish();
    await expect(service.wait(task.taskId)).resolves.toMatchObject({
      detached: true,
      status: 'completed',
    });
  });

  it('releases a foreground command queued for a saturated local slot on steer without spawning when skipUnstartedToolsOnInput is true, and spawns detached by default', async () => {
    const maxSlots = Math.max(4, Math.min(6, Math.floor(availableParallelism() / 3)));
    const skipHolders = Array.from({ length: maxSlots }, () => pendingProcess());
    let skipSpawnCount = 0;
    const skipRunner: IHostProcessService = {
      _serviceBrand: undefined,
      spawn: vi.fn(async () => {
        const next = skipHolders[skipSpawnCount];
        skipSpawnCount += 1;
        return next?.proc ?? pendingProcess().proc;
      }),
    };
    const { service: skipService } = createFakeTaskService();
    const skipTool = bashTool(
      skipRunner,
      createTestEnv(),
      createTestCtx(),
      skipService,
      stubToolPolicy(),
      stubConfig({ loopControl: { skipUnstartedToolsOnInput: true } }),
    );

    const skipActiveRuns = skipHolders.map((_, index) =>
      executeTool(skipTool, context({ command: `sleep 3${String(index)}`, timeout: 60 })),
    );
    await vi.waitFor(() => {
      expect(skipSpawnCount).toBe(maxSlots);
      expect(skipService.list(false)).toHaveLength(maxSlots);
    });

    const skipSteer = new AbortController();
    const skipQueuedRun = executeTool(skipTool, context({ command: 'echo queued', timeout: 60 }, undefined, undefined, skipSteer.signal));
    await Promise.resolve();
    expect(skipSpawnCount).toBe(maxSlots);

    skipSteer.abort(new Error('new input'));
    const skipQueuedResult = await skipQueuedRun;
    expect(skipQueuedResult.isError).toBe(false);
    expect(skipQueuedResult.output).toContain('New input arrived before this command started');
    expect(skipSpawnCount).toBe(maxSlots);

    for (const holder of skipHolders) holder.finish(0);
    await Promise.all(skipActiveRuns);

    const defaultHolders = Array.from({ length: maxSlots }, () => pendingProcess());
    const detachedHolder = pendingProcess();
    let defaultSpawnCount = 0;
    const defaultRunner: IHostProcessService = {
      _serviceBrand: undefined,
      spawn: vi.fn(async () => {
        const next = defaultHolders[defaultSpawnCount] ?? detachedHolder;
        defaultSpawnCount += 1;
        return next.proc;
      }),
    };
    const { service: defaultService } = createFakeTaskService();
    const defaultTool = bashTool(defaultRunner, createTestEnv(), createTestCtx(), defaultService);

    const defaultActiveRuns = defaultHolders.map((_, index) =>
      executeTool(defaultTool, context({ command: `sleep 5${String(index)}`, timeout: 60 })),
    );
    await vi.waitFor(() => {
      expect(defaultSpawnCount).toBe(maxSlots);
      expect(defaultService.list(false)).toHaveLength(maxSlots);
    });

    const defaultSteer = new AbortController();
    const defaultQueuedRun = executeTool(defaultTool, context({ command: 'echo queued-default', timeout: 60 }, undefined, undefined, defaultSteer.signal));
    await Promise.resolve();
    expect(defaultSpawnCount).toBe(maxSlots);

    defaultSteer.abort(new Error('new input'));
    const defaultQueuedResult = await defaultQueuedRun;
    expect(defaultQueuedResult.isError).toBe(false);
    expect(defaultQueuedResult.output).not.toContain('New input arrived before this command started');
    expect(defaultQueuedResult.output).toContain('New input ended this foreground wait');
    if (defaultQueuedResult.isError !== true) {
      expect(defaultQueuedResult.allowsTurnEndWithSendMessage).toBeUndefined();
    }
    expect(defaultSpawnCount).toBe(maxSlots + 1);

    detachedHolder.finish(0);
    for (const holder of defaultHolders) holder.finish(0);
    await Promise.all(defaultActiveRuns);
  });

  it('skips spawning on slot handoff when skipUnstartedToolsOnInput is true, and releases the foreground slot while spawning detached by default', async () => {
    const maxSlots = Math.max(4, Math.min(6, Math.floor(availableParallelism() / 3)));
    const holders = Array.from({ length: maxSlots }, () => pendingProcess());
    let spawnCount = 0;
    const runner: IHostProcessService = {
      _serviceBrand: undefined,
      spawn: vi.fn(async () => {
        const next = holders[spawnCount];
        spawnCount += 1;
        return next?.proc ?? processWithOutput({ stdout: 'ok\n', exitCode: 0 });
      }),
    };
    const { service } = createFakeTaskService();
    const tool = bashTool(
      runner,
      createTestEnv(),
      createTestCtx(),
      service,
      stubToolPolicy(),
      stubConfig({ loopControl: { skipUnstartedToolsOnInput: true } }),
    );

    const activeRuns = holders.map((_, index) =>
      executeTool(tool, context({ command: `sleep 4${String(index)}`, timeout: 60 })),
    );
    await vi.waitFor(() => {
      expect(spawnCount).toBe(maxSlots);
      expect(service.list(false)).toHaveLength(maxSlots);
    });

    const steer = new AbortController();
    const queuedRun = executeTool(tool, context({ command: 'echo handoff', timeout: 60 }, undefined, undefined, steer.signal));
    await Promise.resolve();
    expect(spawnCount).toBe(maxSlots);

    const firstTaskId = service.list(false)[0]!.taskId;
    service.detach(firstTaskId);
    queueMicrotask(() => steer.abort(new Error('new input')));

    const queuedResult = await queuedRun;
    expect(queuedResult.isError).toBe(false);
    expect(queuedResult.output).toContain('New input arrived before this command started');
    expect(spawnCount).toBe(maxSlots);

    const followUp = await executeTool(tool, context({ command: 'echo after-handoff', timeout: 60 }));
    expect(followUp.isError).toBe(false);
    expect(spawnCount).toBe(maxSlots + 1);

    for (const holder of holders) holder.finish(0);
    await Promise.all(activeRuns);
  });

  it('does not detach a foreground command on steer when background tools are disabled', async () => {
    const { proc, finish } = pendingProcess();
    const { runner } = createTestRunner(proc);
    const { service } = createFakeTaskService();
    const tool = bashTool(runner, createTestEnv(), createTestCtx(), service, stubToolPolicy(() => false));
    const steer = new AbortController();
    let settled = false;

    const running = executeTool(tool, context({ command: 'sleep 30', timeout: 60 }, undefined, undefined, steer.signal))
      .then((result) => { settled = true; return result; });
    await vi.waitFor(() => {
      expect(service.list(false)).toHaveLength(1);
    });
    steer.abort(new Error('new input'));
    await Promise.resolve();

    expect(settled).toBe(false);
    expect(service.list(false)[0]).toMatchObject({ detached: false, status: 'running' });
    finish(0);
    expect((await running).isError).toBe(false);
  });

  it('cleans up the steer listener after normal foreground completion without detaching', async () => {
    const { proc, finish } = pendingProcess();
    const { runner } = createTestRunner(proc);
    const { service } = createFakeTaskService();
    const detach = vi.spyOn(service, 'detach');
    const tool = bashTool(runner, createTestEnv(), createTestCtx(), service);
    const steer = new AbortController();

    const running = executeTool(tool, context({ command: 'echo ok', timeout: 60 }, undefined, undefined, steer.signal));
    await vi.waitFor(() => {
      expect(service.list(false)).toHaveLength(1);
    });
    finish(0);
    expect((await running).isError).toBe(false);

    steer.abort(new Error('late input'));
    expect(detach).not.toHaveBeenCalled();
  });

  it('auto-detaches foreground Bash after 15s on main and branch outside goal mode while keeping full timeout on subagents and active goals', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const makeScope = (agentId: string, parentAgentId?: string, isBranch?: boolean): IAgentScopeContext => ({
        _serviceBrand: undefined,
        agentId,
        parentAgentId,
        isBranch,
        agentScope: `agents/${agentId}`,
      } as unknown as IAgentScopeContext);
      const makeGoals = (active: boolean): IAgentGoalService => ({
        _serviceBrand: undefined,
        getGoal: () => ({ goal: active ? { status: 'active' } : undefined }),
      } as unknown as IAgentGoalService);

      for (const caller of [
        { scope: makeScope('main'), goals: makeGoals(false) },
        { scope: makeScope('branch-1', 'main', true), goals: makeGoals(false) },
        { scope: makeScope('branch-2', 'main', true), goals: makeGoals(true) },
      ]) {
        const { proc, finish } = pendingProcess();
        const { runner } = createTestRunner(proc);
        const { service } = createFakeTaskService();
        const tool = bashTool(runner, createTestEnv(), createTestCtx(), service, stubToolPolicy(), stubConfig(), caller);
        const running = executeTool(tool, context({ command: 'sleep 60', timeout: 60 }));
        await vi.waitFor(() => expect(service.list(false)).toHaveLength(1));
        await vi.advanceTimersByTimeAsync(MAIN_FOREGROUND_AUTO_DETACH_MS - 1_000);
        expect(service.list(false)[0]).toMatchObject({ detached: false, status: 'running' });
        await vi.advanceTimersByTimeAsync(1_000);
        const result = await running;
        expect(result.isError).toBe(false);
        expect(proc.kill).not.toHaveBeenCalled();
        expect(service.list(false)[0]).toMatchObject({ detached: true, status: 'running' });
        finish(0);
      }

      for (const caller of [
        { scope: makeScope('sub-1', 'main', false), goals: makeGoals(false), callerKind: 'model' as const },
        { scope: makeScope('main'), goals: makeGoals(true), callerKind: 'model' as const },
        { scope: makeScope('main'), goals: makeGoals(false), callerKind: 'user_shell' as const },
      ]) {
        const { proc, finish } = pendingProcess();
        const { runner } = createTestRunner(proc);
        const { service } = createFakeTaskService();
        const tool = bashTool(runner, createTestEnv(), createTestCtx(), service, stubToolPolicy(), stubConfig(), caller);
        const running = executeTool(tool, { ...context({ command: 'sleep 60', timeout: 60 }), callerKind: caller.callerKind } as ReturnType<typeof context>);
        await vi.waitFor(() => expect(service.list(false)).toHaveLength(1));
        await vi.advanceTimersByTimeAsync(MAIN_FOREGROUND_AUTO_DETACH_MS + 5_000);
        expect(service.list(false)[0]).toMatchObject({ detached: false, status: 'running' });
        finish(0);
        expect((await running).isError).toBe(false);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('skips prepareToolRuntime on pre-aborted steerSignal only when skipUnstartedToolsOnInput is true, otherwise spawns detached', async () => {
    const { proc } = pendingProcess();
    const { runner } = createTestRunner(proc);
    const { service } = createFakeTaskService();
    const prepareFor = vi.fn(async () => {
      throw new Error('prepareFor should not run after steer');
    });
    const skipTool = bashTool(
      runner,
      createTestEnv(),
      createTestCtx(),
      service,
      stubToolPolicy(),
      stubConfig({ loopControl: { skipUnstartedToolsOnInput: true } }),
      { prepareFor },
    );
    const steer = new AbortController();
    steer.abort(new Error('new input'));
    const skipExecution = await skipTool.resolveExecution({ command: 'echo skipped', timeout: 60 });
    expect('execute' in skipExecution).toBe(true);
    prepareFor.mockClear();
    const skipResult = await ('execute' in skipExecution
      ? skipExecution.execute({ turnId: 0, toolCallId: 'call_pre_steered', signal: new AbortController().signal, steerSignal: steer.signal })
      : skipExecution);
    expect(prepareFor).not.toHaveBeenCalled();
    expect(skipResult).toMatchObject({
      isError: false,
      output: expect.stringContaining('New input arrived before this command started'),
    });

    const { proc: defaultProc, finish } = pendingProcess();
    const { runner: defaultRunner, exec } = createTestRunner(defaultProc);
    const { service: defaultService } = createFakeTaskService();
    const defaultTool = bashTool(
      defaultRunner,
      createTestEnv(),
      createTestCtx(),
      defaultService,
      stubToolPolicy(),
      stubConfig(),
    );
    const defaultExecution = await defaultTool.resolveExecution({ command: 'echo ran', timeout: 60 });
    expect('execute' in defaultExecution).toBe(true);
    const defaultResult = await ('execute' in defaultExecution
      ? defaultExecution.execute({ turnId: 0, toolCallId: 'call_default_steered', signal: new AbortController().signal, steerSignal: steer.signal })
      : defaultExecution);
    expect(exec).toHaveBeenCalledTimes(1);
    expect(defaultResult.isError).toBeFalsy();
    expect(defaultResult.output).not.toContain('New input arrived before this command started');
    finish(0);
  });

  it('notifies when a foreground command registers its background task', async () => {
    const { proc, finish } = pendingProcess();
    const { runner } = createTestRunner(proc);
    const { service } = createFakeTaskService();
    const tool = bashTool(runner, createTestEnv(), createTestCtx(), service);
    const started = vi.fn();

    const running = executeTool(tool, context({ command: 'sleep 10', timeout: 60 }, undefined, started));
    await vi.waitFor(() => {
      expect(service.list(false)).toHaveLength(1);
    });
    const task = service.list(false)[0]!;

    expect(started).toHaveBeenCalledWith(task.taskId);

    finish();
    await running;
  });

  it('applies the background timeout when a foreground command is detached', async () => {
    vi.useFakeTimers();
    try {
      const { proc } = pendingProcess();
      const { runner } = createTestRunner(proc);
      const { service } = createFakeTaskService();
      const tool = bashTool(runner, createTestEnv(), createTestCtx(), service);

      const running = executeTool(tool, context({ command: 'sleep 10', timeout: 1 }));
      await vi.waitFor(() => {
        expect(service.list(false)).toHaveLength(1);
      });
      const task = service.list(false)[0]!;

      service.detach(task.taskId);
      await running;

      await vi.advanceTimersByTimeAsync(60_000);
      expect(service.getTask(task.taskId)?.status).toBe('running');

      await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
      expect(service.getTask(task.taskId)?.status).toBe('timed_out');
    } finally {
      vi.useRealTimers();
    }
  });

  it('moves a timed-out foreground command to the background instead of killing it', async () => {
    vi.useFakeTimers();
    try {
      const { proc, finish } = pendingProcess();
      const { runner } = createTestRunner(proc);
      const { service } = createFakeTaskService();
      const tool = bashTool(runner, createTestEnv(), createTestCtx(), service);

      const running = executeTool(tool, context({ command: 'sleep 30', timeout: 1 }));
      await vi.advanceTimersByTimeAsync(1_000);
      const result = await running;

      expect(proc.kill).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        isError: false,
        allowsTurnEndWithSendMessage: undefined,
        brief: expect.stringContaining('after timeout'),
      });
      const taskId = /^task_id: (\S+)/m.exec(result.output as string)?.[1];
      expect(taskId).toBeDefined();
      expect(service.getTask(taskId!)).toMatchObject({ status: 'running', detached: true });

      (proc.stdout as PassThrough).write('after timeout\n');
      finish(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(service.getTask(taskId!)).toMatchObject({ status: 'completed' });
      await expect(service.readOutput(taskId!)).resolves.toContain('after timeout\n');
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not recommend disabled task tools when a foreground command is detached', async () => {
    const { proc, finish } = pendingProcess();
    const { runner } = createTestRunner(proc);
    const { service } = createFakeTaskService();
    const tool = bashTool(runner, createTestEnv(), createTestCtx(), service, stubToolPolicy(() => false));

    const running = executeTool(tool, context({ command: 'sleep 10', timeout: 60 }));
    await vi.waitFor(() => {
      expect(service.list(false)).toHaveLength(1);
    });
    const task = service.list(false)[0]!;

    service.detach(task.taskId);
    const result = await running;

    expect(result.output).toContain(`task_id: ${task.taskId}`);
    expect(result.output).toContain('next_step: Continue your current work; completion arrives automatically.');
    expect(result.output).not.toContain('TaskOutput');
    expect(result.output).not.toContain('TaskStop');

    finish();
    await expect(service.wait(task.taskId)).resolves.toMatchObject({
      status: 'completed',
    });
  });

  it('truncates noisy foreground output in the detach acknowledgement while keeping metadata and the full task log', async () => {
    const { proc, finish } = pendingProcess();
    const { runner } = createTestRunner(proc);
    const { service } = createFakeTaskService();
    const tool = bashTool(runner, createTestEnv(), createTestCtx(), service);

    const running = executeTool(tool, context({ command: 'yes noisy', timeout: 60 }));
    await vi.waitFor(() => {
      expect(service.list(false)).toHaveLength(1);
    });
    const task = service.list(false)[0]!;
    await vi.waitFor(() => {
      expect((proc.stdout as PassThrough).listenerCount('data')).toBeGreaterThanOrEqual(1);
    });

    const noisyOutput = Array.from(
      { length: 6000 },
      (_, index) => `noisy output line ${String(index)}\n`,
    ).join('');
    (proc.stdout as PassThrough).write(noisyOutput);
    service.detach(task.taskId);
    const result = await running;

    expect(result).toMatchObject({ isError: false });
    expect(typeof result.output).toBe('string');
    const output = result.output as string;
    expect(output).toContain(`task_id: ${task.taskId}`);
    expect(output).toContain('automatic_notification: true');
    expect(output).toContain('foreground_output:');
    expect(output).toContain('noisy output line 0\n');
    expect(output).not.toContain('noisy output line 5999\n');
    expect(output).toContain(
      `foreground output truncated: ${String(noisyOutput.length)} characters`,
    );
    expect(output).toContain('only the first 50000 are shown');
    expect(output).toContain('The task is still running');
    expect(output).toContain(`TaskOutput(task_id="${task.taskId}")`);
    expect(output.indexOf(`task_id: ${task.taskId}`)).toBeLessThan(
      output.indexOf('foreground_output:'),
    );

    finish();
    await expect(service.wait(task.taskId)).resolves.toMatchObject({
      status: 'completed',
      detached: true,
    });
    const fullOutput = await service.readOutput(task.taskId);
    expect(fullOutput).toContain('noisy output line 0\n');
    expect(fullOutput).toContain('noisy output line 5999\n');
  });

  it('leaves the detach acknowledgement untouched at exactly the delivery cap boundary', async () => {
    const { proc, finish } = pendingProcess();
    const { runner } = createTestRunner(proc);
    const { service } = createFakeTaskService();
    const tool = bashTool(runner, createTestEnv(), createTestCtx(), service);

    const running = executeTool(tool, context({ command: 'edge', timeout: 60 }));
    await vi.waitFor(() => {
      expect(service.list(false)).toHaveLength(1);
    });
    const task = service.list(false)[0]!;
    await vi.waitFor(() => {
      expect((proc.stdout as PassThrough).listenerCount('data')).toBeGreaterThanOrEqual(1);
    });

    (proc.stdout as PassThrough).write('x'.repeat(50_000));
    service.detach(task.taskId);
    const result = await running;

    expect(result).toMatchObject({ isError: false });
    const output = result.output as string;
    expect(output).toContain(`foreground_output:\n${'x'.repeat(50_000)}`);
    expect(output.endsWith('x'.repeat(50_000))).toBe(true);
    expect(output).not.toContain('foreground output truncated');

    finish();
    await expect(service.wait(task.taskId)).resolves.toMatchObject({ status: 'completed' });
  });

  it('omits the TaskOutput hint from the truncation notice when task tools are disabled', async () => {
    const { proc, finish } = pendingProcess();
    const { runner } = createTestRunner(proc);
    const { service } = createFakeTaskService();
    const tool = bashTool(runner, createTestEnv(), createTestCtx(), service, stubToolPolicy(() => false));

    const running = executeTool(tool, context({ command: 'flood', timeout: 60 }));
    await vi.waitFor(() => {
      expect(service.list(false)).toHaveLength(1);
    });
    const task = service.list(false)[0]!;
    await vi.waitFor(() => {
      expect((proc.stdout as PassThrough).listenerCount('data')).toBeGreaterThanOrEqual(1);
    });

    (proc.stdout as PassThrough).write('y'.repeat(60_000));
    service.detach(task.taskId);
    const result = await running;

    expect(result).toMatchObject({ isError: false });
    const output = result.output as string;
    expect(output).toContain('foreground output truncated: 60000 characters');
    expect(output).toContain('only the first 50000 are shown');
    expect(output).toContain('you will be automatically notified when it completes');
    expect(output).not.toContain('TaskOutput');

    finish();
    await expect(service.wait(task.taskId)).resolves.toMatchObject({ status: 'completed' });
  });

  it('requires background tools to be enabled for background commands', async () => {
    const proc = processWithOutput();
    const { runner, exec } = createTestRunner(proc);
    const backgroundDisabled = bashTool(
      runner,
      createTestEnv(), createTestCtx(),
      createFakeTaskService().service,
      stubToolPolicy(() => false),
    );

    const unavailable = await executeTool(
      backgroundDisabled,
      context({ command: 'sleep 10', run_in_background: true, description: 'watch' }),
    );
    expect(unavailable).toMatchObject({ isError: true });
    expect(unavailable.output).toContain('Background execution is not available');
    expect(exec).not.toHaveBeenCalled();
  });

  it('registers background commands and returns a task id', async () => {
    const proc = processWithOutput();
    const { runner } = createTestRunner(proc);
    const { service } = createFakeTaskService();
    const tool = bashTool(runner, createTestEnv(), createTestCtx(), service);

    const result = await executeTool(
      tool,
      context({ command: 'sleep 10', run_in_background: true, description: 'long running task' }),
    );

    expect(result).toMatchObject({ allowsTurnEndWithSendMessage: true });
    expect(result.output).toMatch(/task_id: bash-[0-9a-z]{8}/);
    expect(result.output).toContain('automatic_notification: true');
    expect((result as { brief?: string }).brief).toMatch(/^Started bash-[0-9a-z]{8}$/);
    expect(result.output).toContain('next_step: Completion arrives automatically.');
    expect(result.output).not.toContain('TaskOutput');
    expect(result.output).not.toContain('TaskStop');
    expect(result.output).not.toContain('block=false');
    expect(service.list(false)).toHaveLength(1);
    expect(service.list(false)[0]?.lifetime).toBe('finite');
  });

  it('marks an explicit long-running background command as a service', async () => {
    const { runner } = createTestRunner(processWithOutput());
    const { service } = createFakeTaskService();
    const tool = bashTool(runner, createTestEnv(), createTestCtx(), service);

    await executeTool(
      tool,
      context({
        command: 'watch',
        run_in_background: true,
        description: 'watch files',
        lifetime: 'service',
      }),
    );

    expect(service.list(false)[0]?.lifetime).toBe('service');
  });

  it('kills a spawned background command when the task limit is reached', async () => {
    const { service } = createFakeTaskService({ maxRunningTasks: 1 });
    service.registerTask(new ProcessTask(processWithOutput(), 'sleep 10', 'existing task'));
    const rejectedProc = processWithOutput();
    const { runner, exec } = createTestRunner(rejectedProc);
    const tool = bashTool(runner, createTestEnv(), createTestCtx(), service);

    const result = await executeTool(
      tool,
      context({ command: 'sleep 10', run_in_background: true, description: 'second task' }),
    );

    expect(result).toMatchObject({
      isError: true,
      output: 'Too many background tasks are already running.',
    });
    expect(exec).toHaveBeenCalledTimes(1);
    expect(rejectedProc.kill).toHaveBeenCalledWith('SIGTERM');
  });

  it('rejects one of two concurrent background commands when the task limit is reached', async () => {
    const { service } = createFakeTaskService({ maxRunningTasks: 1 });
    const firstProc = processWithOutput({
      wait: () => new Promise(() => {}),
    });
    const secondProc = processWithOutput();
    const exec = vi.fn().mockResolvedValueOnce(firstProc).mockResolvedValueOnce(secondProc);
    const { runner } = createTestRunner(exec);
    const tool = bashTool(runner, createTestEnv(), createTestCtx(), service);

    const first = executeTool(
      tool,
      context({ command: 'sleep 10', run_in_background: true, description: 'first task' }),
    );
    const second = executeTool(
      tool,
      context({ command: 'sleep 10', run_in_background: true, description: 'second task' }),
    );

    const results = await Promise.all([first, second]);

    expect(exec).toHaveBeenCalledTimes(2);
    expect(secondProc.kill).toHaveBeenCalledWith('SIGTERM');
    expect(results).toContainEqual(expect.objectContaining({ isError: false }));
    expect(results).toContainEqual(
      expect.objectContaining({
        isError: true,
        output: 'Too many background tasks are already running.',
      }),
    );
  });

  it('uses Git Bash semantics and rejects the concurrent command at the task limit', async () => {
    const { service } = createFakeTaskService({ maxRunningTasks: 1 });
    const firstProc = processWithOutput({
      wait: () => new Promise(() => {}),
    });
    const secondProc = processWithOutput();
    const exec = vi.fn().mockResolvedValueOnce(firstProc).mockResolvedValueOnce(secondProc);
    const { runner } = createTestRunner(exec);
    const tool = bashTool(runner, windowsBashEnv, createTestCtx('C:\\Users\\me\\project'), service);

    const first = executeTool(
      tool,
      context({
        command: 'echo ok 2>nul',
        run_in_background: true,
        description: 'first task',
      }),
    );
    const second = executeTool(
      tool,
      context({
        command: 'echo second',
        run_in_background: true,
        description: 'second task',
      }),
    );

    const results = await Promise.all([first, second]);

    expect(exec).toHaveBeenCalledTimes(2);
    const [command, args, execOptions] = exec.mock.calls[0]!;
    expect(command).toBe('C:\\Program Files\\Git\\bin\\bash.exe');
    expect(args).toEqual(['-c', "cd '/c/Users/me/project' && echo ok 2>/dev/null"]);
    expect(execOptions?.env).toMatchObject({ SHELL: 'C:\\Program Files\\Git\\bin\\bash.exe' });
    expect(execOptions?.ownedProcessTree).toBe(true);
    expect(execOptions?.ownedProcessLifetime).toBe('owner');
    expect(secondProc.kill).toHaveBeenCalledWith('SIGTERM');
    expect(results).toContainEqual(expect.objectContaining({ isError: false }));
    expect(results).toContainEqual(
      expect.objectContaining({
        isError: true,
        output: 'Too many background tasks are already running.',
      }),
    );
  });

  it('timeout-stops a background task that has not settled even if process exit is visible', async () => {
    vi.useFakeTimers();
    try {
      const { proc, finishWait, markExited } = processWithVisibleExitBeforeWait(0);
      const { runner } = createTestRunner(proc);
      const { service } = createFakeTaskService();
      const tool = bashTool(runner, createTestEnv(), createTestCtx(), service);

      const result = await executeTool(
        tool,
        context({
          command: 'sleep 10',
          run_in_background: true,
          description: 'exit before close',
          timeout: 1,
        }),
      );
      expect(typeof result.output).toBe('string');
      if (typeof result.output !== 'string') throw new Error('Expected string tool output.');
      const taskId = result.output.match(/task_id: (bash-[0-9a-z]{8})/)?.[1];
      expect(taskId).toBeDefined();

      markExited();
      await vi.advanceTimersByTimeAsync(1_000);

      expect(proc.kill).toHaveBeenCalledWith('SIGTERM');

      finishWait();
      await vi.runAllTimersAsync();

      expect(service.getTask(taskId!)?.status).toBe('timed_out');
    } finally {
      vi.useRealTimers();
    }
  });

  it('timeout-stops a background task after the default 10 minute deadline', async () => {
    vi.useFakeTimers();
    try {
      const proc = processThatNeverExits();
      const { runner } = createTestRunner(proc);
      const { service } = createFakeTaskService();
      const tool = bashTool(runner, createTestEnv(), createTestCtx(), service);

      const result = await executeTool(
        tool,
        context({
          command: 'sleep 999',
          run_in_background: true,
          description: 'default deadline',
        }),
      );
      expect(result).toMatchObject({ isError: false });

      await vi.advanceTimersByTimeAsync(600_000);

      expect(proc.kill).toHaveBeenCalledWith('SIGTERM');
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not timeout-stop a background task when disable_timeout is true', async () => {
    vi.useFakeTimers();
    try {
      const proc = processThatNeverExits();
      const { runner } = createTestRunner(proc);
      const { service } = createFakeTaskService();
      const tool = bashTool(runner, createTestEnv(), createTestCtx(), service);

      const result = await executeTool(
        tool,
        context({
          command: 'sleep 999',
          run_in_background: true,
          description: 'no deadline',
          disable_timeout: true,
        }),
      );
      expect(result).toMatchObject({ isError: false });

      await vi.advanceTimersByTimeAsync(600_000 + 10_000);

      expect(proc.kill).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports concise background task metadata and automatic notification', async () => {
    const proc = processWithOutput();
    const { runner } = createTestRunner(proc);
    const { service } = createFakeTaskService();
    const tool = bashTool(runner, createTestEnv(), createTestCtx(), service);

    const result = await executeTool(
      tool,
      context({ command: 'sleep 1', run_in_background: true, description: 'sleep task' }),
    );

    expect(typeof result.output).toBe('string');
    const output = result.output as string;
    expect(output).toContain('task_id:');
    expect(output).toContain('pid: 123');
    expect(output).toContain('description: sleep task');
    expect(output).toContain('status: running');
    expect(output).toContain('automatic_notification: true');
    expect(output).toContain('next_step: Completion arrives automatically.');
    expect(output.split('\n').filter((line) => line.startsWith('next_step:'))).toHaveLength(1);
    expect(output).not.toContain('block=false');
    expect(output).not.toContain('human_shell_hint:');
    expect(output).not.toContain('/tasks');
    expect(output).not.toContain('TaskOutput');
    expect(output).not.toContain('TaskStop');
  });

  it('labels a background command without description by the start of the command', async () => {
    const { service } = createFakeTaskService();
    const { runner, exec } = createTestRunner(processWithOutput());
    const tool = bashTool(runner, createTestEnv(), createTestCtx(), service);

    const result = await executeTool(
      tool,
      context({ command: 'sleep 1', run_in_background: true }),
    );

    expect(result).toMatchObject({ isError: false });
    expect(result.output).toContain('description: Bash: sleep 1');
    expect(exec).toHaveBeenCalledOnce();
  });

  it('says when a timeout above the limit was lowered', async () => {
    const { runner } = createTestRunner(processWithOutput({ stdout: 'ok\n' }));
    const tool = bashTool(runner);

    const clamped = await executeTool(tool, context({ command: 'echo ok', timeout: 900 }));
    expect(clamped.note).toContain('timeout 900 is above the 300-second limit for a foreground command, so 300 seconds was used.');
    const within = await executeTool(tool, context({ command: 'echo ok', timeout: 300 }));
    expect(within.note).toBeUndefined();
  });
});

describe('BashTool prompt / runtime consistency', () => {
  it('reports unavailable background using only tools the prompt documents', async () => {
    const { runner } = createTestRunner(processWithOutput());

    const enabledTool = bashTool(runner);
    const promptToolNames = new Set(
      [...enabledTool.description.matchAll(/`(Task[A-Za-z]+)`/g)].map((match) => match[1]),
    );

    const tool = bashTool(runner, createTestEnv(), createTestCtx(), createFakeTaskService().service, stubToolPolicy(() => false));
    const result = await executeTool(
      tool,
      context({ command: 'sleep 10', run_in_background: true, description: 'watch' }),
    );

    expect(result).toMatchObject({ isError: true });
    expect(typeof result.output).toBe('string');
    const errorToolNames = [...(result.output as string).matchAll(/\b(Task[A-Za-z]+)\b/g)].map(
      (match) => match[1],
    );

    for (const name of errorToolNames) {
      expect(promptToolNames).toContain(name);
    }
    expect(errorToolNames.length).toBeGreaterThan(0);
  });
});

describe('Bash concurrency classification', () => {
  it.each([
    'ls -la src',
    'rg -n TODO src',
    'grep -rn TODO src',
    "find src -name '*.ts'",
    'git -C packages/core log --oneline -5',
    'git --no-pager log --oneline -5',
    'git show HEAD:README.md',
    'git rev-parse HEAD',
    'git branch --list',
    'git branch --show-current',
    'which node',
    'date -u',
    'du -sh src',
    'df -h',
    'git log -1 | head -5',
  ])('runs %s in parallel with other reads', (command) => {
    expect(isConcurrencySafeBash(command)).toBe(true);
  });

  it.each([
    'find . -name x -delete',
    'find . -exec rm {} ;',
    'find . -fprint out.txt',
    'rg --pre ./script TODO',
    'rg --pre=./script TODO',
    'date -s 2020-01-01',
    'date --set=2020-01-01',
    'git status --short',
    'git diff HEAD~1',
    'git show --output=out.patch HEAD',
    'git log --ext-diff',
    'git checkout main',
    'git add .',
    'git -c core.pager=cat log',
    'git branch feature',
    'git branch --list -d feature',
    'git branch --show-current --delete feature',
    'git stash list',
    'git log > log.txt',
    'rg TODO $DIR',
    'cat a | xargs rm',
  ])('keeps %s serial', (command) => {
    expect(isConcurrencySafeBash(command)).toBe(false);
  });
});

describe('single-long-line active stream drain (#69)', () => {
  it('keeps draining stdout past 250ms after proc.wait() resolves while chunks continue arriving', async () => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let disposed = false;
    const proc: IHostProcess = {
      _serviceBrand: undefined,
      stdin: { end: vi.fn(), write: vi.fn() } as unknown as Writable,
      stdout,
      stderr,
      pid: 999,
      exitCode: 0,
      wait: async () => 0,
      kill: async () => {},
      dispose: async () => {
        disposed = true;
        stdout.destroy();
        stderr.destroy();
      },
    };

    const chunk = '0'.repeat(15_000);
    setTimeout(() => stdout.write(`BEGIN\n${chunk}`), 60);
    setTimeout(() => stdout.write(chunk), 150);
    setTimeout(() => stdout.write(chunk), 240);
    setTimeout(() => stdout.write(`${chunk}\nEND\n`), 330);
    setTimeout(() => {
      stdout.end();
      stderr.end();
    }, 350);

    let captured = '';
    const run = createProcessExecutor(proc);
    const result = await run(new AbortController().signal, (data) => {
      captured += data;
    });

    expect(result.exitCode).toBe(0);
    expect(disposed).toBe(true);
    expect(captured.startsWith('BEGIN\n0000')).toBe(true);
    expect(captured.endsWith('0000\nEND\n')).toBe(true);
    expect(captured.length).toBe('BEGIN\n'.length + 60_000 + '\nEND\n'.length);
  });
});

describe('orphan grandchild cleanup after early root exit (process-task.ts:122)', () => {
  it('calls proc.kill(SIGKILL) inside forceStop even when root exitCode is already non-null', async () => {
    const signals: (NodeJS.Signals | undefined)[] = [];
    let disposed = false;
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const proc: IHostProcess = {
      _serviceBrand: undefined,
      stdin: { end: vi.fn(), write: vi.fn() } as unknown as Writable,
      stdout,
      stderr,
      pid: 424242,
      exitCode: 0,
      wait: async () => 0,
      kill: async (sig) => {
        signals.push(sig);
      },
      dispose: async () => {
        disposed = true;
        stdout.destroy();
        stderr.destroy();
      },
    };
    const { ProcessTask } = await import('#/agent/tools/os/bash/process-task');
    const task = new ProcessTask(proc, 'echo done &', 'orphan grandchild check');
    await task.forceStop();
    expect(signals).toEqual(['SIGKILL']);
    expect(disposed).toBe(true);
  });

  it('reaps remote SSH processes with SIGKILL after aborted exit even on Windows hosts, while skipping SIGKILL on normal completion', async () => {
    const { ProcessTask } = await import('#/agent/tools/os/bash/process-task');

    const runScenario = async (aborted: boolean) => {
      const signals: (NodeJS.Signals | undefined)[] = [];
      let resolveWait!: (code: number) => void;
      const waitPromise = new Promise<number>((resolve) => { resolveWait = resolve; });
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const proc: IHostProcess = {
        _serviceBrand: undefined,
        stdin: new PassThrough(),
        stdout,
        stderr,
        pid: -1,
        exitCode: null,
        wait: () => waitPromise,
        kill: async (sig) => {
          signals.push(sig);
          if (sig === 'SIGTERM') {
            stdout.end();
            stderr.end();
            resolveWait(143);
          }
        },
        dispose: async () => {
          stdout.destroy();
          stderr.destroy();
        },
      };
      const controller = new AbortController();
      const task = new ProcessTask(proc, 'journalctl', 'remote ssh', undefined, undefined, {
        targetPlatform: 'posix',
        remote: true,
      });
      const settled: string[] = [];
      const started = task.start({
        signal: controller.signal,
        appendOutput: () => {},
        settle: async (outcome) => {
          settled.push(outcome.status);
          return true;
        },
      });
      if (aborted) {
        controller.abort();
      } else {
        stdout.end();
        stderr.end();
        resolveWait(0);
      }
      await started;
      return { signals, settled };
    };

    const abortedResult = await runScenario(true);
    expect(abortedResult.signals).toEqual(['SIGTERM', 'SIGKILL']);
    expect(abortedResult.settled).toEqual(['killed']);

    const normalResult = await runScenario(false);
    expect(normalResult.signals).toEqual([]);
    expect(normalResult.settled).toEqual(['completed']);
  });

  it('kills a SIGTERM-ignoring grandchild spawned by an early-exiting parent within 2s on forceStop', async () => {
    const { existsSync, readFileSync, writeFileSync } = await import('node:fs');
    const { mkdtemp, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { HostProcessService } = await import('#/os/backends/node-local/hostProcessService');
    const { ProcessTask } = await import('#/agent/tools/os/bash/process-task');
    const dir = await mkdtemp(join(tmpdir(), 'kiki-orphan-grandchild-'));
    const pidFile = join(dir, 'grandchild.pid');
    const gcScriptFile = join(dir, 'grandchild.cjs');
    const parentScriptFile = join(dir, 'parent.cjs');
    writeFileSync(
      gcScriptFile,
      [
        'const fs = require("node:fs");',
        'process.on("SIGTERM", () => {});',
        `fs.writeFileSync(${JSON.stringify(`${pidFile}.tmp`)}, String(process.pid));`,
        `fs.renameSync(${JSON.stringify(`${pidFile}.tmp`)}, ${JSON.stringify(pidFile)});`,
        'setInterval(() => {}, 1000);',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      parentScriptFile,
      [
        'const fs = require("node:fs");',
        'const { spawn } = require("node:child_process");',
        `const gc = spawn(process.execPath, [${JSON.stringify(gcScriptFile)}], { stdio: "ignore", cwd: ${JSON.stringify(tmpdir())}, detached: process.platform === "win32" });`,
        'gc.unref();',
        `const deadline = Date.now() + 5000; while (!fs.existsSync(${JSON.stringify(pidFile)}) && Date.now() < deadline) {}`,
        'process.exit(0);',
      ].join('\n'),
      'utf8',
    );
    const service = new HostProcessService();
    const isAlive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    let grandchildPid: number | undefined;
    try {
      const proc = await service.spawn(process.execPath, [parentScriptFile], {
        cwd: tmpdir(),
        ownedProcessTree: true,
      });
      const task = new ProcessTask(proc, 'node spawn-orphan', 'orphan grandchild integration');
      await vi.waitFor(() => {
        expect(existsSync(pidFile)).toBe(true);
      }, { timeout: 5_000 });
      await proc.wait();
      grandchildPid = Number(readFileSync(pidFile, 'utf8').trim());
      expect(Number.isInteger(grandchildPid) && grandchildPid > 0).toBe(true);
      expect(isAlive(grandchildPid)).toBe(true);

      const t0 = performance.now();
      await task.forceStop();
      await vi.waitFor(() => {
        expect(isAlive(grandchildPid!)).toBe(false);
      }, { timeout: 2_000, interval: 25 });
      expect(performance.now() - t0).toBeLessThan(2_000);
    } finally {
      if (grandchildPid !== undefined && isAlive(grandchildPid)) {
        try { process.kill(grandchildPid, 'SIGKILL'); } catch {}
      }
      await service.dispose();
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  it('bounds local foreground slot wait for non-auto-detach subagents and kills late-arriving spawns after timeout', async () => {
    const subagentScope: IAgentScopeContext = {
      _serviceBrand: undefined,
      agentId: 'child-1',
      parentAgentId: 'main',
      scope: (sub?: string) => (sub ? `agent/child-1/${sub}` : 'agent/child-1'),
    };

    const holderAborts = Array.from({ length: 6 }, () => new AbortController());
    const holderRuns = holderAborts.map((abortController) => {
      const blockerProc = processWithOpenStreamsThatExitOnKill();
      const { runner: blockerRunner } = createTestRunner(blockerProc);
      const mainTool = bashTool(blockerRunner);
      return executeTool(
        mainTool,
        context({ command: 'sleep 999', timeout: 30 }, abortController.signal),
      );
    });
    await new Promise((resolve) => setTimeout(resolve, 30));

    try {
      const childProc = processWithOutput({ stdout: 'ok\n', exitCode: 0 });
      const { runner: childRunner, exec: childExec } = createTestRunner(childProc);
      const childTool = bashTool(
        childRunner,
        posixEnv,
        createTestCtx('/tmp'),
        createFakeTaskService().service,
        stubToolPolicy(),
        stubConfig(),
        { scope: subagentScope },
      );
      const slotTimedOut = await executeTool(
        childTool,
        context({ command: 'echo blocked', timeout: 0.05 }),
      );
      expect(slotTimedOut.isError).toBe(true);
      expect(slotTimedOut.output).toContain('Timed out waiting for a local foreground Bash slot');
      expect(childExec).not.toHaveBeenCalled();
    } finally {
      for (const abortController of holderAborts) abortController.abort(userCancellationReason());
      await Promise.all(holderRuns.map((run) => run.catch(() => undefined)));
    }

    let resolveLateSpawn!: (proc: IHostProcess) => void;
    const lateProc = processWithOutput({ stdout: 'late\n', exitCode: 0 });
    const slowSpawn = vi.fn(
      () =>
        new Promise<IHostProcess>((resolve) => {
          resolveLateSpawn = resolve;
        }),
    );
    const { runner: slowRunner } = createTestRunner(slowSpawn);
    const slowChildTool = bashTool(
      slowRunner,
      posixEnv,
      createTestCtx('/tmp'),
      createFakeTaskService().service,
      stubToolPolicy(),
      stubConfig(),
      { scope: subagentScope },
    );
    const spawnTimedOut = await executeTool(
      slowChildTool,
      context({ command: 'echo wedged-spawn', timeout: 0.05 }),
    );
    expect(spawnTimedOut.isError).toBe(true);
    expect(spawnTimedOut.output).toContain('Command failed to start process within');
    resolveLateSpawn(lateProc);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(lateProc.kill).toHaveBeenCalled();
  });

  it('does not collapse subagent spawn budget to 1ms when foregroundStartedAt already elapsed before spawn', async () => {
    const subagentScope: IAgentScopeContext = {
      _serviceBrand: undefined,
      agentId: 'child-late-spawn',
      parentAgentId: 'main',
      scope: (sub?: string) => (sub ? `agent/child-late-spawn/${sub}` : 'agent/child-late-spawn'),
    };
    const delayedProc = processWithOutput({ stdout: 'spawned-ok\n', exitCode: 0 });
    const delayedSpawn = vi.fn(
      async () => {
        await new Promise((resolve) => setTimeout(resolve, 35));
        return delayedProc;
      },
    );
    const { runner } = createTestRunner(delayedSpawn);
    const tool = bashTool(
      runner,
      posixEnv,
      createTestCtx('/tmp'),
      createFakeTaskService().service,
      stubToolPolicy(),
      stubConfig(),
      { scope: subagentScope },
    );

    const resolved = tool.resolveExecution({ command: 'echo ok', timeout: 5 });
    const execution = isPromiseLike(resolved) ? await resolved : resolved;
    if (execution.isError === true) throw new Error(typeof execution.output === 'string' ? execution.output : JSON.stringify(execution.output));
    const result = await execution.execute({
      turnId: 0,
      toolCallId: 'call_bash_late_spawn',
      signal: new AbortController().signal,
      foregroundStartedAt: Date.now() - 65_000,
    } as ExecutableToolContext);
    expect(result.isError).not.toBe(true);
    expect(result.output).toContain('spawned-ok');
  });

  it('logs late-spawn cleanup failures after abort and still disposes process and lease', async () => {
    let resolveLateSpawn!: (proc: IHostProcess) => void;
    const disposeSpy = vi.fn();
    const disposeLease = vi.fn();
    const logError = vi.fn();
    const fakeLog = {
      _serviceBrand: undefined,
      trace: vi.fn(),
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: logError,
      child: () => fakeLog,
    } as unknown as ILogService;
    const lateProc = {
      ...processWithOpenStreamsThatExitOnKill(),
      kill: vi.fn(async () => {
        throw new Error('remote kill failed: tracking_missing');
      }),
      dispose: disposeSpy,
    } as unknown as IHostProcess;
    const slowSpawn = vi.fn(
      () =>
        new Promise<IHostProcess>((resolve) => {
          resolveLateSpawn = resolve;
        }),
    );
    const { runner } = createTestRunner(slowSpawn);
    const tool = bashTool(
      runner,
      posixEnv,
      createTestCtx('/tmp'),
      createFakeTaskService().service,
      stubToolPolicy(),
      stubConfig(),
      { disposeLease, log: fakeLog },
    );
    const abortController = new AbortController();
    const runPromise = executeTool(
      tool,
      context({ command: 'sleep 60', timeout: 5 }, abortController.signal),
    );
    await new Promise((resolve) => setTimeout(resolve, 15));
    abortController.abort(userCancellationReason());
    const result = await runPromise;
    expect(result.isError).toBe(true);
    expect(result.output).toContain('Aborted before command started');
    expect(disposeLease).toHaveBeenCalledTimes(1);

    resolveLateSpawn(lateProc);
    await vi.waitFor(() => {
      expect(disposeSpy).toHaveBeenCalledTimes(1);
      expect(logError).toHaveBeenCalledWith(
        'failed to clean up late-spawned bash process after abort or timeout',
        expect.objectContaining({
          command: 'sleep 60',
          error: expect.any(Error),
        }),
      );
    }, { timeout: 2_000, interval: 10 });
  });
});
