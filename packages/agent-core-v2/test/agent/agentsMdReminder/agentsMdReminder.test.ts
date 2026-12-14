import { access, mkdir, rm, writeFile } from 'node:fs/promises';
import { join, normalize, basename, dirname } from 'pathe';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createTestTempDir } from '../../helpers/temp';
import { Emitter } from '#/_base/event';
import { DisposableStore } from '#/_base/di/lifecycle';
import { createServices, type TestInstantiationService } from '#/_base/di/test';
import { IBashParserService } from '#/app/bashParser/bashParser';
import { BashParserService } from '#/app/bashParser/bashParserService';
import { ITelemetryService } from '#/app/telemetry/telemetry';
import type { ToolCall } from '#/kosong/contract/message';
import { HostFileSystem } from '#/os/backends/node-local/hostFsService';
import { IHostEnvironment } from '#/os/interface/hostEnvironment';
import { IHostFileSystem, type HostFileStat } from '#/os/interface/hostFileSystem';
import type {
  HostFsChange,
  IHostFsWatchService,
} from '#/os/interface/hostFsWatch';
import type { Runtime, RuntimeLease } from '#/runtime/runtime';
import { IAgentRuntimeService } from '#/agent/runtimeBinding/agentRuntime';
import { ISessionContext } from '#/session/sessionContext/sessionContext';
import {
  ToolAccesses,
  type ToolAccesses as ToolAccessesType,
} from '#/tool/toolContract';
import type {
  ExecutableTool,
  ExecutableToolContext,
  ExecutableToolResult,
  ToolExecution,
} from '#/tool/toolContract';
import { IAgentToolExecutorService } from '#/agent/toolExecutor/toolExecutor';
import { AgentToolExecutorService } from '#/agent/toolExecutor/toolExecutorService';
import { IAgentToolRegistryService } from '#/agent/toolRegistry/toolRegistry';
import { AgentToolRegistryService } from '#/agent/toolRegistry/toolRegistryService';
import { IAgentToolResultTruncationService } from '#/agent/toolResultTruncation/toolResultTruncation';
import { ToolResultTruncationService } from '#/agent/toolResultTruncation/toolResultTruncationService';
import { IEventBus } from '#/app/event/eventBus';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import { IAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import { IFileSystemStorageService } from '#/persistence/interface/storage';
import { IAgentStateService } from '#/agent/state/agentState';
import { profileKey } from '#/agent/profile/profileOps';
import { AgentStateService } from '#/agent/state/agentStateService';
import { ContextApplyCompaction, ContextSpliced } from '#/agent/contextMemory/contextEvents';
import { IAgentFullCompactionService, type ContextBudgetSnapshot } from '#/agent/fullCompaction/fullCompaction';
import { IAgentLoopService } from '#/agent/loop/loop';
import { IAgentToolDedupeService } from '#/agent/toolDedupe/toolDedupe';
import { AgentToolDedupeService } from '#/agent/toolDedupe/toolDedupeService';
import { IAgentSystemReminderService, wrapSystemReminder } from '#/agent/systemReminder/systemReminder';
import type { PromptOrigin } from '#/agent/contextMemory/types';
import { OrderedHookSlot } from '#/hooks';
import { IEventDispatcher } from '#/state/eventDispatcher';
import type { ToolDidExecuteContext } from '#/agent/toolExecutor/toolHooks';
import { IAgentAgentsMdReminderService } from '#/agent/agentsMdReminder/agentsMdReminder';
import {
  AgentsMdDiscoveryService,
  IAgentsMdDiscoveryService,
} from '#/agent/agentsMdReminder/agentsMdDiscoveryService';
import { AgentAgentsMdReminderService } from '#/agent/agentsMdReminder/agentsMdReminderService';
import { EXPLORE_HINTS_MAX_BYTES, EXPLORE_TOTAL_MAX_BYTES } from '#/agent/agentsMdReminder/exploreBudget';
import { IAgentContextMemoryService } from '#/agent/contextMemory/contextMemory';
import { IAgentContextInjectorService } from '#/agent/contextInjector/contextInjector';
import { AgentContextInjectorService } from '#/agent/contextInjector/contextInjectorService';
import { dynamicPromptKey } from '#/agent/profile/dynamicPrompt';
import {
  instructionVersion,
  coveredInstructions,
  instructionKey,
  type InstructionDisclosure,
} from '#/agent/agentsMdReminder/instructionCoverage';
import type { ContextMessage } from '#/agent/contextMemory/types';
import {
  AgentAgentsMdReminderStepBridge,
  IAgentAgentsMdReminderStepBridge,
} from '#/agent/agentsMdReminder/agentsMdReminderStepBridge';
import { extractBashTargetDirs } from '#/agent/agentsMdReminder/bashTargets';
import { recordingTelemetry, type TelemetryRecord } from '../../app/telemetry/stubs';
import { symlinkDir } from '../../_base/utils/symlink';
import { stubToolExecutorEvents, type ToolExecutorEventStubs } from '../toolExecutor/stubs';
import { runWillBeginStepHooks, stubLoopWithHooks } from '../loop/stubs';
import { registerLogServices } from '../../_base/log/stubs';

let disposables: DisposableStore;
let homeDir: string;
let workDir: string;

beforeEach(async () => {
  disposables = new DisposableStore();
  homeDir = await createTestTempDir();
  workDir = await createTestTempDir();
  await mkdir(join(workDir, '.git'));
});

afterEach(async () => {
  await disposables.dispose();
  await rm(homeDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  await rm(workDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
});

interface CapturedReminder {
  readonly content: string;
  readonly origin: PromptOrigin;
}

interface Harness {
  readonly ix: TestInstantiationService;
  readonly events: ToolExecutorEventStubs;
  readonly loop: IAgentLoopService;
  readonly reminder: IAgentAgentsMdReminderService;
  readonly dispatcher: IEventDispatcher;
  readonly telemetryEvents: TelemetryRecord[];
  readonly reminders: CapturedReminder[];
  readonly history: ContextMessage[];
  readonly getActiveLeaseCount: () => number;
}

function createHarness(
  options: {
    readonly withDedupe?: boolean;
    readonly withRealExecutor?: boolean;
    readonly telemetry?: ITelemetryService;
    readonly bashParser?: IBashParserService;
    readonly cwd?: string;
    readonly hostFs?: IHostFileSystem;
    readonly hostWatch?: IHostFsWatchService;
    readonly runtime?: Runtime;
    readonly acquireFor?: (host: string) => Runtime;
    readonly discovery?: IAgentsMdDiscoveryService;
    readonly fullCompaction?: Partial<IAgentFullCompactionService>;
    readonly pathClass?: 'posix' | 'win32';
    readonly restoredProfile?: {
      readonly systemPrompt: string;
      readonly agentsMdPaths?: readonly string[];
    };
  } = {},
): Harness {
  const telemetryEvents: TelemetryRecord[] = [];
  const reminders: CapturedReminder[] = [];
  const history: ContextMessage[] = [];
  let activeLeases = 0;
  const events = stubToolExecutorEvents();
  const loop = stubLoopWithHooks();
  const eventEmitters = new Map<string, Emitter<unknown>>();
  const eventBus: IEventBus = {
    _serviceBrand: undefined,
    publish: (event) => {
      if (event.type === ContextApplyCompaction.type) hRemoveInjections(history);
      eventEmitters.get(event.type)?.fire(event);
    },
    subscribe: ((typeOrClass: string | { type: string }, handler: (event: unknown) => void) => {
      const type = typeof typeOrClass === 'string' ? typeOrClass : typeOrClass.type;
      let emitter = eventEmitters.get(type);
      if (emitter === undefined) {
        emitter = disposables.add(new Emitter<unknown>());
        eventEmitters.set(type, emitter);
      }
      return emitter.event(handler);
    }) as IEventBus['subscribe'],
  };
  const ix = createServices(disposables, {
    additionalServices: (reg) => {
      reg.defineInstance(IEventBus, eventBus);
      registerLogServices(reg);
      reg.definePartialInstance(IAgentContextMemoryService, { get: () => history });
      reg.define(IAgentToolRegistryService, AgentToolRegistryService);
      reg.define(IAgentContextInjectorService, AgentContextInjectorService);
      if (options.withRealExecutor === true) {
        reg.define(IAgentToolExecutorService, AgentToolExecutorService);
        reg.defineInstance(IAgentScopeContext, {
          _serviceBrand: undefined,
          agentId: 'main',
          scope: (sub?: string): string => (sub ? `agents/main/${sub}` : 'agents/main'),
        } satisfies IAgentScopeContext);
        reg.definePartialInstance(IFileSystemStorageService, {
          write: async () => {},
        });
        reg.define(IAgentToolResultTruncationService, ToolResultTruncationService);
        registerLogServices(reg);
      } else {
        reg.defineInstance(IAgentToolExecutorService, events.executor);
      }
      const dispatcher: IEventDispatcher = {
        _serviceBrand: undefined,
        hooks: { onDidRestore: new OrderedHookSlot() },
        dispatch: async () => {},
      } as unknown as IEventDispatcher;
      reg.defineInstance(IEventDispatcher, dispatcher);
      reg.defineInstance(IBootstrapService, { homeDir } as unknown as IBootstrapService);
      const agentState = new AgentStateService();
      agentState.contributeState(profileKey);
      agentState.contributeState(dynamicPromptKey);
      agentState.set(profileKey, {
        thinkingLevel: 'off',
        renderGeneration: 0,
        systemPrompt: options.restoredProfile?.systemPrompt ?? '',
        agentsMdPaths: options.restoredProfile?.agentsMdPaths,
      });
      reg.defineInstance(IAgentStateService, agentState);
      reg.defineInstance(IAgentSystemReminderService, {
        _serviceBrand: undefined,
        appendSystemReminder: (content: string, origin: PromptOrigin) => {
          reminders.push({ content, origin });
          const message: ContextMessage = { role: 'user', content: [{ type: 'text', text: content }], toolCalls: [], origin };
          history.push(message);
          return message;
        },
      } satisfies IAgentSystemReminderService);
      reg.defineInstance(ISessionContext, {
        _serviceBrand: undefined,
        sessionId: 'session-1',
        workspaceId: 'workspace-1',
        sessionDir: workDir,
        metaScope: 'sessions/workspace-1/session-1',
        cwd: options.cwd ?? workDir,
        scope: (sub?: string): string =>
          sub ? `sessions/workspace-1/session-1/${sub}` : 'sessions/workspace-1/session-1',
      } satisfies ISessionContext);
      const hostFs = options.hostFs ?? options.runtime?.fs ?? new HostFileSystem();
      const hostEnvironment = (options.runtime?.environment ?? {
        _serviceBrand: undefined,
        homeDir,
        pathClass: options.pathClass ?? 'posix',
      }) as IHostEnvironment;
      const runtime = options.runtime ?? testRuntime(hostFs, hostEnvironment, options.hostWatch);
      reg.defineInstance(IHostFileSystem, hostFs);
      reg.defineInstance(IHostEnvironment, hostEnvironment);
      const makeLease = (targetRuntime: Runtime): RuntimeLease => {
        activeLeases += 1;
        let disposed = false;
        return {
          runtime: targetRuntime,
          track: (resource) => resource,
          dispose: () => {
            if (disposed) return;
            disposed = true;
            activeLeases -= 1;
          },
        };
      };
      reg.defineInstance(IAgentRuntimeService, {
        _serviceBrand: undefined,
        onDidChange: () => ({ dispose: () => {} }),
        isAvailable: () => true,
        inspect: () => runtime,
        acquire: (): RuntimeLease => makeLease(runtime),
        ...(options.acquireFor !== undefined
          ? { acquireFor: (host: string): RuntimeLease => makeLease(options.acquireFor!(host)) }
          : {}),
      } satisfies IAgentRuntimeService);
      if (options.fullCompaction !== undefined) {
        reg.definePartialInstance(IAgentFullCompactionService, options.fullCompaction);
      }
      reg.defineInstance(IBashParserService, options.bashParser ?? new BashParserService());
      reg.defineInstance(
        ITelemetryService,
        options.telemetry ?? recordingTelemetry(telemetryEvents),
      );
      reg.defineInstance(IAgentLoopService, loop);
      if (options.withDedupe === true) {
        reg.define(IAgentToolDedupeService, AgentToolDedupeService);
      }
      if (options.discovery === undefined) {
        reg.define(IAgentsMdDiscoveryService, AgentsMdDiscoveryService);
      } else {
        reg.defineInstance(IAgentsMdDiscoveryService, options.discovery);
      }
      reg.define(IAgentAgentsMdReminderService, AgentAgentsMdReminderService);
      reg.define(IAgentAgentsMdReminderStepBridge, AgentAgentsMdReminderStepBridge);
    },
    strict: true,
  });
  const reminder = ix.get(IAgentAgentsMdReminderService);
  ix.get(IAgentAgentsMdReminderStepBridge);
  const dispatcher = ix.get(IEventDispatcher);
  return {
    ix,
    events,
    loop,
    reminder,
    dispatcher,
    telemetryEvents,
    reminders,
    history,
    getActiveLeaseCount: () => activeLeases,
  };
}

function testRuntime(
  hostFs: IHostFileSystem,
  environment: IHostEnvironment,
  watch?: IHostFsWatchService,
): Runtime {
  return {
    identity: { workspaceId: 'workspace-1', runtimeId: 'local', generation: 'test' },
    capabilities: new Set(watch === undefined ? ['fs'] : ['fs', 'watch']),
    environment,
    path: {
      separator: environment.pathClass === 'win32' ? '\\' : '/',
      delimiter: environment.pathClass === 'win32' ? ';' : ':',
      isAbsolute: (path: string) => path.startsWith('/') || /^[A-Za-z]:[\\\\]/.test(path),
      join,
      relative: (from: string, to: string) => normalize(to).replace(`${normalize(from)}/`, ''),
      resolve: (...paths: readonly string[]) => normalize(join(...paths)),
      basename: (path: string) => basename(path),
      dirname: (path: string) => dirname(path),
    },
    workspace: { mapRoots: (roots) => roots },
    fs: hostFs,
    watch,
    status: 'ready',
    onDidChangeStatus: () => ({ dispose: () => {} }),
    dispose: () => {},
  } satisfies Runtime;
}

function didCtx(
  name: string,
  args: unknown,
  options: {
    readonly id?: string;
    readonly result?: ExecutableToolResult;
    readonly preflightRejected?: boolean;
    readonly accesses?: ToolAccessesType;
    readonly signal?: AbortSignal;
  } = {},
): ToolDidExecuteContext {
  const toolCall: ToolCall = {
    type: 'function',
    id: options.id ?? `call-${name}-1`,
    name,
    arguments: JSON.stringify(args),
  };
  return {
    turnId: 1,
    signal: options.signal ?? new AbortController().signal,
    toolCall,
    toolCalls: [toolCall],
    args,
    tool: options.preflightRejected === true ? undefined : ({} as ExecutableTool),
    outcome: options.preflightRejected === true ? 'preflight-rejected' : 'executed',
    accesses:
      options.preflightRejected === true
        ? undefined
        : options.accesses ?? testAccesses(name, args),
    result: options.result ?? { output: 'original result' },
  };
}

function testAccesses(name: string, args: unknown): ToolAccessesType | undefined {
  if (typeof args !== 'object' || args === null) return undefined;
  const path = (args as Record<string, unknown>)['path'];
  if (typeof path === 'string') {
    if (name === 'Read' || name === 'ReadMediaFile') return ToolAccesses.readFile(path);
    if (name === 'Edit') return ToolAccesses.readWriteFile(path);
    if (name === 'Write') return ToolAccesses.writeFile(path);
  }
  if (name === 'Glob' || name === 'Grep') {
    return ToolAccesses.searchTree(typeof path === 'string' ? path : workDir);
  }
  return undefined;
}

async function step(h: Harness): Promise<void> {
  await runWillBeginStepHooks(h.loop);
}

async function fire(h: Harness, ctx: ToolDidExecuteContext): Promise<ExecutableToolResult> {
  await h.events.didExecuteSlot.run(ctx);
  if (ctx.result.fileRead !== undefined) h.history.push({ role: 'tool', content: [{ type: 'text', text: outputText(ctx.result) }], toolCalls: [], toolCallId: ctx.toolCall.id, fileRead: ctx.result.fileRead });
  await step(h);
  return ctx.result;
}

function outputText(result: ExecutableToolResult): string {
  const output = result.output;
  if (typeof output === 'string') return output;
  return output
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('');
}

function hRemoveInjections(history: ContextMessage[]): void {
  history.splice(0, history.length, ...history.filter((message) => message.origin?.kind !== 'injection' && message.role !== 'tool'));
}

function reminderText(h: Harness): string {
  return h.reminders.map((entry) => entry.content).join('\n');
}

async function writeAgentsMd(dir: string, content = 'instructions'): Promise<string> {
  await mkdir(dir, { recursive: true });
  const path = join(dir, 'AGENTS.md');
  await writeFile(path, content, 'utf-8');
  return normalize(path);
}

async function readCtx(h: Harness, path: string, truncated = false): Promise<ToolDidExecuteContext> {
  const content = await h.ix.get(IHostFileSystem).readText(path);
  const totalLines = content.split('\n').length;
  return didCtx('Read', { path }, { result: { output: content, fileRead: { file: { path, runtimeId: 'local', scope: dirname(path), version: instructionVersion(content) }, startLine: 1, endLine: truncated ? 1 : totalLines, totalLines, truncated } } });
}

async function snapshot(h: Harness, paths: readonly string[], revision = 1, previousRevision?: number): Promise<void> {
  const files = await Promise.all(paths.map(async (path) => ({ path, runtimeId: 'local', scope: dirname(path), version: instructionVersion(await h.ix.get(IHostFileSystem).readText(path)) })));
  h.history.push({ role: 'user', content: [{ type: 'text', text: await Promise.all(paths.map((path) => h.ix.get(IHostFileSystem).readText(path))).then((items) => items.join('\n')) }], toolCalls: [], origin: { kind: 'injection', variant: 'runtime_snapshot', disclosure: { revision, previousRevision, instructions: { mode: 'replace', files } } } });
}

function watchHarness(ready: Promise<void> = Promise.resolve()): {
  readonly service: IHostFsWatchService;
  readonly paths: string[];
  readonly ignored: Map<string, ((path: string) => boolean) | undefined>;
  activePaths(): readonly string[];
  fire(watchPath: string, change: HostFsChange): void;
} {
  const emitters = new Map<string, Emitter<HostFsChange>>();
  const paths: string[] = [];
  const ignored = new Map<string, ((path: string) => boolean) | undefined>();
  return {
    paths,
    ignored,
    activePaths: () => [...emitters.keys()],
    service: {
      _serviceBrand: undefined,
      watch: (path, options) => {
        expect(options?.recursive).toBe(false);
        const key = normalize(path);
        paths.push(key);
        ignored.set(key, options?.ignored);
        const emitter = new Emitter<HostFsChange>();
        emitters.set(key, emitter);
        return {
          ready,
          onDidChange: emitter.event,
          dispose: () => {
            if (emitters.get(key) === emitter) emitters.delete(key);
            emitter.dispose();
          },
        };
      },
    },
    fire: (watchPath, change) => {
      const emitter = emitters.get(normalize(watchPath));
      if (emitter === undefined) throw new Error(`path is not watched: ${watchPath}`);
      emitter.fire(change);
    },
  };
}

describe('agentsMdReminder path-carrying tools', () => {
  it('reminds only for an uninjected workspace-root AGENTS.md', async () => {
    const h = createHarness();
    const rootAgentsMd = await writeAgentsMd(workDir, 'root instructions');
    const subDir = join(workDir, 'packages', 'kap-server');
    const nestedAgentsMd = await writeAgentsMd(subDir, 'nested instructions');
    h.reminder.seedInjected([], workDir);

    const result = await fire(h, didCtx('Read', { path: join(subDir, 'src', 'index.ts') }));

    expect(outputText(result)).toBe('original result');
    expect(h.reminders).toHaveLength(1);
    expect(h.reminders[0]?.origin).toMatchObject({ kind: 'injection', variant: 'agents_md', disclosure: { mode: 'add' } });
    expect(h.reminders[0]?.content).toContain('complete current versions');
    expect(h.reminders[0]?.content).not.toContain('<system-reminder>');
    const text = reminderText(h);
    expect(text).toContain(rootAgentsMd);
    expect(text).toContain(nestedAgentsMd);
  });

  it('reminds at most once per file', async () => {
    const h = createHarness();
    const subDir = join(workDir, 'packages', 'kap-server');
    const subAgentsMd = await writeAgentsMd(workDir);

    const first = await fire(h, didCtx('Read', { path: join(subDir, 'a.ts') }));
    const second = await fire(h, didCtx('Edit', { path: join(subDir, 'b.ts') }));

    expect(outputText(first)).toBe('original result');
    expect(outputText(second)).toBe('original result');
    expect(h.reminders).toHaveLength(1);
    expect(reminderText(h)).toContain(subAgentsMd);
  });

  it('keeps a complete current Read covered on later accesses', async () => {
    const h = createHarness();
    const subDir = join(workDir, 'packages', 'kap-server');
    const subAgentsMd = await writeAgentsMd(workDir);
    const direct = await fire(h, await readCtx(h, subAgentsMd));
    expect(outputText(direct)).toBe('instructions');
    expect(h.reminders).toHaveLength(0);
    await fire(h, didCtx('Read', { path: join(subDir, 'src', 'index.ts') }));
    expect(h.reminders).toHaveLength(0);
  });

  it.each(['AGENTS.md', 'agents.md', 'AgEnTs.Md'])('discloses all prose in a reserved instruction filename %s on required write without auto-dumping on direct partial Read', async (name) => {
    const directory = join(workDir, 'guides', 'example');
    await mkdir(directory, { recursive: true });
    const path = join(directory, name);
    const content = ['# Product reference', ...Array.from({ length: 500 }, (_, index) => `Reference paragraph ${index + 1}.`)].join('\n');
    await writeFile(path, content);
    const h = createHarness();

    await fire(h, didCtx('Read', { path, line_offset: 497, n_lines: 5 }));
    expect(h.reminders).toHaveLength(0);

    await fire(h, didCtx('Write', { path: join(directory, 'note.ts'), content: 'x' }));
    expect(h.reminders).toHaveLength(1);
    expect(h.reminders[0]?.content).toContain(content);
    expect(h.reminders[0]?.origin).toMatchObject({ kind: 'injection', variant: 'agents_md', disclosure: { files: [{ path, scope: directory, runtimeId: 'local', version: instructionVersion(content) }] } });
  });

  it('does not discover reference prose under a non-instruction filename while keeping parent rules', async () => {
    const directory = join(workDir, 'guides', 'example');
    await mkdir(directory, { recursive: true });
    const path = join(directory, 'agents-and-subagents.md');
    await writeFile(path, '# Product reference\nFull reference text.');
    await writeAgentsMd(workDir, 'Keep workspace rules.');
    const h = createHarness();

    await fire(h, didCtx('Read', { path, line_offset: 1, n_lines: 1 }));

    expect(h.reminders).toHaveLength(1);
    expect(reminderText(h)).toContain('Keep workspace rules.');
    expect(reminderText(h)).not.toContain('Full reference text.');
  });

  it.each([
    ['en', 'customization', 'agents-and-subagents.md'],
    ['zh', 'customization', 'agents-and-subagents.md'],
    ['en', 'features', 'agent-workflows.md'],
    ['zh', 'features', 'agent-workflows.md'],
  ])('keeps the repository product page %s/%s/%s out of directory instructions', async (locale, section, name) => {
    const repository = join(import.meta.dirname, '../../../../..');
    const directory = join(repository, 'docs', locale, section);
    const path = join(directory, name);
    await access(path);
    await expect(access(join(directory, 'agents.md'))).rejects.toMatchObject({ code: 'ENOENT' });
    const h = createHarness({ cwd: repository });

    await fire(h, didCtx('Read', { path, line_offset: 1, n_lines: 1 }));

    expect(h.reminders).toHaveLength(1);
    expect(Buffer.byteLength(wrapSystemReminder(h.reminders[0]!.content), 'utf8')).toBeLessThanOrEqual(
      EXPLORE_HINTS_MAX_BYTES,
    );
    expect(h.reminders[0]?.origin).toMatchObject({
      disclosure: {
        files: [],
        hints: [
          { path: join(repository, 'AGENTS.md') },
          { path: join(repository, 'docs', 'AGENTS.md') },
        ],
      },
    });
    expect(reminderText(h)).not.toContain('# Agents and Sub-Agents');
    expect(reminderText(h)).not.toContain('# Agent 与 subagent');
    expect(reminderText(h)).not.toContain('# Agent Profiles');

    await fire(h, didCtx('Write', { path, content: 'x' }));
    expect(h.reminders).toHaveLength(2);
    expect(h.reminders[1]?.origin).toMatchObject({
      disclosure: {
        files: [
          { path: join(repository, 'AGENTS.md') },
          { path: join(repository, 'docs', 'AGENTS.md') },
        ],
      },
    });
    expect(reminderText(h)).not.toContain('# Agents and Sub-Agents');
    expect(reminderText(h)).not.toContain('# Agent 与 subagent');
    expect(reminderText(h)).not.toContain('# Agent Profiles');
  });

  it('discovers the .kiki/AGENTS.md variant alongside the plain one', async () => {
    const h = createHarness();
    const subDir = join(workDir, 'packages', 'kap-server');
    const dotKiki = normalize(join(workDir, '.kiki', 'AGENTS.md'));
    await writeAgentsMd(join(workDir, '.kiki'), 'dot kiki instructions');
    const plain = await writeAgentsMd(workDir);

    const result = await fire(h, didCtx('Read', { path: join(subDir, 'index.ts') }));

    expect(outputText(result)).toBe('original result');
    const text = reminderText(h);
    expect(text).toContain(dotKiki);
    expect(text).toContain(plain);
  });

  it('anchors at the nearest existing ancestor when Write targets a not-yet-created directory', async () => {
    const h = createHarness();
    const rootAgentsMd = await writeAgentsMd(workDir, 'root instructions');
    h.reminder.seedInjected([], workDir);

    const result = await fire(
      h,
      didCtx('Write', { path: join(workDir, 'new-pkg', 'src', 'index.ts'), content: 'x' }),
    );

    expect(outputText(result)).toBe('original result');
    expect(reminderText(h)).toContain(rootAgentsMd);
  });

  it('does not remind for seeded paths on the injected chain', async () => {
    const h = createHarness();
    const rootAgentsMd = await writeAgentsMd(workDir, 'root instructions');
    await snapshot(h, [rootAgentsMd]);

    const result = await fire(h, didCtx('Glob', { pattern: '**/*.ts' }));

    expect(outputText(result)).toBe('original result');
    expect(h.reminders).toHaveLength(0);
  });

  it('tracks the shown event through telemetry', async () => {
    const h = createHarness();
    const subDir = join(workDir, 'packages', 'kap-server');
    await writeAgentsMd(workDir);

    await fire(h, didCtx('Read', { path: join(subDir, 'index.ts') }));

    expect(h.telemetryEvents).toHaveLength(1);
    expect(h.telemetryEvents[0]!.event).toBe('agents_md_reminder_shown');
    expect(h.telemetryEvents[0]!.properties).toMatchObject({
      turn_id: 1,
      tool_name: 'Read',
      reminded_count: 1,
    });
  });
});

describe('agentsMdReminder Bash coverage', () => {
  it('reminds for the directory listed by a plain ls', async () => {
    const h = createHarness();
    const subAgentsMd = await writeAgentsMd(workDir);

    const result = await fire(h, didCtx('Bash', { command: 'ls packages/kap-server' }));

    expect(outputText(result)).toBe('original result');
    expect(reminderText(h)).toContain(subAgentsMd);
  });

  it('rebases relative operands across a literal cd', async () => {
    const h = createHarness();
    const subAgentsMd = await writeAgentsMd(workDir);

    const result = await fire(h, didCtx('Bash', { command: 'cd packages && ls kap-server' }));

    expect(outputText(result)).toBe('original result');
    expect(reminderText(h)).toContain(subAgentsMd);
  });

  it('reminds after a substitution heredoc containing unbalanced body characters', async () => {
    const h = createHarness();
    const subAgentsMd = await writeAgentsMd(workDir);

    await fire(
      h,
      didCtx('Bash', {
        command: 'echo "$(cat <<\'EOF\'\nit\'s $(broken ` text\nEOF\n)" && ls packages/kap-server',
      }),
    );

    expect(reminderText(h)).toContain(subAgentsMd);
  });

  it('retries short commands without a wall-clock limit after a parser timeout', async () => {
    const realParser = new BashParserService();
    const timeouts: (number | undefined)[] = [];
    const bashParser = {
      _serviceBrand: undefined,
      parse: (source, options) => {
        timeouts.push(options?.timeoutMs);
        if (timeouts.length === 1) return { ok: false, reason: 'aborted' } as const;
        return realParser.parse(source, options);
      },
    } satisfies IBashParserService;
    const h = createHarness({ bashParser });
    const subAgentsMd = await writeAgentsMd(workDir);

    await fire(h, didCtx('Bash', { command: 'cd packages && ls kap-server' }));

    expect(timeouts).toEqual([500, Number.POSITIVE_INFINITY]);
    expect(reminderText(h)).toContain(subAgentsMd);
  });

  it('extracts find roots and stops at the expression', async () => {
    const h = createHarness();
    const subAgentsMd = await writeAgentsMd(workDir);

    const result = await fire(
      h,
      didCtx('Bash', { command: "find packages/kap-server -name '*.ts'" }),
    );

    expect(outputText(result)).toBe('original result');
    expect(reminderText(h)).toContain(subAgentsMd);
  });

  it('extracts quoted directory operands', async () => {
    const h = createHarness();
    const subAgentsMd = await writeAgentsMd(workDir);

    const result = await fire(h, didCtx('Bash', { command: 'ls "packages/kap-server"' }));

    expect(outputText(result)).toBe('original result');
    expect(reminderText(h)).toContain(subAgentsMd);
  });

  it('probes an explicit cwd even when the command lists nothing', async () => {
    const h = createHarness();
    const subAgentsMd = await writeAgentsMd(workDir);

    const result = await fire(
      h,
      didCtx('Bash', { command: 'git status', cwd: 'packages/kap-server' }),
    );

    expect(outputText(result)).toBe('original result');
    expect(reminderText(h)).toContain(subAgentsMd);
  });

  it('skips operands that are not statically resolvable', async () => {
    const h = createHarness();
    await writeAgentsMd(workDir);

    for (const command of ['ls $DIR', 'ls *.ts', 'ls $(pwd)', 'echo packages/kap-server']) {
      const result = await fire(h, didCtx('Bash', { command }));
      expect(outputText(result)).toBe('original result');
    }
    expect(h.reminders).toHaveLength(0);
  });
});

describe('agentsMdReminder result shapes and edge cases', () => {
  it('leaves ContentPart[] results untouched and enqueues the reminder', async () => {
    const h = createHarness();
    const subAgentsMd = await writeAgentsMd(workDir);

    const result = await fire(
      h,
      didCtx(
        'Read',
        { path: join(workDir, 'packages', 'kap-server', 'index.ts') },
        { result: { output: [{ type: 'text', text: 'part one' }] } },
      ),
    );

    expect(result.output).toEqual([{ type: 'text', text: 'part one' }]);
    expect(h.reminders).toHaveLength(1);
    expect(reminderText(h)).toContain(subAgentsMd);
  });

  it('does not mark an AGENTS.md known when the direct read failed', async () => {
    const h = createHarness({ discovery: new AgentsMdDiscoveryService(0) });
    const subDir = join(workDir, 'packages', 'kap-server');
    const agentsMdPath = normalize(join(workDir, 'AGENTS.md'));

    const failed = await fire(
      h,
      didCtx('Read', { path: agentsMdPath }, { result: { output: 'not found', isError: true } }),
    );
    expect(outputText(failed)).toBe('not found');
    expect(h.reminders).toHaveLength(0);

    await writeAgentsMd(workDir);
    const after = await fire(h, didCtx('Read', { path: join(subDir, 'index.ts') }));
    expect(outputText(after)).toBe('original result');
    expect(reminderText(h)).toContain(agentsMdPath);
  });
});

describe('agentsMdReminder duplicate calls', () => {
  it('reminds once while the earlier reminder remains in context', async () => {
    const h = createHarness();
    const subAgentsMd = await writeAgentsMd(workDir);
    const args = { path: join(workDir, 'packages', 'kap-server', 'index.ts') };

    const first = await fire(h, didCtx('Read', args, { id: 'call-1' }));
    const second = await fire(h, didCtx('Read', args, { id: 'call-2' }));

    expect(outputText(first)).toBe('original result');
    expect(outputText(second)).toBe('original result');
    expect(h.reminders).toHaveLength(1);
    expect(reminderText(h)).toContain(subAgentsMd);
  });

  it('discloses a reverted version instead of reviving an older superseded carrier', async () => {
    const path = await writeAgentsMd(workDir, 'original rule');
    const h = createHarness({ restoredProfile: { systemPrompt: `<!-- From: ${path} -->\noriginal rule`, agentsMdPaths: [path] } });
    await snapshot(h, [path]);
    await writeAgentsMd(workDir, 'updated rule');
    await fire(h, didCtx('Write', { path }));
    expect(h.reminders).toHaveLength(1);
    await writeAgentsMd(workDir, 'original rule');
    await fire(h, didCtx('Write', { path }));
    expect(h.reminders).toHaveLength(2);
    expect(h.reminders[1]?.content).toContain('original rule');
    await fire(h, didCtx('Read', { path: join(workDir, 'a.ts') }));
    expect(h.reminders).toHaveLength(2);
  });

  it('silently deduplicates identical AGENTS.md across sibling directories without vetoing writes, and emits a 1-line alias on ancestor override inversion', async () => {
    const wt1 = join(workDir, 'wt-1');
    const wt2 = join(workDir, 'wt-2');
    const sharedRule = 'shared monorepo rule across worktrees';
    const wt1Agents = await writeAgentsMd(wt1, sharedRule);
    await writeAgentsMd(wt2, sharedRule);

    const h = createHarness({ withRealExecutor: true });
    const readExecute = vi.fn(async () => ({ output: 'read ok' }));
    const writeExecute = vi.fn(async () => ({ output: 'written' }));
    h.ix.get(IAgentToolRegistryService).register({
      name: 'Read',
      foregroundPolicy: 'instant',
      description: 'Reads file',
      parameters: { type: 'object' },
      resolveExecution: (args: unknown) => ({
        accesses: ToolAccesses.readFile((args as { path: string }).path),
        approvalRule: 'Read',
        execute: readExecute,
      }),
    });
    h.ix.get(IAgentToolRegistryService).register({
      name: 'Write',
      foregroundPolicy: 'instant',
      description: 'Writes file',
      parameters: { type: 'object' },
      resolveExecution: (args: unknown) => ({
        accesses: ToolAccesses.writeFile((args as { path: string }).path),
        approvalRule: 'Write',
        execute: writeExecute,
      }),
    });
    h.ix.get(IAgentToolExecutorService).onBeforeExecuteTool((event) => {
      event.allow();
    });
    const runReal = async (id: string, name: string, path: string) => {
      for await (const _item of h.ix.get(IAgentToolExecutorService).execute(
        [{ id, type: 'function', name, arguments: JSON.stringify({ path }) }],
        { turnId: 1, signal: new AbortController().signal },
      )) {
      }
      await h.reminder.flushStepHead();
    };

    await runReal('r-wt1', 'Read', join(wt1, 'a.ts'));
    expect(h.reminders).toHaveLength(1);
    expect(h.reminders[0]?.content).toContain(wt1Agents);

    await runReal('w-wt2', 'Write', join(wt2, 'b.ts'));
    expect(writeExecute).toHaveBeenCalledTimes(1);
    expect(h.reminders).toHaveLength(1);

    const wt2Sub = join(wt2, 'sub');
    await writeAgentsMd(wt2Sub, sharedRule);
    await writeAgentsMd(wt2, 'modified wt-2 root rule overriding shared rule');
    h.ix.get(IAgentsMdDiscoveryService).invalidate(h.ix.get(IAgentRuntimeService).inspect(), wt2);
    h.ix.get(IAgentsMdDiscoveryService).invalidate(h.ix.get(IAgentRuntimeService).inspect(), wt2Sub);
    await runReal('r-wt2-sub', 'Read', join(wt2Sub, 'c.ts'));
    expect(h.reminders).toHaveLength(2);
    expect(h.reminders[1]?.content).toContain('modified wt-2 root rule overriding shared rule');
    expect(h.reminders[1]?.content).toContain(
      `(Identical to ${wt1Agents} already in context above; overrides parent directory instructions within this scope.)`,
    );
  });

  it('does not publish an in-flight disclosure collected before restore', async () => {
    const h = createHarness();
    const subDir = join(workDir, 'packages', 'example');
    await writeAgentsMd(workDir, 'root rules');
    const nested = await writeAgentsMd(subDir, 'nested rules');
    await h.events.didExecuteSlot.run(didCtx('Read', { path: join(subDir, 'a.ts') }));
    const fs = h.ix.get(IHostFileSystem);
    const stat = fs.stat.bind(fs);
    let release!: () => void;
    let started!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const entered = new Promise<void>((resolve) => { started = resolve; });
    const spy = vi.spyOn(fs, 'stat').mockImplementation(async (path) => {
      if (path === nested) { started(); await blocked; }
      return stat(path);
    });
    const flush = h.reminder.flushStepHead();
    await entered;
    await h.dispatcher.hooks.onDidRestore.run({});
    release();
    await flush;
    spy.mockRestore();
    expect(h.reminders).toHaveLength(0);
    await fire(h, didCtx('Read', { path: join(subDir, 'a.ts') }));
    expect(h.reminders).toHaveLength(1);
  });

  it('deduplicates concurrent multi-file step-head reconciliation', async () => {
    const h = createHarness();
    const subDir = join(workDir, 'packages', 'example');
    const root = await writeAgentsMd(workDir, 'root rules');
    const nested = await writeAgentsMd(subDir, 'nested rules');
    await h.events.didExecuteSlot.run(didCtx('Read', { path: join(subDir, 'a.ts') }));

    await Promise.all([h.reminder.flushStepHead(), h.reminder.flushStepHead()]);

    expect(h.reminders).toHaveLength(1);
    expect(reminderText(h)).toContain(root);
    expect(reminderText(h)).toContain(nested);
  });

  it('deduplicates staggered same-step discoveries and flushes at step head', async () => {
    const h = createHarness();
    const subDir = join(workDir, 'packages', 'kap-server');
    const subAgentsMd = await writeAgentsMd(workDir);

    await h.events.didExecuteSlot.run(
      didCtx('Read', { path: join(subDir, 'a.ts') }, { id: 'call-a' }),
    );
    await h.events.didExecuteSlot.run(
      didCtx('Read', { path: join(subDir, 'b.ts') }, { id: 'call-b' }),
    );
    expect(h.reminders).toHaveLength(0);

    await step(h);

    expect(h.reminders).toHaveLength(1);
    expect(reminderText(h)).toContain(subAgentsMd);
    expect(h.telemetryEvents.filter((e) => e.event === 'agents_md_reminder_shown')).toHaveLength(1);
  });

  it('suppresses a queued reminder when a sibling call reads the file', async () => {
    const h = createHarness();
    const subDir = join(workDir, 'packages', 'kap-server');
    const subAgentsMd = await writeAgentsMd(workDir);

    await h.events.didExecuteSlot.run(
      didCtx('Read', { path: join(subDir, 'a.ts') }, { id: 'call-access' }),
    );
    await fire(h, await readCtx(h, subAgentsMd));

    expect(h.reminders).toHaveLength(0);
  });

  it('re-reminds after compaction when the directory is accessed again', async () => {
    const h = createHarness();
    const subDir = join(workDir, 'packages', 'kap-server');
    const subAgentsMd = await writeAgentsMd(workDir);

    await fire(h, didCtx('Read', { path: join(subDir, 'a.ts') }));
    expect(h.reminders).toHaveLength(1);

    h.ix.get(IEventBus).publish(
      new ContextApplyCompaction({ summary: 'summary', compactedCount: 1 }),
    );
    await step(h);
    expect(h.reminders).toHaveLength(1);

    await fire(h, didCtx('Read', { path: join(subDir, 'b.ts') }));
    expect(h.reminders).toHaveLength(2);
    expect(reminderText(h)).toContain(subAgentsMd);
  });

  it('leaves the vetoed placeholder untouched and reminds exactly once on the visible results', async () => {
    const h = createHarness({ withRealExecutor: true, withDedupe: true });
    h.ix.get(IAgentToolDedupeService);
    const subAgentsMd = await writeAgentsMd(workDir);

    class ReadTool implements ExecutableTool<Record<string, unknown>> {
      readonly name = 'Read';
      readonly foregroundPolicy = 'instant' as const;
      readonly description = 'Returns file contents.';
      readonly parameters = { type: 'object', additionalProperties: true };
      resolveExecution(args: Record<string, unknown>): ToolExecution {
        return {
          accesses: ToolAccesses.readFile(String(args['path'])),
          approvalRule: this.name,
          execute: async (_ctx: ExecutableToolContext) => ({ output: 'file contents' }),
        };
      }
    }
    h.ix.get(IAgentToolRegistryService).register(new ReadTool());

    const args = { path: join(workDir, 'packages', 'kap-server', 'index.ts') };
    const calls: ToolCall[] = [
      { type: 'function', id: 'call-1', name: 'Read', arguments: JSON.stringify(args) },
      { type: 'function', id: 'call-2', name: 'Read', arguments: JSON.stringify(args) },
    ];
    const results = [];
    for await (const item of h.ix
      .get(IAgentToolExecutorService)
      .execute(calls, { turnId: 1, signal: new AbortController().signal })) {
      results.push(item);
    }
    await step(h);

    expect(results).toHaveLength(2);
    expect(results.map((item) => outputText(item.result).endsWith('file contents'))).toEqual([true, true]);
    expect(results.filter((item) => outputText(item.result) === 'file contents')).toHaveLength(1);
    expect(h.reminders).toHaveLength(1);
    expect(reminderText(h)).toContain(subAgentsMd);
    const shown = h.telemetryEvents.filter((e) => e.event === 'agents_md_reminder_shown');
    expect(shown).toHaveLength(1);
  });
});

describe('agentsMdReminder lazy seeding after a restore', () => {
  it('keeps discovered paths eligible when no rendered-disclosure seed point fired', async () => {
    const h = createHarness();
    const rootAgentsMd = await writeAgentsMd(workDir, 'root instructions');
    const subAgentsMd = await writeAgentsMd(workDir);

    const result = await fire(
      h,
      didCtx('Read', { path: join(workDir, 'packages', 'kap-server', 'index.ts') }),
    );

    expect(outputText(result)).toBe('original result');
    const text = reminderText(h);
    expect(text).toContain(subAgentsMd);
    expect(text).toContain(rootAgentsMd);
  });

  it('treats the brand-home AGENTS.md as injected after a restore', async () => {
    const agentsMd = await writeAgentsMd(homeDir, 'brand instructions');
    const h = createHarness({
      restoredProfile: {
        systemPrompt: `<!-- From: ${agentsMd} -->\nbrand instructions`,
        agentsMdPaths: [agentsMd],
      },
    });
    await h.dispatcher.hooks.onDidRestore.run({});

    const result = await fire(h, didCtx('Read', { path: join(homeDir, 'notes.txt') }));

    expect(outputText(result)).toBe('original result');
    expect(h.reminders).toHaveLength(0);
    expect(h.telemetryEvents).toHaveLength(0);
  });
});

describe('agentsMdReminder persisted restore provenance', () => {
  it('keeps a newly created instruction path eligible after restoring persisted paths', async () => {
    const rootAgentsMd = await writeAgentsMd(workDir, 'root instructions');
    const subDir = join(workDir, 'packages', 'kap-server');
    const overrideAgentsMd = await writeAgentsMd(
      join(workDir, '.kiki'),
      'workspace override',
    );
    const h = createHarness({
      restoredProfile: {
        systemPrompt: `<!-- From: ${rootAgentsMd} -->\nroot instructions`,
        agentsMdPaths: [rootAgentsMd],
      },
    });

    await h.dispatcher.hooks.onDidRestore.run({});
    const result = await fire(h, didCtx('Read', { path: join(subDir, 'index.ts') }));

    expect(outputText(result)).toBe('original result');
    expect(reminderText(h)).toContain(overrideAgentsMd);
  });

  it('does not infer trusted disclosure from an arbitrary legacy marker without provenance', async () => {
    const rootAgentsMd = await writeAgentsMd(workDir, 'root instructions');
    const h = createHarness({ restoredProfile: { systemPrompt: `<!-- From: ${rootAgentsMd} -->\nroot instructions` } });
    await h.dispatcher.hooks.onDidRestore.run({});
    await fire(h, didCtx('Read', { path: join(workDir, 'index.ts') }));
    expect(h.reminders).toHaveLength(1);
    expect(reminderText(h)).toContain('root instructions');
  });

  it('does not trust persisted discovered paths that were absent from the restored prompt', async () => {
    const rootAgentsMd = await writeAgentsMd(workDir, 'root instructions');
    const h = createHarness({
      restoredProfile: {
        systemPrompt: 'Custom role only',
        agentsMdPaths: [rootAgentsMd],
      },
    });

    await h.dispatcher.hooks.onDidRestore.run({});
    const result = await fire(h, didCtx('Read', { path: join(workDir, 'index.ts') }));

    expect(outputText(result)).toBe('original result');
    expect(reminderText(h)).toContain(rootAgentsMd);
  });
});

describe('agentsMdReminder Bash operand hygiene', () => {
  it('does not treat option arguments as directories', async () => {
    const h = createHarness();
    const eighty = await writeAgentsMd(join(workDir, '80'), 'eighty instructions');
    const subAgentsMd = await writeAgentsMd(workDir);

    const result = await fire(h, didCtx('Bash', { command: 'ls -w 80 packages/kap-server' }));

    expect(outputText(result)).toBe('original result');
    const text = reminderText(h);
    expect(text).toContain(subAgentsMd);
    expect(text).not.toContain(eighty);
  });

  it('collects find roots past its global options', async () => {
    const h = createHarness();
    const subAgentsMd = await writeAgentsMd(workDir);

    const result = await fire(
      h,
      didCtx('Bash', { command: "find -L packages/kap-server -name '*.ts'" }),
    );

    expect(outputText(result)).toBe('original result');
    expect(reminderText(h)).toContain(subAgentsMd);
  });
});

describe('agentsMdReminder probing boundaries', () => {
  it('ignores an empty AGENTS.md just like the init-time load', async () => {
    const h = createHarness();
    const subDir = join(workDir, 'packages', 'kap-server');
    await mkdir(subDir, { recursive: true });
    await writeFile(join(subDir, 'AGENTS.md'), '', 'utf-8');

    const result = await fire(h, didCtx('Read', { path: join(subDir, 'index.ts') }));

    expect(outputText(result)).toBe('original result');
    expect(h.reminders).toHaveLength(0);
  });

  it('still reminds when the triggering call ended in an error result', async () => {
    const h = createHarness();
    const subDir = join(workDir, 'packages', 'kap-server');
    const subAgentsMd = await writeAgentsMd(workDir);

    const result = await fire(
      h,
      didCtx('Read', { path: join(subDir, 'missing.ts') }, {
        result: { output: 'not found', isError: true },
      }),
    );

    expect(outputText(result)).toBe('not found');
    expect(reminderText(h)).toContain(subAgentsMd);
  });

  it('suppresses a directly written file and reminds on a later access', async () => {
    const h = createHarness();
    const subDir = join(workDir, 'packages', 'kap-server');
    await mkdir(subDir, { recursive: true });
    const agentsMdPath = await writeAgentsMd(workDir);

    const written = await fire(h, didCtx('Write', { path: agentsMdPath, content: 'x' }));
    expect(outputText(written)).toBe('original result');
    expect(h.reminders).toHaveLength(1);

    await writeAgentsMd(workDir);
    const after = await fire(h, didCtx('Read', { path: join(subDir, 'index.ts') }));
    expect(outputText(after)).toBe('original result');
    expect(h.reminders).toHaveLength(1);
    expect(reminderText(h)).toContain(agentsMdPath);
  });

  it('reminds at most once for two parallel touches of the same directory', async () => {
    const h = createHarness();
    const subDir = join(workDir, 'packages', 'kap-server');
    await writeAgentsMd(workDir);

    const [first, second] = await Promise.all([
      fire(h, didCtx('Read', { path: join(subDir, 'a.ts') }, { id: 'call-a' })),
      fire(h, didCtx('Read', { path: join(subDir, 'b.ts') }, { id: 'call-b' })),
    ]);

    expect(outputText(first)).toBe('original result');
    expect(outputText(second)).toBe('original result');
    expect(h.reminders).toHaveLength(1);
  });

  it('does not switch instruction roots for a nested repository', async () => {
    const h = createHarness();
    const nested = join(workDir, 'packages', 'nested');
    await mkdir(join(nested, '.git'), { recursive: true });
    const rootAgentsMd = await writeAgentsMd(workDir, 'workspace instructions');
    const nestedAgentsMd = await writeAgentsMd(nested, 'nested instructions');

    const result = await fire(h, didCtx('Read', { path: join(nested, 'index.ts') }));

    expect(outputText(result)).toBe('original result');
    const text = reminderText(h);
    expect(text).toContain(rootAgentsMd);
    expect(text).toContain(nestedAgentsMd);
  });

  it('discovers rules beside an already admitted external access rather than using the unrelated session root', async () => {
    const h = createHarness();
    const rootAgentsMd = await writeAgentsMd(workDir, 'workspace instructions');
    const outside = await createTestTempDir();
    const outsideAgentsMd = await writeAgentsMd(outside, 'outside instructions');

    try {
      const result = await fire(h, didCtx('Read', { path: join(outside, 'index.ts') }));

      expect(outputText(result)).toBe('original result');
      const text = reminderText(h);
      expect(text).not.toContain(rootAgentsMd);
      expect(text).toContain(outsideAgentsMd);
    } finally {
      await rm(outside, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it('discovers rules at the admitted symlink target rather than at its unrelated lexical root', async () => {
    const h = createHarness();
    const rootAgentsMd = await writeAgentsMd(workDir, 'workspace instructions');
    const target = await createTestTempDir();
    const targetAgentsMd = await writeAgentsMd(target, 'target instructions');
    await symlinkDir(target, join(workDir, 'link'));

    try {
      const result = await fire(h, didCtx('Read', { path: join(workDir, 'link', 'index.ts') }));

      expect(outputText(result)).toBe('original result');
      const text = reminderText(h);
      expect(text).not.toContain(rootAgentsMd);
      expect(text).toContain(targetAgentsMd);
    } finally {
      await rm(target, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });
});

describe('agentsMdReminder discovery cache', () => {
  it('discloses directory instructions without waiting for watcher readiness', async () => {
    const watch = watchHarness(new Promise<void>(() => {}));
    const h = createHarness({ hostWatch: watch.service });
    await writeAgentsMd(workDir, 'instructions before write');
    h.reminder.seedInjected([], workDir);
    const result = await Promise.race([
      fire(h, didCtx('Read', { path: join(workDir, 'file.ts') })).then(() => 'disclosed'),
      new Promise<string>((resolve) => setTimeout(() => resolve('watch blocked'), 100)),
    ]);
    expect(result).toBe('disclosed');
    expect(reminderText(h)).toContain('instructions before write');
  });

  it('reads instruction content once rather than loading it during discovery too', async () => {
    const hostFs = new HostFileSystem();
    const h = createHarness({ hostFs });
    const path = await writeAgentsMd(workDir);
    h.reminder.seedInjected([], workDir);
    const read = vi.spyOn(hostFs, 'readText');
    await fire(h, didCtx('Read', { path: join(workDir, 'file.ts') }));
    expect(read.mock.calls.filter(([candidate]) => candidate === path)).toHaveLength(1);
    expect(h.reminders).toHaveLength(1);
  });

  it('shares positive discovery facts while keeping reminder history agent-local', async () => {
    const hostFs = new HostFileSystem();
    const environment = {
      _serviceBrand: undefined,
      homeDir,
      pathClass: 'posix',
    } as unknown as IHostEnvironment;
    const runtime = testRuntime(hostFs, environment);
    const discovery = new AgentsMdDiscoveryService();
    const first = createHarness({ hostFs, runtime, discovery });
    const second = createHarness({ hostFs, runtime, discovery });
    const subDir = join(workDir, 'packages', 'kap-server');
    const agentsMd = await writeAgentsMd(workDir);
    first.reminder.seedInjected([], workDir);
    second.reminder.seedInjected([], workDir);
    const readdir = vi.spyOn(hostFs, 'readdir');
    const stat = vi.spyOn(hostFs, 'stat');
    const readText = vi.spyOn(hostFs, 'readText');

    await fire(first, didCtx('Read', { path: join(subDir, 'a.ts') }));
    const afterFirst = [readdir.mock.calls.length, stat.mock.calls.length, readText.mock.calls.length];
    await fire(second, didCtx('Read', { path: join(subDir, 'b.ts') }));

    expect(afterFirst[0]).toBe(3);
    expect(readdir.mock.calls.length).toBe(afterFirst[0]);
    expect(readText.mock.calls.length).toBe(afterFirst[2]! + 1);
    expect(first.reminders).toHaveLength(1);
    expect(second.reminders).toHaveLength(1);
    expect(reminderText(second)).toContain(agentsMd);
  });

  it('negative-caches directories with no instruction files', async () => {
    const hostFs = new HostFileSystem();
    const h = createHarness({ hostFs });
    const subDir = join(workDir, 'packages', 'empty');
    await mkdir(subDir, { recursive: true });
    h.reminder.seedInjected([], workDir);
    const readdir = vi.spyOn(hostFs, 'readdir');
    const stat = vi.spyOn(hostFs, 'stat');
    const readText = vi.spyOn(hostFs, 'readText');

    await fire(h, didCtx('Read', { path: join(subDir, 'a.ts') }));
    const afterFirst = [readdir.mock.calls.length, stat.mock.calls.length, readText.mock.calls.length];
    await fire(h, didCtx('Read', { path: join(subDir, 'b.ts') }));

    expect([readdir.mock.calls.length, stat.mock.calls.length, readText.mock.calls.length]).toEqual(
      afterFirst,
    );
    expect(h.reminders).toHaveLength(0);
  });

  it('single-flights concurrent probes of the same directory chain', async () => {
    const hostFs = new HostFileSystem();
    const h = createHarness({ hostFs });
    const subDir = join(workDir, 'packages', 'kap-server');
    await writeAgentsMd(workDir);
    h.reminder.seedInjected([], workDir);
    const readdir = vi.spyOn(hostFs, 'readdir');

    await Promise.all([
      fire(h, didCtx('Read', { path: join(subDir, 'a.ts') }, { id: 'cache-a' })),
      fire(h, didCtx('Read', { path: join(subDir, 'b.ts') }, { id: 'cache-b' })),
    ]);

    const probed = readdir.mock.calls.map(([path]) => normalize(path));
    expect(probed).toHaveLength(3);
    expect(new Set(probed).size).toBe(probed.length);
    expect(probed).toEqual(expect.arrayContaining([normalize(workDir), normalize(join(workDir, 'packages')), normalize(subDir)]));
    expect(h.reminders).toHaveLength(1);
  });

  it('discovers a newly created .kiki directory after a watcher event without loading legacy instructions', async () => {
    const watch = watchHarness();
    const h = createHarness({ hostWatch: watch.service });
    const subDir = join(workDir, 'packages', 'kap-server');
    await writeAgentsMd(join(workDir, '.kimi-code'), 'Synthetic legacy instructions.');
    h.reminder.seedInjected([], workDir);
    await fire(h, didCtx('Read', { path: join(subDir, 'before.ts') }));
    expect(h.reminders).toHaveLength(0);
    const agentsMd = await writeAgentsMd(
      join(workDir, '.kiki'),
      'Synthetic canonical instructions.',
    );
    watch.fire(workDir, { path: join(workDir, '.kiki'), action: 'created', kind: 'directory' });
    await fire(h, didCtx('Read', { path: join(subDir, 'after.ts') }));
    expect(watch.paths).toContain(normalize(join(workDir, '.kiki')));
    expect(reminderText(h)).toContain(agentsMd);
    expect(h.reminders).toHaveLength(1);
    expect(reminderText(h)).not.toContain(normalize(join(workDir, '.kimi-code', 'AGENTS.md')));
  });

  it('invalidates a negative cache entry from a directory watcher event', async () => {
    const watch = watchHarness();
    const h = createHarness({ hostWatch: watch.service });
    const subDir = join(workDir, 'packages', 'kap-server');
    await mkdir(subDir, { recursive: true });
    h.reminder.seedInjected([], workDir);

    await fire(h, didCtx('Read', { path: join(subDir, 'before.ts') }));
    const agentsMd = await writeAgentsMd(workDir);
    watch.fire(workDir, { path: agentsMd, action: 'created', kind: 'file' });
    await fire(h, didCtx('Read', { path: join(subDir, 'after.ts') }));

    expect(watch.paths).toContain(normalize(workDir));
    expect(reminderText(h)).toContain(agentsMd);
  });

  it('re-probes after TTL when a ready watcher silently misses the change', async () => {
    let now = 0;
    const watch = watchHarness();
    const discovery = new AgentsMdDiscoveryService(10, () => now);
    const h = createHarness({ discovery, hostWatch: watch.service });
    const subDir = join(workDir, 'packages', 'kap-server');
    await mkdir(subDir, { recursive: true });
    h.reminder.seedInjected([], workDir);

    await fire(h, didCtx('Read', { path: join(subDir, 'before.ts') }));
    const agentsMd = await writeAgentsMd(workDir);
    await fire(h, didCtx('Read', { path: join(subDir, 'cached.ts') }));
    expect(h.reminders).toHaveLength(0);

    now = 11;
    await fire(h, didCtx('Read', { path: join(subDir, 'expired.ts') }));
    expect(reminderText(h)).toContain(agentsMd);
  });

  it('reuses workspace-root watchers across nested target directories', async () => {
    const watch = watchHarness();
    const discovery = new AgentsMdDiscoveryService(10, Date.now, 2);
    const h = createHarness({ discovery, hostWatch: watch.service });
    const directories = [
      join(workDir, 'first'),
      join(workDir, 'second'),
      join(workDir, 'third'),
    ];
    for (const directory of directories) await mkdir(directory, { recursive: true });
    h.reminder.seedInjected([], workDir);

    for (const directory of directories) {
      await fire(h, didCtx('Read', { path: join(directory, 'before.ts') }));
    }

    expect(watch.activePaths().length).toBeLessThanOrEqual(2);
    expect(watch.activePaths()).toContain(normalize(directories[2]!));
  });

  it('limits directory watchers to the directory and its instruction entries', async () => {
    const watch = watchHarness();
    const h = createHarness({ hostWatch: watch.service });
    const subDir = join(workDir, 'packages', 'kap-server');
    await mkdir(subDir, { recursive: true });
    h.reminder.seedInjected([], workDir);

    await fire(h, didCtx('Read', { path: join(subDir, 'before.ts') }));

    const ignored = watch.ignored.get(normalize(subDir));
    expect(ignored).toBeDefined();
    expect(ignored!(subDir)).toBe(false);
    expect(ignored!(join(subDir, 'AGENTS.md'))).toBe(false);
    expect(ignored!(join(subDir, 'agents.md'))).toBe(false);
    expect(ignored!(join(subDir, '.kiki'))).toBe(false);
    expect(ignored!(join(subDir, 'before.ts'))).toBe(true);
    expect(ignored!(join(subDir, 'DumpStack.log'))).toBe(true);
    expect(ignored!(join(subDir, 'nested', 'AGENTS.md'))).toBe(true);
  });

  it('explicitly invalidates the outer directory after writing .kiki/AGENTS.md', async () => {
    const hostFs = new HostFileSystem();
    const environment = {
      _serviceBrand: undefined,
      homeDir,
      pathClass: 'posix',
    } as unknown as IHostEnvironment;
    const runtime = testRuntime(hostFs, environment);
    const discovery = new AgentsMdDiscoveryService();
    const writer = createHarness({ hostFs, runtime, discovery });
    const reader = createHarness({ hostFs, runtime, discovery });
    const subDir = join(workDir, 'packages', 'kap-server');
    await mkdir(subDir, { recursive: true });
    writer.reminder.seedInjected([], workDir);
    reader.reminder.seedInjected([], workDir);
    const readdir = vi.spyOn(hostFs, 'readdir');

    await fire(writer, didCtx('Read', { path: join(subDir, 'before.ts') }));
    const beforeWrite = readdir.mock.calls.length;
    const agentsMd = await writeAgentsMd(join(workDir, '.kiki'));
    await fire(writer, didCtx('Write', { path: agentsMd, content: 'instructions' }));
    const afterWrite = readdir.mock.calls.length;
    await fire(reader, didCtx('Read', { path: join(subDir, 'after.ts') }));

    expect(afterWrite).toBeGreaterThan(beforeWrite);
    expect(readdir).toHaveBeenCalledTimes(afterWrite);
    expect(writer.reminders).toHaveLength(1);
    expect(reminderText(reader)).toContain(agentsMd);
  });

  it('re-probes after the bounded TTL when watch is unavailable', async () => {
    let now = 0;
    const discovery = new AgentsMdDiscoveryService(10, () => now);
    const h = createHarness({ discovery });
    const subDir = join(workDir, 'packages', 'kap-server');
    await mkdir(subDir, { recursive: true });
    h.reminder.seedInjected([], workDir);

    await fire(h, didCtx('Read', { path: join(subDir, 'before.ts') }));
    const agentsMd = await writeAgentsMd(workDir);
    await fire(h, didCtx('Read', { path: join(subDir, 'cached.ts') }));
    expect(h.reminders).toHaveLength(0);

    now = 11;
    await fire(h, didCtx('Read', { path: join(subDir, 'expired.ts') }));
    expect(reminderText(h)).toContain(agentsMd);
  });

  it('skips redundant stat and realpath walks across repeated reads and reuses an active WorkspacePathIndex watcher', async () => {
    const hostFs = new HostFileSystem();
    const watch = watchHarness();
    const listeners = new Set<(path: string | undefined) => void>();
    const fakePathIndex = {
      root: workDir,
      isWatching: true,
      onDidMutate: (listener: (path: string | undefined) => void) => {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
    };
    const environment = {
      _serviceBrand: undefined,
      homeDir,
      pathClass: process.platform === 'win32' ? 'win32' : 'posix',
    } as unknown as IHostEnvironment;
    const runtime = Object.assign(testRuntime(hostFs, environment, watch.service), { pathIndex: fakePathIndex }) as unknown as Runtime;
    const h = createHarness({ hostFs, runtime });
    const subDir = join(workDir, 'packages', 'kap-server');
    await mkdir(subDir, { recursive: true });
    const agentsMd = await writeAgentsMd(workDir, 'initial workspace rules');
    h.reminder.seedInjected([], workDir);

    const stat = vi.spyOn(hostFs, 'stat');
    const realpath = vi.spyOn(hostFs, 'realpath');

    await fire(h, didCtx('Read', { path: join(subDir, 'a.ts') }));
    expect(watch.paths).toEqual([]);
    const statsAfterFirst = stat.mock.calls.length;
    const realpathsAfterFirst = realpath.mock.calls.length;

    await Promise.all([
      fire(h, didCtx('Read', { path: join(subDir, 'b.ts') }, { id: 'call-b' })),
      fire(h, didCtx('Read', { path: join(subDir, 'c.ts') }, { id: 'call-c' })),
    ]);

    expect(stat.mock.calls.length).toBe(statsAfterFirst);
    expect(realpath.mock.calls.length).toBe(realpathsAfterFirst);

    await writeAgentsMd(workDir, 'updated workspace rules');
    for (const listener of listeners) listener(agentsMd);

    await fire(h, didCtx('Read', { path: join(subDir, 'd.ts') }, { id: 'call-d' }));
    expect(h.reminders).toHaveLength(2);
    expect(reminderText(h)).toContain('updated workspace rules');
  });

  it('does not cache transient realpath failures as resolved canonical paths', async () => {
    const hostFs = new HostFileSystem();
    const watch = watchHarness();
    const environment = {
      _serviceBrand: undefined,
      homeDir,
      pathClass: process.platform === 'win32' ? 'win32' : 'posix',
    } as unknown as IHostEnvironment;
    const runtime = testRuntime(hostFs, environment, watch.service);
    const discovery = new AgentsMdDiscoveryService(60_000, () => 1_000);
    const lease = { runtime, track: () => {}, dispose: () => {} } as unknown as import('#/runtime/runtime').RuntimeLease;
    const subDir = join(workDir, 'packages', 'transient-realpath');
    await mkdir(subDir, { recursive: true });

    let shouldFail = true;
    const originalRealpath = hostFs.realpath.bind(hostFs);
    const realpath = vi.spyOn(hostFs, 'realpath').mockImplementation(async (target: string) => {
      if (shouldFail) throw new Error('EIO: transient filesystem fault');
      return originalRealpath(target);
    });

    await expect(discovery.resolveRealPath(lease, subDir)).rejects.toThrow('transient filesystem fault');
    expect(realpath).toHaveBeenCalledTimes(1);

    shouldFail = false;
    const resolved = await discovery.resolveRealPath(lease, subDir);
    expect(realpath).toHaveBeenCalledTimes(2);
    expect(resolved).toBe(normalize(await originalRealpath(subDir)));

    await discovery.resolveRealPath(lease, subDir);
    expect(realpath).toHaveBeenCalledTimes(2);
  });

  it('does not open OS watchers on individual files or non-existent paths', async () => {
    const hostFs = new HostFileSystem();
    const watch = watchHarness();
    const environment = {
      _serviceBrand: undefined,
      homeDir,
      pathClass: process.platform === 'win32' ? 'win32' : 'posix',
    } as unknown as IHostEnvironment;
    const runtime = testRuntime(hostFs, environment, watch.service);
    const discovery = new AgentsMdDiscoveryService(60_000, () => 1_000);
    const lease = { runtime, track: () => {}, dispose: () => {} } as unknown as import('#/runtime/runtime').RuntimeLease;

    const mediaFile = join(workDir, 'clip.mp4');
    await writeFile(mediaFile, 'bytes');
    const missingPath = join(workDir, 'does-not-exist');

    await discovery.discover(lease, mediaFile, workDir);
    await discovery.discover(lease, missingPath, workDir);

    expect(watch.paths).toContain(normalize(workDir));
    expect(watch.paths).not.toContain(normalize(mediaFile));
    expect(watch.paths).not.toContain(normalize(missingPath));
  });
});

describe('agentsMdReminder round-2 hardening', () => {
  it('skips preflight-rejected calls entirely (no probing behind the path policy)', async () => {
    const h = createHarness();
    const subDir = join(workDir, 'packages', 'kap-server');
    await writeAgentsMd(workDir);

    const result = await fire(
      h,
      didCtx('Read', { path: join(subDir, 'index.ts') }, { preflightRejected: true }),
    );

    expect(outputText(result)).toBe('original result');
    expect(h.reminders).toHaveLength(0);
    expect(h.telemetryEvents).toHaveLength(0);
  });

  it('keeps workspace-root discovery anchored to the frozen session cwd', async () => {
    const h = createHarness();
    const rootAgentsMd = await writeAgentsMd(workDir);
    const liveCwd = join(workDir, 'elsewhere');
    h.reminder.seedInjected([], liveCwd);

    const result = await fire(h, didCtx('Bash', { command: 'true' }));

    expect(outputText(result)).toBe('original result');
    expect(h.reminders).toHaveLength(0);

    const listed = await fire(h, didCtx('Bash', { command: 'ls packages' }));
    expect(outputText(listed)).toBe('original result');
    expect(reminderText(h)).toContain(rootAgentsMd);
  });

  it('ignores a whitespace-only AGENTS.md just like the init-time load', async () => {
    const h = createHarness();
    const subDir = join(workDir, 'packages', 'kap-server');
    await mkdir(subDir, { recursive: true });
    await writeFile(join(subDir, 'AGENTS.md'), '  \n\t \n', 'utf-8');

    const result = await fire(h, didCtx('Read', { path: join(subDir, 'index.ts') }));

    expect(outputText(result)).toBe('original result');
    expect(h.reminders).toHaveLength(0);
  });

  it('keeps known-sets isolated between agents', async () => {
    const subDir = join(workDir, 'packages', 'kap-server');
    const subAgentsMd = await writeAgentsMd(workDir);
    const first = createHarness();
    const second = createHarness();

    const firstResult = await fire(first, didCtx('Read', { path: join(subDir, 'index.ts') }));
    const secondResult = await fire(second, didCtx('Read', { path: join(subDir, 'index.ts') }));

    expect(outputText(firstResult)).toBe('original result');
    expect(outputText(secondResult)).toBe('original result');
    expect(first.reminders).toHaveLength(1);
    expect(second.reminders).toHaveLength(1);
    expect(reminderText(first)).toContain(subAgentsMd);
    expect(reminderText(second)).toContain(subAgentsMd);
  });

  it('releases the claim when attaching the reminder fails, so the next touch retries', async () => {
    let shouldThrow = true;
    const telemetry = {
      ...recordingTelemetry([]),
      track2: (event: string, properties?: unknown) => {
        if (shouldThrow) throw new Error('telemetry boom');
      },
    } satisfies ITelemetryService;
    const h = createHarness({ telemetry });
    const subDir = join(workDir, 'packages', 'kap-server');
    const subAgentsMd = await writeAgentsMd(workDir);

    const failed = await fire(h, didCtx('Read', { path: join(subDir, 'a.ts') }));
    expect(outputText(failed)).toBe('original result');
    expect(h.reminders).toHaveLength(1);

    shouldThrow = false;
    const retried = await fire(h, didCtx('Read', { path: join(subDir, 'b.ts') }));
    expect(outputText(retried)).toBe('original result');
    expect(h.reminders).toHaveLength(1);
    expect(reminderText(h)).toContain(subAgentsMd);
  });

  it('leaves oversized results to the truncation pipeline and enqueues the reminder instead', async () => {
    const h = createHarness({ withRealExecutor: true });
    const subAgentsMd = await writeAgentsMd(workDir);

    class BigTool implements ExecutableTool<Record<string, unknown>> {
      readonly name = 'Read';
      readonly foregroundPolicy = 'instant' as const;
      readonly description = 'Returns a huge output.';
      readonly parameters = { type: 'object', additionalProperties: true };
      resolveExecution(args: Record<string, unknown>): ToolExecution {
        return {
          accesses: ToolAccesses.readFile(String(args['path'])),
          approvalRule: this.name,
          execute: async (_ctx: ExecutableToolContext) => ({ output: 'x'.repeat(60_000) }),
        };
      }
    }
    h.ix.get(IAgentToolRegistryService).register(new BigTool());

    const toolCall: ToolCall = {
      type: 'function',
      id: 'call-big-1',
      name: 'Read',
      arguments: JSON.stringify({ path: join(workDir, 'packages', 'kap-server', 'big.ts') }),
    };
    const results = [];
    for await (const item of h.ix
      .get(IAgentToolExecutorService)
      .execute([toolCall], { turnId: 1, signal: new AbortController().signal })) {
      results.push(item);
    }
    await step(h);

    expect(results).toHaveLength(1);
    const output = results[0]!.result.output;
    expect(typeof output).toBe('string');
    const text = output as string;
    expect(text).toContain('output_path:');
    expect(text).not.toContain('<system-reminder>');
    expect(text).not.toContain(subAgentsMd);
    expect(h.reminders).toHaveLength(1);
    expect(reminderText(h)).toContain(subAgentsMd);
  });

  it('discovers instructions beside the actual permission-admitted resolved path outside the session workspace', async () => {
    const h = createHarness({ withRealExecutor: true });
    const homePackage = join(homeDir, 'pkg');
    const homeAgentsMd = await writeAgentsMd(homePackage, 'home package instructions');

    class ResolvedReadTool implements ExecutableTool<Record<string, unknown>> {
      readonly name = 'Read';
      readonly foregroundPolicy = 'instant' as const;
      readonly description = 'Returns a resolved file result.';
      readonly parameters = { type: 'object', additionalProperties: true };

      resolveExecution(_args: Record<string, unknown>): ToolExecution {
        return {
          accesses: ToolAccesses.readFile(join(homePackage, 'index.ts')),
          approvalRule: this.name,
          execute: async (_ctx: ExecutableToolContext) => ({ output: 'home file contents' }),
        };
      }
    }
    h.ix.get(IAgentToolRegistryService).register(new ResolvedReadTool());

    const results = [];
    for await (const item of h.ix.get(IAgentToolExecutorService).execute(
      [
        {
          type: 'function',
          id: 'call-resolved-read',
          name: 'Read',
          arguments: JSON.stringify({ path: '~/pkg/index.ts' }),
        },
      ],
      { turnId: 1, signal: new AbortController().signal },
    )) {
      results.push(item);
    }
    await step(h);

    expect(results).toHaveLength(1);
    expect(outputText(results[0]!.result)).toBe('home file contents');
    expect(h.reminders).toHaveLength(1);
    expect(reminderText(h)).toContain(homeAgentsMd);
  });

  it('does not probe or remind when permission vetoes an access-bearing call', async () => {
    const h = createHarness({ withRealExecutor: true });
    const subDir = join(workDir, 'packages', 'kap-server');
    await writeAgentsMd(workDir);
    const hostFs = h.ix.get(IHostFileSystem);
    const stat = vi.spyOn(hostFs, 'stat');
    const readText = vi.spyOn(hostFs, 'readText');

    class ReadTool implements ExecutableTool<Record<string, unknown>> {
      readonly name = 'Read';
      readonly foregroundPolicy = 'instant' as const;
      readonly description = 'Returns file contents.';
      readonly parameters = { type: 'object', additionalProperties: true };

      resolveExecution(_args: Record<string, unknown>): ToolExecution {
        return {
          accesses: ToolAccesses.readFile(join(subDir, 'index.ts')),
          approvalRule: this.name,
          execute: async () => {
            throw new Error('vetoed tool must not execute');
          },
        };
      }
    }
    h.ix.get(IAgentToolRegistryService).register(new ReadTool());
    h.ix.get(IAgentToolExecutorService).onBeforeExecuteTool((event) => {
      event.veto({ output: 'permission denied', isError: true });
    });

    const results = [];
    for await (const item of h.ix.get(IAgentToolExecutorService).execute(
      [
        {
          type: 'function',
          id: 'call-denied-read',
          name: 'Read',
          arguments: JSON.stringify({ path: join(subDir, 'index.ts') }),
        },
      ],
      { turnId: 1, signal: new AbortController().signal },
    )) {
      results.push(item);
    }

    expect(results).toHaveLength(1);
    expect(outputText(results[0]!.result)).toBe('permission denied');
    expect(h.reminders).toHaveLength(0);
    expect(stat).not.toHaveBeenCalled();
    expect(readText).not.toHaveBeenCalled();
    expect(
      h.telemetryEvents.filter((event) => event.event === 'agents_md_reminder_shown'),
    ).toHaveLength(0);
  });
});

describe('agentsMdReminder first write disclosure', () => {
  it('discloses complete rules before the first permitted write, even after explicit allow, then allows retry', async () => {
    const h = createHarness({ withRealExecutor: true });
    const subDir = join(workDir, 'packages', 'app');
    const instructionPath = await writeAgentsMd(subDir, 'Complete nested rule with an exception: preserve existing fixtures.');
    const target = join(subDir, 'output.ts');
    const execute = vi.fn(async () => ({ output: 'written' }));
    const tool: ExecutableTool = { name: 'Write', foregroundPolicy: 'instant', description: 'Writes', parameters: { type: 'object' },
      resolveExecution: () => ({ accesses: ToolAccesses.writeFile(target), approvalRule: 'Write', execute }) };
    h.ix.get(IAgentToolRegistryService).register(tool);
    h.ix.get(IAgentToolExecutorService).onBeforeExecuteTool((event) => { event.allow(); });
    const run = async (id: string) => {
      const results = [];
      for await (const result of h.ix.get(IAgentToolExecutorService).execute([
        { type: 'function', id, name: 'Write', arguments: '{}' },
      ], { turnId: 1, signal: new AbortController().signal })) results.push(result.result);
      return results[0]!;
    };
    const first = await run('first');
    expect(first.isError).toBe(true);
    expect(outputText(first)).toContain('No files were changed');
    expect(execute).not.toHaveBeenCalled();
    expect(h.reminders).toHaveLength(0);
    await h.reminder.flushStepHead();
    expect(reminderText(h)).toContain(instructionPath);
    expect(reminderText(h)).toContain('Complete nested rule with an exception: preserve existing fixtures.');
    const retry = await run('retry');
    expect(retry.isError).not.toBe(true);
    expect(execute).toHaveBeenCalledTimes(1);
    await h.reminder.flushStepHead();
    expect(h.reminders).toHaveLength(1);
  });

  it('allows AgentRun workspace-root delegation without triggering parent write veto or reminders, while still gating real file writes', async () => {
    const h = createHarness({ withRealExecutor: true });
    const externalRoot = join(workDir, 'external-worktree');
    const instructionPath = await writeAgentsMd(externalRoot, 'External worktree instructions.');
    const agentRunExecute = vi.fn(async () => ({ output: 'spawned child' }));
    const writeExecute = vi.fn(async () => ({ output: 'written' }));
    const agentRunTool: ExecutableTool = {
      name: 'AgentRun',
      foregroundPolicy: 'instant',
      description: 'Runs subagent',
      parameters: { type: 'object' },
      resolveExecution: () => ({
        accesses: ToolAccesses.file('readwrite', externalRoot, {
          recursive: true,
          implicitExternal: true,
          workspaceRoot: true,
        }),
        approvalRule: 'AgentRun',
        execute: agentRunExecute,
      }),
    };
    const writeTool: ExecutableTool = {
      name: 'Write',
      foregroundPolicy: 'instant',
      description: 'Writes file',
      parameters: { type: 'object' },
      resolveExecution: () => ({
        accesses: ToolAccesses.writeFile(join(externalRoot, 'index.ts')),
        approvalRule: 'Write',
        execute: writeExecute,
      }),
    };
    h.ix.get(IAgentToolRegistryService).register(agentRunTool);
    h.ix.get(IAgentToolRegistryService).register(writeTool);
    h.ix.get(IAgentToolExecutorService).onBeforeExecuteTool((event) => { event.allow(); });
    const runTool = async (id: string, name: string) => {
      const results = [];
      for await (const result of h.ix.get(IAgentToolExecutorService).execute([
        { type: 'function', id, name, arguments: '{}' },
      ], { turnId: 1, signal: new AbortController().signal })) results.push(result.result);
      return results[0]!;
    };

    const delegated = await runTool('call-agent-run', 'AgentRun');
    expect(delegated.isError).not.toBe(true);
    expect(outputText(delegated)).toBe('spawned child');
    expect(agentRunExecute).toHaveBeenCalledTimes(1);
    await h.reminder.flushStepHead();
    expect(h.reminders).toHaveLength(0);

    const firstWrite = await runTool('call-write-1', 'Write');
    expect(firstWrite.isError).toBe(true);
    expect(outputText(firstWrite)).toContain('No files were changed');
    expect(writeExecute).not.toHaveBeenCalled();
    await h.reminder.flushStepHead();
    expect(reminderText(h)).toContain(instructionPath);
    expect(reminderText(h)).toContain('External worktree instructions.');

    const retryWrite = await runTool('call-write-2', 'Write');
    expect(retryWrite.isError).not.toBe(true);
    expect(writeExecute).toHaveBeenCalledTimes(1);
  });

  it('does not self-veto sibling writes in the same batch when an agent edits an already-disclosed AGENTS.md, while still gating undisclosed AGENTS.md', async () => {
    const h = createHarness({ withRealExecutor: true });
    const targetDir = join(workDir, 'external-prompt-repo');
    const subDir = join(targetDir, 'agents');
    await mkdir(subDir, { recursive: true });
    const agentsMdPath = await writeAgentsMd(targetDir, 'Initial rule v1.');
    const executedPaths: string[] = [];

    const editTool: ExecutableTool<{ path: string; content: string }> = {
      name: 'Edit',
      foregroundPolicy: 'instant',
      description: 'Edits file',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' }, content: { type: 'string' } },
        required: ['path', 'content'],
      },
      resolveExecution: (args) => ({
        accesses: ToolAccesses.readWriteFile(args.path),
        approvalRule: 'Edit',
        execute: async () => {
          await writeFile(args.path, args.content, 'utf-8');
          executedPaths.push(args.path);
          return { output: `edited ${args.path}` };
        },
      }),
    };
    h.ix.get(IAgentToolRegistryService).register(editTool);
    h.ix.get(IAgentToolExecutorService).onBeforeExecuteTool((event) => { event.allow(); });

    const runBatch = async (calls: ReadonlyArray<{ id: string; path: string; content: string }>) => {
      const results: ExecutableToolResult[] = [];
      for await (const item of h.ix.get(IAgentToolExecutorService).execute(
        calls.map((call) => ({
          type: 'function',
          id: call.id,
          name: 'Edit',
          arguments: JSON.stringify({ path: call.path, content: call.content }),
        })),
        { turnId: 1, signal: new AbortController().signal },
      )) {
        results.push(item.result);
      }
      return results;
    };

    const undisclosedBatch = await runBatch([
      { id: 'veto-agents', path: agentsMdPath, content: 'Attempted overwrite.' },
      { id: 'veto-sibling', path: join(subDir, 'implementer.md'), content: 'Attempted sibling.' },
    ]);
    expect(undisclosedBatch.map((res) => res.isError)).toEqual([true, true]);
    expect(executedPaths).toEqual([]);

    await h.reminder.flushStepHead();
    expect(reminderText(h)).toContain('Initial rule v1.');

    const disclosedBatch = await runBatch([
      { id: 'ok-agents', path: agentsMdPath, content: 'Updated rule v2.' },
      { id: 'ok-sibling-1', path: join(subDir, 'implementer.md'), content: 'Profile 1' },
      { id: 'ok-sibling-2', path: join(subDir, 'frontend.md'), content: 'Profile 2' },
    ]);
    expect(disclosedBatch.map((res) => res.isError)).toEqual([undefined, undefined, undefined]);
    expect(executedPaths).toEqual([
      agentsMdPath,
      join(subDir, 'implementer.md'),
      join(subDir, 'frontend.md'),
    ]);

    await h.reminder.flushStepHead();
    expect(reminderText(h)).toContain('Updated rule v2.');
  });
});

describe('agentsMdReminder cancellation outcomes', () => {
  it('does not consume a reminder for a conflicting task cancelled before execution starts', async () => {
    const h = createHarness({ withRealExecutor: true });
    const subDir = join(workDir, 'packages', 'kap-server');
    const subAgentsMd = await writeAgentsMd(workDir);
    let resolveStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      resolveStarted = resolve;
    });

    class BlockingBash implements ExecutableTool<Record<string, unknown>> {
      readonly name = 'Bash';
      readonly foregroundPolicy = 'instant' as const;
      readonly description = 'Blocks until cancelled.';
      readonly parameters = { type: 'object', additionalProperties: true };

      resolveExecution(): ToolExecution {
        return {
          accesses: ToolAccesses.all(),
          approvalRule: this.name,
          execute: ({ signal }) => {
            resolveStarted();
            return new Promise<ExecutableToolResult>((resolve) => {
              const onAbort = (): void => {
                signal.removeEventListener('abort', onAbort);
                resolve({ output: 'bash aborted', isError: true });
              };
              if (signal.aborted) onAbort();
              else signal.addEventListener('abort', onAbort);
            });
          },
        };
      }
    }

    class ReadTool implements ExecutableTool<Record<string, unknown>> {
      readonly name = 'Read';
      readonly foregroundPolicy = 'instant' as const;
      readonly description = 'Reads a file.';
      readonly parameters = { type: 'object', additionalProperties: true };

      resolveExecution(): ToolExecution {
        return {
          accesses: ToolAccesses.readFile(join(subDir, 'index.ts')),
          approvalRule: this.name,
          execute: async () => ({ output: 'read result' }),
        };
      }
    }

    h.ix.get(IAgentToolRegistryService).register(new BlockingBash());
    h.ix.get(IAgentToolRegistryService).register(new ReadTool());
    const controller = new AbortController();
    const calls: ToolCall[] = [
      {
        type: 'function',
        id: 'call-blocking-bash',
        name: 'Bash',
        arguments: JSON.stringify({ command: 'sleep 60' }),
      },
      {
        type: 'function',
        id: 'call-queued-read',
        name: 'Read',
        arguments: JSON.stringify({ path: join(subDir, 'index.ts') }),
      },
    ];
    const pending = (async () => {
      const results = [];
      for await (const item of h.ix.get(IAgentToolExecutorService).execute(calls, {
        turnId: 1,
        signal: controller.signal,
      })) {
        results.push(item);
      }
      return results;
    })();

    await started;
    controller.abort();
    const results = await pending;
    const queued = results.find((item) => item.toolCallId === 'call-queued-read');
    expect(queued).toBeDefined();
    expect(h.reminders).toHaveLength(0);
    expect(
      h.telemetryEvents.filter((event) => event.event === 'agents_md_reminder_shown'),
    ).toEqual([]);

    const real = [];
    for await (const item of h.ix.get(IAgentToolExecutorService).execute(
      [
        {
          type: 'function',
          id: 'call-real-read',
          name: 'Read',
          arguments: JSON.stringify({ path: join(subDir, 'index.ts') }),
        },
      ],
      {
        turnId: 2,
        signal: new AbortController().signal,
      },
    )) {
      real.push(item);
    }
    await step(h);
    expect(outputText(real[0]!.result)).toBe('read result');
    expect(h.reminders).toHaveLength(1);
    expect(reminderText(h)).toContain(subAgentsMd);
  });
});

describe('agentsMdReminder Bash parse degradation', () => {
  it('falls back to the structured cwd argument when the command cannot be parsed', async () => {
    const h = createHarness();
    const subAgentsMd = await writeAgentsMd(workDir);

    const result = await fire(
      h,
      didCtx('Bash', { command: "ls '", cwd: 'packages/kap-server' }),
    );

    expect(outputText(result)).toBe('original result');
    expect(reminderText(h)).toContain(subAgentsMd);
  });

  it('skips entirely when an unparseable command has no explicit cwd', async () => {
    const h = createHarness();
    await writeAgentsMd(workDir);

    const result = await fire(h, didCtx('Bash', { command: "ls '" }));

    expect(outputText(result)).toBe('original result');
    expect(h.reminders).toHaveLength(0);
  });
});

describe('agentsMdReminder Windows Bash paths', () => {
  function windowsProbeFs(
    targetDir: string,
    agentsMdPath: string,
    projectRoot: string,
  ): IHostFileSystem {
    const directory: HostFileStat = {
      isFile: false,
      isDirectory: true,
      size: 0,
    };
    const stat = vi.fn(async (path: string): Promise<HostFileStat> => {
      if (path === targetDir || path === join(projectRoot, '.git')) return directory;
      if (path === agentsMdPath) return { isFile: true, isDirectory: false, size: 20 };
      throw new Error(`missing: ${path}`);
    });
    const readdir = vi.fn(async (path: string) => {
      if (path === projectRoot) {
        return [{ name: 'AGENTS.md', isFile: true, isDirectory: false }];
      }
      if (path === targetDir || path === join(projectRoot, 'packages')) return [];
      throw new Error(`missing: ${path}`);
    });
    const readText = vi.fn(async (path: string): Promise<string> => {
      if (path === agentsMdPath) return 'windows instructions';
      throw new Error(`missing: ${path}`);
    });
    return { stat, readdir, readText, realpath: async (path: string) => path } as unknown as IHostFileSystem;
  }

  it('keeps Windows Bash target discovery at the workspace root', async () => {
    const projectRoot = 'C:/repo';
    const targetDir = `${projectRoot}/packages/app`;
    const agentsMdPath = `${projectRoot}/AGENTS.md`;

    for (const args of [
      { command: 'ls /cygdrive/c/repo/packages/app' },
      { command: 'true', cwd: '/c/repo/packages/app' },
    ]) {
      const h = createHarness({
        cwd: projectRoot,
        hostFs: windowsProbeFs(targetDir, agentsMdPath, projectRoot),
        pathClass: 'win32',
      });
      h.reminder.seedInjected([], projectRoot);

      const result = await fire(h, didCtx('Bash', args));

      expect(outputText(result)).toBe('original result');
      expect(vi.mocked(h.ix.get(IHostFileSystem).readdir).mock.calls).toContainEqual([projectRoot]);
      expect(reminderText(h)).toContain(agentsMdPath);
    }
  });
});

describe('extractBashTargetDirs', () => {
  const parser = new BashParserService();

  function targets(command: string, cwd = workDir): string[] {
    const parsed = parser.parse(command);
    if (!parsed.ok) throw new Error(`parse aborted for: ${command}`);
    return extractBashTargetDirs(parsed.root, cwd, homeDir);
  }

  it('resolves operands of listing commands against the cwd', () => {
    expect(targets('ls packages')).toEqual([normalize(join(workDir, 'packages'))]);
    expect(targets('tree /opt /srv')).toEqual(['/opt', '/srv']);
  });

  it('tracks cd chains, the bare-cd home fallback, and operand-less listings', () => {
    expect(targets('cd packages && cd kap-server && ls')).toEqual([
      normalize(join(workDir, 'packages', 'kap-server')),
    ]);
    expect(targets('cd packages && ls ../docs')).toEqual([normalize(join(workDir, 'docs'))]);
    expect(targets('cd && ls notes')).toEqual([normalize(join(homeDir, 'notes'))]);
    expect(targets('ls')).toEqual([workDir]);
    expect(targets('find')).toEqual([workDir]);
  });

  it('poisons relative resolution after an unresolvable cd instead of guessing a base', () => {
    expect(targets('cd $DIR && ls packages')).toEqual([]);
    expect(targets('cd ~/packages && ls src')).toEqual([]);
    expect(targets('cd - && ls packages')).toEqual([]);
    expect(targets('cd $X && cd /opt && ls x')).toEqual(['/opt/x']);
  });

  it('skips listing commands invoked through a path prefix', () => {
    expect(targets('/bin/ls packages')).toEqual([]);
    expect(targets('./ls packages')).toEqual([]);
    expect(targets('../tools/find packages')).toEqual([]);
  });

  it('ignores pipelines of non-listing commands and compound constructs', () => {
    expect(targets('cat packages | grep foo')).toEqual([]);
    expect(targets('if [ -f x ]; then ls packages; fi')).toEqual([]);
    expect(targets('(cd packages && ls)')).toEqual([]);
  });

  it('drops the arguments of known argument-taking options', () => {
    expect(targets('ls -w 80 packages')).toEqual([normalize(join(workDir, 'packages'))]);
    expect(targets('ls --sort size packages')).toEqual([normalize(join(workDir, 'packages'))]);
    expect(targets('ls --sort=size packages')).toEqual([normalize(join(workDir, 'packages'))]);
    expect(targets('ls -L packages')).toEqual([normalize(join(workDir, 'packages'))]);
    expect(targets('ls -P packages')).toEqual([normalize(join(workDir, 'packages'))]);
    expect(targets('ls -o packages')).toEqual([normalize(join(workDir, 'packages'))]);
    expect(targets('ls -s packages')).toEqual([normalize(join(workDir, 'packages'))]);
    expect(targets('tree -L 2 packages')).toEqual([normalize(join(workDir, 'packages'))]);
    expect(targets('find -L packages -name x')).toEqual([normalize(join(workDir, 'packages'))]);
    expect(targets('find -H -P /srv -type f')).toEqual(['/srv']);
    expect(targets('find -- packages -name x')).toEqual([normalize(join(workDir, 'packages'))]);
    expect(targets('ls -- packages')).toEqual([normalize(join(workDir, 'packages'))]);
  });

  it('skips words whose escapes would introduce glob characters', () => {
    expect(targets('ls foo\\*bar')).toEqual([]);
  });

  it('does not rebase operands on a cd inside a pipeline', () => {
    expect(targets('cd /tmp | ls packages')).toEqual([normalize(join(workDir, 'packages'))]);
  });

  it('skips quoted glob operands as well', () => {
    expect(targets("ls '*.ts'")).toEqual([]);
    expect(targets('ls "*.ts"')).toEqual([]);
  });

  it('handles assignment prefixes and redirects, and skips wrappers', () => {
    expect(targets('FOO=bar ls packages')).toEqual([normalize(join(workDir, 'packages'))]);
    expect(targets('ls packages > out.txt')).toEqual([normalize(join(workDir, 'packages'))]);
    expect(targets('sudo ls packages')).toEqual([]);
    expect(targets('! ls packages')).toEqual([]);
  });
});

describe('AgentsMdDiscoveryService bounded scan stability', () => {
  it('returns within bounded retries without caching or poisoning singleflight when revisions keep advancing during scan', async () => {
    const subDir = join(workDir, 'packages', 'volatile');
    const agentsPath = normalize(join(subDir, 'AGENTS.md'));
    let invalidateOnRead = true;
    let readdirCalls = 0;
    const discovery = new AgentsMdDiscoveryService(5_000);
    const baseFs = new HostFileSystem();
    const hostFs: IHostFileSystem = Object.assign(Object.create(Object.getPrototypeOf(baseFs)), baseFs, {
      readdir: vi.fn(async (dir: string) => {
        if (normalize(dir) === normalize(subDir)) {
          readdirCalls += 1;
          if (invalidateOnRead && readdirCalls <= 6) {
            discovery.invalidate(runtime, subDir);
          }
          return [{ name: 'AGENTS.md', isFile: true, isDirectory: false, isSymbolicLink: false }];
        }
        return [];
      }),
      stat: vi.fn(async (path: string): Promise<HostFileStat> => {
        if (normalize(path) === agentsPath) {
          return { isFile: true, isDirectory: false, size: 32 };
        }
        throw new Error(`missing: ${path}`);
      }),
      realpath: async (path: string) => path,
    });
    const runtime = testRuntime(hostFs, {
      _serviceBrand: undefined,
      homeDir,
      pathClass: 'posix',
    } as IHostEnvironment);
    const lease: RuntimeLease = {
      runtime,
      track: (resource) => resource,
      dispose: () => {},
    };

    const [first, second] = await Promise.all([
      discovery.discover(lease, subDir, subDir),
      discovery.discover(lease, subDir, subDir),
    ]);

    expect(first).toEqual([agentsPath]);
    expect(second).toEqual([agentsPath]);
    expect(readdirCalls).toBe(4);
    expect(discovery.directoryCacheState(runtime, subDir).fresh).toBe(false);

    invalidateOnRead = false;
    const settled = await discovery.discover(lease, subDir, subDir);
    expect(settled).toEqual([agentsPath]);
    expect(readdirCalls).toBe(5);
    expect(discovery.directoryCacheState(runtime, subDir).fresh).toBe(true);
  });
});

describe('agentsMdReminder hook cancellation and timeout resilience', () => {
  it('skips afterTool and still calls next when ctx.signal is already aborted', async () => {
    const discover = vi.fn(async () => []);
    const h = createHarness({
      discovery: {
        _serviceBrand: undefined,
        discover,
        invalidate: () => {},
      },
    });
    const controller = new AbortController();
    controller.abort();
    const nextReached = vi.fn();
    h.events.didExecuteSlot.register('after-reminder', async (_ctx, next) => {
      nextReached();
      await next();
    });

    await h.events.didExecuteSlot.run(
      didCtx('Read', { path: join(workDir, 'a.ts') }, { signal: controller.signal }),
    );

    expect(discover).not.toHaveBeenCalled();
    expect(nextReached).toHaveBeenCalledTimes(1);
  });

  it('unblocks onDidExecuteTool immediately when ctx.signal aborts while afterTool is pending', async () => {
    let releaseDiscover!: (paths: readonly string[]) => void;
    const discoverStarted = new Promise<void>((resolve) => {
      releaseDiscover = () => resolve();
    });
    let resolvePendingDiscover!: (paths: readonly string[]) => void;
    const subAgentsMd = await writeAgentsMd(workDir);
    const discovery: IAgentsMdDiscoveryService = {
      _serviceBrand: undefined,
      discover: vi.fn(
        () =>
          new Promise<readonly string[]>((resolve) => {
            releaseDiscover([]);
            resolvePendingDiscover = resolve;
          }),
      ),
      invalidate: () => {},
    };
    const h = createHarness({ discovery });
    const controller = new AbortController();
    const nextReached = vi.fn();
    h.events.didExecuteSlot.register('after-reminder', async (_ctx, next) => {
      nextReached();
      await next();
    });

    const runPromise = h.events.didExecuteSlot.run(
      didCtx('Read', { path: join(workDir, 'packages', 'kap-server', 'index.ts') }, { signal: controller.signal }),
    );
    await discoverStarted;
    controller.abort();
    await runPromise;

    expect(nextReached).toHaveBeenCalledTimes(1);
    resolvePendingDiscover([subAgentsMd]);
    await new Promise<void>((resolve) => setImmediate(resolve));
    await h.reminder.flushStepHead();
    expect(h.reminders).toHaveLength(0);
  });

  it('unblocks onDidExecuteTool via bounded timeout when afterTool hangs without abort', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let markStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      const discovery: IAgentsMdDiscoveryService = {
        _serviceBrand: undefined,
        discover: vi.fn(() => {
          markStarted();
          return new Promise<readonly string[]>(() => {});
        }),
        invalidate: () => {},
      };
      const h = createHarness({ discovery });
      const nextReached = vi.fn();
      h.events.didExecuteSlot.register('after-reminder', async (_ctx, next) => {
        nextReached();
        await next();
      });

      const runPromise = h.events.didExecuteSlot.run(
        didCtx('Read', { path: join(workDir, 'packages', 'kap-server', 'index.ts') }),
      );
      await started;
      await vi.advanceTimersByTimeAsync(10_050);
      await runPromise;

      expect(nextReached).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('settles 8 concurrent ReadMediaFile executions in the same directory through real executor and discovery with single-flight dedup and zero leaked leases', async () => {
    const mediaDir = join(workDir, 'media');
    await mkdir(mediaDir, { recursive: true });
    await writeAgentsMd(mediaDir, 'Use lossless captions for media assets.');
    const mediaPaths: string[] = [];
    for (let i = 0; i < 8; i++) {
      const p = join(mediaDir, `shot-${i}.png`);
      await writeFile(p, `fake-png-${i}`);
      mediaPaths.push(p);
    }

    const baseFs = new HostFileSystem();
    const originalReaddir = baseFs.readdir.bind(baseFs);
    let mediaDirReaddirs = 0;
    const normalizedMediaDir = normalize(mediaDir);
    vi.spyOn(baseFs, 'readdir').mockImplementation(async (path) => {
      if (normalize(path) === normalizedMediaDir) {
        mediaDirReaddirs += 1;
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      return originalReaddir(path);
    });

    const h = createHarness({ withRealExecutor: true, hostFs: baseFs });
    const registry = h.ix.get(IAgentToolRegistryService);
    const executor = h.ix.get(IAgentToolExecutorService);
    const readMediaTool: ExecutableTool<{ readonly path: string }> = {
      name: 'ReadMediaFile',
      foregroundPolicy: 'bounded_io',
      description: 'Read media file',
      parameters: { type: 'object', additionalProperties: true },
      resolveExecution: (args): ToolExecution => ({
        accesses: ToolAccesses.readFile(args.path),
        approvalRule: 'ReadMediaFile',
        execute: async (): Promise<ExecutableToolResult> => ({
          isError: false,
          output: `loaded ${basename(args.path)}`,
        }),
      }),
    };
    registry.register(readMediaTool);
    executor.onBeforeExecuteTool((event) => { event.allow(); });

    const calls: ToolCall[] = mediaPaths.map((path, index) => ({
      type: 'function',
      id: `tc-media-${index}`,
      name: 'ReadMediaFile',
      arguments: JSON.stringify({ path }),
    }));
    const results = [];
    for await (const result of executor.execute(calls, {
      signal: new AbortController().signal,
      turnId: 1,
    })) {
      results.push(result);
    }

    expect(results).toHaveLength(8);
    expect(results.every((r) => !r.result.isError)).toBe(true);
    expect(mediaDirReaddirs).toBe(1);
    expect(h.getActiveLeaseCount()).toBe(0);

    await h.reminder.flushStepHead();
    expect(h.reminders).toHaveLength(1);
    expect(h.reminders[0]!.content).toContain('Use lossless captions for media assets.');
  });

  it('releases all runtime leases immediately and suppresses late loads when 8 concurrent ReadMediaFile hooks abort', async () => {
    const mediaDir = join(workDir, 'media-abort');
    await mkdir(mediaDir, { recursive: true });
    const agentsPath = await writeAgentsMd(mediaDir, 'Should never load after abort.');

    let startedCount = 0;
    let resolveAllStarted!: () => void;
    const allStarted = new Promise<void>((resolve) => {
      resolveAllStarted = resolve;
    });
    const pendingResolvers: Array<(paths: readonly string[]) => void> = [];
    const discovery: IAgentsMdDiscoveryService = {
      _serviceBrand: undefined,
      discover: vi.fn(
        () =>
          new Promise<readonly string[]>((resolve) => {
            pendingResolvers.push(resolve);
            startedCount += 1;
            if (startedCount === 8) resolveAllStarted();
          }),
      ),
      invalidate: () => {},
    };

    const baseFs = new HostFileSystem();
    const readTextSpy = vi.spyOn(baseFs, 'readText');

    const h = createHarness({ discovery, hostFs: baseFs });
    const controller = new AbortController();
    const runs = Array.from({ length: 8 }, (_, index) =>
      h.events.didExecuteSlot.run(
        didCtx('ReadMediaFile', { path: join(mediaDir, `shot-${index}.png`) }, { signal: controller.signal }),
      ),
    );

    await allStarted;
    expect(h.getActiveLeaseCount()).toBe(8);
    controller.abort();
    await Promise.all(runs);

    expect(h.getActiveLeaseCount()).toBe(0);

    for (const resolve of pendingResolvers) resolve([agentsPath]);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(readTextSpy).not.toHaveBeenCalled();
    await h.reminder.flushStepHead();
    expect(h.reminders).toHaveLength(0);
  });

  it('releases all runtime leases immediately and suppresses late loads when 8 concurrent ReadMediaFile hooks time out', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const mediaDir = join(workDir, 'media-timeout');
      await mkdir(mediaDir, { recursive: true });
      const agentsPath = await writeAgentsMd(mediaDir, 'Should never load after timeout.');

      let startedCount = 0;
      let resolveAllStarted!: () => void;
      const allStarted = new Promise<void>((resolve) => {
        resolveAllStarted = resolve;
      });
      const pendingResolvers: Array<(paths: readonly string[]) => void> = [];
      const discovery: IAgentsMdDiscoveryService = {
        _serviceBrand: undefined,
        discover: vi.fn(
          () =>
            new Promise<readonly string[]>((resolve) => {
              pendingResolvers.push(resolve);
              startedCount += 1;
              if (startedCount === 8) resolveAllStarted();
            }),
        ),
        invalidate: () => {},
      };

      const baseFs = new HostFileSystem();
      const readTextSpy = vi.spyOn(baseFs, 'readText');

      const h = createHarness({ discovery, hostFs: baseFs });
      const runs = Array.from({ length: 8 }, (_, index) =>
        h.events.didExecuteSlot.run(
          didCtx('ReadMediaFile', { path: join(mediaDir, `shot-${index}.png`) }),
        ),
      );

      await allStarted;
      expect(h.getActiveLeaseCount()).toBe(8);
      await vi.advanceTimersByTimeAsync(10_050);
      await Promise.all(runs);

      expect(h.getActiveLeaseCount()).toBe(0);

      for (const resolve of pendingResolvers) resolve([agentsPath]);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(readTextSpy).not.toHaveBeenCalled();
      await h.reminder.flushStepHead();
      expect(h.reminders).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

function makeLargeInstruction(label: string, targetBytes: number, footer = ''): string {
  const lines = [`# ${label}`];
  let i = 0;
  while (Buffer.byteLength(lines.join('\n'), 'utf8') < targetBytes) {
    lines.push(`${label} rule line ${String(i++).padStart(4, '0')}: preserve invariants and verify outputs carefully.`);
  }
  if (footer.length > 0) lines.push(footer);
  return lines.join('\n');
}

function disclosureOf(reminder: CapturedReminder | undefined): InstructionDisclosure | undefined {
  if (reminder?.origin.kind !== 'injection' || reminder.origin.variant !== 'agents_md') return undefined;
  return reminder.origin.disclosure as InstructionDisclosure | undefined;
}

describe('agentsMdReminder bounded explore, same-batch dedup, order inversion, and write-before-full', () => {
  it('deduplicates identical sibling files discovered in the same batch as one full and one alias', async () => {
    const wt1 = join(workDir, 'wt-1');
    const wt2 = join(workDir, 'wt-2');
    const shared = 'Shared batch rule for two sibling directories.';
    const wt1Path = await writeAgentsMd(wt1, shared);
    const wt2Path = await writeAgentsMd(wt2, shared);
    const h = createHarness();

    await h.events.didExecuteSlot.run(didCtx('Read', { path: join(wt1, 'a.ts') }, { id: 'c1' }));
    await h.events.didExecuteSlot.run(didCtx('Read', { path: join(wt2, 'b.ts') }, { id: 'c2' }));
    await step(h);

    expect(h.reminders).toHaveLength(1);
    const d = disclosureOf(h.reminders[0]);
    expect(d?.files.map((file) => file.path)).toEqual([wt1Path]);
    expect(d?.aliases).toEqual([
      expect.objectContaining({ path: wt2Path, canonicalSourcePath: wt1Path }),
    ]);
    expect(h.reminders[0]!.content).toContain(
      `(Identical to ${wt1Path} already in context above; overrides parent directory instructions within this scope.)`,
    );
  });

  it('never emits an alias referencing an identical sibling deferred by the explore budget', async () => {
    const big1 = join(workDir, 'big-1');
    const big2 = join(workDir, 'big-2');
    const huge = makeLargeInstruction('HUGE_SHARED', 10_000);
    const big1Path = await writeAgentsMd(big1, huge);
    const big2Path = await writeAgentsMd(big2, huge);
    const h = createHarness();

    await h.events.didExecuteSlot.run(didCtx('Read', { path: join(big1, 'a.ts') }, { id: 'b1' }));
    await h.events.didExecuteSlot.run(didCtx('Read', { path: join(big2, 'b.ts') }, { id: 'b2' }));
    await step(h);

    expect(h.reminders).toHaveLength(1);
    const d = disclosureOf(h.reminders[0]);
    expect(d?.files).toEqual([]);
    expect(d?.aliases).toBeUndefined();
    expect(d?.hints?.map((hint) => hint.path)).toEqual([big1Path, big2Path]);
    expect(Buffer.byteLength(wrapSystemReminder(h.reminders[0]!.content), 'utf8')).toBeLessThanOrEqual(
      EXPLORE_HINTS_MAX_BYTES,
    );
  });

  it('deduplicates same-batch .kiki/AGENTS.md and plain AGENTS.md with identical content as full plus alias', async () => {
    const pkg = join(workDir, 'pkg-same');
    const shared = 'Identical dot-kiki and plain rule.';
    const dotKikiPath = await writeAgentsMd(join(pkg, '.kiki'), shared);
    const plainPath = await writeAgentsMd(pkg, shared);
    const h = createHarness();

    await fire(h, didCtx('Read', { path: join(pkg, 'index.ts') }));

    expect(h.reminders).toHaveLength(1);
    const d = disclosureOf(h.reminders[0]);
    expect(d?.files.map((file) => file.path)).toEqual([dotKikiPath]);
    expect(d?.aliases).toEqual([
      expect.objectContaining({ path: plainPath, canonicalSourcePath: dotKikiPath }),
    ]);
  });

  it('preserves ancestor chain in pending so child-then-parent order inversion emits child alias and vetoes writes until disclosed', async () => {
    const parentDir = join(workDir, 'pkg');
    const childDir = join(parentDir, 'sub');
    const otherDir = join(workDir, 'other');
    const parentRule = 'Parent rule A';
    const childRule = 'Child rule B';
    const childPath = await writeAgentsMd(childDir, childRule);
    await writeAgentsMd(otherDir, childRule);

    const h = createHarness({ withRealExecutor: true });
    const writeExecute = vi.fn(async () => ({ output: 'written' }));
    h.ix.get(IAgentToolRegistryService).register({
      name: 'Read',
      foregroundPolicy: 'instant',
      description: 'Read file',
      parameters: { type: 'object' },
      resolveExecution: (args: unknown) => ({
        accesses: ToolAccesses.readFile((args as { path: string }).path),
        approvalRule: 'Read',
        execute: async () => ({ output: 'read ok' }),
      }),
    });
    h.ix.get(IAgentToolRegistryService).register({
      name: 'Write',
      foregroundPolicy: 'instant',
      description: 'Write file',
      parameters: { type: 'object' },
      resolveExecution: (args: unknown) => ({
        accesses: ToolAccesses.writeFile((args as { path: string }).path),
        approvalRule: 'Write',
        execute: writeExecute,
      }),
    });
    h.ix.get(IAgentToolExecutorService).onBeforeExecuteTool((event) => {
      event.allow();
    });

    const run = async (id: string, name: 'Read' | 'Write', path: string) => {
      const out: ExecutableToolResult[] = [];
      for await (const item of h.ix.get(IAgentToolExecutorService).execute(
        [{ id, type: 'function', name, arguments: JSON.stringify({ path }) }],
        { turnId: 1, signal: new AbortController().signal },
      )) {
        out.push(item.result);
      }
      return out[0]!;
    };

    await run('r-child', 'Read', join(childDir, 'a.ts'));
    await step(h);
    expect(disclosureOf(h.reminders[0])?.files.map((f) => f.path)).toEqual([childPath]);

    const parentPath = await writeAgentsMd(parentDir, parentRule);
    h.ix.get(IAgentsMdDiscoveryService).invalidate(h.ix.get(IAgentRuntimeService).inspect(), parentDir);
    await run('r-parent', 'Read', join(parentDir, 'p.ts'));
    await step(h);
    expect(disclosureOf(h.reminders[1])?.files.map((f) => f.path)).toEqual([parentPath]);

    await run('r-other', 'Read', join(otherDir, 'o.ts'));
    await step(h);
    expect(h.reminders).toHaveLength(2);

    const blockedWrite = await run('w-child-1', 'Write', join(childDir, 'target.ts'));
    expect(blockedWrite.isError).toBe(true);
    expect(outputText(blockedWrite)).toContain('No files were changed');
    expect(writeExecute).not.toHaveBeenCalled();

    await step(h);
    expect(h.reminders).toHaveLength(3);
    const inversionDisclosure = disclosureOf(h.reminders[2]);
    expect(inversionDisclosure?.files).toEqual([]);
    expect(inversionDisclosure?.aliases).toEqual([
      expect.objectContaining({ path: childPath, canonicalSourcePath: childPath }),
    ]);

    const retriedWrite = await run('w-child-2', 'Write', join(childDir, 'target.ts'));
    expect(retriedWrite.isError).not.toBe(true);
    expect(writeExecute).toHaveBeenCalledTimes(1);
  });

  it('bounds 4-directory large-pack exploration to <=8 KiB/step, keeps post-compaction reads bounded, and discloses final-line prohibition before first write', async () => {
    const dirs = ['svc-a', 'svc-b', 'svc-c', 'svc-d'].map((name) => join(workDir, name));
    const prohibition = 'FINAL_LINE_FORBID_MIGRATION: DO NOT RUN DATABASE MIGRATIONS';
    const instructionPaths: string[] = [];
    for (const [index, dir] of dirs.entries()) {
      const content = makeLargeInstruction(
        `LARGE_DIR_${index}`,
        10_000,
        index === 2 ? prohibition : `END_MARKER_${index}`,
      );
      instructionPaths.push(await writeAgentsMd(dir, content));
    }

    const h = createHarness({ withRealExecutor: true });
    const writeExecute = vi.fn(async () => ({ output: 'written' }));
    h.ix.get(IAgentToolRegistryService).register({
      name: 'Read',
      foregroundPolicy: 'instant',
      description: 'Read',
      parameters: { type: 'object' },
      resolveExecution: (args: unknown) => ({
        accesses: ToolAccesses.readFile((args as { path: string }).path),
        approvalRule: 'Read',
        execute: async () => ({ output: 'file text' }),
      }),
    });
    h.ix.get(IAgentToolRegistryService).register({
      name: 'Write',
      foregroundPolicy: 'instant',
      description: 'Write',
      parameters: { type: 'object' },
      resolveExecution: (args: unknown) => ({
        accesses: ToolAccesses.writeFile((args as { path: string }).path),
        approvalRule: 'Write',
        execute: writeExecute,
      }),
    });
    h.ix.get(IAgentToolExecutorService).onBeforeExecuteTool((event) => {
      event.allow();
    });
    const run = async (id: string, name: 'Read' | 'Write', path: string) => {
      const out: ExecutableToolResult[] = [];
      for await (const item of h.ix.get(IAgentToolExecutorService).execute(
        [{ id, type: 'function', name, arguments: JSON.stringify({ path }) }],
        { turnId: 1, signal: new AbortController().signal },
      )) {
        out.push(item.result);
      }
      return out[0]!;
    };

    let exploreTotalWrappedBytes = 0;
    for (const [index, dir] of dirs.entries()) {
      await run(`scan-${index}`, 'Read', join(dir, 'index.ts'));
      await step(h);
      const reminder = h.reminders[index]!;
      const wrappedBytes = Buffer.byteLength(wrapSystemReminder(reminder.content), 'utf8');
      exploreTotalWrappedBytes += wrappedBytes;
      expect(wrappedBytes).toBeLessThanOrEqual(EXPLORE_TOTAL_MAX_BYTES);
      expect(wrappedBytes).toBeLessThanOrEqual(EXPLORE_HINTS_MAX_BYTES);
      const d = disclosureOf(reminder);
      expect(d?.files).toEqual([]);
      expect(d?.hints).toHaveLength(1);
      expect(reminder.content).toContain('尚未披露；在据此做架构判断或改动前用 Read 读全');
      expect(reminder.content).not.toContain(prohibition);
    }
    expect(exploreTotalWrappedBytes).toBeLessThanOrEqual(4 * EXPLORE_HINTS_MAX_BYTES);

    await run('repeat-scan', 'Read', join(dirs[2]!, 'other.ts'));
    await step(h);
    expect(h.reminders).toHaveLength(4);

    h.ix.get(IEventBus).publish(new ContextApplyCompaction({ summary: 'compacted', compactedCount: h.history.length }));
    await step(h);
    expect(h.reminders).toHaveLength(4);

    await run('post-compact-read', 'Read', join(dirs[2]!, 'again.ts'));
    await step(h);
    expect(h.reminders).toHaveLength(5);
    expect(disclosureOf(h.reminders[4])?.files).toEqual([]);
    expect(Buffer.byteLength(wrapSystemReminder(h.reminders[4]!.content), 'utf8')).toBeLessThanOrEqual(
      EXPLORE_HINTS_MAX_BYTES,
    );
    expect(h.reminders[4]!.content).not.toContain(prohibition);

    const firstWrite = await run('first-write', 'Write', join(dirs[2]!, 'migrate.ts'));
    expect(firstWrite.isError).toBe(true);
    expect(outputText(firstWrite)).toContain('No files were changed');
    expect(writeExecute).not.toHaveBeenCalled();

    await step(h);
    expect(h.reminders).toHaveLength(6);
    expect(disclosureOf(h.reminders[5])?.files.map((f) => f.path)).toEqual([instructionPaths[2]]);
    expect(h.reminders[5]!.content).toContain(prohibition);

    const retryWrite = await run('retry-write', 'Write', join(dirs[2]!, 'migrate.ts'));
    expect(retryWrite.isError).not.toBe(true);
    expect(writeExecute).toHaveBeenCalledTimes(1);
  });

  it('does not drip-feed hinted files on repeat exploration, but allows re-hinting on version change or deeper new scope', async () => {
    const dirA = join(workDir, 'pack-a');
    const dirB = join(workDir, 'pack-b');
    const dirBSub = join(dirB, 'nested');
    await writeAgentsMd(dirA, makeLargeInstruction('PACK_A', 5_500));
    const bPath = await writeAgentsMd(dirB, makeLargeInstruction('PACK_B_V1', 5_500));
    const h = createHarness();

    await h.events.didExecuteSlot.run(didCtx('Read', { path: join(dirA, 'a.ts') }, { id: 'e1' }));
    await h.events.didExecuteSlot.run(didCtx('Read', { path: join(dirB, 'b.ts') }, { id: 'e2' }));
    await step(h);

    expect(h.reminders).toHaveLength(1);
    expect(Buffer.byteLength(wrapSystemReminder(h.reminders[0]!.content), 'utf8')).toBeLessThanOrEqual(
      EXPLORE_TOTAL_MAX_BYTES,
    );
    expect(disclosureOf(h.reminders[0])?.files).toHaveLength(1);
    expect(disclosureOf(h.reminders[0])?.hints?.map((hint) => hint.path)).toEqual([bPath]);

    await fire(h, didCtx('Read', { path: join(dirB, 'b2.ts') }, { id: 'e3' }));
    expect(h.reminders).toHaveLength(1);

    const bSubPath = await writeAgentsMd(dirBSub, 'Small nested child rule.');
    h.ix.get(IAgentsMdDiscoveryService).invalidate(h.ix.get(IAgentRuntimeService).inspect(), dirBSub);
    await fire(h, didCtx('Read', { path: join(dirBSub, 'c.ts') }, { id: 'e4' }));
    expect(h.reminders).toHaveLength(2);
    expect(disclosureOf(h.reminders[1])?.files).toEqual([]);
    expect(disclosureOf(h.reminders[1])?.hints?.map((hint) => hint.path)).toEqual([bSubPath]);

    await writeAgentsMd(dirB, makeLargeInstruction('PACK_B_V2', 9_500));
    h.ix.get(IAgentsMdDiscoveryService).invalidate(h.ix.get(IAgentRuntimeService).inspect(), dirB);
    await fire(h, didCtx('Read', { path: join(dirB, 'b3.ts') }, { id: 'e5' }));
    expect(h.reminders).toHaveLength(3);
    expect(disclosureOf(h.reminders[2])?.hints?.map((hint) => hint.path)).toEqual([bPath]);
  });

  it('preserves chain prefix completeness on explore and collapses >2 KiB hint overflow to bounded root summaries', async () => {
    const parent = join(workDir, 'prefix-parent');
    const child = join(parent, 'prefix-child');
    const parentPath = await writeAgentsMd(parent, makeLargeInstruction('PARENT_SMALL', 2_500));
    const childPath = await writeAgentsMd(child, makeLargeInstruction('CHILD_BIG', 9_500));
    const h = createHarness();

    await fire(h, didCtx('Read', { path: join(child, 'index.ts') }));
    expect(h.reminders).toHaveLength(1);
    expect(Buffer.byteLength(wrapSystemReminder(h.reminders[0]!.content), 'utf8')).toBeLessThanOrEqual(
      EXPLORE_TOTAL_MAX_BYTES,
    );
    expect(disclosureOf(h.reminders[0])?.files.map((f) => f.path)).toEqual([parentPath]);
    expect(disclosureOf(h.reminders[0])?.hints?.map((hint) => hint.path)).toEqual([childPath]);

    const hOverflow = createHarness();
    const bigRoot = join(workDir, 'many-dirs');
    for (let i = 0; i < 24; i += 1) {
      const dir = join(bigRoot, `module-${String(i).padStart(2, '0')}`);
      await writeAgentsMd(dir, makeLargeInstruction(`MOD_${i}`, 9_500));
      await hOverflow.events.didExecuteSlot.run(
        didCtx('Read', { path: join(dir, 'file.ts') }, { id: `m-${i}` }),
      );
    }
    await step(hOverflow);
    expect(hOverflow.reminders).toHaveLength(1);
    expect(Buffer.byteLength(wrapSystemReminder(hOverflow.reminders[0]!.content), 'utf8')).toBeLessThanOrEqual(
      EXPLORE_HINTS_MAX_BYTES,
    );
    expect(disclosureOf(hOverflow.reminders[0])?.files).toEqual([]);
    expect(hOverflow.reminders[0]!.content).toContain('omitted:');
  });

  it('upgrades only true write targets to required in mixed calls and keeps read-only Bash bounded while strongly disclosing unverified Bash', async () => {
    const searchDir = join(workDir, 'large-search');
    const writeDir = join(workDir, 'large-write');
    const searchPath = await writeAgentsMd(searchDir, makeLargeInstruction('SEARCH_LARGE', 9_500));
    const writePath = await writeAgentsMd(writeDir, makeLargeInstruction('WRITE_LARGE', 9_500, 'WRITE_TAIL_RULE'));
    const h = createHarness();

    const mixedAccesses = [
      ...ToolAccesses.searchTree(searchDir),
      ...ToolAccesses.writeFile(join(writeDir, 'out.ts')),
    ];
    await fire(h, didCtx('MixedTool', { path: join(writeDir, 'out.ts') }, { accesses: mixedAccesses }));
    expect(h.reminders).toHaveLength(1);
    const mixedDisclosure = disclosureOf(h.reminders[0]);
    expect(mixedDisclosure?.files.map((f) => f.path)).toEqual([writePath]);
    expect(mixedDisclosure?.hints?.map((hint) => hint.path)).toEqual([searchPath]);
    expect(h.reminders[0]!.content).toContain('WRITE_TAIL_RULE');

    const bashReadDir = join(workDir, 'bash-ro');
    const bashWriteDir = join(workDir, 'bash-rw');
    const bashReadPath = await writeAgentsMd(bashReadDir, makeLargeInstruction('BASH_RO', 9_500));
    const bashWritePath = await writeAgentsMd(bashWriteDir, makeLargeInstruction('BASH_RW', 9_500, 'BASH_RW_END'));
    const hBash = createHarness();

    await fire(
      hBash,
      didCtx('Bash', { command: 'ls bash-ro' }, { accesses: ToolAccesses.readAll() }),
    );
    expect(hBash.reminders).toHaveLength(1);
    expect(disclosureOf(hBash.reminders[0])?.files).toEqual([]);
    expect(disclosureOf(hBash.reminders[0])?.hints?.map((hint) => hint.path)).toEqual([bashReadPath]);

    await fire(
      hBash,
      didCtx('Bash', { command: 'echo x > out.txt', cwd: 'bash-rw' }, { accesses: ToolAccesses.all() }),
    );
    expect(hBash.reminders).toHaveLength(2);
    expect(disclosureOf(hBash.reminders[1])?.files.map((f) => f.path)).toEqual([bashWritePath]);
    expect(hBash.reminders[1]!.content).toContain('BASH_RW_END');
  });

  it('does not consume pending during step-less pre-reconciliation and retains same-step required targets across compaction rearm', async () => {
    const dir = join(workDir, 'bridge-pkg');
    const agentsPath = await writeAgentsMd(dir, 'Bridge step-head rule.');
    const h = createHarness();
    const injector = h.ix.get(IAgentContextInjectorService);

    await h.events.didExecuteSlot.run(didCtx('Write', { path: join(dir, 'a.ts'), content: 'x' }));
    await injector.reconcileAllAtSafeBoundary();
    expect(h.reminders).toHaveLength(0);

    h.ix.get(IEventBus).publish(new ContextApplyCompaction({ summary: 'pre-step compact', compactedCount: 0 }));
    await step(h);
    expect(h.reminders).toHaveLength(1);
    expect(disclosureOf(h.reminders[0])?.files.map((f) => f.path)).toEqual([agentsPath]);

    const hRearm = createHarness();
    const dir2 = join(workDir, 'rearm-pkg');
    const agents2Path = await writeAgentsMd(dir2, 'Survives mid-step compaction.');
    let midStepCompacted = false;
    hRearm.loop.hooks.onWillBeginStep.register('mid-step-compact', async (_ctx, next) => {
      if (!midStepCompacted) {
        midStepCompacted = true;
        hRearm.history.splice(0);
        const summaryMsg: ContextMessage = {
          role: 'user',
          content: [{ type: 'text', text: 'compacted summary' }],
          toolCalls: [],
          origin: { kind: 'compaction_summary' },
        };
        hRearm.history.push(summaryMsg);
        hRearm.ix.get(IEventBus).publish(
          new ContextSpliced({ start: 0, deleteCount: 1, messages: [summaryMsg] }),
        );
      }
      await next();
    });

    await hRearm.events.didExecuteSlot.run(didCtx('Write', { path: join(dir2, 'a.ts'), content: 'x' }));
    await step(hRearm);

    expect(hRearm.reminders).toHaveLength(2);
    expect(disclosureOf(hRearm.reminders[1])?.files.map((f) => f.path)).toEqual([agents2Path]);

    hRearm.history.splice(0);
    const laterSummary: ContextMessage = {
      role: 'user',
      content: [{ type: 'text', text: 'later summary' }],
      toolCalls: [],
      origin: { kind: 'compaction_summary' },
    };
    hRearm.history.push(laterSummary);
    hRearm.ix.get(IEventBus).publish(new ContextSpliced({ start: 0, deleteCount: 1, messages: [laterSummary] }));
    await step(hRearm);
    expect(hRearm.reminders).toHaveLength(2);
  });

  it('isolates different hosts with identical paths and vetoes writes when an existing AGENTS.md is unreadable', async () => {
    const dir = join(workDir, 'shared-host-dir');
    const rule = 'Same text on local and remote.';
    const localPath = await writeAgentsMd(dir, rule);
    const hostFs = new HostFileSystem();
    const remoteRuntime: Runtime = {
      ...testRuntime(hostFs, { _serviceBrand: undefined, homeDir, pathClass: 'posix' } as IHostEnvironment),
      identity: { workspaceId: 'workspace-1', runtimeId: 'ssh:remote.test', generation: 'test' },
    };
    const h = createHarness({
      hostFs,
      acquireFor: (host) => (host === 'remote.test' ? remoteRuntime : testRuntime(hostFs, { _serviceBrand: undefined, homeDir, pathClass: 'posix' } as IHostEnvironment)),
    });

    await fire(h, didCtx('Read', { path: join(dir, 'a.ts') }));
    expect(h.reminders).toHaveLength(1);
    expect(disclosureOf(h.reminders[0])?.files[0]).toMatchObject({ path: localPath, runtimeId: 'local' });

    await fire(h, didCtx('Read', { path: join(dir, 'a.ts'), host: 'remote.test' }));
    expect(h.reminders).toHaveLength(2);
    expect(disclosureOf(h.reminders[1])?.files[0]).toMatchObject({ path: localPath, runtimeId: 'ssh:remote.test' });

    const unreadableDir = join(workDir, 'unreadable-dir');
    const unreadablePath = await writeAgentsMd(unreadableDir, 'Secret rule.');
    const baseFs = new HostFileSystem();
    const originalReadText = baseFs.readText.bind(baseFs);
    vi.spyOn(baseFs, 'readText').mockImplementation(async (targetPath, options) => {
      if (normalize(targetPath) === unreadablePath) throw new Error('EACCES: permission denied');
      return originalReadText(targetPath, options);
    });
    const hUnreadable = createHarness({ withRealExecutor: true, hostFs: baseFs });
    const writeExecute = vi.fn(async () => ({ output: 'written' }));
    hUnreadable.ix.get(IAgentToolRegistryService).register({
      name: 'Write',
      foregroundPolicy: 'instant',
      description: 'Write',
      parameters: { type: 'object' },
      resolveExecution: () => ({
        accesses: ToolAccesses.writeFile(join(unreadableDir, 'a.ts')),
        approvalRule: 'Write',
        execute: writeExecute,
      }),
    });
    hUnreadable.ix.get(IAgentToolExecutorService).onBeforeExecuteTool((event) => {
      event.allow();
    });
    const results: ExecutableToolResult[] = [];
    for await (const item of hUnreadable.ix.get(IAgentToolExecutorService).execute(
      [{ id: 'w-unreadable', type: 'function', name: 'Write', arguments: '{}' }],
      { turnId: 1, signal: new AbortController().signal },
    )) {
      results.push(item.result);
    }
    expect(results[0]!.isError).toBe(true);
    expect(outputText(results[0]!)).toContain('could not be read');
    expect(writeExecute).not.toHaveBeenCalled();
  });

  it('attempts native compaction at most once when required instructions exceed remaining headroom and keeps veto with recovery guidance when still oversized', async () => {
    const dir = join(workDir, 'tight-window');
    const largeRule = makeLargeInstruction('TIGHT_RULE', 12_000, 'TIGHT_RULE_END');
    await writeAgentsMd(dir, largeRule);

    let budget: ContextBudgetSnapshot = {
      used_tokens: 9_000,
      measured_tokens: 9_000,
      estimated_tokens: 9_000,
      auto_compact_tokens: 9_500,
      effective_input_tokens: 10_000,
      remaining_tokens: 500,
      window_epoch: 1,
      renewal: 'candidate',
    };
    const begin = vi.fn(() => true);
    const fullCompaction: Partial<IAgentFullCompactionService> = {
      getContextBudget: () => budget,
      isCompacting: () => false,
      compacting: {
        abortController: new AbortController(),
        promise: Promise.resolve({
          summary: 's',
          compactedCount: 1,
          tokensBefore: 9_000,
          tokensAfter: 8_800,
        }),
        trigger: 'auto',
        tokenCount: 9_000,
      },
      begin,
    };

    const h = createHarness({ fullCompaction });
    await fire(h, didCtx('Write', { path: join(dir, 'a.ts'), content: 'x' }));

    expect(begin).toHaveBeenCalledTimes(1);
    expect(h.reminders).toHaveLength(1);
    expect(disclosureOf(h.reminders[0])?.files).toEqual([]);
    expect(h.reminders[0]!.content).toContain('Write veto remains active');

    await fire(h, didCtx('Write', { path: join(dir, 'a.ts'), content: 'x' }));
    expect(begin).toHaveBeenCalledTimes(1);

    budget = { ...budget, remaining_tokens: 8_000, window_epoch: 2 };
    await fire(h, didCtx('Write', { path: join(dir, 'a.ts'), content: 'x' }));
    expect(begin).toHaveBeenCalledTimes(1);
    expect(h.reminders).toHaveLength(2);
    expect(disclosureOf(h.reminders[1])?.files).toHaveLength(1);
    expect(h.reminders[1]!.content).toContain('TIGHT_RULE_END');
  });

  it('does not auto-inject on partial Read of AGENTS.md, covers after complete untruncated page union, and deduplicates Windows-case hints', async () => {
    const dir = join(workDir, 'paged-pkg');
    const content = makeLargeInstruction('PAGED_RULE', 10_000, 'PAGED_TAIL_RULE');
    const totalLines = content.split('\n').length;
    const agentsPath = await writeAgentsMd(dir, content);
    const version = instructionVersion(content);
    const h = createHarness({ withRealExecutor: true });
    const writeExecute = vi.fn(async () => ({ output: 'written' }));
    h.ix.get(IAgentToolRegistryService).register({
      name: 'Write',
      foregroundPolicy: 'instant',
      description: 'Write',
      parameters: { type: 'object' },
      resolveExecution: () => ({
        accesses: ToolAccesses.writeFile(join(dir, 'out.ts')),
        approvalRule: 'Write',
        execute: writeExecute,
      }),
    });
    h.ix.get(IAgentToolExecutorService).onBeforeExecuteTool((event) => {
      event.allow();
    });

    await fire(
      h,
      didCtx(
        'Read',
        { path: agentsPath, line_offset: 1, n_lines: 10 },
        {
          result: {
            output: 'page 1',
            fileRead: {
              file: { path: agentsPath, runtimeId: 'local', scope: dir, version },
              startLine: 1,
              endLine: 10,
              totalLines,
              truncated: false,
            },
          },
        },
      ),
    );
    expect(h.reminders).toHaveLength(0);

    const vetoResults: ExecutableToolResult[] = [];
    for await (const item of h.ix.get(IAgentToolExecutorService).execute(
      [{ id: 'w-partial', type: 'function', name: 'Write', arguments: '{}' }],
      { turnId: 1, signal: new AbortController().signal },
    )) {
      vetoResults.push(item.result);
    }
    expect(vetoResults[0]!.isError).toBe(true);
    expect(writeExecute).not.toHaveBeenCalled();

    await fire(
      h,
      didCtx(
        'Read',
        { path: agentsPath, line_offset: 11, n_lines: totalLines },
        {
          result: {
            output: 'page 2',
            fileRead: {
              file: { path: agentsPath, runtimeId: 'local', scope: dir, version },
              startLine: 11,
              endLine: totalLines,
              totalLines,
              truncated: false,
            },
          },
        },
      ),
    );
    expect(h.reminders).toHaveLength(0);

    const allowedResults: ExecutableToolResult[] = [];
    for await (const item of h.ix.get(IAgentToolExecutorService).execute(
      [{ id: 'w-complete', type: 'function', name: 'Write', arguments: '{}' }],
      { turnId: 1, signal: new AbortController().signal },
    )) {
      allowedResults.push(item.result);
    }
    expect(allowedResults[0]!.isError).not.toBe(true);
    expect(writeExecute).toHaveBeenCalledTimes(1);

    const winRoot = 'C:/Repo';
    const winDir = 'C:/Repo/Pkg';
    const winAgents = 'C:/Repo/Pkg/AGENTS.md';
    const winLarge = makeLargeInstruction('WIN_LARGE', 10_000);
    const winFs = {
      stat: async (p: string): Promise<HostFileStat> => {
        const lower = normalize(p).toLowerCase();
        if (lower === winAgents.toLowerCase()) {
          return { isFile: true, isDirectory: false, size: Buffer.byteLength(winLarge, 'utf8'), mtimeMs: 1 };
        }
        if (lower === winRoot.toLowerCase() || lower === winDir.toLowerCase() || lower === `${winRoot.toLowerCase()}/.git`) {
          return { isFile: false, isDirectory: true, size: 0, mtimeMs: 1 };
        }
        throw new Error(`missing: ${p}`);
      },
      readdir: async (p: string) => {
        const lower = normalize(p).toLowerCase();
        if (lower === winDir.toLowerCase()) return [{ name: 'AGENTS.md', isFile: true, isDirectory: false }];
        if (lower === winRoot.toLowerCase()) return [{ name: 'Pkg', isFile: false, isDirectory: true }];
        return [];
      },
      readText: async (p: string) => {
        if (normalize(p).toLowerCase() === winAgents.toLowerCase()) return winLarge;
        throw new Error(`missing: ${p}`);
      },
      realpath: async (p: string) => normalize(p),
    } as unknown as IHostFileSystem;

    const hWin = createHarness({ cwd: winRoot, hostFs: winFs, pathClass: 'win32' });
    await fire(hWin, didCtx('Read', { path: 'C:/Repo/Pkg/a.ts' }, { id: 'win-1' }));
    expect(hWin.reminders).toHaveLength(1);
    expect(disclosureOf(hWin.reminders[0])?.files).toEqual([]);
    expect(disclosureOf(hWin.reminders[0])?.hints).toHaveLength(1);

    await fire(hWin, didCtx('Read', { path: 'c:/repo/pkg/b.ts' }, { id: 'win-2' }));
    expect(hWin.reminders).toHaveLength(1);
  });

  it('D1: re-verifies modified AGENTS.md on watcherless SSH runtime after TTL expiry and keeps unreadable stat distinct from absent', async () => {
    let nowMs = 1_000;
    const sshRoot = '/remote/repo';
    const sshDir = '/remote/repo/pkg';
    const sshAgents = '/remote/repo/pkg/AGENTS.md';
    let currentBody = 'Rule v1: keep schema backward compatible.';
    let currentMtimeMs = 1_000;
    let statAccessDenied = false;
    let readCount = 0;

    const sshFs = {
      stat: async (p: string): Promise<HostFileStat> => {
        const normalized = normalize(p);
        if (normalized === sshAgents) {
          if (statAccessDenied) {
            throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
          }
          return {
            isFile: true,
            isDirectory: false,
            size: Buffer.byteLength(currentBody, 'utf8'),
            mtimeMs: currentMtimeMs,
          };
        }
        if (normalized === sshRoot || normalized === sshDir || normalized === `${sshRoot}/.git`) {
          return { isFile: false, isDirectory: true, size: 0, mtimeMs: 1_000 };
        }
        throw Object.assign(new Error(`ENOENT: no such file: ${p}`), { code: 'ENOENT' });
      },
      readdir: async (p: string) => {
        const normalized = normalize(p);
        if (normalized === sshDir) {
          return [{ name: 'AGENTS.md', isFile: true, isDirectory: false, isSymbolicLink: false }];
        }
        if (normalized === sshRoot) {
          return [{ name: 'pkg', isFile: false, isDirectory: true, isSymbolicLink: false }];
        }
        return [];
      },
      readText: async (p: string) => {
        if (normalize(p) === sshAgents) {
          readCount += 1;
          return currentBody;
        }
        throw Object.assign(new Error(`ENOENT: no such file: ${p}`), { code: 'ENOENT' });
      },
      realpath: async (p: string) => normalize(p),
    } as unknown as IHostFileSystem;

    const sshRuntime: Runtime = {
      ...testRuntime(sshFs, { _serviceBrand: undefined, homeDir: '/remote/home', pathClass: 'posix' } as IHostEnvironment),
      identity: { workspaceId: 'workspace-1', runtimeId: 'ssh:watcherless.test', generation: 'g1' },
      watch: undefined,
      pathIndex: undefined,
    };
    const discovery = new AgentsMdDiscoveryService(5_000, () => nowMs, 0);
    const h = createHarness({
      withRealExecutor: true,
      cwd: sshRoot,
      hostFs: sshFs,
      discovery,
      acquireFor: () => sshRuntime,
    });

    const writeExecute = vi.fn(async () => ({ output: 'written' }));
    h.ix.get(IAgentToolRegistryService).register({
      name: 'Write',
      foregroundPolicy: 'instant',
      description: 'Write',
      parameters: { type: 'object' },
      resolveExecution: () => ({
        accesses: ToolAccesses.writeFile(`${sshDir}/app.ts`),
        approvalRule: 'Write',
        execute: writeExecute,
      }),
    });
    h.ix.get(IAgentToolExecutorService).onBeforeExecuteTool((event) => {
      event.allow();
    });

    const runWrite = async (id: string): Promise<ExecutableToolResult> => {
      const results: ExecutableToolResult[] = [];
      for await (const item of h.ix.get(IAgentToolExecutorService).execute(
        [{ id, type: 'function', name: 'Write', arguments: JSON.stringify({ host: 'watcherless.test' }) }],
        { turnId: 1, signal: new AbortController().signal },
      )) {
        results.push(item.result);
      }
      return results[0]!;
    };

    const write1 = await runWrite('w-ssh-1');
    expect(write1.isError).toBe(true);
    expect(writeExecute).not.toHaveBeenCalled();
    await h.reminder.flushStepHead();
    expect(h.reminders).toHaveLength(1);
    expect(h.reminders[0]!.content).toContain('Rule v1');

    nowMs += 65_000;
    currentBody = 'Rule v2: updated instructions.\nTAIL_BAN: NEVER_DROP_PROD_TABLE';
    currentMtimeMs = nowMs;

    const write2 = await runWrite('w-ssh-2');
    expect(write2.isError).toBe(true);
    expect(writeExecute).not.toHaveBeenCalled();
    expect(readCount).toBeGreaterThanOrEqual(2);
    await h.reminder.flushStepHead();
    expect(h.reminders).toHaveLength(2);
    expect(h.reminders[1]!.content).toContain('NEVER_DROP_PROD_TABLE');

    const write3 = await runWrite('w-ssh-3');
    expect(write3.isError).not.toBe(true);
    expect(writeExecute).toHaveBeenCalledTimes(1);

    statAccessDenied = true;
    const writeUnreadable = await runWrite('w-ssh-4');
    expect(writeUnreadable.isError).toBe(true);
    expect(outputText(writeUnreadable)).toContain('could not be read');
    expect(writeExecute).toHaveBeenCalledTimes(1);
  });

  it('D2: emits capacity recovery guidance on first oversized required write even after exploration index hint', async () => {
    const dir = join(workDir, 'explore-then-oversized');
    const oversizedRule = makeLargeInstruction('OVERSIZED_RULE', 24_503, 'OVERSIZED_TAIL_BAN');
    await writeAgentsMd(dir, oversizedRule);

    const budget: ContextBudgetSnapshot = {
      used_tokens: 4_900,
      measured_tokens: 4_900,
      estimated_tokens: 4_900,
      auto_compact_tokens: 4_800,
      effective_input_tokens: 5_000,
      remaining_tokens: 100,
      window_epoch: 1,
      renewal: 'candidate',
    };
    const fullCompaction: Partial<IAgentFullCompactionService> = {
      getContextBudget: () => budget,
      isCompacting: () => false,
      compacting: null,
      begin: vi.fn(() => false),
    };

    const h = createHarness({ withRealExecutor: true, fullCompaction });
    const writeExecute = vi.fn(async () => ({ output: 'written' }));
    h.ix.get(IAgentToolRegistryService).register({
      name: 'Read',
      foregroundPolicy: 'instant',
      description: 'Read',
      parameters: { type: 'object' },
      resolveExecution: () => ({
        accesses: ToolAccesses.readFile(join(dir, 'index.ts')),
        approvalRule: 'Read',
        execute: async () => ({ output: 'export const x = 1;' }),
      }),
    });
    h.ix.get(IAgentToolRegistryService).register({
      name: 'Write',
      foregroundPolicy: 'instant',
      description: 'Write',
      parameters: { type: 'object' },
      resolveExecution: () => ({
        accesses: ToolAccesses.writeFile(join(dir, 'index.ts')),
        approvalRule: 'Write',
        execute: writeExecute,
      }),
    });
    h.ix.get(IAgentToolExecutorService).onBeforeExecuteTool((event) => {
      event.allow();
    });

    for await (const _item of h.ix.get(IAgentToolExecutorService).execute(
      [{ id: 'r-cap-1', type: 'function', name: 'Read', arguments: '{}' }],
      { turnId: 1, signal: new AbortController().signal },
    )) {}
    await h.reminder.flushStepHead();
    expect(h.reminders).toHaveLength(1);
    expect(disclosureOf(h.reminders[0])?.files).toEqual([]);
    expect(disclosureOf(h.reminders[0])?.hints).toHaveLength(1);
    expect(disclosureOf(h.reminders[0])?.hints?.[0]?.kind).toBe('file');

    const runWrite = async (id: string): Promise<ExecutableToolResult> => {
      const results: ExecutableToolResult[] = [];
      for await (const item of h.ix.get(IAgentToolExecutorService).execute(
        [{ id, type: 'function', name: 'Write', arguments: '{}' }],
        { turnId: 1, signal: new AbortController().signal },
      )) {
        results.push(item.result);
      }
      return results[0]!;
    };

    const veto1 = await runWrite('w-cap-1');
    expect(veto1.isError).toBe(true);
    expect(writeExecute).not.toHaveBeenCalled();

    await h.reminder.flushStepHead();
    expect(h.reminders).toHaveLength(2);
    expect(disclosureOf(h.reminders[1])?.files).toEqual([]);
    expect(disclosureOf(h.reminders[1])?.hints?.[0]?.kind).toBe('capacity');
    expect(h.reminders[1]!.content).toContain('Write veto remains active');
    expect(h.reminders[1]!.content).toContain('split the target into smaller operations');

    const veto2 = await runWrite('w-cap-2');
    expect(veto2.isError).toBe(true);
    expect(writeExecute).not.toHaveBeenCalled();
    await h.reminder.flushStepHead();
    expect(h.reminders).toHaveLength(2);
  });

  it('D1-a: vetoes write when forced readdir fails with EACCES after an exploration hint and does not cache empty listing', async () => {
    let nowMs = 20_000;
    const sshRoot = '/repo';
    const sshDir = '/repo/pkg';
    const sshAgents = '/repo/pkg/AGENTS.md';
    const oversizedRule = makeLargeInstruction('READDIR_EACCES_RULE', 24_503, 'READDIR_TAIL_BAN');
    let readdirDenied = false;

    const sshFs = {
      stat: async (p: string) => {
        const normalized = normalize(p);
        if (normalized === sshAgents) {
          return { isFile: true, isDirectory: false, isSymbolicLink: false, size: Buffer.byteLength(oversizedRule, 'utf8'), mtimeMs: nowMs, ctimeMs: nowMs };
        }
        if (normalized === sshRoot || normalized === sshDir) {
          return { isFile: false, isDirectory: true, isSymbolicLink: false, size: 0, mtimeMs: nowMs, ctimeMs: nowMs };
        }
        throw Object.assign(new Error(`ENOENT: no such file: ${p}`), { code: 'ENOENT' });
      },
      readdir: async (p: string) => {
        const normalized = normalize(p);
        if (normalized === sshDir) {
          if (readdirDenied) {
            throw Object.assign(new Error(`EACCES: permission denied, scandir '${p}'`), { code: 'EACCES' });
          }
          return [{ name: 'AGENTS.md', isFile: true, isDirectory: false, isSymbolicLink: false }];
        }
        if (normalized === sshRoot) {
          return [{ name: 'pkg', isFile: false, isDirectory: true, isSymbolicLink: false }];
        }
        return [];
      },
      readText: async (p: string) => {
        if (normalize(p) === sshAgents) return oversizedRule;
        throw Object.assign(new Error(`ENOENT: no such file: ${p}`), { code: 'ENOENT' });
      },
      realpath: async (p: string) => normalize(p),
    } as unknown as IHostFileSystem;

    const sshRuntime: Runtime = {
      ...testRuntime(sshFs, { _serviceBrand: undefined, homeDir: '/remote/home', pathClass: 'posix' } as IHostEnvironment),
      identity: { workspaceId: 'workspace-1', runtimeId: 'ssh:dev', generation: 'g1' },
      watch: undefined,
      pathIndex: undefined,
    };
    const discovery = new AgentsMdDiscoveryService(5_000, () => nowMs, 0);
    const h = createHarness({
      withRealExecutor: true,
      cwd: sshRoot,
      hostFs: sshFs,
      discovery,
      acquireFor: () => sshRuntime,
    });

    const writeSink = vi.fn(async () => ({ output: 'created' }));
    h.ix.get(IAgentToolRegistryService).register({
      name: 'Read',
      foregroundPolicy: 'instant',
      description: 'Read',
      parameters: { type: 'object' },
      resolveExecution: () => ({
        accesses: ToolAccesses.readFile(`${sshDir}/index.ts`),
        approvalRule: 'Read',
        execute: async () => ({ output: 'export const x = 1;' }),
      }),
    });
    h.ix.get(IAgentToolRegistryService).register({
      name: 'Write',
      foregroundPolicy: 'instant',
      description: 'Write',
      parameters: { type: 'object' },
      resolveExecution: () => ({
        accesses: ToolAccesses.writeFile(`${sshDir}/new.ts`),
        approvalRule: 'Write',
        execute: writeSink,
      }),
    });
    h.ix.get(IAgentToolExecutorService).onBeforeExecuteTool((event) => {
      event.allow();
    });

    for await (const _item of h.ix.get(IAgentToolExecutorService).execute(
      [{ id: 'r-eacces-1', type: 'function', name: 'Read', arguments: JSON.stringify({ host: 'dev' }) }],
      { turnId: 1, signal: new AbortController().signal },
    )) {}
    await h.reminder.flushStepHead();
    expect(h.reminders).toHaveLength(1);
    expect(disclosureOf(h.reminders[0])?.files).toEqual([]);
    expect(disclosureOf(h.reminders[0])?.hints?.[0]?.kind).toBe('file');

    nowMs += 100;
    readdirDenied = true;

    const runWrite = async (id: string): Promise<ExecutableToolResult> => {
      const results: ExecutableToolResult[] = [];
      for await (const item of h.ix.get(IAgentToolExecutorService).execute(
        [{ id, type: 'function', name: 'Write', arguments: JSON.stringify({ host: 'dev' }) }],
        { turnId: 1, signal: new AbortController().signal },
      )) {
        results.push(item.result);
      }
      return results[0]!;
    };

    const vetoedEacces = await runWrite('w-eacces-1');
    expect(vetoedEacces.isError).toBe(true);
    expect(outputText(vetoedEacces)).toContain('could not be read');
    expect(writeSink).not.toHaveBeenCalled();

    await h.reminder.flushStepHead();
    expect(h.reminders).toHaveLength(2);
    expect(h.reminders[1]!.content).toContain('could not be read');
    expect(writeSink).not.toHaveBeenCalled();

    readdirDenied = false;
    const vetoedUndisclosed = await runWrite('w-eacces-2');
    expect(vetoedUndisclosed.isError).toBe(true);
    expect(writeSink).not.toHaveBeenCalled();

    await h.reminder.flushStepHead();
    expect(h.reminders).toHaveLength(3);
    expect(h.reminders[2]!.content).toContain('READDIR_TAIL_BAN');

    const allowed = await runWrite('w-eacces-3');
    expect(allowed.isError).not.toBe(true);
    expect(writeSink).toHaveBeenCalledTimes(1);
  });

  it('D1-b: resolves ssh://<host>/... URI writes to the remote host runtime instead of local', async () => {
    const repoRoot = '/repo';
    const pkgDir = '/repo/pkg';
    const agentsPath = '/repo/pkg/AGENTS.md';
    const localBody = 'LOCAL_ONLY_RULE: do not mix with remote';
    const remoteBody = 'REMOTE_DEV_RULE: MUST_DISCLOSE_REMOTE_BEFORE_WRITE';

    const makeMemoryFs = (body: string): IHostFileSystem =>
      ({
        stat: async (p: string) => {
          const normalized = normalize(p);
          if (normalized === agentsPath) {
            return { isFile: true, isDirectory: false, isSymbolicLink: false, size: Buffer.byteLength(body, 'utf8'), mtimeMs: 1000, ctimeMs: 1000 };
          }
          if (normalized === repoRoot || normalized === pkgDir) {
            return { isFile: false, isDirectory: true, isSymbolicLink: false, size: 0, mtimeMs: 1000, ctimeMs: 1000 };
          }
          throw Object.assign(new Error(`ENOENT: no such file: ${p}`), { code: 'ENOENT' });
        },
        readdir: async (p: string) => {
          const normalized = normalize(p);
          if (normalized === pkgDir) return [{ name: 'AGENTS.md', isFile: true, isDirectory: false, isSymbolicLink: false }];
          if (normalized === repoRoot) return [{ name: 'pkg', isFile: false, isDirectory: true, isSymbolicLink: false }];
          return [];
        },
        readText: async (p: string) => {
          if (normalize(p) === agentsPath) return body;
          throw Object.assign(new Error(`ENOENT: no such file: ${p}`), { code: 'ENOENT' });
        },
        realpath: async (p: string) => normalize(p),
      }) as unknown as IHostFileSystem;

    const localFs = makeMemoryFs(localBody);
    const devFs = makeMemoryFs(remoteBody);
    const localRuntime: Runtime = {
      ...testRuntime(localFs, { _serviceBrand: undefined, homeDir: '/local/home', pathClass: 'posix' } as IHostEnvironment),
      identity: { workspaceId: 'workspace-1', runtimeId: 'local', generation: 'g1' },
      watch: undefined,
      pathIndex: undefined,
    };
    const devRuntime: Runtime = {
      ...testRuntime(devFs, { _serviceBrand: undefined, homeDir: '/remote/home', pathClass: 'posix' } as IHostEnvironment),
      identity: { workspaceId: 'workspace-1', runtimeId: 'ssh:dev', generation: 'g1' },
      watch: undefined,
      pathIndex: undefined,
    };

    const discovery = new AgentsMdDiscoveryService(5_000, () => 1_000, 0);
    const h = createHarness({
      withRealExecutor: true,
      cwd: repoRoot,
      hostFs: localFs,
      discovery,
      acquireFor: (host) => (host === 'dev' ? devRuntime : localRuntime),
    });

    const writeSink = vi.fn(async () => ({ output: 'written' }));
    h.ix.get(IAgentToolRegistryService).register({
      name: 'Write',
      foregroundPolicy: 'instant',
      description: 'Write',
      parameters: { type: 'object' },
      resolveExecution: () => ({
        accesses: ToolAccesses.writeFile(`${pkgDir}/new.ts`),
        approvalRule: 'Write@dev(/repo/pkg/new.ts)',
        execute: writeSink,
      }),
    });
    h.ix.get(IAgentToolExecutorService).onBeforeExecuteTool((event) => {
      event.allow();
    });

    const runUriWrite = async (id: string, args: Record<string, unknown>): Promise<ExecutableToolResult> => {
      const results: ExecutableToolResult[] = [];
      for await (const item of h.ix.get(IAgentToolExecutorService).execute(
        [{ id, type: 'function', name: 'Write', arguments: JSON.stringify(args) }],
        { turnId: 1, signal: new AbortController().signal },
      )) {
        results.push(item.result);
      }
      return results[0]!;
    };

    const uriVeto = await runUriWrite('w-uri-1', { path: 'ssh://dev/repo/pkg/new.ts', content: 'hello\n' });
    expect(uriVeto.isError).toBe(true);
    expect(writeSink).not.toHaveBeenCalled();

    await h.reminder.flushStepHead();
    expect(h.reminders).toHaveLength(1);
    expect(h.reminders[0]!.content).toContain('MUST_DISCLOSE_REMOTE_BEFORE_WRITE');
    expect(h.reminders[0]!.content).not.toContain('LOCAL_ONLY_RULE');
    expect(disclosureOf(h.reminders[0])?.files[0]?.runtimeId).toBe('ssh:dev');

    const uriAllowed = await runUriWrite('w-uri-2', { path: 'ssh://dev/repo/pkg/new.ts', content: 'hello\n' });
    expect(uriAllowed.isError).not.toBe(true);
    expect(writeSink).toHaveBeenCalledTimes(1);

    const localVeto = await runUriWrite('w-local-1', { path: '/repo/pkg/new.ts', content: 'hello\n' });
    expect(localVeto.isError).toBe(true);
    expect(writeSink).toHaveBeenCalledTimes(1);
    await h.reminder.flushStepHead();
    expect(h.reminders).toHaveLength(2);
    expect(h.reminders[1]!.content).toContain('LOCAL_ONLY_RULE');
    expect(disclosureOf(h.reminders[1])?.files[0]?.runtimeId).toBe('local');
  });
});
