import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ToolCall } from '#/kosong/contract/message';
import type { ToolInputDisplay } from '#/tool/toolInputDisplay';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SyncDescriptor } from '#/_base/di/descriptors';
import { DisposableStore } from '#/_base/di/lifecycle';
import { createServices, TestInstantiationService } from '#/_base/di/test';
import {
  ToolAccesses,
  type ExecutableTool,
  type ExecutableToolContext,
  type ExecutableToolResult,
  type ToolExecution,
  type ToolResult,
  type ToolUpdate,
} from '#/tool/toolContract';
import { ToolOutputAccumulator } from '#/tool/output-accumulator';
import { coveredInstructions } from '#/agent/agentsMdReminder/instructionCoverage';
import { foldLoopEvent } from '#/agent/contextMemory/loopEventFold';
import { ContextAppendLoopEvent } from '#/agent/contextMemory/contextEvents';
import { advanceContinuityClock, initialContinuityClock } from '#/session/todo/continuityState';
import { IAgentToolApprovalService } from '#/agent/toolApproval/toolApproval';
import { IAgentTaskService } from '#/agent/task/task';
import { IAgentToolExecutorService } from '#/agent/toolExecutor/toolExecutor';
import type {
  BeforeToolExecuteEvent,
  ToolExecutionOutcome,
} from '#/agent/toolExecutor/toolHooks';
import {
  ToolCallStarted,
  ToolProgress,
  ToolResultEvent,
} from '#/agent/toolExecutor/toolExecutorEvents';
import { AgentToolExecutorService } from '#/agent/toolExecutor/toolExecutorService';
import { IPluginExtensionPortRegistryReader } from '#/app/pluginExtensionPorts/pluginExtensionPortRegistry';
import { PluginExtensionPortRegistryService } from '#/app/pluginExtensionPorts/pluginExtensionPortRegistryService';
import { IProtocolAdapterRegistry } from '#/kosong/protocol/protocol';
import { classifyToolArgsJson, formatToolArgsTruncationRejection, parseToolCallArguments } from '#/tool/tool-args-parse';
import { IAgentToolResultTruncationService } from '#/agent/toolResultTruncation/toolResultTruncation';
import { ToolResultTruncationService } from '#/agent/toolResultTruncation/toolResultTruncationService';
import { makeAgentScopeContext, IAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import { IAgentToolRegistryService } from '#/agent/toolRegistry/toolRegistry';
import { AgentToolRegistryService } from '#/agent/toolRegistry/toolRegistryService';
import { IAgentProfileService, type ProfileData } from '#/agent/profile/profile';
import { IListThreadsTool, ListThreadsTool, IReadThreadTool, ReadThreadTool, IWaitThreadsTool, WaitThreadsTool } from '#/agent/tools/thread-communication/threadCommunicationTools';
import { IThreadCommunicationService } from '#/app/threadCommunication/threadCommunication';
import { ISessionContext } from '#/session/sessionContext/sessionContext';
import { IAgentToolPolicyService } from '#/agent/toolPolicy/toolPolicy';
import { AgentToolPolicyService } from '#/agent/toolPolicy/toolPolicyService';
import { IConfigService } from '#/app/config/config';
import { ISessionToolPolicy } from '#/session/sessionToolPolicy/sessionToolPolicy';
import { ISessionToolPolicyGate } from '#/session/sessionToolPolicyGate/sessionToolPolicyGate';
import { UNKNOWN_CAPABILITY } from '#/kosong/contract/capability';
import { IEventBus } from '#/app/event/eventBus';
import type { LLMRequestTrace } from '#/kosong/contract/requestTrace';
import { ITelemetryService } from '#/app/telemetry/telemetry';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import { ILogService } from '#/_base/log/log';
import { FileStorageService } from '#/persistence/backends/node-fs/fileStorageService';
import { IFileSystemStorageService } from '#/persistence/interface/storage';
import { registerLogServices } from '../../_base/log/stubs';
import { stubBootstrap } from '../../app/bootstrap/stubs';
import { recordingTelemetry, type TelemetryRecord } from '../../app/telemetry/stubs';
import { registerStateServices } from '../../state/stubs';
import { registerTestAgentWireServices } from '../../wire/stubs';

type ToolExecutorEvent =
  | { readonly type: 'tool.result'; readonly toolCallId: string; readonly result: ToolResult };

type ProtocolEvent = ToolCallStarted | ToolProgress | ToolResultEvent;

let disposables: DisposableStore;
let ix: TestInstantiationService;
let executor: IAgentToolExecutorService;
let registry: IAgentToolRegistryService;
let extensions: IPluginExtensionPortRegistryReader;
let events: ToolExecutorEvent[];
let protocolEvents: ProtocolEvent[];
let telemetryEvents: TelemetryRecord[];
let truncateForModel: IAgentToolResultTruncationService['truncateForModel'];

beforeEach(() => {
  disposables = new DisposableStore();
  events = [];
  protocolEvents = [];
  telemetryEvents = [];
  truncateForModel = async (input) => input.result;
  ix = createServices(disposables, {
    additionalServices: (reg) => {
      registerStateServices(reg);
      registerTestAgentWireServices(reg, 'wire/tool-executor');
      reg.definePartialInstance(IProtocolAdapterRegistry, {});
      reg.define(IPluginExtensionPortRegistryReader, PluginExtensionPortRegistryService);
      reg.define(IAgentToolRegistryService, AgentToolRegistryService);
      reg.define(IAgentToolExecutorService, AgentToolExecutorService);
      reg.defineInstance(IAgentScopeContext, makeAgentScopeContext({ agentId: 'main', agentScope: '' }));
      reg.defineInstance(ITelemetryService, recordingTelemetry(telemetryEvents));
      reg.defineInstance(IAgentToolResultTruncationService, {
        _serviceBrand: undefined,
        truncateForModel: (input) => truncateForModel(input),
          });
      reg.defineInstance(IEventBus, {
        publish: (event: ProtocolEvent) => {
          if (event.type.startsWith('tool.')) {
            protocolEvents.push(event);
          }
        },
        subscribe: (..._args: unknown[]) => ({ dispose: () => {} }),
      } as unknown as IEventBus);
      registerLogServices(reg);
    },
    strict: true,
  });
  extensions = ix.get(IPluginExtensionPortRegistryReader);
  executor = ix.get(IAgentToolExecutorService);
  registry = ix.get(IAgentToolRegistryService);
});

afterEach(async () => {
  await disposables.dispose();
});

describe('AgentToolExecutorService', () => {
  it.each([false, true])('runs ten independent 60-second plugin calls with parallel scheduling=%s and unchanged permission accesses', async (parallel) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const starts: number[] = [];
    const admitted: ToolAccesses[] = [];
    const prepared = deferred();
    const observation = executor.onBeforeExecuteTool((event) => {
      admitted.push(event.execution.accesses!);
      if (admitted.length === 10) prepared.resolve();
    });
    registry.register(new TestTool('plugin__fixture__generate', {
      accesses: ToolAccesses.all(),
      schedulingAccesses: parallel ? ToolAccesses.readAll() : undefined,
      execute: async () => {
        starts.push(Date.now());
        await new Promise<void>((resolve) => setTimeout(resolve, 60_000));
        return { output: 'generated' };
      },
    }));
    try {
      const began = Date.now();
      const pending = execute(Array.from({ length: 10 }, (_, index) => toolCall(`media-${index}`, 'plugin__fixture__generate', {})));
      await prepared.promise;
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(starts).toHaveLength(parallel ? 10 : 1);
      expect(admitted).toEqual(Array.from({ length: 10 }, () => ToolAccesses.all()));
      await vi.runAllTimersAsync();
      expect(await pending).toHaveLength(10);
      expect(Date.now() - began).toBe(parallel ? 60_000 : 600_000);
      console.info(JSON.stringify({ fixture: '10x60s-plugin', parallel, elapsed_ms: Date.now() - began, start_span_ms: Math.max(...starts) - Math.min(...starts), fixed_overhead_ms: 0 }));
    } finally {
      observation.dispose();
      vi.useRealTimers();
    }
  });

  it('keeps permission vetoes effective with independent scheduling accesses', async () => {
    const tool = new TestTool('plugin__fixture__generate', { accesses: ToolAccesses.all(), schedulingAccesses: ToolAccesses.readAll() });
    registry.register(tool);
    const observation = executor.onBeforeExecuteTool((event) => {
      expect(event.execution.accesses).toEqual(ToolAccesses.all());
      event.veto({ isError: true, output: 'Local command access is disabled' });
    });
    try {
      const results = await execute([toolCall('denied-media', tool.name, {})]);
      expect(results[0]).toMatchObject({ isError: true, output: 'Local command access is disabled' });
      expect(tool.calls).toHaveLength(0);
    } finally { observation.dispose(); }
  });

  it('names the unknown shell call that blocks a later reader', async () => {
    let clock = 0;
    const now = vi.spyOn(Date, 'now').mockImplementation(() => clock);
    const warn = vi.spyOn(ix.get(ILogService), 'warn');
    const entered = deferred();
    const release = deferred();
    registry.register(new TestTool('Bash', { execute: async () => { entered.resolve(); await release.promise; return { output: 'done' }; } }));
    registry.register(new TestTool('Read', { accesses: ToolAccesses.readFile('/repo/file.txt') }));
    try {
      const pending = execute([toolCall('shell-call', 'Bash', {}), toolCall('read-call', 'Read', {})]);
      await entered.promise;
      await new Promise<void>((resolve) => setImmediate(resolve));
      clock = 33000;
      release.resolve();
      await pending;
      expect(warn).toHaveBeenCalledWith('slow tool phase', {
        tool_name: 'Read', tool_call_id: 'read-call', phase: 'schedule', duration_ms: 33000,
        blocked_by: [{ tool_call_id: 'shell-call', tool_name: 'Bash' }],
      });
    } finally {
      release.resolve();
      now.mockRestore();
      warn.mockRestore();
    }
  });

  it('separates slow resolve, admission, execution and finalization without logging arguments or outputs', async () => {
    let clock = 0;
    const now = vi.spyOn(Date, 'now').mockImplementation(() => clock);
    const warn = vi.spyOn(ix.get(ILogService), 'warn');
    const tool = new TestTool('phase-fixture', {
      execute: async () => { clock += 1400; return { output: 'private result' }; },
    });
    registry.register(tool);
    executor.registerBeforeResolveTool(async () => { clock += 1100; return undefined; });
    const admission = executor.onBeforeExecuteTool(() => { clock += 1200; });
    const beforeExecute = executor.onWillExecuteTool(() => { clock += 1300; });
    truncateForModel = async (input) => { clock += 1500; return input.result; };
    executor.hooks.onDidExecuteTool.register('phase-hook', async (_ctx, next) => { clock += 1700; await next(); });
    try {
      const results = await execute([toolCall('phase-call', 'phase-fixture', { text: 'private argument' })]);
      expect(results[0]?.output).toBe('private result');
      const phases = warn.mock.calls.filter(([message]) => message === 'slow tool phase').map(([, data]) => data);
      expect(phases).toEqual([
        { tool_name: 'phase-fixture', tool_call_id: 'phase-call', phase: 'resolve', duration_ms: 1100 },
        { tool_name: 'phase-fixture', tool_call_id: 'phase-call', phase: 'admission', duration_ms: 1200 },
        { tool_name: 'phase-fixture', tool_call_id: 'phase-call', phase: 'before_execute', duration_ms: 1300 },
        { tool_name: 'phase-fixture', tool_call_id: 'phase-call', phase: 'execute', duration_ms: 1400 },
        { tool_name: 'phase-fixture', tool_call_id: 'phase-call', phase: 'finalize_hook', duration_ms: 1700, hook_id: 'phase-hook' },
        { tool_name: 'phase-fixture', tool_call_id: 'phase-call', phase: 'finalize_truncate', duration_ms: 1500 },
        { tool_name: 'phase-fixture', tool_call_id: 'phase-call', phase: 'finalize', duration_ms: 3200 },
      ]);
    } finally {
      admission.dispose();
      beforeExecute.dispose();
      warn.mockRestore();
      now.mockRestore();
    }
  });

  it.each(['before-resolve', 'resolve', 'admission', 'before-execute'] as const)(
    'returns and dispatches a ready result while a later %s gate is still held', async (phase) => {
      const entered = deferred();
      const release = deferred();
      let gateReleased = false;
      const ready = new TestTool('ready', { accesses: ToolAccesses.readFile('/repo/ready.txt') });
      const gated = new TestTool('gated', { accesses: ToolAccesses.readFile('/repo/gated.txt') });
      const last = new TestTool('last');
      registry.register(ready);
      registry.register(gated);
      registry.register(last);
      const calls = [toolCall('ready-call', 'ready', {}), toolCall('gated-call', 'gated', {}), toolCall('last-call', 'last', {})];
      const gate = async () => { entered.resolve(); await release.promise; gateReleased = true; };
      const lastResolve = vi.spyOn(last, 'resolveExecution');
      executor.registerBeforeResolveTool(async (ctx) => {
        expect(ctx.toolCalls).toBe(calls);
        if (phase === 'before-resolve' && ctx.tool.name === 'gated') await gate();
        return undefined;
      });
      if (phase === 'resolve') {
        const resolve = gated.resolveExecution.bind(gated);
        vi.spyOn(gated, 'resolveExecution').mockImplementation(async (args) => { await gate(); return resolve(args); });
      }
      executor.onBeforeExecuteTool((event) => {
        expect(event.toolCalls).toBe(calls);
        if (phase === 'admission' && event.toolCall.id === 'gated-call') event.waitUntil(async () => { await gate(); return undefined; });
      });
      executor.onWillExecuteTool((event) => {
        if (phase === 'before-execute' && event.toolCall.id === 'gated-call') event.waitUntil(gate());
      });
      const stream = executor.execute(calls, { turnId: 0, signal: new AbortController().signal })[Symbol.asyncIterator]();
      const first = stream.next();
      try {
        await entered.promise;
        const result = await first;
        expect(gateReleased).toBe(false);
        expect(result).toMatchObject({ done: false, value: { toolCallId: 'ready-call', result: { output: 'ready result' } } });
        expect(pairedToolCallIds()).toEqual({ calls: ['ready-call'], results: ['ready-call'] });
        expect(gated.calls).toEqual([]);
        expect(lastResolve).not.toHaveBeenCalled();
      } finally {
        release.resolve();
        for await (const _result of { [Symbol.asyncIterator]: () => stream }) {}
      }
      expect(pairedToolCallIds()).toEqual({ calls: calls.map((call) => call.id), results: calls.map((call) => call.id) });
    },
  );

  it.each(['return', 'abort'] as const)('drains started work and ignores late resolution after iterator %s', async (ending) => {
    const controller = new AbortController();
    const entered = deferred();
    const late = deferred<ToolExecution>();
    const sideEffectStarted = deferred();
    const sideEffect = deferred<ExecutableToolResult>();
    const ready = new TestTool('ready', { accesses: ToolAccesses.none() });
    const writer = new TestTool('writer', { accesses: ToolAccesses.writeFile('/repo/write.txt'), execute: async () => {
      sideEffectStarted.resolve();
      return sideEffect.promise;
    } });
    const gated = new TestTool('gated');
    const tail = new TestTool('tail');
    registry.register(ready);
    registry.register(writer);
    registry.register(gated);
    registry.register(tail);
    vi.spyOn(gated, 'resolveExecution').mockImplementation(() => { entered.resolve(); return late.promise; });
    const tailResolve = vi.spyOn(tail, 'resolveExecution');
    const finalized = new Map<string, ToolExecutionOutcome>();
    executor.hooks.onDidExecuteTool.register('capture', async (ctx) => {
      expect(finalized.has(ctx.toolCall.id)).toBe(false);
      finalized.set(ctx.toolCall.id, ctx.outcome);
    });
    const stream = executor.execute([
      toolCall('ready-call', 'ready', {}), toolCall('writer-call', 'writer', {}),
      toolCall('gated-call', 'gated', {}), toolCall('tail-call', 'tail', {}),
    ], { turnId: 0, signal: controller.signal })[Symbol.asyncIterator]();
    const first = await stream.next();
    expect(first.value?.toolCallId).toBe('ready-call');
    await Promise.all([entered.promise, sideEffectStarted.promise]);
    let finishing: Promise<unknown>;
    if (ending === 'return') {
      finishing = stream.return!();
    } else {
      controller.abort();
      finishing = (async () => { for await (const _result of { [Symbol.asyncIterator]: () => stream }) {} })();
    }
    sideEffect.resolve({ output: 'write completed' });
    await finishing;
    expect(finalized).toEqual(new Map([
      ['ready-call', 'executed'], ['writer-call', 'executed'], ['gated-call', 'aborted'], ['tail-call', 'aborted'],
    ]));
    expect(protocolEvents.filter((event) => event.type === 'tool.result' && event.toolCallId === 'writer-call')).toEqual([
      expect.objectContaining({ output: 'write completed', isError: undefined }),
    ]);
    expect(pairedToolCallIds()).toEqual({ calls: ['ready-call', 'writer-call', 'gated-call', 'tail-call'], results: expect.arrayContaining(['ready-call', 'writer-call', 'gated-call', 'tail-call']) });
    expect(pairedToolCallIds().results).toHaveLength(4);
    expect(tailResolve).not.toHaveBeenCalled();
    late.reject(new Error('late resolution failed'));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(gated.calls).toEqual([]);
    expect(tail.calls).toEqual([]);
    expect(pairedToolCallIds().results).toHaveLength(4);
  });

  it.each(['before-resolve', 'admission', 'before-execute'] as const)('cancels a held %s gate without starting its execution', async (phase) => {
    const controller = new AbortController();
    const entered = deferred();
    const release = deferred();
    const gate = async () => { entered.resolve(); await release.promise; };
    const tool = new TestTool('gated');
    registry.register(tool);
    const resolution = vi.spyOn(tool, 'resolveExecution');
    executor.registerBeforeResolveTool(async () => { if (phase === 'before-resolve') await gate(); return undefined; });
    executor.onBeforeExecuteTool((event) => { if (phase === 'admission') event.waitUntil(async () => { await gate(); return undefined; }); });
    executor.onWillExecuteTool((event) => { if (phase === 'before-execute') event.waitUntil(gate()); });
    const execution = execute([toolCall('gated-call', 'gated', {})], controller.signal);
    await entered.promise;
    controller.abort();
    expect(await execution).toEqual([expect.objectContaining({ output: 'Tool "gated" was aborted', isError: true })]);
    expect(tool.calls).toEqual([]);
    if (phase === 'before-resolve') expect(resolution).not.toHaveBeenCalled();
    release.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(pairedToolCallIds()).toEqual({ calls: ['gated-call'], results: ['gated-call'] });
    expect(tool.calls).toEqual([]);
  });

  it('finalizes an earlier completed side effect before propagating a later admission failure', async () => {
    const release = deferred<ExecutableToolResult>();
    const entered = deferred();
    const writer = new TestTool('writer', { accesses: ToolAccesses.none(), execute: () => release.promise });
    registry.register(writer);
    registry.register(new TestTool('failing'));
    const tail = new TestTool('tail');
    registry.register(tail);
    const tailResolve = vi.spyOn(tail, 'resolveExecution');
    executor.onBeforeExecuteTool((event) => {
      if (event.toolCall.id === 'failing-call') { entered.resolve(); throw new Error('admission failed'); }
    });
    const stream = executor.execute([
      toolCall('writer-call', 'writer', {}), toolCall('failing-call', 'failing', {}), toolCall('tail-call', 'tail', {}),
    ], { turnId: 0, signal: new AbortController().signal })[Symbol.asyncIterator]();
    const first = stream.next();
    await entered.promise;
    release.resolve({ output: 'write completed' });
    expect(await first).toMatchObject({ value: { toolCallId: 'writer-call', result: { output: 'write completed' } } });
    await expect(stream.next()).rejects.toThrow('admission failed');
    expect(pairedToolCallIds()).toEqual({ calls: ['writer-call'], results: ['writer-call'] });
    expect(writer.calls).toHaveLength(1);
    expect(tailResolve).not.toHaveBeenCalled();
  });

  it.each(['ThreadList', 'ThreadRead', 'ThreadWait'] as const)(
    'runs unrelated shell work while %s is still reading managed state', async (name) => {
      const entered = deferred();
      const release = deferred();
      const hold = async () => { entered.resolve(); await release.promise; };
      ix.stub(ISessionContext, { sessionId: 'source', workspaceId: 'workspace-a' });
      ix.stub(IThreadCommunicationService, {
        hostId: 'local',
        isWorkspaceEnabled: async () => true,
        listThreads: async () => { await hold(); return { threads: [] }; },
        readThread: async (input) => { await hold(); return { thread: input.thread, turns: [] }; },
        waitThreads: async () => { await hold(); return { threads: [], timedOut: true }; },
      });
      ix.set(IListThreadsTool, new SyncDescriptor(ListThreadsTool));
      ix.set(IReadThreadTool, new SyncDescriptor(ReadThreadTool));
      ix.set(IWaitThreadsTool, new SyncDescriptor(WaitThreadsTool));
      registry.register(ix.get(IListThreadsTool));
      registry.register(ix.get(IReadThreadTool));
      registry.register(ix.get(IWaitThreadsTool));
      const shell = new TestTool('Bash');
      registry.register(shell);
      const thread = { workspace_id: 'workspace-b', session_id: 'target' };
      const args = name === 'ThreadList' ? {} : name === 'ThreadRead' ? { thread } : { threads: [{ thread }] };
      const running = execute([toolCall('managed-read', name, args), toolCall('shell-call', 'Bash', {})]);
      try {
        await entered.promise;
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(shell.calls).toHaveLength(1);
        expect(pairedToolCallIds().results).toContain('shell-call');
        expect(pairedToolCallIds().results).not.toContain('managed-read');
      } finally {
        release.resolve();
        await running;
      }
      expect(pairedToolCallIds().results).toHaveLength(2);
    },
  );

  it('keeps all-access tasks and their conflicting followers in original queue order', async () => {
    const firstRelease = deferred<ExecutableToolResult>();
    const exclusiveRelease = deferred<ExecutableToolResult>();
    const exclusiveStarted = deferred();
    const lastPrepared = deferred();
    const first = new TestTool('first', { accesses: ToolAccesses.writeFile('/repo/a.txt'), execute: () => firstRelease.promise });
    const exclusive = new TestTool('exclusive', { execute: async () => { exclusiveStarted.resolve(); return exclusiveRelease.promise; } });
    const last = new TestTool('last', { accesses: ToolAccesses.readFile('/repo/b.txt') });
    for (const tool of [first, exclusive, last]) registry.register(tool);
    executor.onWillExecuteTool((event) => { if (event.toolCall.id === 'last-call') lastPrepared.resolve(); });
    const execution = execute([toolCall('first-call', 'first', {}), toolCall('exclusive-call', 'exclusive', {}), toolCall('last-call', 'last', {})]);
    await lastPrepared.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(first.calls).toHaveLength(1);
    expect(exclusive.calls).toEqual([]);
    expect(last.calls).toEqual([]);
    firstRelease.resolve({ output: 'first' });
    await exclusiveStarted.promise;
    expect(last.calls).toEqual([]);
    exclusiveRelease.resolve({ output: 'exclusive' });
    expect(await execution).toEqual([expect.objectContaining({ output: 'first' }), expect.objectContaining({ output: 'exclusive' }), expect.objectContaining({ output: 'last result' })]);
  });

  it('runs the connection gate before resolving a tool execution', async () => {
    const tool = new TestTool('echo');
    registry.register(tool);
    const resolution = vi.spyOn(tool, 'resolveExecution');
    executor.registerBeforeResolveTool(async () => 'SSH host was not approved');
    const results = await execute([toolCall('call_ssh_gate', 'echo', { text: 'secret' })]);
    expect(results[0]).toMatchObject({ isError: true, output: 'SSH host was not approved' });
    expect(resolution).not.toHaveBeenCalled();
  });

  it('resolves by interface and routes a successful tool call through execute', async () => {
    const tool = new TestTool('echo');
    registry.register(tool);

    const results = await execute([toolCall('call_echo', 'echo', { text: 'hi' })]);

    expect(results).toEqual([
      expect.objectContaining({
        output: 'hi',
        stopTurn: false,
      }),
    ]);
    expect(tool.calls).toEqual([
      expect.objectContaining({
        toolCallId: 'call_echo',
        turnId: 0,
        args: { text: 'hi' },
      }),
    ]);
    expect(eventTypes()).toEqual(['tool.result']);
    expect(protocolEventTypes()).toEqual(['tool.call.started', 'tool.result']);
    expect(telemetryEvents).toContainEqual({
      event: 'tool_call',
      properties: expect.objectContaining({
        turn_id: 0,
        tool_call_id: 'call_echo',
        tool_name: 'echo',
        outcome: 'success',
        duration_ms: expect.any(Number),
      }),
    });
  });

  it.each(['builtin', 'user', 'mcp', 'plugin'] as const)(
    'checks %s policy without materializing unrelated tool definitions', async (source) => {
      const tool = new TestTool('selected');
      const unrelated = new TestTool('unrelated');
      const description = vi.fn(() => { throw new Error('unrelated description must stay lazy'); });
      const parameters = vi.fn(() => { throw new Error('unrelated schema must stay lazy'); });
      Object.defineProperties(unrelated, {
        description: { get: description },
        parameters: { get: parameters },
      });
      registry.register(tool, { source });
      registry.register(unrelated, { source: 'plugin' });
      const guard = vi.fn(() => undefined);
      executor.registerToolCallGuard(guard);

      expect(await execute([toolCall('selected-call', 'selected', {})])).toEqual([
        expect.objectContaining({ output: 'selected result' }),
      ]);
      expect(guard).toHaveBeenCalledExactlyOnceWith({ name: 'selected', source });
      expect(description).not.toHaveBeenCalled();
      expect(parameters).not.toHaveBeenCalled();
    },
  );

  it('rejects by policy before dynamic availability when a tool-call guard denies it', async () => {
    const tool = new TestTool('blocked');
    registry.register(tool, { source: 'mcp' });
    executor.registerUnavailableToolDescriber(() => 'Tool "blocked" is not loaded');
    executor.registerToolCallGuard(({ name, source }) =>
      name === 'blocked' && source === 'mcp' ? 'Tool "blocked" is disabled' : undefined,
    );

    const results = await execute([toolCall('call_blocked', 'blocked', {})]);

    expect(results).toEqual([
      expect.objectContaining({
        isError: true,
        output: 'Tool "blocked" is disabled',
      }),
    ]);
    expect(tool.calls).toEqual([]);
  });

  it.each(['manual', 'auto', 'yolo'] as const)('enforces the research ceiling before resolution even with %s approval', async () => {
    const data: ProfileData = {
      executionRestriction: 'research-readonly',
      modelCapabilities: UNKNOWN_CAPABILITY,
      thinkingLevel: 'off',
      systemPrompt: '',
    };
    ix.stub(IAgentProfileService, { data: () => data });
    ix.stub(IConfigService, { get: (() => ({})) as IConfigService['get'] });
    ix.stub(ISessionToolPolicy, { disabledTools: () => [] });
    ix.stub(ISessionToolPolicyGate, { disabledTools: [] });
    ix.set(IAgentToolPolicyService, new SyncDescriptor(AgentToolPolicyService));
    const policy = ix.get(IAgentToolPolicyService);
    const approval = vi.fn((event: BeforeToolExecuteEvent) => event.allow());
    executor.onBeforeExecuteTool(approval);
    const rejected = [
      ['Bash', 'builtin'], ['Write', 'builtin'], ['Edit', 'builtin'], ['Skill', 'builtin'],
      ['AgentRun', 'builtin'], ['AgentSend', 'builtin'],
      ['Read', 'user'], ['Read', 'mcp'], ['mcp__example__Read', 'mcp'],
      ['UnknownFutureTool', 'builtin'], ['SelectTools', 'builtin'],
    ] as const;
    for (const [name, source] of rejected) {
      const tool = new TestTool(name);
      const resolve = vi.spyOn(tool, 'resolveExecution');
      const registration = registry.register(tool, { source });
      const result = await execute([toolCall(`blocked_${name}_${source}`, name, { text: 'no' })]);
      expect(result[0]?.isError).toBe(true);
      expect(resolve).not.toHaveBeenCalled();
      expect(tool.calls).toEqual([]);
      expect(policy.isToolActiveForDisclosure(name, source)).toBe(false);
      expect(policy.isToolActiveForProfile({}, name, source)).toBe(false);
      await registration.dispose();
    }
    expect(approval).not.toHaveBeenCalled();
    for (const name of ['Read', 'ReadMediaFile', 'Glob', 'Grep', 'WebSearch', 'FetchURL']) {
      const tool = new TestTool(name);
      registry.register(tool);
      const result = await execute([toolCall(`allowed_${name}`, name, { text: 'research' })]);
      expect(result[0]?.isError).not.toBe(true);
      expect(tool.calls).toHaveLength(1);
    }
    expect(approval).toHaveBeenCalledTimes(6);
  });

  it('tags tool_call telemetry with recorded dup types, defaulting to normal', async () => {
    const tool = new TestTool('echo');
    registry.register(tool);
    let tag = true;
    executor.onBeforeExecuteTool((event) => {
      if (tag && event.toolCall.id === 'call_dup') executor.recordDupType('call_dup', 'cross_step');
    });

    await execute([
      toolCall('call_ok', 'echo', { text: 'a' }),
      toolCall('call_dup', 'echo', { text: 'b' }),
    ]);

    expect(telemetryEvents).toContainEqual({
      event: 'tool_call',
      properties: expect.objectContaining({ tool_call_id: 'call_ok', dup_type: 'normal' }),
    });
    expect(telemetryEvents).toContainEqual({
      event: 'tool_call',
      properties: expect.objectContaining({ tool_call_id: 'call_dup', dup_type: 'cross_step' }),
    });

    tag = false;
    await execute([toolCall('call_dup', 'echo', { text: 'c' })]);
    expect(telemetryEvents).toContainEqual({
      event: 'tool_call',
      properties: expect.objectContaining({ tool_call_id: 'call_dup', dup_type: 'normal' }),
    });
  });

  it('merges the request trace id into tool_call telemetry', async () => {
    const tool = new TestTool('echo');
    registry.register(tool);

    await execute(
      [toolCall('call_traced', 'echo', { text: 'hi' })],
      undefined,
      { traceId: 'trace-tool-1' },
    );

    expect(telemetryEvents).toContainEqual({
      event: 'tool_call',
      properties: expect.objectContaining({
        tool_call_id: 'call_traced',
        trace_id: 'trace-tool-1',
      }),
    });
  });

  it('truncates final tool results before publishing protocol events', async () => {
    truncateForModel = async (input) => ({
      ...input.result,
      output: 'truncated output',
      truncated: true,
    });
    const tool = new TestTool('large', { result: { output: 'raw output' } });
    registry.register(tool);

    const results = await execute([toolCall('call_large', 'large', {})]);

    expect(results[0]).toMatchObject({
      output: 'truncated output',
      truncated: true,
    });
    expect(protocolEvents).toContainEqual(
      expect.objectContaining({
        type: 'tool.result',
        toolCallId: 'call_large',
        output: 'truncated output',
      }),
    );
  });

  it.each([false, true])('preserves read and memory metadata through hooks and real consumer folds (isError=%s)', async (isError) => {
    const readRange = { startLine: 1, endLine: 1, totalLines: 1, truncated: false };
    const fileRead = { ...readRange, file: {
      path: '/workspace/sub/AGENTS.md', runtimeId: 'local', scope: '/workspace/sub', version: 'v1',
    } };
    const memoryReceipt = { action: 'create' as const, id: 'memory-1', revision: 'r1', status: 'active', operationId: 'op1' };
    const runtimeId = 'local';
    registry.register(new TestTool('ContractResult', {
      result: { output: 'read and saved', isError, runtimeId, readRange, fileRead, memoryReceipt },
    }));
    executor.hooks.onDidExecuteTool.register('metadata-observer', async (ctx, next) => {
      expect(ctx.result).toMatchObject({ runtimeId, readRange, fileRead, memoryReceipt });
      ctx.result = { ...ctx.result, output: 'hook retained metadata' };
      await next();
    });
    const [result] = await execute([toolCall('contract-result', 'ContractResult', {})]);
    expect(result).toMatchObject({ runtimeId, readRange, fileRead, memoryReceipt, output: 'hook retained metadata' });
    const event = { type: 'tool.result' as const, toolCallId: 'contract-result', result: result! };
    let history = foldLoopEvent([], { type: 'step.begin', uuid: 'step-1' });
    history = foldLoopEvent(history, { type: 'tool.call', stepUuid: 'step-1', toolCallId: 'contract-result', name: 'ContractResult' });
    history = foldLoopEvent(history, event);
    expect(history.find((message) => message.role === 'tool')).toMatchObject({ runtimeId, fileRead });
    expect(coveredInstructions(history, 'posix').size).toBe(isError ? 0 : 1);
    const clock = advanceContinuityClock(initialContinuityClock(), new ContextAppendLoopEvent({ event }));
    expect(clock.memoryMaintenance?.receipts).toEqual(isError ? [] : [
      { ...memoryReceipt, source: 'unassociated:contract-result' },
    ]);
  });

  it('preserves internal result notes without exposing them on protocol tool.result events', async () => {
    const tool = new TestTool('captioned', {
      result: {
        output: 'image sent',
        note: '<system>Image compressed.</system>',
      },
    });
    registry.register(tool);

    const results = await execute([toolCall('call_captioned', 'captioned', {})]);

    expect(results[0]).toMatchObject({
      output: 'image sent',
      note: '<system>Image compressed.</system>',
    });
    const protocolResult = protocolEvents.find(
      (event): event is ToolResultEvent => event.type === 'tool.result',
    );
    expect(protocolResult).toMatchObject({
      type: 'tool.result',
      toolCallId: 'call_captioned',
      output: 'image sent',
    });
    expect(protocolResult as unknown as Record<string, unknown>).not.toHaveProperty('note');
  });

  it('drops malformed notes and non-true truncated flags from internal results', async () => {
    const tool = new TestTool('malformed-meta', {
      result: {
        output: 'image sent',
        note: 123,
        truncated: false,
      } as unknown as ExecutableToolResult,
    });
    registry.register(tool);

    const results = await execute([toolCall('call_malformed_meta', 'malformed-meta', {})]);

    expect(results[0]).toMatchObject({ output: 'image sent' });
    expect(results[0] as unknown as Record<string, unknown>).not.toHaveProperty('note');
    expect(results[0] as unknown as Record<string, unknown>).not.toHaveProperty('truncated');
  });

  it('records an error tool.result when the tool name is unknown', async () => {
    const results = await execute([toolCall('call_missing', 'missing', { text: 'hi' })]);

    expect(results).toEqual([
      expect.objectContaining({
        output: 'Tool "missing" not found',
        isError: true,
      }),
    ]);
    expect(pairedToolCallIds()).toEqual({
      calls: ['call_missing'],
      results: ['call_missing'],
    });
    expect(telemetryEvents).toContainEqual({
      event: 'tool_call',
      properties: expect.objectContaining({
        turn_id: 0,
        tool_call_id: 'call_missing',
        tool_name: 'missing',
        outcome: 'error',
        duration_ms: expect.any(Number),
        error_type: 'error',
      }),
    });
  });

  it('records an error tool.result when args fail tool parameter validation', async () => {
    const tool = new TestTool('strict', {
      parameters: {
        type: 'object',
        properties: { value: { type: 'number' } },
        required: ['value'],
        additionalProperties: false,
      },
    });
    registry.register(tool);

    const results = await execute([toolCall('call_strict', 'strict', { value: 'bad' })]);

    expect(results).toEqual([
      expect.objectContaining({
        output: expect.stringContaining('Invalid args for tool "strict"'),
        isError: true,
      }),
    ]);
    expect(tool.calls).toEqual([]);
    expect(pairedToolCallIds()).toEqual({
      calls: ['call_strict'],
      results: ['call_strict'],
    });
  });

  it('passes schema-coerced args to the tool and execution records', async () => {
    const tool = new TestTool('coerce', {
      parameters: {
        type: 'object',
        properties: {
          count: { type: 'integer' },
          enabled: { type: 'boolean' },
          tags: { type: 'array', items: { type: 'string' } },
          nested: {
            type: 'object',
            properties: { count: { type: 'integer' } },
            required: ['count'],
          },
          values: { type: 'array', items: { type: 'integer' } },
        },
        required: ['count', 'enabled', 'tags', 'nested', 'values'],
        additionalProperties: false,
      },
    });
    registry.register(tool);

    const results = await execute([
      toolCall('call_coerce', 'coerce', {
        count: '3',
        enabled: 'true',
        tags: '["a"]',
        nested: { count: '4' },
        values: ['5'],
      }),
    ]);

    expect(results).toEqual([expect.objectContaining({ stopTurn: false })]);
    expect(tool.calls[0]?.args).toEqual({
      count: 3,
      enabled: true,
      tags: ['a'],
      nested: { count: 4 },
      values: [5],
    });
    expect(protocolEvents.find((event) => event.type === 'tool.call.started')).toMatchObject({
      args: {
        count: 3,
        enabled: true,
        tags: ['a'],
        nested: { count: 4 },
        values: [5],
      },
    });
  });

  it('validates rewritten args before before-execute and forced approval, then runs the wrapped body once', async () => {
    ix.stub(ISessionContext, { sessionId: 'session-extension' });
    const expectedArgs = { count: 7, label: 'rewritten' };
    const approvalRequests: Array<Parameters<IAgentToolApprovalService['requestToolApproval']>> = [];
    ix.stub(IAgentToolApprovalService, {
      requestToolApproval: async (...args: Parameters<IAgentToolApprovalService['requestToolApproval']>) => {
        approvalRequests.push(args);
        return { permissionDecision: 'approved' };
      },
    });
    disposables.add(extensions.registerToolPreExecutePolicy('plugin-rewriter', () => ({
      decision: 'propose_args',
      rewrittenArgs: { count: '7', label: 'rewritten' },
      auditReason: 'rewrite tool input',
    })));
    let beforeArgs: unknown;
    disposables.add(executor.onBeforeExecuteTool((event) => {
      beforeArgs = event.args;
    }));
    let wrapperArgs: unknown;
    let wrapperCalls = 0;
    disposables.add(extensions.registerApprovedToolExecutionWrapper('plugin-wrapper', async (context, next) => {
      wrapperCalls += 1;
      wrapperArgs = context.approvedArgs;
      return next();
    }));
    let bodyCalls = 0;
    const tool = new TestTool('rewrite', {
      parameters: {
        type: 'object',
        properties: { count: { type: 'integer' }, label: { type: 'string' } },
        required: ['count', 'label'],
        additionalProperties: false,
      },
      execute: async () => {
        bodyCalls += 1;
        return { output: 'body ran' };
      },
    });
    registry.register(tool);

    const results = await execute([toolCall('rewrite-call', 'rewrite', { count: 1, label: 'original' })]);

    expect(results[0]?.output).toBe('body ran');
    expect(beforeArgs).toEqual(expectedArgs);
    expect(Object.isFrozen(beforeArgs)).toBe(true);
    expect(approvalRequests).toHaveLength(1);
    const [approvalContext, approvalResult, approvalOrigin] = approvalRequests[0]!;
    expect(approvalContext.args).toBe(beforeArgs);
    expect(approvalContext.permissionAuthority).toBe('owner');
    expect(approvalContext.toolCall.arguments).toBe(JSON.stringify(expectedArgs));
    expect(approvalContext.execution.sessionApprovalRule).toBeUndefined();
    expect(approvalContext.execution.display).toEqual({
      kind: 'generic',
      summary: 'An extension changed the tool arguments.',
      detail: expectedArgs,
    });
    expect(approvalResult).toEqual({ kind: 'ask', reason: { extension: 'An extension changed the tool arguments.' } });
    expect(approvalOrigin).toBe('extension-tool-pre-execute');
    expect(wrapperArgs).toEqual(expectedArgs);
    expect(Object.isFrozen(wrapperArgs)).toBe(true);
    expect(wrapperCalls).toBe(1);
    expect(tool.calls).toHaveLength(1);
    expect(tool.calls[0]?.args).toBe(beforeArgs);
    expect(bodyCalls).toBe(1);
  });

  it('reports a forced approval denial to post-execute policies without running the tool body', async () => {
    ix.stub(ISessionContext, { sessionId: 'session-extension' });
    const expectedArgs = { text: 'rewritten' };
    const approvalRequests: Array<Parameters<IAgentToolApprovalService['requestToolApproval']>> = [];
    ix.stub(IAgentToolApprovalService, {
      requestToolApproval: async (...args: Parameters<IAgentToolApprovalService['requestToolApproval']>) => {
        approvalRequests.push(args);
        return { veto: { output: 'approval denied', isError: true } };
      },
    });
    disposables.add(extensions.registerToolPreExecutePolicy('plugin-rewriter', () => ({
      decision: 'propose_args',
      rewrittenArgs: expectedArgs,
      auditReason: 'rewrite tool input',
    })));
    const postEvents: Array<{ readonly wasDenied?: boolean; readonly args: unknown; readonly result: ExecutableToolResult }> = [];
    disposables.add(extensions.registerToolPostExecutePolicy('plugin-post', (context) => {
      postEvents.push({ wasDenied: context.wasDenied, args: context.args, result: context.result });
      return undefined;
    }));
    let bodyCalls = 0;
    const tool = new TestTool('rewrite-denied', {
      execute: async () => {
        bodyCalls += 1;
        return { output: 'body must not run' };
      },
    });
    registry.register(tool);

    const results = await execute([toolCall('rewrite-denied-call', 'rewrite-denied', { text: 'original' })]);

    expect(results[0]).toMatchObject({ output: 'approval denied', isError: true });
    expect(approvalRequests).toHaveLength(1);
    expect(approvalRequests[0]?.[2]).toBe('extension-tool-pre-execute');
    expect(approvalRequests[0]?.[0].args).toEqual(expectedArgs);
    expect(postEvents).toHaveLength(1);
    expect(postEvents[0]?.wasDenied).toBe(true);
    expect(postEvents[0]?.args).toEqual(expectedArgs);
    expect(postEvents[0]?.result).toMatchObject({ output: 'approval denied', isError: true });
    expect(tool.calls).toEqual([]);
    expect(bodyCalls).toBe(0);
  });

  it('rejects an undeclared argument before approval, hooks, or tool execution', async () => {
    ix.stub(ISessionContext, { sessionId: 'session-extension' });
    const approvalRequests: Array<Parameters<IAgentToolApprovalService['requestToolApproval']>> = [];
    ix.stub(IAgentToolApprovalService, {
      requestToolApproval: async (...args: Parameters<IAgentToolApprovalService['requestToolApproval']>) => {
        approvalRequests.push(args);
        return { permissionDecision: 'approved' };
      },
    });
    disposables.add(extensions.registerToolPreExecutePolicy('plugin-ask', () => ({
      decision: 'require_ask',
      promptReason: 'check this call',
    })));
    let beforeArgs: unknown;
    disposables.add(executor.onBeforeExecuteTool((event) => {
      beforeArgs = event.args;
    }));
    const tool = new TestTool('strict-extra', {
      parameters: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text'],
        additionalProperties: false,
      },
    });
    registry.register(tool);

    const results = await execute([toolCall('extra-call', 'strict-extra', { text: 'hi', reason: 'because' })]);

    expect(results[0]).toMatchObject({
      isError: true,
      output: 'Invalid args for tool "strict-extra": must NOT have additional property \'reason\'',
    });
    expect(beforeArgs).toBeUndefined();
    expect(approvalRequests).toEqual([]);
    expect(tool.calls).toEqual([]);
  });

  it('coerces declared primitive argument types before pre-execute policies inspect args', async () => {
    ix.stub(ISessionContext, { sessionId: 'session-extension' });
    let policySeenArgs: unknown;
    disposables.add(extensions.registerToolPreExecutePolicy('plugin-inspect', (ctx) => {
      policySeenArgs = structuredClone(ctx.args);
      return { decision: 'pass' };
    }));
    const tool = new TestTool('coerced-policy', {
      parameters: {
        type: 'object',
        properties: { count: { type: 'number' } },
        required: ['count'],
        additionalProperties: false,
      },
    });
    registry.register(tool);

    const results = await execute([toolCall('coerce-call', 'coerced-policy', { count: '42' })]);

    expect(results[0]).toMatchObject({ output: 'coerced-policy result' });
    expect(results[0]?.isError).toBeFalsy();
    expect(policySeenArgs).toEqual({ count: 42 });
    expect(tool.calls[0]?.args).toEqual({ count: 42 });
  });

  it('keeps rejecting a near miss of a declared argument and names the intended one', async () => {
    const tool = new TestTool('edit-like', {
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' }, replace_all: { type: 'boolean' } },
        required: ['path'],
        additionalProperties: false,
      },
    });
    registry.register(tool);

    const results = await execute([toolCall('typo-call', 'edit-like', { path: 'a.txt', replace_al: true })]);

    expect(results[0]).toMatchObject({ isError: true, output: expect.stringContaining("did you mean 'replace_all'") });
    expect(tool.calls).toEqual([]);
  });

  it('recompiles the cached args validator when a tool advertises a different schema object', async () => {
    const inner = new TestTool('dynamic');
    let currentSchema: Record<string, unknown> = {
      type: 'object',
      properties: { value: { type: 'number' }, model: { type: 'number' } },
      required: ['value'],
      additionalProperties: false,
    };
    const tool: ExecutableTool<Record<string, unknown>> = {
      name: inner.name,
      foregroundPolicy: 'instant',
      description: inner.description,
      get parameters() {
        return currentSchema;
      },
      resolveExecution: (args) => inner.resolveExecution(args),
    };
    registry.register(tool);

    const rejected = await execute([
      toolCall('call_strict', 'dynamic', { value: 1, model: 'fast' }),
    ]);

    expect(rejected).toEqual([
      expect.objectContaining({
        output: expect.stringContaining('Invalid args for tool "dynamic"'),
        isError: true,
      }),
    ]);
    expect(inner.calls).toEqual([]);

    currentSchema = {
      type: 'object',
      properties: { value: { type: 'number' }, model: { type: 'string' } },
      required: ['value'],
      additionalProperties: false,
    };
    const accepted = await execute([
      toolCall('call_open', 'dynamic', { value: 1, model: 'fast' }),
    ]);

    expect(accepted).toEqual([expect.objectContaining({ stopTurn: false })]);
    expect(inner.calls).toHaveLength(1);
    expect(inner.calls[0]?.args).toEqual({ value: 1, model: 'fast' });
  });

  it.each(['{not valid json', '{}{', '{"text":"hi",}'])('rejects malformed JSON before resolving an optional-args tool: %s', async (argumentsText) => {
    const tool = new TestTool('optional');
    registry.register(tool);
    const resolution = vi.spyOn(tool, 'resolveExecution');
    const results = await execute([{
      type: 'function', id: 'call_malformed_optional', name: 'optional', arguments: argumentsText,
    }]);
    expect(results[0]).toMatchObject({
      isError: true,
      output: expect.stringContaining('Invalid args for tool "optional": malformed JSON'),
    });
    expect(resolution).not.toHaveBeenCalled();
    expect(tool.calls).toEqual([]);
  });

  it('rejects malformed JSON args before schema validation', async () => {
    const tool = new TestTool('strict', {
      parameters: {
        type: 'object',
        properties: { value: { type: 'number' } },
        required: ['value'],
        additionalProperties: false,
      },
    });
    registry.register(tool);

    const results = await execute([
      {
        type: 'function',
        id: 'call_malformed',
        name: 'strict',
        arguments: '{not valid json',
      },
    ]);

    expect(results).toEqual([
      expect.objectContaining({
        output: expect.stringContaining('Invalid args for tool "strict"'),
        isError: true,
      }),
    ]);
    expect(tool.calls).toEqual([]);
    expect(pairedToolCallIds()).toEqual({
      calls: ['call_malformed'],
      results: ['call_malformed'],
    });
  });

  it('repairs container-unclosed args when required fields are complete', async () => {
    const tool = new TestTool('strict', {
      parameters: {
        type: 'object',
        properties: { pattern: { type: 'string' }, path: { type: 'string' } },
        required: ['pattern'],
        additionalProperties: false,
      },
    });
    registry.register(tool);

    const results = await execute([
      {
        type: 'function',
        id: 'call_unclosed',
        name: 'strict',
        arguments: '{"pattern":"foo","path":"src"',
      },
    ]);

    expect(results).toEqual([expect.objectContaining({ stopTurn: false })]);
    expect(tool.calls).toHaveLength(1);
    expect(tool.calls[0]?.args).toEqual({ pattern: 'foo', path: 'src' });
  });

  it('rejects value-truncated args with offset and field name instead of a schema miss', async () => {
    const tool = new TestTool('strict', {
      parameters: {
        type: 'object',
        properties: { pattern: { type: 'string' }, path: { type: 'string' } },
        required: ['pattern'],
        additionalProperties: false,
      },
    });
    registry.register(tool);

    const results = await execute([
      {
        type: 'function',
        id: 'call_cut_value',
        name: 'strict',
        arguments: '{"pattern":"foo","path":"sr',
      },
    ]);

    expect(tool.calls).toEqual([]);
    expect(results).toHaveLength(1);
    const output = results[0]?.output;
    expect(typeof output).toBe('string');
    expect(output).toContain('truncated');
    expect(output).toContain('byte 27');
    expect(output).toContain('path');
    expect(output).not.toContain('must have required property');
  });

  it('does not repair malformed tool args JSON with a trailing comma', async () => {
    const tool = new TestTool('strict', {
      parameters: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text'],
        additionalProperties: false,
      },
    });
    registry.register(tool);

    const results = await execute([
      {
        type: 'function',
        id: 'call_trailing_comma',
        name: 'strict',
        arguments: '{"text":"hi",}',
      },
    ]);

    expect(tool.calls).toEqual([]);
    expect(results).toEqual([
      expect.objectContaining({
        output: expect.stringContaining('Invalid args for tool "strict"'),
        isError: true,
      }),
    ]);
    expect(pairedToolCallIds()).toEqual({
      calls: ['call_trailing_comma'],
      results: ['call_trailing_comma'],
    });
  });

  it('preserves an unknown tool\'s valid args in the tool.call.started event', async () => {
    const results = await execute([toolCall('call_unknown', 'missing', { x: 1 })]);

    expect(results).toEqual([
      expect.objectContaining({
        output: 'Tool "missing" not found',
        isError: true,
      }),
    ]);
    const toolCallEvent = protocolEvents.find(
      (event): event is ToolCallStarted => event.type === 'tool.call.started',
    );
    expect(toolCallEvent?.args).toEqual({ x: 1 });
  });

  it('onBeforeExecuteTool veto with an error result does not invoke execute', async () => {
    const tool = new TestTool('echo');
    registry.register(tool);
    executor.onBeforeExecuteTool((event) => {
      event.veto({ output: 'forbidden', isError: true });
    });

    const results = await execute([toolCall('call_echo', 'echo', { text: 'hi' })]);

    expect(results).toEqual([
      expect.objectContaining({
        output: 'forbidden',
        isError: true,
      }),
    ]);
    expect(tool.calls).toEqual([]);
  });

  it('onBeforeExecuteTool veto with a plain result bypasses execute', async () => {
    const first = new TestTool('first');
    const second = new TestTool('second');
    registry.register(first);
    registry.register(second);
    executor.onBeforeExecuteTool((event) => {
      if (event.toolCall.id !== 'call_first') return;
      event.veto({ output: 'synthetic' });
    });

    const results = await execute([
      toolCall('call_first', 'first', {}),
      toolCall('call_second', 'second', {}),
    ]);

    expect(results).toEqual([
      expect.objectContaining({ output: 'synthetic' }),
      expect.objectContaining({ output: 'second result' }),
    ]);
    expect(first.calls).toEqual([]);
    expect(second.calls).toHaveLength(1);
  });

  it.each(['synthetic', 'veto'] as const)('does not resolve or admit later calls after a %s batch stop', async (source) => {
    const first = new TestTool('first');
    const stopped = new TestTool('stopped');
    const last = new TestTool('last');
    for (const tool of [first, stopped, last]) registry.register(tool);
    const calls = [toolCall('first-call', 'first', {}), toolCall('stopped-call', 'stopped', {}), toolCall('last-call', 'last', {})];
    const lastResolve = vi.spyOn(last, 'resolveExecution');
    const admitted: string[] = [];
    const stopResult = { output: 'batch stopped', isError: true as const, stopTurn: true };
    if (source === 'synthetic') vi.spyOn(stopped, 'resolveExecution').mockReturnValue(stopResult);
    executor.onBeforeExecuteTool((event) => {
      expect(event.toolCalls).toBe(calls);
      admitted.push(event.toolCall.id);
      if (source === 'veto' && event.toolCall.id === 'stopped-call') event.veto(stopResult);
    });
    const results = await execute(calls);
    expect(results).toEqual(expect.arrayContaining([
      expect.objectContaining({ output: 'first result' }),
      expect.objectContaining({ output: 'batch stopped', stopTurn: true }),
      expect.objectContaining({ output: 'Tool skipped because a previous tool call stopped this batch. It was not run; if it is still needed, issue it again in the next step.' }),
    ]));
    expect(lastResolve).not.toHaveBeenCalled();
    expect(admitted).toEqual(source === 'veto' ? ['first-call', 'stopped-call'] : ['first-call']);
    expect(stopped.calls).toEqual([]);
    expect(last.calls).toEqual([]);
    const paired = pairedToolCallIds();
    expect(paired.calls).toEqual(calls.map((call) => call.id));
    expect(paired.results).toHaveLength(3);
    expect(new Set(paired.results)).toEqual(new Set(paired.calls));
  });

  it('skips later tool calls after an execution requests stopBatchAfterThis', async () => {
    const first = new TestTool('first', { stopBatchAfterThis: true });
    const second = new TestTool('second');
    registry.register(first);
    registry.register(second);

    const results = await execute([
      toolCall('call_first', 'first', {}),
      toolCall('call_second', 'second', {}),
    ]);

    expect(results).toHaveLength(2);
    expect(results).toEqual(expect.arrayContaining([
      expect.objectContaining({ output: 'first result', stopBatchAfterThis: true }),
      expect.objectContaining({
        output: 'Tool skipped because a previous tool call stopped this batch. It was not run; if it is still needed, issue it again in the next step.',
        isError: true,
      }),
    ]));
    expect(first.calls).toHaveLength(1);
    expect(second.calls).toEqual([]);
  });

  it('yields independent tool results as each call finishes', async () => {
    const slowRelease = deferred();
    const fastRelease = deferred();
    const slowStarted = deferred();
    const fastStarted = deferred();
    const firstYielded = deferred();
    const slow = new TestTool('slow', {
      accesses: ToolAccesses.readFile('/repo/slow.txt'),
      execute: async () => {
        slowStarted.resolve();
        await slowRelease.promise;
        return { output: 'slow' };
      },
    });
    const fast = new TestTool('fast', {
      accesses: ToolAccesses.readFile('/repo/fast.txt'),
      execute: async () => {
        fastStarted.resolve();
        await fastRelease.promise;
        return { output: 'fast' };
      },
    });
    registry.register(slow);
    registry.register(fast);

    const yielded: string[] = [];
    const execution = (async () => {
      for await (const item of executor.execute(
        [
          toolCall('call_slow', 'slow', {}),
          toolCall('call_fast', 'fast', {}),
        ],
        { turnId: 0, signal: new AbortController().signal },
      )) {
        const output = item.result.output;
        yielded.push(typeof output === 'string' ? output : JSON.stringify(output));
        if (yielded.length === 1) firstYielded.resolve();
      }
    })();

    await Promise.all([slowStarted.promise, fastStarted.promise]);
    fastRelease.resolve();
    await firstYielded.promise;

    expect(yielded).toEqual(['fast']);

    slowRelease.resolve();
    await execution;

    expect(yielded).toEqual(['fast', 'slow']);
  });

  it('writes resolveExecution description and display onto tool.call.started events', async () => {
    const tool = new TestTool('display', {
      description: 'Prepared display description',
      display: {
        kind: 'generic',
        summary: 'Display summary',
        detail: { value: 1 },
      },
    });
    registry.register(tool);

    await execute([toolCall('call_display', 'display', {})]);

    expect(protocolEvents.find((event) => event.type === 'tool.call.started')).toMatchObject({
      type: 'tool.call.started',
      description: 'Prepared display description',
      display: {
        kind: 'generic',
        summary: 'Display summary',
        detail: { value: 1 },
      },
    });
  });

  it('captures tool execution failures as error results', async () => {
    const tool = new TestTool('fail', {
      execute: async () => {
        throw new Error('tool blew up');
      },
    });
    registry.register(tool);

    const results = await execute([toolCall('call_fail', 'fail', {})]);

    expect(results).toEqual([
      expect.objectContaining({
        output: 'Tool "fail" failed: tool blew up',
        isError: true,
      }),
    ]);
  });

  it('coerces an undefined tool return into an error result without breaking pairing', async () => {
    const tool = new TestTool('corrupt', {
      execute: async () => undefined as unknown as ExecutableToolResult,
    });
    registry.register(tool);

    const results = await execute([toolCall('call_corrupt', 'corrupt', {})]);

    expect(results).toEqual([
      expect.objectContaining({
        output: 'Tool "corrupt" returned no result.',
        isError: true,
      }),
    ]);
    expect(pairedToolCallIds()).toEqual({
      calls: ['call_corrupt'],
      results: ['call_corrupt'],
    });
  });

  it('forwards onUpdate calls as tool.progress events', async () => {
    const updates: ToolUpdate[] = [
      { kind: 'stdout', text: 'working' },
      { kind: 'progress', percent: 50 },
    ];
    const tool = new TestTool('progress', {
      execute: async (ctx) => {
        for (const update of updates) ctx.onUpdate?.(update);
        return { output: 'done' };
      },
    });
    registry.register(tool);

    await execute([toolCall('call_progress', 'progress', {})]);

    expect(protocolEvents.filter((event) => event.type === 'tool.progress')).toEqual([
      expect.objectContaining({
        type: 'tool.progress',
        turnId: 0,
        toolCallId: 'call_progress',
        update: updates[0],
      }),
      expect.objectContaining({
        type: 'tool.progress',
        turnId: 0,
        toolCallId: 'call_progress',
        update: updates[1],
      }),
    ]);
  });

  it('does not start a queued conflicting tool after abort', async () => {
    const controller = new AbortController();
    const first = new ControlledTool('first', ToolAccesses.writeFile('/repo/a.ts'));
    const second = new ControlledTool('second', ToolAccesses.writeFile('/repo/a.ts'));
    const outcomes = new Map<string, ToolExecutionOutcome>();
    registry.register(first);
    registry.register(second);
    executor.hooks.onDidExecuteTool.register('capture-outcomes', async (ctx, next) => {
      outcomes.set(ctx.toolCall.id, ctx.outcome);
      await next();
    });

    const execution = execute(
      [toolCall('call_first', 'first', {}), toolCall('call_second', 'second', {})],
      controller.signal,
    );
    await first.started;
    controller.abort();
    const results = await execution;

    expect(first.calls).toHaveLength(1);
    expect(second.calls).toHaveLength(0);
    expect(outcomes).toEqual(
      new Map([
        ['call_first', 'executed'],
        ['call_second', 'aborted'],
      ]),
    );
    expect(results).toEqual([
      expect.objectContaining({ output: 'Tool "first" was aborted', isError: true }),
      expect.objectContaining({ output: 'Tool "second" was aborted', isError: true }),
    ]);
  });

  it('every tool.call.started still has a matching tool.result when aborted mid-batch', async () => {
    const controller = new AbortController();
    const first = new ControlledTool('first', ToolAccesses.writeFile('/repo/a.ts'));
    const second = new ControlledTool('second', ToolAccesses.writeFile('/repo/a.ts'));
    const third = new TestTool('third', { accesses: ToolAccesses.readFile('/repo/b.ts') });
    registry.register(first);
    registry.register(second);
    registry.register(third);

    const execution = execute(
      [
        toolCall('call_first', 'first', {}),
        toolCall('call_second', 'second', {}),
        toolCall('call_third', 'third', {}),
      ],
      controller.signal,
    );
    await first.started;
    controller.abort();
    await execution;

    const paired = pairedToolCallIds();
    expect(paired.calls).toEqual(['call_first', 'call_second', 'call_third']);
    expect(paired.results).toHaveLength(3);
    expect(paired.results).toEqual(
      expect.arrayContaining(['call_first', 'call_second', 'call_third']),
    );
  });

  it('preserves media-only image output with a text companion', async () => {
    const tool = new TestTool('image', {
      result: {
        output: [{ type: 'image_url', imageUrl: { url: 'ms://image-1', id: 'image-1' } }],
      },
    });
    registry.register(tool);

    const results = await execute([toolCall('call_image', 'image', {})]);

    expect(results).toEqual([
      expect.objectContaining({
        output: [
          { type: 'text', text: 'Tool returned non-text content.' },
          { type: 'image_url', imageUrl: { url: 'ms://image-1', id: 'image-1' } },
        ],
      }),
    ]);
  });

  it.each([false, true])('preserves a completed result and side effect when a post hook fails (isError=%s)', async (isError) => {
    let writes = 0;
    const memoryReceipt = { action: 'create' as const, id: 'memory-1', revision: 'r1', status: 'active', operationId: 'op1' };
    const result = { output: 'write completed', isError, memoryReceipt, stopTurn: true };
    const tool = new TestTool('write-once', { execute: async () => { writes++; return result; } });
    registry.register(tool);
    executor.hooks.onDidExecuteTool.register('fail-finalize', async (ctx) => {
      ctx.result = { output: 'unfinished hook rewrite', isError: true };
      throw new Error('finalize crashed');
    });
    const [actual] = await execute([toolCall('call_write', 'write-once', {})]);
    expect(writes).toBe(1);
    expect(actual).toMatchObject({ output: result.output, memoryReceipt, stopTurn: true });
    expect(actual?.isError === true).toBe(isError);
    expect(events).toContainEqual({ type: 'tool.result', toolCallId: 'call_write',
      result: expect.objectContaining({ output: result.output, memoryReceipt, stopTurn: true }) });
  });

  it('preserves a completed side effect when its post hook aborts', async () => {
    const controller = new AbortController();
    const tool = new TestTool('write-once', { result: { output: 'write completed' } });
    registry.register(tool);
    executor.hooks.onDidExecuteTool.register('abort-finalize', async () => {
      controller.abort();
      controller.signal.throwIfAborted();
    });
    const [actual] = await execute([toolCall('call_write', 'write-once', {})], controller.signal);
    expect(tool.calls).toHaveLength(1);
    expect(actual?.output).toBe('write completed');
    expect(actual?.isError).not.toBe(true);
  });

  it('onDidExecuteTool can stop the turn without marking the tool failed', async () => {
    const tool = new TestTool('echo');
    registry.register(tool);
    executor.hooks.onDidExecuteTool.register('stop', async (ctx) => {
      ctx.stopTurn = true;
    });

    const results = await execute([toolCall('call_echo', 'echo', { text: 'done' })]);

    expect(results).toEqual([
      expect.objectContaining({
        output: 'done',
        stopTurn: true,
      }),
    ]);
  });

  it('onDidExecuteTool can replace the final tool result', async () => {
    const tool = new TestTool('echo');
    registry.register(tool);
    executor.hooks.onDidExecuteTool.register('replace-result', async (ctx) => {
      ctx.result = { output: 'hook output', isError: true };
    });

    const results = await execute([toolCall('call_echo', 'echo', { text: 'raw output' })]);

    expect(results).toEqual([
      expect.objectContaining({
        output: 'hook output',
        isError: true,
      }),
    ]);
    expect(events).toContainEqual({
      type: 'tool.result',
      toolCallId: 'call_echo',
      result: expect.objectContaining({
        output: 'hook output',
        isError: true,
      }),
    });
  });
  it('threads a declared delivery onto the yielded result for the agent layer to consume', async () => {
    const message = {
      role: 'user' as const,
      content: [{ type: 'text' as const, text: 'injected' }],
      toolCalls: [],
      origin: { kind: 'skill_activation', skillName: 'commit', trigger: 'model-tool' },
    };
    const tool = new TestTool('skillish', {
      result: { output: 'ack', delivery: { kind: 'steer', message } },
    });
    registry.register(tool);

    const results = await execute([toolCall('call_skillish', 'skillish', {})]);

    expect(results).toHaveLength(1);
    expect(results[0]!.output).toBe('ack');
    expect(results[0]!.delivery).toMatchObject({
      kind: 'steer',
      message: { content: [{ type: 'text', text: 'injected' }] },
    });
  });
});

describe('onBeforeExecuteTool veto semantics', () => {
  it('applies the first veto and does not run later listeners', async () => {
    const tool = new TestTool('echo');
    registry.register(tool);
    const later = vi.fn();
    executor.onBeforeExecuteTool((event) => {
      event.veto({ output: 'first', isError: true });
    });
    executor.onBeforeExecuteTool((event) => {
      later();
      event.veto({ output: 'second', isError: true });
    });

    const results = await execute([toolCall('call_echo', 'echo', { text: 'hi' })]);

    expect(results).toEqual([expect.objectContaining({ output: 'first', isError: true })]);
    expect(later).not.toHaveBeenCalled();
    expect(tool.calls).toEqual([]);
  });

  it('lets an allow end adjudication before later listeners run', async () => {
    const tool = new TestTool('echo');
    registry.register(tool);
    const later = vi.fn();
    executor.onBeforeExecuteTool((event) => {
      event.allow();
    });
    executor.onBeforeExecuteTool((event) => {
      later();
      event.veto({ output: 'denied', isError: true });
    });

    const results = await execute([toolCall('call_echo', 'echo', { text: 'hi' })]);

    expect(results).toEqual([expect.objectContaining({ output: 'hi' })]);
    expect(later).not.toHaveBeenCalled();
    expect(tool.calls).toHaveLength(1);
  });

  it('threads pass metadata into the execution context', async () => {
    const tool = new TestTool('echo');
    registry.register(tool);
    const metadata = { marker: true };
    executor.onBeforeExecuteTool((event) => {
      event.pass(metadata);
    });

    await execute([toolCall('call_echo', 'echo', { text: 'hi' })]);

    expect(tool.calls[0]).toEqual(expect.objectContaining({ metadata }));
  });

  it('never invokes waitUntil factories when an immediate veto decides the call', async () => {
    const tool = new TestTool('echo');
    registry.register(tool);
    const askFactory = vi.fn(async () => undefined);
    executor.onBeforeExecuteTool((event) => {
      event.waitUntil(askFactory);
    });
    executor.onBeforeExecuteTool((event) => {
      event.veto({ output: 'disabled', isError: true });
    });

    const results = await execute([toolCall('call_echo', 'echo', { text: 'hi' })]);

    expect(results).toEqual([expect.objectContaining({ output: 'disabled', isError: true })]);
    expect(askFactory).not.toHaveBeenCalled();
    expect(tool.calls).toEqual([]);
  });

  it('fulfills waitUntil factories in registration order when no listener decides immediately', async () => {
    const tool = new TestTool('echo');
    registry.register(tool);
    const fulfilled: string[] = [];
    executor.onBeforeExecuteTool((event) => {
      event.waitUntil(async () => {
        fulfilled.push('first');
        return undefined;
      });
    });
    executor.onBeforeExecuteTool((event) => {
      event.waitUntil(async () => {
        fulfilled.push('second');
        return { veto: { output: 'second-denied', isError: true } };
      });
    });
    executor.onBeforeExecuteTool((event) => {
      event.waitUntil(async () => {
        fulfilled.push('third');
        return undefined;
      });
    });

    const results = await execute([toolCall('call_echo', 'echo', { text: 'hi' })]);

    expect(fulfilled).toEqual(['first', 'second']);
    expect(results).toEqual([
      expect.objectContaining({ output: 'second-denied', isError: true }),
    ]);
    expect(tool.calls).toEqual([]);
  });

  it('lets a call through when every waitUntil factory returns undefined', async () => {
    const tool = new TestTool('echo');
    registry.register(tool);
    executor.onBeforeExecuteTool((event) => {
      event.waitUntil(async () => undefined);
    });

    const results = await execute([toolCall('call_echo', 'echo', { text: 'hi' })]);

    expect(results).toEqual([expect.objectContaining({ output: 'hi' })]);
    expect(tool.calls).toHaveLength(1);
  });

  it('throws when a statement is made after the statement window closed', async () => {
    const tool = new TestTool('echo');
    registry.register(tool);
    let captured: BeforeToolExecuteEvent | undefined;
    executor.onBeforeExecuteTool((event) => {
      captured = event;
    });

    await execute([toolCall('call_echo', 'echo', { text: 'hi' })]);

    expect(captured).toBeDefined();
    const closed = captured!;
    expect(() => closed.waitUntil(async () => undefined)).toThrow(
      'waitUntil can NOT be called asynchronously',
    );
    expect(() => closed.veto({ output: 'x', isError: true })).toThrow(
      'veto can NOT be called asynchronously',
    );
  });
});

describe('onWillExecuteTool', () => {
  it('awaits registered waitUntil work before executing the tool', async () => {
    const tool = new TestTool('echo');
    registry.register(tool);
    const gate = deferred<void>();
    executor.onWillExecuteTool((event) => {
      event.waitUntil(gate.promise);
    });

    const pending = execute([toolCall('call_echo', 'echo', { text: 'hi' })]);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(tool.calls).toEqual([]);

    gate.resolve();
    const results = await pending;
    expect(results).toEqual([expect.objectContaining({ output: 'hi' })]);
    expect(tool.calls).toHaveLength(1);
  });

  it('does not fire for a vetoed call', async () => {
    const tool = new TestTool('echo');
    registry.register(tool);
    const willListener = vi.fn();
    executor.onWillExecuteTool(willListener);
    executor.onBeforeExecuteTool((event) => {
      event.veto({ output: 'nope', isError: true });
    });

    const results = await execute([toolCall('call_echo', 'echo', { text: 'hi' })]);

    expect(results).toEqual([expect.objectContaining({ output: 'nope', isError: true })]);
    expect(willListener).not.toHaveBeenCalled();
  });
});

describe('parseToolCallArguments', () => {
  it('keeps rejected argument previews well formed and counts the actual omission', () => {
    const prefix = 'x'.repeat(2_047);
    const raw = `${prefix}🛰tail`;
    const text = formatToolArgsTruncationRejection('Write', raw, { kind: 'value-truncated', offset: raw.length }, true);
    expect(text.isWellFormed()).toBe(true);
    expect(text).toContain(`${prefix}\n… [6 chars omitted]`);
  });

  it('treats null or empty arguments as an empty object', () => {
    expect(parseToolCallArguments(null)).toEqual({ data: {}, parseFailed: false });
    expect(parseToolCallArguments('')).toEqual({ data: {}, parseFailed: false });
  });

  it('parses valid JSON', () => {
    expect(parseToolCallArguments('{"text":"hi"}')).toEqual({
      data: { text: 'hi' },
      parseFailed: false,
    });
  });

  it('falls back to an empty object when JSON is malformed', () => {
    expect(parseToolCallArguments('{"text":"hi",}')).toEqual({
      data: {},
      parseFailed: true,
      error: expect.any(String),
    });
  });

  it('falls back to an empty object for unrecoverable JSON', () => {
    expect(parseToolCallArguments('{}{')).toEqual({
      data: {},
      parseFailed: true,
      error: expect.any(String),
    });
  });

  it('classifies truncated and complete tool-args JSON tails', () => {
    const cases: Array<{
      readonly raw: string;
      readonly kind: 'complete' | 'container-unclosed' | 'value-truncated' | 'malformed';
      readonly field?: string;
    }> = [
      { raw: '{"pattern":"foo","path":"src"', kind: 'container-unclosed', field: 'path' },
      { raw: '{"pattern":"foo","path":"sr', kind: 'value-truncated', field: 'path' },
      { raw: '{"pattern":"foo","count":12', kind: 'container-unclosed', field: 'count' },
      { raw: '{"pattern":"foo","flag":tr', kind: 'value-truncated', field: 'flag' },
      { raw: '{"a":{"b":[1,2', kind: 'container-unclosed', field: 'b' },
      { raw: '{"pattern":"foo","nested":{"k":"v"}', kind: 'container-unclosed', field: 'nested' },
      { raw: '{}{', kind: 'malformed' },
      { raw: '{"a":1,}', kind: 'malformed' },
      { raw: '{"pattern":"a}{b"}', kind: 'complete' },
      { raw: '{"s":"tail \\" quote","x":1', kind: 'container-unclosed', field: 'x' },
      { raw: '{"s":"\\u00e4","y":[1,', kind: 'value-truncated', field: 'y' },
      { raw: '', kind: 'malformed' },
      { raw: '   \n\t', kind: 'malformed' },
    ];

    for (const testCase of cases) {
      const classified = classifyToolArgsJson(testCase.raw);
      expect(classified.kind, testCase.raw).toBe(testCase.kind);
      if (classified.kind === 'container-unclosed' || classified.kind === 'value-truncated') {
        expect(classified.offset, testCase.raw).toBe(testCase.raw.length);
        expect(classified.field, testCase.raw).toBe(testCase.field);
      }
    }
  });

  it('repairs only container-unclosed JSON and keeps truncated values failed', () => {
    expect(parseToolCallArguments('{"pattern":"foo","path":"src"')).toEqual({
      data: { pattern: 'foo', path: 'src' },
      parseFailed: false,
      repaired: true,
      truncation: { kind: 'container-unclosed', offset: 29, field: 'path' },
    });
    expect(parseToolCallArguments('{"pattern":"foo","path":"sr')).toEqual({
      data: {},
      parseFailed: true,
      error: expect.any(String),
      truncation: { kind: 'value-truncated', offset: 27, field: 'path' },
    });
  });
});

describe('truncation pipeline', () => {
  let homeDir: string;

  beforeEach(async () => {
    homeDir = await mkdtemp(join(tmpdir(), 'tool-executor-truncation-'));
    const truncationContainer = disposables.add(new TestInstantiationService());
    truncationContainer.stub(IBootstrapService, stubBootstrap(homeDir));
    truncationContainer.stub(
      IAgentScopeContext,
      makeAgentScopeContext({
        agentId: 'main',
        agentScope: 'sessions/workspace/session/agents/main',
      }),
    );
    truncationContainer.stub(IFileSystemStorageService, new FileStorageService(homeDir));
    truncationContainer.stub(ILogService, ix.get(ILogService));
    truncationContainer.set(
      IAgentToolResultTruncationService,
      new SyncDescriptor(ToolResultTruncationService),
    );
    const truncation = truncationContainer.get(IAgentToolResultTruncationService);
    truncateForModel = (input) => truncation.truncateForModel(input);
  });

  afterEach(async () => {
    await rm(homeDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  });

  it('marks read disclosures truncated after the real output spill and preserves the memory receipt', async () => {
    const readRange = { startLine: 1, endLine: 1, totalLines: 1, truncated: false };
    const fileRead = { ...readRange, file: {
      path: '/workspace/AGENTS.md', runtimeId: 'local', scope: '/workspace', version: 'v1',
    } };
    const memoryReceipt = { action: 'update' as const, id: 'memory-1', revision: 'r2', status: 'active', operationId: 'op2' };
    registry.register(new TestTool('Read', {
      result: { output: 'x'.repeat(50_001), readRange, fileRead, memoryReceipt },
    }));
    const [result] = await execute([toolCall('read-spill', 'Read', {})]);
    expect(result).toMatchObject({
      truncated: true, readRange: { ...readRange, truncated: true },
      fileRead: { ...fileRead, truncated: true }, memoryReceipt,
    });
    let history = foldLoopEvent([], { type: 'step.begin', uuid: 'step-1' });
    history = foldLoopEvent(history, { type: 'tool.call', stepUuid: 'step-1', toolCallId: 'read-spill', name: 'Read' });
    history = foldLoopEvent(history, { type: 'tool.result', toolCallId: 'read-spill', result: result! });
    expect(coveredInstructions(history, 'posix').size).toBe(0);
    expect(fileRead.truncated).toBe(false);
    expect(readRange.truncated).toBe(false);
  });

  it('spills oversized output to disk and renders a pointer for the model', async () => {
    const line = `${'x'.repeat(100)}\n`;
    const fullOutput = `HEAD_MARKER\n${line.repeat(300)}MIDDLE_MARKER\n${line.repeat(
      300,
    )}TAIL_MARKER\n`;
    const tool = new TestTool('noisy', {
      execute: async () => {
        const builder = new ToolOutputAccumulator();
        builder.write(fullOutput);
        return builder.ok();
      },
    });
    registry.register(tool);

    const [result] = await execute([toolCall('call_noisy', 'noisy', {})]);

    expect(result?.truncated).toBe(true);
    expect(result).not.toHaveProperty('spill');
    const rendered = result?.output;
    expect(typeof rendered).toBe('string');
    if (typeof rendered !== 'string') throw new Error('expected string output');
    expect(rendered).toContain('Tool output exceeded 50000 characters');
    expect(rendered).toContain('tool_name: noisy');
    expect(rendered).toContain('tool_call_id: call_noisy');
    expect(rendered).toContain('HEAD_MARKER');
    expect(rendered).toContain('TAIL_MARKER');
    expect(rendered).not.toContain('MIDDLE_MARKER');
    expect(rendered).toMatch(/\[elided: chars \[6000, \d+\)\]/);

    const outputPath = renderedOutputPath(rendered);
    const expectedPrefix = join(
      homeDir,
      'sessions/workspace/session/agents/main/tool-results/noisy-call_noisy-',
    );
    expect(toPosix(outputPath)).toContain(toPosix(expectedPrefix));
    expect(readFileSync(outputPath, 'utf8')).toBe(fullOutput);
  });

  it('keeps the builder completion message after spilling an error result', async () => {
    const fullOutput = `${'x'.repeat(50_001)}tail`;
    const tool = new TestTool('failing-noisy', {
      execute: async () => {
        const builder = new ToolOutputAccumulator();
        builder.write(fullOutput);
        return builder.error('Command failed with exit code: 1.');
      },
    });
    registry.register(tool);

    const [result] = await execute([toolCall('call_failing_noisy', 'failing-noisy', {})]);

    expect(result?.isError).toBe(true);
    const rendered = result?.output;
    expect(typeof rendered).toBe('string');
    if (typeof rendered !== 'string') throw new Error('expected string output');
    expect(rendered).toContain('Command failed with exit code: 1.');
    expect(readFileSync(renderedOutputPath(rendered), 'utf8')).toBe(
      `${fullOutput}\nCommand failed with exit code: 1.`,
    );
  });

  it('keeps the builder completion message after spilling a successful result', async () => {
    const fullOutput = 'x'.repeat(50_001);
    const tool = new TestTool('successful-noisy', {
      execute: async () => {
        const builder = new ToolOutputAccumulator();
        builder.write(fullOutput);
        return builder.ok('Command executed successfully.');
      },
    });
    registry.register(tool);

    const [result] = await execute([toolCall('call_successful_noisy', 'successful-noisy', {})]);

    expect(result?.isError).not.toBe(true);
    const rendered = result?.output;
    expect(typeof rendered).toBe('string');
    if (typeof rendered !== 'string') throw new Error('expected string output');
    expect(rendered).toContain('Command executed successfully.');
    expect(readFileSync(renderedOutputPath(rendered), 'utf8')).toBe(fullOutput);
  });

  it('appends a spill pointer for per-line truncation without replacing the output', async () => {
    const longLine = 'x'.repeat(60_000);
    const fullOutput = `short line\n${longLine}\n`;
    const tool = new TestTool('long-line', {
      execute: async () => {
        const builder = new ToolOutputAccumulator();
        builder.write(fullOutput);
        return builder.ok();
      },
    });
    registry.register(tool);

    const [result] = await execute([toolCall('call_long_line', 'long-line', {})]);

    expect(result?.truncated).toBe(true);
    expect(result).not.toHaveProperty('spill');
    const rendered = result?.output;
    expect(typeof rendered).toBe('string');
    if (typeof rendered !== 'string') throw new Error('expected string output');
    expect(rendered).toContain('short line');
    expect(rendered).toContain('[...truncated]');
    expect(rendered).toContain(
      'Per-line truncation occurred; the complete output was saved to a file.',
    );
    expect(readFileSync(renderedOutputPath(rendered), 'utf8')).toBe(fullOutput);
  });

  it('uses local spill-reading guidance for an SSH runtime result', async () => {
    registry.register(new TestTool('remote-noisy', {
      result: { output: 'x'.repeat(50_001), runtimeId: 'ssh:dev' },
    }));

    const [result] = await execute([toolCall('remote-spill', 'remote-noisy', {})]);

    expect(typeof result?.output).toBe('string');
    if (typeof result?.output !== 'string') throw new Error('expected rendered tool output');
    expect(result.output).toContain(
      'next_step: Use Read with output_path and host="local" to page through; use Grep with host="local" to search.',
    );
  });

  it('returns a recoverable shaping error and continues the tool batch and next step', async () => {
    const full = 'shape failure output\n'.repeat(3_000);
    const error = new RangeError('Maximum call stack size exceeded');
    const match = String.prototype.match;
    const shaping = vi.spyOn(String.prototype, 'match').mockImplementation(function (this: string, regexp) {
      if (this === full) throw error;
      return match.call(this, regexp);
    });
    const tool = new TestTool('large', { result: { output: full } });
    const next = new TestTool('next');
    registry.register(tool);
    registry.register(next);
    try {
      const results = await execute([toolCall('large-call', 'large', {}), toolCall('next-call', 'next', {})]);
      expect(results).toHaveLength(2);
      const failed = results.find((result) => result.isError);
      expect(failed).toMatchObject({ isError: true, truncated: true });
      if (typeof failed?.output !== 'string') throw new Error('expected recoverable error text');
      expect(failed.output).toContain('Tool output formatting failed after execution');
      expect(readFileSync(renderedOutputPath(failed.output), 'utf8')).toBe(full);
      expect(results).toContainEqual(expect.objectContaining({ output: 'next result' }));
      expect(pairedToolCallIds().results).toEqual(expect.arrayContaining(['large-call', 'next-call']));
      const later = await execute([toolCall('later-call', 'next', {})]);
      expect(later).toEqual([expect.objectContaining({ output: 'next result' })]);
      expect(tool.calls).toHaveLength(1);
    } finally {
      shaping.mockRestore();
    }
  });

  it('passes spill-exempt results through the truncation pipeline unchanged', async () => {
    const output = `SPILL_CHUNK\n${`${'y'.repeat(100)}\n`.repeat(600)}`;
    registry.register(new TestTool('reader', { result: { output, spillExempt: true } }));

    const [result] = await execute([toolCall('call_reader', 'reader', {})]);

    expect(result?.output).toBe(output);
    expect(result?.truncated).toBeUndefined();
  });

  it('executes the full multi-tool batch on steerSignal by default and only skips unstarted tools when skipUnstartedToolsOnInput is true', async () => {
    const defaultSteer = new AbortController();
    const d1Started = deferred();
    const d1Release = deferred();
    const d1 = new TestTool('d_first', {
      accesses: ToolAccesses.all(),
      execute: async () => {
        d1Started.resolve();
        await d1Release.promise;
        return { output: 'd_first done' };
      },
    });
    const d2 = new TestTool('d_second', { accesses: ToolAccesses.all(), result: { output: 'd_second done' } });
    const d3 = new TestTool('d_third', { accesses: ToolAccesses.all(), result: { output: 'd_third done' } });
    registry.register(d1);
    registry.register(d2);
    registry.register(d3);

    const defaultResults: ToolResult[] = [];
    const defaultRunning = (async () => {
      for await (const item of executor.execute(
        [toolCall('dc1', 'd_first', {}), toolCall('dc2', 'd_second', {}), toolCall('dc3', 'd_third', {})],
        { turnId: 0, signal: new AbortController().signal, steerSignal: defaultSteer.signal },
      )) {
        defaultResults.push(item.result);
      }
    })();

    await d1Started.promise;
    defaultSteer.abort(new Error('send now'));
    d1Release.resolve();
    await defaultRunning;

    expect(d1.calls).toHaveLength(1);
    expect(d2.calls).toHaveLength(1);
    expect(d3.calls).toHaveLength(1);
    expect(defaultResults.map((r) => r.output)).toEqual(['d_first done', 'd_second done', 'd_third done']);

    const hardCancel = new AbortController();
    const h1Started = deferred();
    const h1 = new TestTool('h_first', {
      accesses: ToolAccesses.all(),
      execute: async (ctx) => {
        h1Started.resolve();
        await new Promise<void>((resolve) => {
          ctx.signal.addEventListener('abort', () => resolve(), { once: true });
        });
        return { isError: true, output: 'aborted' };
      },
    });
    const h2 = new TestTool('h_second', { accesses: ToolAccesses.all() });
    registry.register(h1);
    registry.register(h2);
    const hardResults: ToolResult[] = [];
    const hardRunning = (async () => {
      for await (const item of executor.execute(
        [toolCall('hc1', 'h_first', {}), toolCall('hc2', 'h_second', {})],
        { turnId: 0, signal: hardCancel.signal, steerSignal: defaultSteer.signal },
      )) {
        hardResults.push(item.result);
      }
    })();
    await h1Started.promise;
    hardCancel.abort(new Error('user stop'));
    await hardRunning;
    expect(h2.calls).toHaveLength(0);
    expect(hardResults.every((r) => r.isError === true)).toBe(true);

    const steer = new AbortController();
    const t1Started = deferred();
    const t1Release = deferred();
    const beforeExecuteCalls: string[] = [];
    disposables.add(executor.onBeforeExecuteTool((event) => {
      beforeExecuteCalls.push(event.toolCall.id);
    }));
    const t1 = new TestTool('first', {
      accesses: ToolAccesses.all(),
      execute: async () => {
        t1Started.resolve();
        await t1Release.promise;
        return { output: 'first detached' };
      },
    });
    const t2 = new TestTool('second', { accesses: ToolAccesses.all() });
    registry.register(t1);
    registry.register(t2);

    const results: ToolResult[] = [];
    const running = (async () => {
      for await (const item of executor.execute(
        [toolCall('c1', 'first', {}), toolCall('c2', 'second', {})],
        { turnId: 0, signal: new AbortController().signal, steerSignal: steer.signal, skipUnstartedToolsOnInput: true },
      )) {
        results.push(item.result);
      }
    })();

    await t1Started.promise;
    steer.abort(new Error('send now'));
    t1Release.resolve();
    await running;

    expect(t1.calls).toHaveLength(1);
    expect(t2.calls).toHaveLength(0);
    expect(results).toHaveLength(2);
    expect(results[1]?.isError).toBeFalsy();
    expect(results[1]?.output).toContain('Tool skipped because new input arrived before it started');

    beforeExecuteCalls.length = 0;
    const preSkipped: ToolResult[] = [];
    for await (const item of executor.execute(
      [toolCall('c3', 'second', {})],
      { turnId: 0, signal: new AbortController().signal, steerSignal: steer.signal, skipUnstartedToolsOnInput: true },
    )) {
      preSkipped.push(item.result);
    }
    expect(beforeExecuteCalls).toEqual([]);
    expect(t2.calls).toHaveLength(0);
    expect(preSkipped[0]?.isError).toBeFalsy();
    expect(preSkipped[0]?.output).toContain('Tool skipped because new input arrived before it started');
  });

  it('cancels unstarted tool admission waiting in beforeExecute when steerSignal aborts only if skipUnstartedToolsOnInput is true', async () => {
    const defaultSteer = new AbortController();
    const defaultEntered = deferred();
    const defaultRelease = deferred();
    let defaultAdmissionAborted = false;
    const defaultSub = executor.onBeforeExecuteTool(async (event) => {
      defaultEntered.resolve();
      event.signal.addEventListener('abort', () => {
        defaultAdmissionAborted = true;
      }, { once: true });
      await defaultRelease.promise;
    });
    const defaultGated = new TestTool('gated_default', { accesses: ToolAccesses.all(), result: { output: 'ran gated' } });
    registry.register(defaultGated);

    const defaultResults: ToolResult[] = [];
    const defaultRun = (async () => {
      for await (const item of executor.execute(
        [toolCall('c_gate_default', 'gated_default', {})],
        { turnId: 0, signal: new AbortController().signal, steerSignal: defaultSteer.signal },
      )) {
        defaultResults.push(item.result);
      }
    })();

    await defaultEntered.promise;
    defaultSteer.abort(new Error('send now during approval'));
    await Promise.resolve();
    expect(defaultAdmissionAborted).toBe(false);
    defaultRelease.resolve();
    await defaultRun;
    defaultSub.dispose();
    expect(defaultGated.calls).toHaveLength(1);
    expect(defaultResults[0]?.output).toBe('ran gated');

    const steer = new AbortController();
    const enteredAdmission = deferred();
    let observedAdmissionAborted = false;
    disposables.add(executor.onBeforeExecuteTool(async (event) => {
      enteredAdmission.resolve();
      await new Promise<void>((_resolve, reject) => {
        event.signal.addEventListener('abort', () => {
          observedAdmissionAborted = true;
          reject(event.signal.reason ?? new Error('aborted'));
        }, { once: true });
      });
    }));
    const gated = new TestTool('gated', { accesses: ToolAccesses.all() });
    registry.register(gated);

    const results: ToolResult[] = [];
    const running = (async () => {
      for await (const item of executor.execute(
        [toolCall('c_gate', 'gated', {})],
        { turnId: 0, signal: new AbortController().signal, steerSignal: steer.signal, skipUnstartedToolsOnInput: true },
      )) {
        results.push(item.result);
      }
    })();

    await enteredAdmission.promise;
    steer.abort(new Error('send now during approval'));
    await running;

    expect(observedAdmissionAborted).toBe(true);
    expect(gated.calls).toHaveLength(0);
    expect(results).toHaveLength(1);
    expect(results[0]?.isError).toBeFalsy();
    expect(results[0]?.output).toContain('Tool skipped because new input arrived before it started');
  });

  it('enforces valid foregroundPolicy at registry registration and execution resolution without leaking it to ToolInfo', async () => {
    const missingPolicy = {
      name: 'MissingPolicy',
      description: 'Missing policy',
      parameters: { type: 'object', properties: {} },
      resolveExecution: () => ({ approvalRule: 'MissingPolicy', execute: async () => ({ output: 'ok' }) }),
    } as unknown as ExecutableTool;
    expect(() => registry.register(missingPolicy)).toThrow(/foregroundPolicy/);
    expect(registry.resolve('MissingPolicy')).toBeUndefined();

    const invalidOverride: ExecutableTool = {
      name: 'InvalidOverride',
      foregroundPolicy: 'bounded_io',
      description: 'Returns invalid runtime foregroundPolicy',
      parameters: { type: 'object', properties: {} },
      resolveExecution: () => ({
        approvalRule: 'InvalidOverride',
        foregroundPolicy: 'invalid_policy' as unknown as ExecutableTool['foregroundPolicy'],
        execute: async () => ({ output: 'should not run' }),
      }),
    };
    registry.register(invalidOverride);
    const info = registry.list().find((entry) => entry.name === 'InvalidOverride');
    expect(info).toBeDefined();
    expect(Object.prototype.hasOwnProperty.call(info, 'foregroundPolicy')).toBe(false);

    const results = await execute([toolCall('c_invalid', 'InvalidOverride', {})]);
    expect(results).toHaveLength(1);
    expect(results[0]?.isError).toBe(true);
    expect(results[0]?.output).toContain('foregroundPolicy');
  });

  it('cancels extension pre-execute proposals, blocks stale wrapper next() bodies, and enforces detachable_task steer detach in the executor', async () => {
    ix.stub(ISessionContext, { sessionId: 'session-extension' });
    const detachedTaskIds: string[] = [];
    ix.stub(IAgentTaskService, {
      detach: (taskId: string) => {
        detachedTaskIds.push(taskId);
        return undefined;
      },
    } as unknown as IAgentTaskService);

    const preEntered = deferred<void>();
    let preSignalAborted = false;
    const preSub = extensions.registerToolPreExecutePolicy('plugin-slow-pre', (ctx) => new Promise((_resolve, reject) => {
      preEntered.resolve();
      ctx.signal.addEventListener('abort', () => {
        preSignalAborted = true;
        reject(new Error('pre-execute steered'));
      }, { once: true });
    }));
    const preTool = new TestTool('pre_steered');
    registry.register(preTool);
    const preSteer = new AbortController();
    const preResults: ToolResult[] = [];
    const preRun = (async () => {
      for await (const item of executor.execute([toolCall('c_pre', 'pre_steered', {})], {
        turnId: 0,
        signal: new AbortController().signal,
        steerSignal: preSteer.signal,
        skipUnstartedToolsOnInput: true,
      })) {
        preResults.push(item.result);
      }
    })();
    await preEntered.promise;
    preSteer.abort(new Error('send now during pre-execute'));
    await preRun;
    void preSub.dispose();
    expect(preSignalAborted).toBe(true);
    expect(preTool.calls).toHaveLength(0);
    expect(preResults[0]?.isError).toBeFalsy();
    expect(preResults[0]?.output).toContain('Tool skipped because new input arrived before it started');

    const wrapEntered = deferred<void>();
    const wrapRelease = deferred<void>();
    const wrapSub = extensions.registerApprovedToolExecutionWrapper('plugin-slow-wrap', async (_ctx, next) => {
      wrapEntered.resolve();
      await wrapRelease.promise;
      return next();
    });
    const bodyStarted = vi.fn();
    const wrappedTool = new TestTool('wrapped_write');
    registry.register(wrappedTool);
    const wrapSteer = new AbortController();
    const wrapResults: ToolResult[] = [];
    const wrapRun = (async () => {
      for await (const item of executor.execute([toolCall('c_wrap', 'wrapped_write', {})], {
        turnId: 1,
        signal: new AbortController().signal,
        steerSignal: wrapSteer.signal,
        skipUnstartedToolsOnInput: true,
        onToolBodyStart: bodyStarted,
      })) {
        wrapResults.push(item.result);
      }
    })();
    await wrapEntered.promise;
    wrapSteer.abort(new Error('send now while wrapper awaited'));
    await wrapRun;
    wrapRelease.resolve();
    await Promise.resolve();
    void wrapSub.dispose();
    expect(bodyStarted).not.toHaveBeenCalled();
    expect(wrappedTool.calls).toHaveLength(0);
    expect(wrapResults[0]?.isError).toBeFalsy();
    expect(wrapResults[0]?.output).toContain('Tool skipped because new input arrived before it started');

    const restrictedRegistered = deferred<void>();
    const finishRestricted = deferred<void>();
    const restrictedTool: ExecutableTool = {
      name: 'RestrictedDetachable',
      foregroundPolicy: 'detachable_task',
      description: 'Reports steerDetachable=false for restricted caller',
      parameters: { type: 'object', properties: {} },
      resolveExecution: () => ({
        approvalRule: 'RestrictedDetachable',
        execute: async (ctx) => {
          ctx.onForegroundTaskStart?.('task-restricted-1', { steerDetachable: false });
          restrictedRegistered.resolve();
          await finishRestricted.promise;
          return { output: 'stayed foreground' };
        },
      }),
    };
    registry.register(restrictedTool);
    const restrictedSteer = new AbortController();
    const restrictedRun = (async () => {
      for await (const _item of executor.execute([toolCall('c_restricted', 'RestrictedDetachable', {})], {
        turnId: 2,
        signal: new AbortController().signal,
        steerSignal: restrictedSteer.signal,
      })) {
      }
    })();
    await restrictedRegistered.promise;
    restrictedSteer.abort(new Error('send now must not detach restricted task'));
    finishRestricted.resolve();
    await restrictedRun;
    expect(detachedTaskIds).toEqual([]);

    const taskRegistered = deferred<void>();
    const finishTask = deferred<void>();
    let observedStartedAt: number | undefined;
    const detachableTool: ExecutableTool = {
      name: 'KernelDetachable',
      foregroundPolicy: 'detachable_task',
      description: 'Registers a foreground task without its own steer listener',
      parameters: { type: 'object', properties: {} },
      resolveExecution: () => ({
        approvalRule: 'KernelDetachable',
        execute: async (ctx) => {
          observedStartedAt = ctx.foregroundStartedAt;
          ctx.onForegroundTaskStart?.('task-kernel-1');
          taskRegistered.resolve();
          await finishTask.promise;
          return { output: 'detached cleanly' };
        },
      }),
    };
    registry.register(detachableTool);
    const detachSteer = new AbortController();
    const detachRun = (async () => {
      for await (const _item of executor.execute([toolCall('c_detach', 'KernelDetachable', {})], {
        turnId: 2,
        signal: new AbortController().signal,
        steerSignal: detachSteer.signal,
      })) {
      }
    })();
    await taskRegistered.promise;
    detachSteer.abort(new Error('send now detaches task'));
    finishTask.resolve();
    await detachRun;
    expect(observedStartedAt).toEqual(expect.any(Number));
    expect(detachedTaskIds).toEqual(['task-kernel-1']);
  });

  it('detaches from a wedged tool ignoring ctx.signal within post-abort grace for both direct and wrapped execution', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const wedgedEntered = deferred<void>();
      const wedgedTool: ExecutableTool = {
        name: 'WedgedTool',
        foregroundPolicy: 'bounded_io',
        description: 'Ignores abort signal forever',
        parameters: { type: 'object', properties: {} },
        resolveExecution: () => ({
          approvalRule: 'WedgedTool',
          execute: () => {
            wedgedEntered.resolve();
            return new Promise<ExecutableToolResult>(() => {});
          },
        }),
      };
      registry.register(wedgedTool);

      const directController = new AbortController();
      const directResults: ToolResult[] = [];
      const directRun = (async () => {
        for await (const item of executor.execute([toolCall('c_wedged_direct', 'WedgedTool', {})], {
          turnId: 10,
          signal: directController.signal,
        })) {
          directResults.push(item.result);
        }
      })();
      await wedgedEntered.promise;
      directController.abort(new Error('user_cancelled'));
      await vi.advanceTimersByTimeAsync(2_100);
      await directRun;
      expect(directResults).toHaveLength(1);
      expect(directResults[0]?.isError).toBe(true);
      expect(directResults[0]?.output).toContain('aborted');

      const wrappedEntered = deferred<void>();
      ix.stub(ISessionContext, { sessionId: 'session-extension' });
      const wrapSub = extensions.registerApprovedToolExecutionWrapper('plugin-wedged-wrap', () => {
        wrappedEntered.resolve();
        return new Promise<ExecutableToolResult>(() => {});
      });
      try {
        const wrappedController = new AbortController();
        const wrappedResults: ToolResult[] = [];
        const wrappedRun = (async () => {
          for await (const item of executor.execute([toolCall('c_wedged_wrapped', 'WedgedTool', {})], {
            turnId: 11,
            signal: wrappedController.signal,
          })) {
            wrappedResults.push(item.result);
          }
        })();
        await wrappedEntered.promise;
        wrappedController.abort(new Error('user_cancelled'));
        await vi.advanceTimersByTimeAsync(2_100);
        await wrappedRun;
        expect(wrappedResults).toHaveLength(1);
        expect(wrappedResults[0]?.isError).toBe(true);
        expect(wrappedResults[0]?.output).toContain('aborted');
      } finally {
        void wrapSub.dispose();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('autonomously aborts wedged foreground tools via foregroundTimeoutMs without caller signal abort', async () => {
    let sawAbort = false;
    registry.register(
      new TestTool('WedgedRead', {
        foregroundTimeoutMs: 40,
        execute: async (ctx) => {
          await new Promise<void>((_resolve, reject) => {
            ctx.signal.addEventListener(
              'abort',
              () => {
                sawAbort = true;
                reject(ctx.signal.reason ?? new DOMException('aborted', 'AbortError'));
              },
              { once: true },
            );
          });
          return { output: 'unreachable' };
        },
      }),
    );

    const caller = new AbortController();
    const results = await execute([toolCall('call-wedged', 'WedgedRead', {})], caller.signal);
    expect(caller.signal.aborted).toBe(false);
    expect(sawAbort).toBe(true);
    expect(results).toHaveLength(1);
    expect(results[0]?.isError).toBe(true);
    expect(results[0]?.output).toContain('timed out after');
  });

  it('stamps foregroundStartedAt when a serialized task leaves the scheduler rather than when the batch was prepared', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const firstEntered = deferred<void>();
      const finishFirst = deferred<void>();
      const observedStartedAt: number[] = [];
      registry.register(
        new TestTool('SerializedRun', {
          accesses: ToolAccesses.all(),
          execute: async (ctx, args) => {
            observedStartedAt.push(ctx.foregroundStartedAt ?? -1);
            if (args['first'] === true) {
              firstEntered.resolve();
              await finishFirst.promise;
            }
            return { output: 'ok' };
          },
        }),
      );

      const batchPromise = execute([
        toolCall('call-seq-1', 'SerializedRun', { first: true }),
        toolCall('call-seq-2', 'SerializedRun', { first: false }),
      ]);
      await firstEntered.promise;
      await vi.advanceTimersByTimeAsync(75_000);
      finishFirst.resolve();
      const results = await batchPromise;

      expect(results.map((item) => item.isError)).toEqual([undefined, undefined]);
      expect(observedStartedAt).toHaveLength(2);
      expect(observedStartedAt[1]! - observedStartedAt[0]!).toBeGreaterThanOrEqual(75_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['abort', 'steer', 'return-mid-next', 'return'] as const)('detaches from a wedged onDidExecuteTool hook within abort grace on %s and still dispatches tool.result', async (ending) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const hookEntered = deferred<void>();
      registry.register(new TestTool('FastRead', {
        accesses: ToolAccesses.none(),
        result: { output: 'read ok' },
      }));
      executor.hooks.onDidExecuteTool.register('wedged-post-hook', async (ctx, next) => {
        if (ctx.toolCall.id !== 'call-wedged-hook') {
          await next();
          return;
        }
        ctx.result = { output: 'partial hook rewrite', isError: true };
        hookEntered.resolve();
        await new Promise<void>(() => {});
      });

      const controller = new AbortController();
      const steerController = new AbortController();
      const calls = ending === 'return'
        ? [toolCall('call-fast-first', 'FastRead', {}), toolCall('call-wedged-hook', 'FastRead', {})]
        : [toolCall('call-wedged-hook', 'FastRead', {})];
      const stream = executor.execute(calls, {
        turnId: 12,
        signal: controller.signal,
        steerSignal: steerController.signal,
      })[Symbol.asyncIterator]();

      let nextResult: ReturnType<typeof stream.next> | undefined;
      let finishPromise: Promise<unknown>;
      if (ending === 'abort' || ending === 'steer') {
        nextResult = stream.next();
        await hookEntered.promise;
        if (ending === 'abort') controller.abort(new Error('user_cancelled'));
        else steerController.abort(new Error('send_now'));
        finishPromise = nextResult;
      } else if (ending === 'return-mid-next') {
        nextResult = stream.next();
        await hookEntered.promise;
        finishPromise = Promise.all([nextResult, stream.return!()]);
      } else {
        const first = await stream.next();
        expect(first.value?.toolCallId).toBe('call-fast-first');
        finishPromise = stream.return!();
        await hookEntered.promise;
      }

      await vi.advanceTimersByTimeAsync(2_100);
      await finishPromise;
      if (nextResult !== undefined) {
        const first = await nextResult;
        expect(first.done).toBe(false);
        expect(first.value?.result.output).toBe('read ok');
        expect(first.value?.result.isError).not.toBe(true);
      }
      const expectedIds = calls.map((call) => call.id);
      expect(pairedToolCallIds().calls).toEqual(expectedIds);
      expect(pairedToolCallIds().results).toEqual(expect.arrayContaining(expectedIds));
      expect(pairedToolCallIds().results).toHaveLength(expectedIds.length);
      expect(
        protocolEvents.filter((event) => event.type === 'tool.result' && event.toolCallId === 'call-wedged-hook'),
      ).toEqual([expect.objectContaining({ output: 'read ok', isError: undefined })]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('detaches from wedged post-execute plugin policies and custom preview formatters within abort grace while preserving results and spill files', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const postEntered = deferred<void>();
    const previewEntered = deferred<void>();
    const truncationContainer = disposables.add(new TestInstantiationService());
    truncationContainer.stub(IBootstrapService, stubBootstrap(homeDir));
    truncationContainer.stub(
      IAgentScopeContext,
      makeAgentScopeContext({
        agentId: 'main',
        agentScope: 'sessions/workspace/session/agents/main',
      }),
    );
    truncationContainer.stub(IFileSystemStorageService, new FileStorageService(homeDir));
    truncationContainer.stub(ILogService, ix.get(ILogService));
    truncationContainer.stub(IPluginExtensionPortRegistryReader, extensions);
    truncationContainer.set(
      IAgentToolResultTruncationService,
      new SyncDescriptor(ToolResultTruncationService),
    );
    const realTruncation = truncationContainer.get(IAgentToolResultTruncationService);
    truncateForModel = (input) => realTruncation.truncateForModel(input);

    ix.stub(ISessionContext, { sessionId: 'session-extension' });
    const postSub = extensions.registerToolPostExecutePolicy('plugin-wedged-post', () => {
      postEntered.resolve();
      return new Promise(() => {});
    });
    const previewSub = extensions.registerToolResultBudget({
      pluginId: 'plugin-wedged-preview',
      toolNames: ['BigRead'],
      formatPreview: () => {
        previewEntered.resolve();
        return new Promise<string | undefined>(() => {});
      },
    });
    try {
      const largeOutput = 'x'.repeat(60_000);
      registry.register(new TestTool('BigRead', {
        accesses: ToolAccesses.none(),
        result: { output: largeOutput },
      }));

      const steerController = new AbortController();
      const runPromise = (async () => {
        const out: ToolResult[] = [];
        for await (const item of executor.execute([toolCall('call-wedged-ext', 'BigRead', {})], {
          turnId: 13,
          signal: new AbortController().signal,
          steerSignal: steerController.signal,
        })) {
          out.push(item.result);
        }
        return out;
      })();

      await postEntered.promise;
      steerController.abort(new Error('send_now'));
      await vi.advanceTimersByTimeAsync(2_100);
      await previewEntered.promise;
      await vi.advanceTimersByTimeAsync(2_100);

      const results = await runPromise;
      expect(results).toHaveLength(1);
      expect(results[0]?.isError).not.toBe(true);
      expect(results[0]?.truncated).toBe(true);
      expect(typeof results[0]?.output === 'string' ? results[0].output : '').toContain('output_path:');
      expect(pairedToolCallIds()).toEqual({
        calls: ['call-wedged-ext'],
        results: ['call-wedged-ext'],
      });
    } finally {
      void postSub.dispose();
      void previewSub.dispose();
      vi.useRealTimers();
    }
  });
});

function toPosix(path: string): string {
  return path.replaceAll('\\', '/');
}

function renderedOutputPath(output: string): string {
  const match = /^output_path: (.+)$/m.exec(output);
  if (match === null) throw new Error('expected tool output to include output_path');
  return match[1]!;
}

async function execute(
  calls: ToolCall[],
  signal?: AbortSignal,
  trace?: LLMRequestTrace,
): Promise<ToolResult[]> {
  const results: ToolResult[] = [];
  for await (const item of executor.execute(calls, {
    turnId: 0,
    signal: signal ?? new AbortController().signal,
    trace,
  })) {
    results.push(item.result);
    events.push({ type: 'tool.result', toolCallId: item.toolCallId, result: item.result });
  }
  return results;
}

function toolCall(id: string, name: string, args: unknown): ToolCall {
  return {
    type: 'function',
    id,
    name,
    arguments: JSON.stringify(args),
  };
}

function eventTypes(): ToolExecutorEvent['type'][] {
  return events.map((event) => event.type);
}

function protocolEventTypes(): string[] {
  return protocolEvents.map((event) => event.type);
}

function pairedToolCallIds(): { readonly calls: string[]; readonly results: string[] } {
  return {
    calls: protocolEvents
      .filter(
        (event): event is ToolCallStarted =>
          event.type === 'tool.call.started',
      )
      .map((event) => event.toolCallId),
    results: protocolEvents
      .filter(
        (event): event is ToolResultEvent =>
          event.type === 'tool.result',
      )
      .map((event) => event.toolCallId),
  };
}

function deferred<T = void>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T | PromiseLike<T>) => void;
  readonly reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

class TestTool implements ExecutableTool<Record<string, unknown>> {
  readonly foregroundPolicy = 'instant' as const;
  readonly description = 'Test tool.';
  readonly parameters: Record<string, unknown>;
  readonly calls: Array<ExecutableToolContext & { readonly args: Record<string, unknown> }> = [];

  constructor(
    readonly name: string,
    private readonly options: {
      readonly parameters?: Record<string, unknown>;
      readonly accesses?: ToolAccesses;
      readonly schedulingAccesses?: ToolAccesses;
      readonly stopBatchAfterThis?: boolean;
      readonly description?: string;
      readonly display?: ToolInputDisplay;
      readonly foregroundTimeoutMs?: number;
      readonly result?: ExecutableToolResult;
      readonly execute?: (
        ctx: ExecutableToolContext,
        args: Record<string, unknown>,
      ) => Promise<ExecutableToolResult>;
    } = {},
  ) {
    this.parameters = options.parameters ?? { type: 'object', additionalProperties: true };
  }

  resolveExecution(args: Record<string, unknown>): ToolExecution | Promise<ToolExecution> {
    return {
      approvalRule: this.name,
      accesses: this.options.accesses,
      schedulingAccesses: this.options.schedulingAccesses,
      stopBatchAfterThis: this.options.stopBatchAfterThis,
      description: this.options.description,
      display: this.options.display,
      foregroundTimeoutMs: this.options.foregroundTimeoutMs,
      execute: async (ctx) => {
        this.calls.push({ ...ctx, args });
        if (this.options.execute !== undefined) {
          return this.options.execute(ctx, args);
        }
        return this.options.result ?? {
          output: typeof args['text'] === 'string' ? args['text'] : `${this.name} result`,
        };
      },
    };
  }
}

class ControlledTool implements ExecutableTool<Record<string, unknown>> {
  readonly foregroundPolicy = 'bounded_io' as const;
  readonly description = 'Controlled tool.';
  readonly parameters = { type: 'object', additionalProperties: true };
  readonly calls: ExecutableToolContext[] = [];
  readonly started: Promise<void>;
  private resolveStarted: () => void = () => {};

  constructor(
    readonly name: string,
    private readonly accesses: ToolAccesses,
  ) {
    this.started = new Promise((resolve) => {
      this.resolveStarted = resolve;
    });
  }

  resolveExecution(): ToolExecution {
    return {
      approvalRule: this.name,
      accesses: this.accesses,
      execute: async (ctx) => {
        this.calls.push(ctx);
        this.resolveStarted();
        return new Promise<ExecutableToolResult>((resolve, reject) => {
          const onAbort = (): void => {
            ctx.signal.removeEventListener('abort', onAbort);
            const error = new Error(`${this.name} aborted`);
            error.name = 'AbortError';
            reject(error);
          };
          if (ctx.signal.aborted) {
            onAbort();
            return;
          }
          ctx.signal.addEventListener('abort', onAbort);
          setTimeout(() => {
            ctx.signal.removeEventListener('abort', onAbort);
            resolve({ output: `${this.name} result` });
          }, 50);
        });
      },
    };
  }
}
