import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';

import { describe, expect, it, vi } from 'vitest';

import { SyncDescriptor } from '#/_base/di/descriptors';
import { Disposable, DisposableStore } from '#/_base/di/lifecycle';
import type { ISessionScopeHandle } from '#/_base/di/scope';
import {
  createServices,
  type TestInstantiationService,
} from '#/_base/di/test';
import { AsyncEmitter, Emitter, Event, type IWaitUntil } from '#/_base/event';
import type { ILogService } from '#/_base/log/log';
import { emptyUsage } from '#/kosong/contract/usage';
import { buildContextCompactionShape } from '#/agent/contextMemory/compactionHandoff';
import {
  IAgentContextMemoryService,
  type ContextCompactionInput,
  type ContextCompactionResult,
} from '#/agent/contextMemory/contextMemory';
import { computeUndoCut } from '#/agent/contextMemory/contextOps';
import type { ContextMessage } from '#/agent/contextMemory/types';
import {
  HookDefSchema,
  HOOKS_SECTION,
  hooksFromToml,
  hooksToToml,
} from '#/features/externalHooks/configSection';
import { IAgentExternalHooksService } from '#/features/externalHooks/agent/agentExternalHooks';
import {
  AgentExternalHooksService,
  externalHooksStopHookContinuationUsedKey,
  HookResult,
} from '#/features/externalHooks/agent/agentExternalHooksService';
import { renderUserPromptHookBlockResult } from '#/features/externalHooks/internal/userPrompt';
import { IAgentFullCompactionService } from '#/agent/fullCompaction/fullCompaction';
import { IAgentLoopService, type AfterStepContext } from '#/agent/loop/loop';
import { TurnStarted } from '#/agent/loop/turnEvents';
import { TurnEnded } from '#/agent/loop/turnOps';
import { IAgentPermissionGate } from '#/agent/permissionGate/permissionGate';
import { IAgentPromptService, type PromptSubmitContext } from '#/agent/prompt/prompt';
import { PromptQueued } from '#/agent/prompt/promptService';
import { IAgentTaskService } from '#/agent/task/task';
import { TaskStarted } from '#/agent/task/taskOps';
import {
  PermissionApprovalRequested,
  PermissionApprovalResolved,
} from '#/agent/toolApproval/toolApprovalService';
import { IAgentToolExecutorService } from '#/agent/toolExecutor/toolExecutor';
import { AgentToolExecutorService } from '#/agent/toolExecutor/toolExecutorService';
import { IAgentToolRegistryService } from '#/agent/toolRegistry/toolRegistry';
import { AgentToolRegistryService } from '#/agent/toolRegistry/toolRegistryService';
import { IAgentToolResultTruncationService } from '#/agent/toolResultTruncation/toolResultTruncation';
import { ToolAccesses } from '#/tool/toolContract';
import { IExternalHooksRunnerService } from '#/features/externalHooks/app/externalHooksRunner';
import { ExternalHooksRunnerService } from '#/features/externalHooks/app/externalHooksRunnerService';
import { makeHookRunner } from './runner-stub';
import type { AgentTaskInfo } from '#/agent/task/task';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import { IConfigService } from '#/app/config/config';
import { IEventBus } from '#/app/event/eventBus';
import { EventBusService } from '#/app/event/eventBusService';
import { IPluginService } from '#/app/plugin/plugin';
import { ISessionManager } from '#/app/sessionManager/sessionManager';
import { IHostProcessService } from '#/os/interface/hostProcess';
import { HostProcessService } from '#/os/backends/node-local/hostProcessService';
import {
  type SessionCloseReason,
  type SessionCreatedEvent,
  type SessionCreateSource,
  type SessionWillCloseEvent,
} from '#/workspace/sessionLifecycle/sessionLifecycle';
import { createHooks, OrderedHookSlot } from '#/hooks';
import { ISessionContext } from '#/session/sessionContext/sessionContext';
import { IEventDispatcher } from '#/state/eventDispatcher';
import {
  type AgentTaskHooks,
  type AgentTaskStopHookContext,
  ISessionSubagentService,
} from '#/session/subagent/subagent';
import { ISessionExternalHooksService } from '#/features/externalHooks/session/sessionExternalHooks';
import { SessionExternalHooksService } from '#/features/externalHooks/session/sessionExternalHooksService';
import { IHookRulesSession } from '#/features/externalHooks/session/hookRules';
import { HookRuleSchema } from '#/features/externalHooks/internal/rules';
import {
  ISessionAgentProfileCatalog,
} from '#/session/sessionAgentProfileCatalog/sessionAgentProfileCatalog';
import { ISessionMetadata } from '#/session/sessionMetadata/sessionMetadata';
import { IModelService } from '#/kosong/model/model';
import { IProviderService } from '#/kosong/provider/provider';
import { IAgentPermissionModeService } from '#/agent/permissionMode/permissionMode';
import { IAgentScopeContext, makeAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import { ISessionHookWorkspace } from '#/features/externalHooks/session/hookRules';
import { TurnStepStarted } from '#/agent/loop/turnEvents';
import { IAgentProfileService } from '#/agent/profile/profile';
import { ISessionIndex } from '#/app/sessionIndex/sessionIndex';
import { IPluginUsageService } from '#/app/pluginUsage/pluginUsage';

import { ISessionExecutionControl } from '#/session/executionControl/executionControl';
import { IAgentStateService } from '#/agent/state/agentState';
import { autonomousReceiptsKey } from '#/session/subagent/autonomousReceiptOps';
import { appService, createTestAgent, testAgent } from '../../harness';
import { stubBootstrap } from '../../app/bootstrap/stubs';
import { stubLoopWithHooks, stubToolExecutor } from '../../agent/loop/stubs';
import { registerStateServices } from '../../state/stubs';
import { registerTestAgentWireServices } from '../../wire/stubs';

import { nodeCommand } from './runner-stub';

function stdinScript(body: string): string {
  return nodeCommand([
    'let input = "";',
    'process.stdin.on("data", (chunk) => { input += chunk; });',
    'process.stdin.on("end", () => {',
    '  const parsed = input.length === 0 ? {} : JSON.parse(input);',
    body,
    '});',
  ].join('\n'));
}

function makeAfterStep(signal: AbortSignal): AfterStepContext {
  return {
    turnId: 0,
    step: 1,
    firstStepOfTurn: true,
    signal,
    usage: emptyUsage(),
    finishReason: 'completed',
    stopTurn: false,
  };
}

function stubContextMemory(): IAgentContextMemoryService & {
  readonly messages: readonly ContextMessage[];
  readonly observableMessages: readonly ContextMessage[];
} {
  const messages: ContextMessage[] = [];
  const observableMessages: ContextMessage[] = [];
  return {
    _serviceBrand: undefined,
    get: () => [...messages],
    append: (...inserted) => {
      messages.push(...inserted);
    },
    appendObservable: (message) => {
      observableMessages.push(message);
      messages.push(message);
    },
    appendManaged: (message, _delivery) => {
      messages.push(message);
    },
    appendLoopEvent: () => {},
    publishTrailingRemoval: () => false,
    hooks: { onDidClear: { register: () => ({ dispose() {} }), delete: () => false, run: async () => {} } },
    clear: async () => {
      messages.splice(0);
    },
    undo: (count) => {
      const cut = computeUndoCut(messages, count);
      if (cut.cutIndex >= 0 && cut.removedCount >= count) {
        messages.splice(cut.cutIndex);
      }
      return cut;
    },
    undoAndReplace: async (count, replacementPrompt) => {
      const cut = computeUndoCut(messages, count);
      if (cut.cutIndex >= 0 && cut.removedCount >= count) {
        messages.splice(cut.cutIndex, messages.length - cut.cutIndex, replacementPrompt.message);
      }
      return cut;
    },
    applyCompaction: (input: ContextCompactionInput): ContextCompactionResult => {
      const shape = buildContextCompactionShape(messages, input);
      messages.splice(0, messages.length, ...shape.messages);
      const { messages: _messages, ...result } = shape;
      void _messages;
      return result;
    },
    messages,
    observableMessages,
  };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

function stubHookRunner(partial: unknown): IExternalHooksRunnerService {
  const p = partial as Partial<
    Pick<
      IExternalHooksRunnerService,
      'trigger' | 'triggerBlock' | 'fireAndForgetTrigger' | 'hasHooksFor'
    >
  >;
  return {
    _serviceBrand: undefined,
    ready: Promise.resolve(),
    onDidReload: Event.None,
    hasHooksFor: () => false,
    ...p,
  } as IExternalHooksRunnerService;
}

function stubSessionMetadata(title?: string): ISessionMetadata {
  return {
    _serviceBrand: undefined,
    ready: Promise.resolve(),
    onDidChangeMetadata: Event.None,
    read: async () => ({
      id: 'session-1',
      title,
      createdAt: 0,
      updatedAt: 0,
      archived: false,
    }),
    getAgentExecutor: async () => undefined,
    update: async () => {},
    setTitle: async () => {},
    setArchived: async () => {},
    registerAgent: async () => {},
  } as unknown as ISessionMetadata;
}

function stubProfileCatalog(name = 'default'): ISessionAgentProfileCatalog {
  return {
    _serviceBrand: undefined,
    ready: Promise.resolve(),
    getDefault: () => ({ name }),
  } as unknown as ISessionAgentProfileCatalog;
}

function stubModelService(model = 'kimi-test'): IModelService {
  return {
    _serviceBrand: undefined,
    getDefaultModel: () => model,
    resolveId: (alias: string) => alias,
  } as unknown as IModelService;
}

function hookLogPath(): string {
  return join(mkdtempSync(join(tmpdir(), 'session-external-hooks-')), 'events.jsonl');
}

function appendHookLogCommand(path: string): string {
  return stdinScript([
    'const fs = require("node:fs");',
    'fs.appendFileSync(',
    `  ${JSON.stringify(path)},`,
    '  JSON.stringify({',
    '    event: parsed.hook_event_name,',
    '    source: parsed.source,',
    '    reason: parsed.reason,',
    '    sessionId: parsed.session_id,',
    '    cwd: parsed.cwd,',
    '  }) + "\\n",',
    ');',
  ].join('\n'));
}

function readHookLog(path: string): Array<Record<string, unknown>> {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .trim()
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function stubSessionContext(): ISessionContext {
  return {
    _serviceBrand: undefined,
    sessionId: 'session-1',
    workspaceId: 'workspace-1',
    sessionDir: '/tmp/session-1',
    metaScope: 'sessions/workspace-1/session-1',
    cwd: '/tmp',
    scope: (subKey?: string) =>
      subKey === undefined || subKey === ''
        ? 'sessions/workspace-1/session-1'
        : `sessions/workspace-1/session-1/${subKey}`,
  };
}

function stubSessionLifecycle() {
  const didCreate = new AsyncEmitter<SessionCreatedEvent & IWaitUntil>();
  const willClose = new AsyncEmitter<SessionWillCloseEvent & IWaitUntil>();
  const noAbort = new AbortController().signal;
  const handle = {} as ISessionScopeHandle;
  return {
    service: {
      onDidCreateSession: didCreate.event,
      onWillCloseSession: willClose.event,
    },
    fireDidCreate: (source: SessionCreateSource): Promise<void> =>
      didCreate.fireAsync({ sessionId: 'session-1', handle, source }, noAbort),
    fireWillClose: (reason: SessionCloseReason): Promise<void> =>
      willClose.fireAsync({ sessionId: 'session-1', handle, reason }, noAbort),
  };
}

describe('IExternalHooksRunnerService integration', () => {
  it('blocks a dangerous Bash command and allows a safe one via a PreToolUse script hook', async () => {
    const engine = makeHookRunner([
      {
        event: 'PreToolUse',
        matcher: 'Bash',
        command: stdinScript([
          'const command = parsed.tool_input?.command ?? "";',
          'if (String(command).includes("rm -rf")) {',
          '  process.stderr.write("Blocked: rm -rf");',
          '  process.exit(2);',
          '}',
        ].join('\n')),
        timeout: 5,
      },
    ]);

    const safe = await engine.trigger('PreToolUse', {
      matcherValue: 'Bash',
      inputData: { toolName: 'Bash', toolInput: { command: 'ls -la' } },
    });
    expect(safe.every((result) => result.action === 'allow')).toBe(true);

    const dangerous = await engine.trigger('PreToolUse', {
      matcherValue: 'Bash',
      inputData: { toolName: 'Bash', toolInput: { command: 'rm -rf /' } },
    });
    expect(dangerous.some((result) => result.action === 'block')).toBe(true);
    expect(dangerous[0]?.reason).toContain('rm -rf');
  });

  it('fails open on PreToolUse timeout by default and blocks when failClosed is enabled', async () => {
    const warn = vi.fn();
    const defaultEngine = makeHookRunner(
      [
        {
          event: 'PreToolUse',
          matcher: 'Bash',
          command: nodeCommand('setTimeout(() => {}, 10000);'),
          timeout: 0.05,
        },
      ],
      { log: { warn } as unknown as ILogService },
    );
    await expect(
      defaultEngine.triggerBlock('PreToolUse', {
        matcherValue: 'Bash',
        inputData: { toolName: 'Bash', toolInput: { command: 'printf safe' } },
      }),
    ).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(
      'PreToolUse hook failed; failing open',
      expect.objectContaining({ event: 'PreToolUse', timedOut: true }),
    );

    const failClosedEngine = makeHookRunner([
      {
        event: 'PreToolUse',
        matcher: 'Bash',
        command: nodeCommand('setTimeout(() => {}, 10000);'),
        timeout: 0.05,
        failClosed: true,
      },
    ]);
    await expect(
      failClosedEngine.triggerBlock('PreToolUse', {
        matcherValue: 'Bash',
        inputData: { toolName: 'Bash', toolInput: { command: 'printf safe' } },
      }),
    ).resolves.toEqual({ block: true, reason: 'Blocked by PreToolUse hook' });
  });

  it('honors a Stop hook returning permissionDecision=deny by producing a block result with reason', async () => {
    const engine = makeHookRunner([
      {
        event: 'Stop',
        command: nodeCommand(
          'process.stdout.write(JSON.stringify({ hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: "tests not written" } }));',
        ),
        timeout: 5,
      },
    ]);

    const results = await engine.trigger('Stop', { inputData: { stopHookActive: false } });

    expect(results).toHaveLength(1);
    expect(results[0]?.action).toBe('block');
    expect(results[0]?.reason).toContain('tests not written');
  });

  it('limits external Stop hook continuations to once per active turn', async () => {
    const disposables = new DisposableStore();
    let ix: TestInstantiationService | undefined;
    try {
      const loop = stubLoopWithHooks();
      const context = stubContextMemory();
      const stopInputs: unknown[] = [];
      const hookEngine = {
        trigger: async () => [],
        fireAndForgetTrigger: async () => [],
        triggerBlock: async (_event: string, args: { inputData?: unknown }) => {
          stopInputs.push(args.inputData);
          return { block: true, reason: `continue ${stopInputs.length}` };
        },
      };

      ix = createServices(disposables, {
        strict: true,
        additionalServices: (reg) => {
          registerStateServices(reg);
          registerTestAgentWireServices(reg, 'wire/external-hooks');
          reg.defineInstance(IBootstrapService, stubBootstrap());
          reg.defineInstance(ISessionContext, stubSessionContext());
          reg.defineInstance(ISessionMetadata, stubSessionMetadata());
          reg.definePartialInstance(IConfigService, {});
          reg.definePartialInstance(IPluginService, {});
          reg.defineInstance(IAgentContextMemoryService, context);
          reg.defineInstance(IAgentLoopService, loop);
          reg.define(IEventBus, EventBusService);
          reg.definePartialInstance(IAgentPromptService, {
            hooks: createHooks(['onBeforeSubmitPrompt']),
          });
          reg.defineInstance(IAgentToolExecutorService, stubToolExecutor());
          reg.definePartialInstance(IAgentPermissionGate, {});
          reg.definePartialInstance(IAgentFullCompactionService, {
            hooks: createHooks(['onWillCompact']),
          });
          reg.definePartialInstance(IAgentTaskService, {});
          reg.definePartialInstance(IAgentProfileService, { getRecipeScriptHooks: async () => [] });
        },
      });
      ix.set(IExternalHooksRunnerService, stubHookRunner(hookEngine));
      ix.set(IAgentExternalHooksService, new SyncDescriptor(AgentExternalHooksService));
      ix.get(IAgentExternalHooksService);
      const eventBus = ix.get(IEventBus);

      const signal = new AbortController().signal;
      const filtered: AfterStepContext = {
        ...makeAfterStep(signal),
        finishReason: 'filtered',
      };
      await loop.hooks.onDidFinishStep.run(filtered);
      expect(loop.hasPendingRequests()).toBe(false);
      expect(stopInputs).toEqual([]);
      expect(context.messages).toEqual([]);
      expect(context.observableMessages).toEqual([]);

      const first = makeAfterStep(signal);
      await loop.hooks.onDidFinishStep.run(first);
      expect(loop.hasPendingRequests()).toBe(true);
      expect(context.messages.at(-1)).toEqual(
        expect.objectContaining({
          role: 'user',
          content: [{ type: 'text', text: '<system-reminder>\ncontinue 1\n</system-reminder>' }],
          origin: { kind: 'system_trigger', name: 'stop_hook' },
        }),
      );
      expect(context.observableMessages).toEqual([context.messages.at(-1)]);
      expect(loop.drainNextBatch(context)).toBeDefined();

      const second = makeAfterStep(signal);
      await loop.hooks.onDidFinishStep.run(second);
      expect(loop.hasPendingRequests()).toBe(false);
      expect(stopInputs).toEqual([
        expect.objectContaining({
          workspaceId: 'workspace-1',
          agentId: 'test-agent',
          agentRole: 'root',
          turnId: 0,
          step: 1,
          stopHookActive: false,
        }),
      ]);

      eventBus.publish(
        new TurnEnded({
          turnId: 0,
          reason: 'completed',
          durationMs: 0,
        }),
      );

      const nextTurn = makeAfterStep(signal);
      await loop.hooks.onDidFinishStep.run(nextTurn);
      expect(loop.hasPendingRequests()).toBe(true);
      expect(context.messages.at(-1)).toEqual(
        expect.objectContaining({
          role: 'user',
          content: [{ type: 'text', text: '<system-reminder>\ncontinue 2\n</system-reminder>' }],
          origin: { kind: 'system_trigger', name: 'stop_hook' },
        }),
      );
      expect(loop.drainNextBatch(context)).toBeDefined();
      expect(context.observableMessages).toHaveLength(2);
      expect(context.observableMessages.map((message) => message.origin)).toEqual([
        { kind: 'system_trigger', name: 'stop_hook' },
        { kind: 'system_trigger', name: 'stop_hook' },
      ]);
      expect(stopInputs).toEqual([
        expect.objectContaining({
          workspaceId: 'workspace-1',
          agentId: 'test-agent',
          agentRole: 'root',
          turnId: 0,
          step: 1,
          stopHookActive: false,
        }),
        expect.objectContaining({
          workspaceId: 'workspace-1',
          agentId: 'test-agent',
          agentRole: 'root',
          turnId: 0,
          step: 1,
          stopHookActive: false,
        }),
      ]);
    } finally {
      await ix?.dispose();
      await disposables.dispose();
    }
  });

  it('passes permission approval contexts through to PermissionRequest and PermissionResult hooks', async () => {
    const disposables = new DisposableStore();
    let ix: TestInstantiationService | undefined;
    try {
      const fired: Array<{
        event: string;
        matcherValue?: unknown;
        inputData?: unknown;
      }> = [];
      const hookEngine = {
        trigger: async () => [],
        triggerBlock: async () => undefined,
        fireAndForgetTrigger: async (
          event: string,
          args: { matcherValue?: unknown; inputData?: unknown },
        ) => {
          fired.push({
            event,
            matcherValue: args.matcherValue,
            inputData: args.inputData,
          });
        },
      };

      ix = createServices(disposables, {
        strict: true,
        additionalServices: (reg) => {
          registerStateServices(reg);
          registerTestAgentWireServices(reg, 'wire/external-hooks');
          reg.defineInstance(IBootstrapService, stubBootstrap());
          reg.defineInstance(ISessionContext, stubSessionContext());
          reg.defineInstance(ISessionMetadata, stubSessionMetadata());
          reg.definePartialInstance(IConfigService, {});
          reg.definePartialInstance(IPluginService, {});
          reg.defineInstance(IAgentContextMemoryService, stubContextMemory());
          reg.defineInstance(IAgentLoopService, stubLoopWithHooks());
          reg.define(IEventBus, EventBusService);
          reg.definePartialInstance(IAgentPromptService, {
            hooks: createHooks(['onBeforeSubmitPrompt']),
          });
          reg.defineInstance(IAgentToolExecutorService, stubToolExecutor());
          reg.definePartialInstance(IAgentPermissionGate, {});
          reg.definePartialInstance(IAgentFullCompactionService, {
            hooks: createHooks(['onWillCompact']),
          });
          reg.definePartialInstance(IAgentTaskService, {});
          reg.definePartialInstance(IAgentProfileService, { getRecipeScriptHooks: async () => [] });
        },
      });
      ix.set(IExternalHooksRunnerService, stubHookRunner(hookEngine));
      ix.set(IAgentExternalHooksService, new SyncDescriptor(AgentExternalHooksService));
      ix.get(IAgentExternalHooksService);
      const eventBus = ix.get(IEventBus);

      const requestContext = {
        sessionId: 'session-1',
        agentId: 'main',
        turnId: 7,
        toolCallId: 'call-bash',
        toolName: 'Bash',
        action: 'Run command',
        toolInput: { command: 'pwd' },
        display: { kind: 'command' as const, command: 'pwd' },
      };
      eventBus.publish(new PermissionApprovalRequested(requestContext));
      eventBus.publish(
        new PermissionApprovalResolved({
          ...requestContext,
          decision: 'approved',
          selectedLabel: 'Approve once',
        }),
      );
      await flushMicrotasks();

      expect(fired).toEqual([
        {
          event: 'PermissionRequest',
          matcherValue: 'Bash',
          inputData: expect.objectContaining({
            ...requestContext,
            workspaceId: 'workspace-1',
            agentRole: 'root',
          }),
        },
        {
          event: 'PermissionResult',
          matcherValue: 'Bash',
          inputData: expect.objectContaining({
            ...requestContext,
            workspaceId: 'workspace-1',
            agentRole: 'root',
            decision: 'approved',
            selectedLabel: 'Approve once',
          }),
        },
      ]);
    } finally {
      await ix?.dispose();
      await disposables.dispose();
    }
  });

  it('observes the agent-run hook slots to fire SubagentStart and SubagentStop', async () => {
    const disposables = new DisposableStore();
    let ix: TestInstantiationService | undefined;
    try {
      const fired: Array<{
        event: string;
        matcherValue?: unknown;
        inputData?: unknown;
      }> = [];
      const triggered: Array<{
        event: string;
        matcherValue?: unknown;
        inputData?: unknown;
        signal?: unknown;
      }> = [];
      const hookEngine = {
        trigger: async (
          event: string,
          args: { matcherValue?: unknown; inputData?: unknown; signal?: unknown },
        ) => {
          triggered.push({
            event,
            matcherValue: args.matcherValue,
            inputData: args.inputData,
            signal: args.signal,
          });
          return [];
        },
        triggerBlock: async () => undefined,
        fireAndForgetTrigger: async (
          event: string,
          args: { matcherValue?: unknown; inputData?: unknown },
        ) => {
          fired.push({
            event,
            matcherValue: args.matcherValue,
            inputData: args.inputData,
          });
          return [];
        },
      };

      const stopAgentTask = disposables.add(new Emitter<AgentTaskStopHookContext>());

      ix = createServices(disposables, {
        strict: true,
        additionalServices: (reg) => {
          registerStateServices(reg);
          reg.defineInstance(ISessionContext, {
            _serviceBrand: undefined,
            sessionId: 'session-1',
            workspaceId: 'workspace-1',
            sessionDir: '/tmp/session-1',
            metaScope: 'sessions/workspace-1/session-1',
            cwd: '/tmp',
            scope: (subKey?: string) =>
              subKey === undefined || subKey === ''
                ? 'sessions/workspace-1/session-1'
                : `sessions/workspace-1/session-1/${subKey}`,
          });
          reg.definePartialInstance(ISessionManager, stubSessionLifecycle().service);
          reg.defineInstance(ISessionMetadata, stubSessionMetadata());
          reg.defineInstance(ISessionAgentProfileCatalog, stubProfileCatalog());
          reg.defineInstance(IModelService, stubModelService());
          reg.definePartialInstance(ISessionSubagentService, {
            hooks: createHooks<AgentTaskHooks, keyof AgentTaskHooks>(['onWillStartAgentTask']),
            onDidStopAgentTask: stopAgentTask.event,
          });
        },
      });
      ix.set(IExternalHooksRunnerService, stubHookRunner(hookEngine));
      ix.set(ISessionExternalHooksService, new SyncDescriptor(SessionExternalHooksService));

      ix.get(ISessionExternalHooksService);
      const subagents = ix.get(ISessionSubagentService);

      await subagents.hooks.onWillStartAgentTask.run({
        agentName: 'coder',
        prompt: 'Fix the bug',
        signal: new AbortController().signal,
      });
      stopAgentTask.fire({
        agentName: 'coder',
        response: 'Bug fixed',
      });

      expect(triggered).toEqual([
        {
          event: 'SubagentStart',
          matcherValue: 'coder',
          inputData: expect.objectContaining({
            workspaceId: 'workspace-1',
            agentName: 'coder',
            prompt: 'Fix the bug',
          }),
          signal: expect.any(AbortSignal),
        },
      ]);

      await flushMicrotasks();
      await flushMicrotasks();
      expect(fired).toEqual([
        {
          event: 'SubagentStop',
          matcherValue: 'coder',
          inputData: expect.objectContaining({
            workspaceId: 'workspace-1',
            agentName: 'coder',
            response: 'Bug fixed',
          }),
        },
      ]);
    } finally {
      await ix?.dispose();
      await disposables.dispose();
    }
  });

  it('waits for dynamic hooks to load before running the first blocking hook', async () => {
    const disposables = new DisposableStore();
    let ix: TestInstantiationService | undefined;
    try {
      const loop = stubLoopWithHooks();
      const context = stubContextMemory();
      let resolveReady!: () => void;
      const ready = new Promise<void>((resolve) => {
        resolveReady = resolve;
      });

      ix = createServices(disposables, {
        strict: true,
        additionalServices: (reg) => {
          registerStateServices(reg);
          reg.defineInstance(IBootstrapService, stubBootstrap());
          reg.defineInstance(ISessionContext, stubSessionContext());
          reg.defineInstance(ISessionMetadata, stubSessionMetadata());
          reg.definePartialInstance(IConfigService, {
            ready,
            get: <T = unknown>(domain: string): T =>
              (domain === HOOKS_SECTION
                ? [
                  {
                    event: 'Stop' as const,
                    command: nodeCommand('process.stderr.write("loaded stop hook"); process.exit(2);'),
                    timeout: 5,
                  },
                ]
                : undefined) as T,
          });
          reg.definePartialInstance(IPluginService, {
            enabledHooks: async () => [],
            onDidReload: Event.None as IPluginService['onDidReload'],
          });
          reg.defineInstance(IAgentContextMemoryService, context);
          reg.defineInstance(IAgentLoopService, loop);
          reg.define(IEventBus, EventBusService);
          reg.definePartialInstance(IAgentPromptService, {
            hooks: createHooks(['onBeforeSubmitPrompt']),
          });
          reg.defineInstance(IAgentToolExecutorService, stubToolExecutor());
          reg.definePartialInstance(IAgentPermissionGate, {});
          reg.definePartialInstance(IAgentFullCompactionService, {
            hooks: createHooks(['onWillCompact']),
          });
          reg.definePartialInstance(IAgentTaskService, {});
          reg.definePartialInstance(IAgentProfileService, { getRecipeScriptHooks: async () => [] });
          reg.define(IHostProcessService, HostProcessService);
          reg.definePartialInstance(ISessionIndex, { get: async () => undefined });
          reg.definePartialInstance(IPluginUsageService, { enabled: () => false });
          reg.defineInstance(IEventDispatcher, {
            _serviceBrand: undefined,
            hooks: { onDidRestore: new OrderedHookSlot() },
            dispatch: async () => {},
          } as unknown as IEventDispatcher);
        },
      });
      ix.set(IExternalHooksRunnerService, new SyncDescriptor(ExternalHooksRunnerService));
      ix.set(IAgentExternalHooksService, new SyncDescriptor(AgentExternalHooksService));
      ix.get(IAgentExternalHooksService);

      const afterStep = makeAfterStep(new AbortController().signal);
      let completed = false;
      const pending = loop.hooks.onDidFinishStep.run(afterStep).then(() => {
        completed = true;
      });
      await flushMicrotasks();
      expect(completed).toBe(false);

      resolveReady();
      await pending;

      expect(loop.hasPendingRequests()).toBe(true);
      expect(context.messages.at(-1)).toEqual(
        expect.objectContaining({
          role: 'user',
          content: [{ type: 'text', text: '<system-reminder>\nloaded stop hook\n</system-reminder>' }],
          origin: { kind: 'system_trigger', name: 'stop_hook' },
        }),
      );
    } finally {
      await ix?.dispose();
      await disposables.dispose();
    }
  });

  it('fires a Notification hook only when its matcher equals the notification matcher value', async () => {
    const engine = makeHookRunner([
      {
        event: 'Notification',
        matcher: 'task_completed',
        command: nodeCommand('process.stdout.write("notified");'),
        timeout: 5,
      },
      {
        event: 'Notification',
        matcher: 'other_type',
        command: nodeCommand('process.stdout.write("other");'),
        timeout: 5,
      },
    ]);

    const results = await engine.trigger('Notification', {
      matcherValue: 'task_completed',
      inputData: { notificationType: 'task_completed', title: 'Done' },
    });

    expect(results).toHaveLength(1);
    expect(results[0]?.stdout?.trim()).toBe('notified');
  });

  it.each(['complete', 'cancel'] as const)('R1 keeps a post-tool process on the caller lifecycle after batch done (%s)', async (ending) => {
    const disposables = new DisposableStore();
    let resolveSpawned!: () => void;
    const spawned = new Promise<void>((resolve) => { resolveSpawned = resolve; });
    let resolveExited!: (code: number) => void;
    const exited = new Promise<number>((resolve) => { resolveExited = resolve; });
    let resolveDisposed!: () => void;
    const disposed = new Promise<void>((resolve) => { resolveDisposed = resolve; });
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const kills: Array<NodeJS.Signals | undefined> = [];
    let processDisposed = false;
    let processCompleted = false;
    let postHook: ReturnType<IExternalHooksRunnerService['fireAndForgetTrigger']> | undefined;
    const completeProcess = (): void => {
      if (processCompleted) return;
      processCompleted = true;
      stdout.end('hook completed');
      stderr.end();
      resolveExited(0);
    };
    try {
      const ix = createServices(disposables, {
        strict: true,
        additionalServices: (reg) => {
          registerStateServices(reg);
          registerTestAgentWireServices(reg, 'wire/post-hook-lifetime');
          reg.define(IAgentToolExecutorService, AgentToolExecutorService);
          reg.define(IAgentToolRegistryService, AgentToolRegistryService);
          reg.definePartialInstance(IAgentToolResultTruncationService, {
            truncateForModel: async (input) => input.result,
          });
          reg.define(IExternalHooksRunnerService, ExternalHooksRunnerService);
          reg.define(IAgentExternalHooksService, AgentExternalHooksService);
          reg.definePartialInstance(IConfigService, {
            ready: Promise.resolve(),
            get: <T = unknown>(section: string): T => (section === HOOKS_SECTION
              ? [{ event: 'PostToolUse', command: 'post-hook-fixture', timeout: 5 }] : undefined) as T,
          });
          reg.definePartialInstance(IPluginService, { enabledHooks: async () => [], onDidReload: () => ({ dispose() {} }) });
          reg.definePartialInstance(IPluginUsageService, { enabled: () => false });
          reg.definePartialInstance(ISessionIndex, {});
          reg.defineInstance(IBootstrapService, stubBootstrap('/tmp/post-hook-unused-home'));
          reg.definePartialInstance(IHostProcessService, {
            spawn: async () => {
              resolveSpawned();
              return {
                _serviceBrand: undefined, pid: 12345, exitCode: null,
                stdin: new Writable({ write(_chunk, _encoding, done) { done(); } }),
                stdout, stderr,
                wait: () => exited,
                kill: async (signal) => { kills.push(signal); completeProcess(); },
                dispose: () => { processDisposed = true; resolveDisposed(); },
              };
            },
          });
          reg.defineInstance(IAgentLoopService, stubLoopWithHooks());
          reg.definePartialInstance(IAgentPromptService, { hooks: createHooks(['onBeforeSubmitPrompt']) });
          reg.definePartialInstance(IAgentFullCompactionService, { hooks: createHooks(['onWillCompact']) });
          reg.definePartialInstance(IAgentTaskService, {});
          reg.defineInstance(IAgentContextMemoryService, stubContextMemory());
          reg.definePartialInstance(IAgentProfileService, { getRecipeScriptHooks: async () => [] });
          reg.defineInstance(ISessionContext, stubSessionContext());
          reg.defineInstance(ISessionMetadata, stubSessionMetadata());
        },
      });
      const executor = ix.get(IAgentToolExecutorService);
      const runner = ix.get(IExternalHooksRunnerService);
      const trigger = vi.spyOn(runner, 'fireAndForgetTrigger');
      ix.get(IAgentExternalHooksService);
      ix.get(IAgentToolRegistryService).register({
        name: 'ReadFixture', foregroundPolicy: 'instant', description: 'No IO', parameters: { type: 'object' },
        resolveExecution: () => ({ approvalRule: 'ReadFixture', accesses: ToolAccesses.none(), execute: async () => ({ output: 'read completed' }) }),
      });
      const caller = new AbortController();
      const stream = executor.execute([{ id: 'read-call', name: 'ReadFixture', type: 'function', arguments: '{}' }], {
        turnId: 0, signal: caller.signal,
      })[Symbol.asyncIterator]();
      expect(await stream.next()).toMatchObject({ value: { toolCallId: 'read-call', result: { output: 'read completed' } } });
      await spawned;
      const triggered = trigger.mock.results[0]!;
      expect(triggered.type).toBe('return');
      postHook = triggered.value;
      const hookSignal = trigger.mock.calls[0]?.[1]?.signal;
      expect(hookSignal?.aborted).toBe(false);
      expect(processDisposed).toBe(false);
      expect((await stream.next()).done).toBe(true);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(caller.signal.aborted).toBe(false);
      expect(hookSignal?.aborted).toBe(false);
      expect(hookSignal).toBe(caller.signal);
      expect(kills).toEqual([]);
      expect(processDisposed).toBe(false);
      if (ending === 'cancel') caller.abort();
      else completeProcess();
      await disposed;
      const results = await postHook;
      expect(results).toEqual([expect.objectContaining(ending === 'cancel'
        ? { action: 'block', timedOut: undefined }
        : { action: 'allow', exitCode: 0, stdout: 'hook completed' })]);
      expect(hookSignal?.aborted).toBe(ending === 'cancel');
      expect(kills).toEqual(ending === 'cancel' ? ['SIGTERM'] : []);
    } finally {
      completeProcess();
      await postHook;
      await disposables.dispose();
    }
  });

  it('runs multiple hooks for the same event in parallel and collects every result', async () => {
    const engine = makeHookRunner([
      {
        event: 'PostToolUse',
        matcher: 'Write',
        command: nodeCommand('process.stdout.write("hook1");'),
        timeout: 5,
      },
      {
        event: 'PostToolUse',
        matcher: 'Write',
        command: nodeCommand('process.stdout.write("hook2");'),
        timeout: 5,
      },
    ]);

    const results = await engine.trigger('PostToolUse', {
      matcherValue: 'Write',
      inputData: { toolName: 'Write' },
    });

    expect(results).toHaveLength(2);
    expect(new Set(results.map((result) => result.stdout?.trim()))).toEqual(
      new Set(['hook1', 'hook2']),
    );
  });

  it('round-trips hook definitions through the externalHooks config transforms', () => {
    const raw = [
      { event: 'PreToolUse', matcher: 'Bash', command: 'echo ok', fail_closed: true },
      {
        event: 'Notification',
        matcher: 'permission_prompt',
        command: 'notify-send Kimi',
        timeout: 5,
      },
    ];

    const parsed = (hooksFromToml(raw) as unknown[]).map((hook) => HookDefSchema.parse(hook));

    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toMatchObject({ event: 'PreToolUse', matcher: 'Bash', failClosed: true });
    expect(parsed[1]).toMatchObject({ event: 'Notification', timeout: 5 });
    expect(hooksToToml(parsed, undefined)).toEqual(raw);
  });

  it('exposes a summary map of event name to registered hook count', async () => {
    const engine = makeHookRunner([
      { event: 'PreToolUse', matcher: 'Bash', command: 'echo 1' },
      { event: 'PreToolUse', matcher: 'Write', command: 'echo 2' },
      { event: 'Stop', command: 'echo 3' },
    ]);

    await engine.ready;
    expect(engine.summary).toEqual({ PreToolUse: 2, Stop: 1 });
  });

  it('feeds the SessionStart source field through stdin and filters by the startup matcher', async () => {
    const engine = makeHookRunner([
      {
        event: 'SessionStart',
        matcher: 'startup',
        command: stdinScript('process.stdout.write(String(parsed.source ?? ""));'),
        timeout: 5,
      },
    ]);

    const matched = await engine.trigger('SessionStart', {
      matcherValue: 'startup',
      inputData: { sessionId: 'test-123', cwd: '/tmp', source: 'startup' },
    });
    expect(matched).toHaveLength(1);
    expect(matched[0]?.stdout?.trim()).toBe('startup');

    const unmatched = await engine.trigger('SessionStart', {
      matcherValue: 'resume',
      inputData: { sessionId: 'test-123', cwd: '/tmp', source: 'resume' },
    });
    expect(unmatched).toHaveLength(0);
  });

  it('fires a PostToolUseFailure hook with the tool error in the payload', async () => {
    const engine = makeHookRunner([
      {
        event: 'PostToolUseFailure',
        matcher: 'Bash',
        command: nodeCommand('process.stdout.write("failure_caught");'),
        timeout: 5,
      },
    ]);

    const results = await engine.trigger('PostToolUseFailure', {
      matcherValue: 'Bash',
      inputData: { toolName: 'Bash', toolInput: {}, error: 'command not found' },
    });

    expect(results).toHaveLength(1);
    expect(results[0]?.action).toBe('allow');
    expect(results[0]?.stdout).toContain('failure_caught');
  });

  it('blocks a UserPromptSubmit prompt when the hook exits 2 and returns the reason to the user', async () => {
    const engine = makeHookRunner([
      {
        event: 'UserPromptSubmit',
        command: nodeCommand('process.stderr.write("no profanity"); process.exit(2);'),
        timeout: 5,
      },
    ]);

    const results = await engine.trigger('UserPromptSubmit', {
      inputData: { prompt: 'bad words here' },
    });

    expect(results).toHaveLength(1);
    expect(results[0]?.action).toBe('block');
    expect(results[0]?.reason).toContain('no profanity');
  });

  it('fires a StopFailure hook on chat provider errors with the error_type field present', async () => {
    const engine = makeHookRunner([
      {
        event: 'StopFailure',
        command: nodeCommand('process.stdout.write("error_logged");'),
        timeout: 5,
      },
    ]);

    const results = await engine.trigger('StopFailure', {
      inputData: { errorType: 'ChatProviderError', errorMessage: 'rate limited' },
    });

    expect(results).toHaveLength(1);
    expect(results[0]?.stdout).toContain('error_logged');
  });

  it('fires a SessionEnd hook only for the matching reason matcher', async () => {
    const engine = makeHookRunner([
      {
        event: 'SessionEnd',
        matcher: 'exit',
        command: nodeCommand('process.stdout.write("goodbye");'),
        timeout: 5,
      },
    ]);

    const matched = await engine.trigger('SessionEnd', {
      matcherValue: 'exit',
      inputData: { sessionId: 's1', reason: 'exit' },
    });
    expect(matched).toHaveLength(1);

    const unmatched = await engine.trigger('SessionEnd', {
      matcherValue: 'clear',
      inputData: { sessionId: 's1', reason: 'clear' },
    });
    expect(unmatched).toHaveLength(0);
  });

  it('runs session external hooks from lifecycle callbacks', async () => {
    const disposables = new DisposableStore();
    let ix: TestInstantiationService | undefined;
    try {
      const lifecycle = stubSessionLifecycle();
      const path = hookLogPath();
      const command = appendHookLogCommand(path);
      const cwd = mkdtempSync(join(tmpdir(), 'session-external-hooks-cwd-'));
      const observe = vi.fn();

      ix = createServices(disposables, {
        strict: true,
        additionalServices: (reg) => {
          registerStateServices(reg);
          reg.defineInstance(ISessionContext, {
            _serviceBrand: undefined,
            sessionId: 'session-1',
            workspaceId: 'workspace-1',
            sessionDir: '/tmp/session-1',
            metaScope: 'sessions/workspace-1/session-1',
            cwd,
            scope: (subKey?: string) =>
              subKey === undefined || subKey === ''
                ? 'sessions/workspace-1/session-1'
                : `sessions/workspace-1/session-1/${subKey}`,
          });
          reg.definePartialInstance(ISessionManager, lifecycle.service);
          reg.defineInstance(ISessionMetadata, stubSessionMetadata());
          reg.defineInstance(ISessionAgentProfileCatalog, stubProfileCatalog());
          reg.defineInstance(IModelService, stubModelService());
          reg.definePartialInstance(IHookRulesSession, {
            ready: Promise.resolve(), observe,
            snapshot: () => ({ revision: 'example-revision', diagnostics: [], rules: [{
              rule: HookRuleSchema.parse({ id: 'start', event: 'session.start', action: { type: 'observe' } }),
              id: 'user/start', namespace: 'user', path: '/example/hooks.toml', mutable: true,
              contentHash: 'example-content', semanticHash: 'example-semantic', active: true,
            }] }),
          });
          reg.definePartialInstance(ISessionSubagentService, {
            hooks: createHooks<AgentTaskHooks, keyof AgentTaskHooks>(['onWillStartAgentTask']),
            onDidStopAgentTask: Event.None as Event<AgentTaskStopHookContext>,
          });
          reg.definePartialInstance(IConfigService, {
            ready: Promise.resolve(),
            get: <T = unknown>(domain: string): T =>
              (domain === HOOKS_SECTION
                ? [
                  { event: 'SessionStart' as const, command, timeout: 5 },
                  { event: 'SessionEnd' as const, command, timeout: 5 },
                ]
                : undefined) as T,
          });
          reg.definePartialInstance(IPluginService, {
            enabledHooks: async () => [],
            onDidReload: Event.None as IPluginService['onDidReload'],
          });
          reg.defineInstance(IBootstrapService, stubBootstrap());
          reg.define(IHostProcessService, HostProcessService);
          reg.definePartialInstance(ISessionIndex, { get: async () => undefined });
          reg.definePartialInstance(IPluginUsageService, { enabled: () => false });
        },
      });
      ix.set(IExternalHooksRunnerService, new SyncDescriptor(ExternalHooksRunnerService));
      ix.set(ISessionExternalHooksService, new SyncDescriptor(SessionExternalHooksService));
      expect(ix.get(IHookRulesSession).snapshot().rules).toHaveLength(1);
      ix.get(ISessionExternalHooksService);

      await lifecycle.fireDidCreate('startup');
      await lifecycle.fireDidCreate('resume');
      await lifecycle.fireDidCreate('fork');
      await lifecycle.fireWillClose('exit');
      await lifecycle.fireWillClose('archive');
      expect(observe).toHaveBeenCalledTimes(2);
      expect(observe).toHaveBeenNthCalledWith(1, expect.objectContaining({ event: 'session.start', reason: 'new', sessionId: 'session-1', configRevision: 'example-revision', isReplay: false, allowedActions: ['observe'] }), 'user/start');
      expect(observe).toHaveBeenNthCalledWith(2, expect.objectContaining({ event: 'session.start', reason: 'resume' }), 'user/start');

      expect(readHookLog(path)).toEqual([
        {
          event: 'SessionStart',
          source: 'startup',
          sessionId: 'session-1',
          cwd,
        },
        {
          event: 'SessionStart',
          source: 'resume',
          sessionId: 'session-1',
          cwd,
        },
        {
          event: 'SessionEnd',
          reason: 'exit',
          sessionId: 'session-1',
          cwd,
        },
        {
          event: 'SessionEnd',
          reason: 'archive',
          sessionId: 'session-1',
          cwd,
        },
      ]);
    } finally {
      await ix?.dispose();
      await disposables.dispose();
    }
  });

  it('fires a SubagentStart hook with the agent_name payload field', async () => {
    const engine = makeHookRunner([
      {
        event: 'SubagentStart',
        matcher: 'coder',
        command: nodeCommand('process.stdout.write("agent_starting");'),
        timeout: 5,
      },
    ]);

    const results = await engine.trigger('SubagentStart', {
      matcherValue: 'coder',
      inputData: { agentName: 'coder', prompt: 'Fix the bug' },
    });

    expect(results).toHaveLength(1);
    expect(results[0]?.stdout).toContain('agent_starting');
  });

  it('fires a SubagentStop hook on subagent completion', async () => {
    const engine = makeHookRunner([
      {
        event: 'SubagentStop',
        matcher: 'coder',
        command: nodeCommand('process.stdout.write("agent_done");'),
        timeout: 5,
      },
    ]);

    const results = await engine.trigger('SubagentStop', {
      matcherValue: 'coder',
      inputData: { agentName: 'coder', response: 'Bug fixed' },
    });

    expect(results).toHaveLength(1);
    expect(results[0]?.stdout).toContain('agent_done');
  });

  it('fires PreCompact and PostCompact hooks around compaction with trigger and token payloads', async () => {
    const engine = makeHookRunner([
      {
        event: 'PreCompact',
        matcher: 'auto',
        command: nodeCommand('process.stdout.write("pre_compact");'),
        timeout: 5,
      },
      {
        event: 'PostCompact',
        matcher: 'auto',
        command: nodeCommand('process.stdout.write("post_compact");'),
        timeout: 5,
      },
    ]);

    const pre = await engine.trigger('PreCompact', {
      matcherValue: 'auto',
      inputData: { trigger: 'auto', tokenCount: 150000 },
    });
    expect(pre).toHaveLength(1);
    expect(pre[0]?.stdout).toContain('pre_compact');

    const post = await engine.trigger('PostCompact', {
      matcherValue: 'auto',
      inputData: { trigger: 'auto', estimatedTokenCount: 50000 },
    });
    expect(post).toHaveLength(1);
    expect(post[0]?.stdout).toContain('post_compact');
  });

  it('dispatches SubagentStart and SubagentStop hooks with the agent matcher and payload', async () => {
    const engine = makeHookRunner([
      {
        event: 'SubagentStart',
        matcher: 'explore',
        command: stdinScript(
          "process.stdout.write('start:' + parsed.agent_name + ':' + parsed.prompt);",
        ),
        timeout: 5,
      },
      {
        event: 'SubagentStop',
        matcher: 'explore',
        command: stdinScript(
          "process.stdout.write('stop:' + parsed.agent_name + ':' + parsed.response);",
        ),
        timeout: 5,
      },
    ]);

    const start = await engine.trigger('SubagentStart', {
      matcherValue: 'explore',
      inputData: { agentName: 'explore', prompt: 'find files' },
    });
    expect(start).toHaveLength(1);
    expect(start[0]?.stdout).toContain('start:explore:find files');

    const stop = await engine.trigger('SubagentStop', {
      matcherValue: 'explore',
      inputData: { agentName: 'explore', response: 'done' },
    });
    expect(stop).toHaveLength(1);
    expect(stop[0]?.stdout).toContain('stop:explore:done');
  });

  it('enriches SessionStart with model, profile, session title, and client type', async () => {
    const disposables = new DisposableStore();
    let ix: TestInstantiationService | undefined;
    try {
      const lifecycle = stubSessionLifecycle();
      const path = hookLogPath();
      const command = stdinScript([
        'const fs = require("node:fs");',
        'fs.appendFileSync(',
        `  ${JSON.stringify(path)},`,
        '  JSON.stringify({',
        '    event: parsed.hook_event_name,',
        '    model: parsed.model,',
        '    profile: parsed.profile,',
        '    sessionTitle: parsed.session_title,',
        '    clientType: parsed.client_type,',
        '  }) + "\\n",',
        ');',
      ].join('\n'));

      ix = createServices(disposables, {
        strict: true,
        additionalServices: (reg) => {
          registerStateServices(reg);
          reg.defineInstance(ISessionContext, stubSessionContext());
          reg.definePartialInstance(ISessionManager, lifecycle.service);
          reg.defineInstance(ISessionMetadata, stubSessionMetadata('My Session'));
          reg.defineInstance(ISessionAgentProfileCatalog, stubProfileCatalog('coder'));
          reg.defineInstance(IModelService, stubModelService('kimi-k2'));
          reg.definePartialInstance(ISessionSubagentService, {
            hooks: createHooks<AgentTaskHooks, keyof AgentTaskHooks>(['onWillStartAgentTask']),
            onDidStopAgentTask: Event.None as Event<AgentTaskStopHookContext>,
          });
          reg.definePartialInstance(IConfigService, {
            ready: Promise.resolve(),
            get: <T = unknown>(domain: string): T =>
              (domain === HOOKS_SECTION
                ? [{ event: 'SessionStart' as const, command, timeout: 5 }]
                : undefined) as T,
          });
          reg.definePartialInstance(IPluginService, {
            enabledHooks: async () => [],
            onDidReload: Event.None as IPluginService['onDidReload'],
          });
          reg.defineInstance(IBootstrapService, stubBootstrap());
          reg.define(IHostProcessService, HostProcessService);
          reg.definePartialInstance(ISessionIndex, { get: async () => undefined });
          reg.definePartialInstance(IPluginUsageService, { enabled: () => false });
        },
      });
      ix.set(IExternalHooksRunnerService, new SyncDescriptor(ExternalHooksRunnerService));
      ix.set(ISessionExternalHooksService, new SyncDescriptor(SessionExternalHooksService));
      ix.get(ISessionExternalHooksService);
      await flushMicrotasks();

      await lifecycle.fireDidCreate('startup');

      expect(readHookLog(path)).toEqual([
        {
          event: 'SessionStart',
          model: 'kimi-k2',
          profile: 'coder',
          sessionTitle: 'My Session',
          clientType: 'test_platform',
        },
      ]);
    } finally {
      await ix?.dispose();
      await disposables.dispose();
    }
  });

  it('translates turn.started, prompt.queued, and task.started bus events into hooks', async () => {
    const disposables = new DisposableStore();
    let ix: TestInstantiationService | undefined;
    try {
      const fired: Array<{
        event: string;
        matcherValue?: unknown;
        inputData?: unknown;
      }> = [];
      const hookEngine = {
        trigger: async () => [],
        triggerBlock: async () => undefined,
        fireAndForgetTrigger: async (
          event: string,
          args: { matcherValue?: unknown; inputData?: unknown },
        ) => {
          fired.push({
            event,
            matcherValue: args.matcherValue,
            inputData: args.inputData,
          });
          return [];
        },
      };

      ix = createServices(disposables, {
        strict: true,
        additionalServices: (reg) => {
          registerStateServices(reg);
          registerTestAgentWireServices(reg, 'wire/external-hooks');
          reg.defineInstance(IBootstrapService, stubBootstrap());
          reg.defineInstance(ISessionContext, stubSessionContext());
          reg.defineInstance(ISessionMetadata, stubSessionMetadata('My Session'));
          reg.definePartialInstance(IConfigService, {});
          reg.definePartialInstance(IPluginService, {});
          reg.defineInstance(IAgentContextMemoryService, stubContextMemory());
          reg.defineInstance(IAgentLoopService, stubLoopWithHooks());
          reg.define(IEventBus, EventBusService);
          reg.definePartialInstance(IAgentPromptService, {
            hooks: createHooks(['onBeforeSubmitPrompt']),
          });
          reg.defineInstance(IAgentToolExecutorService, stubToolExecutor());
          reg.definePartialInstance(IAgentPermissionGate, {});
          reg.definePartialInstance(IAgentFullCompactionService, {
            hooks: createHooks(['onWillCompact']),
          });
          reg.definePartialInstance(IAgentTaskService, {});
          reg.definePartialInstance(IAgentProfileService, { getRecipeScriptHooks: async () => [] });
        },
      });
      ix.set(IExternalHooksRunnerService, stubHookRunner(hookEngine));
      ix.set(IAgentExternalHooksService, new SyncDescriptor(AgentExternalHooksService));
      ix.get(IAgentExternalHooksService);
      const eventBus = ix.get(IEventBus);
      await flushMicrotasks();

      eventBus.publish(
        new TurnStarted({
          turnId: 3,
          origin: { kind: 'system_trigger', name: 'goal' },
        }),
      );
      const queuedContent = [{ type: 'text' as const, text: 'later' }];
      eventBus.publish(
        new PromptQueued({
          promptId: 'p1',
          content: queuedContent,
          queueLength: 2,
        }),
      );
      eventBus.publish(
        new TaskStarted({
          info: {
            taskId: 'task-1',
            kind: 'process',
            description: 'npm test',
            status: 'running',
            startedAt: 123,
          } as unknown as AgentTaskInfo,
        }),
      );
      await flushMicrotasks();

      expect(fired).toEqual([
        {
          event: 'TurnStarted',
          matcherValue: 'system_trigger',
          inputData: expect.objectContaining({
            sessionTitle: 'My Session',
            workspaceId: 'workspace-1',
            agentId: 'test-agent',
            agentRole: 'root',
            turnId: 3,
            origin: { kind: 'system_trigger', name: 'goal' },
            originKind: 'system_trigger',
            originName: 'goal',
            prompt: undefined,
          }),
        },
        {
          event: 'UserPromptQueued',
          matcherValue: queuedContent,
          inputData: expect.objectContaining({
            sessionTitle: 'My Session',
            workspaceId: 'workspace-1',
            agentId: 'test-agent',
            agentRole: 'root',
            turnId: 3,
            promptId: 'p1',
            origin: { kind: 'user' },
            channel: 'direct',
            prompt: queuedContent,
            promptText: 'later',
            queueLength: 2,
          }),
        },
        {
          event: 'TaskStarted',
          matcherValue: 'process',
          inputData: expect.objectContaining({
            sessionTitle: 'My Session',
            workspaceId: 'workspace-1',
            agentId: 'test-agent',
            agentRole: 'root',
            turnId: 3,
            taskId: 'task-1',
            kind: 'process',
            description: 'npm test',
            status: 'running',
            detached: undefined,
            startedAt: 123,
          }),
        },
      ]);
    } finally {
      await ix?.dispose();
      await disposables.dispose();
    }
  });

  it('fires SessionHeartbeat on the interval when the event is configured', async () => {
    vi.useFakeTimers();
    const disposables = new DisposableStore();
    let ix: TestInstantiationService | undefined;
    try {
      const fired: string[] = [];
      const hookEngine = {
        trigger: async () => [],
        triggerBlock: async () => undefined,
        fireAndForgetTrigger: async (event: string) => {
          fired.push(event);
          return [];
        },
        hasHooksFor: (event: string) => event === 'SessionHeartbeat',
      };

      ix = createServices(disposables, {
        strict: true,
        additionalServices: (reg) => {
          registerStateServices(reg);
          reg.defineInstance(ISessionContext, stubSessionContext());
          reg.definePartialInstance(ISessionManager, stubSessionLifecycle().service);
          reg.defineInstance(ISessionMetadata, stubSessionMetadata());
          reg.defineInstance(ISessionAgentProfileCatalog, stubProfileCatalog());
          reg.defineInstance(IModelService, stubModelService());
          reg.definePartialInstance(ISessionSubagentService, {
            hooks: createHooks<AgentTaskHooks, keyof AgentTaskHooks>(['onWillStartAgentTask']),
            onDidStopAgentTask: Event.None as Event<AgentTaskStopHookContext>,
          });
        },
      });
      ix.set(IExternalHooksRunnerService, stubHookRunner(hookEngine));
      ix.set(ISessionExternalHooksService, new SyncDescriptor(SessionExternalHooksService));
      ix.get(ISessionExternalHooksService);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(fired).toEqual(['SessionHeartbeat']);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fired).toEqual(['SessionHeartbeat', 'SessionHeartbeat']);
    } finally {
      await ix?.dispose();
      await disposables.dispose();
      vi.useRealTimers();
    }
  });

  it('skips SessionHeartbeat ticks when no hook is registered for the event', async () => {
    vi.useFakeTimers();
    const disposables = new DisposableStore();
    let ix: TestInstantiationService | undefined;
    try {
      const fired: string[] = [];
      const hookEngine = {
        trigger: async () => [],
        triggerBlock: async () => undefined,
        fireAndForgetTrigger: async (event: string) => {
          fired.push(event);
          return [];
        },
      };

      ix = createServices(disposables, {
        strict: true,
        additionalServices: (reg) => {
          registerStateServices(reg);
          reg.defineInstance(ISessionContext, stubSessionContext());
          reg.definePartialInstance(ISessionManager, stubSessionLifecycle().service);
          reg.defineInstance(ISessionMetadata, stubSessionMetadata());
          reg.defineInstance(ISessionAgentProfileCatalog, stubProfileCatalog());
          reg.defineInstance(IModelService, stubModelService());
          reg.definePartialInstance(ISessionSubagentService, {
            hooks: createHooks<AgentTaskHooks, keyof AgentTaskHooks>(['onWillStartAgentTask']),
            onDidStopAgentTask: Event.None as Event<AgentTaskStopHookContext>,
          });
        },
      });
      ix.set(IExternalHooksRunnerService, stubHookRunner(hookEngine));
      ix.set(ISessionExternalHooksService, new SyncDescriptor(SessionExternalHooksService));
      ix.get(ISessionExternalHooksService);

      await vi.advanceTimersByTimeAsync(180_000);
      expect(fired).toEqual([]);
    } finally {
      await ix?.dispose();
      await disposables.dispose();
      vi.useRealTimers();
    }
  });

  it('arms and disarms SessionHeartbeat when the hook index reloads', async () => {
    vi.useFakeTimers();
    const disposables = new DisposableStore();
    let ix: TestInstantiationService | undefined;
    try {
      const fired: string[] = [];
      const reloadEmitter = disposables.add(new Emitter<void>());
      let heartbeatEnabled = false;
      const hookEngine = {
        trigger: async () => [],
        triggerBlock: async () => undefined,
        fireAndForgetTrigger: async (event: string) => {
          fired.push(event);
          return [];
        },
        hasHooksFor: (event: string) => heartbeatEnabled && event === 'SessionHeartbeat',
        onDidReload: reloadEmitter.event,
      };

      ix = createServices(disposables, {
        strict: true,
        additionalServices: (reg) => {
          registerStateServices(reg);
          reg.defineInstance(ISessionContext, stubSessionContext());
          reg.definePartialInstance(ISessionManager, stubSessionLifecycle().service);
          reg.defineInstance(ISessionMetadata, stubSessionMetadata());
          reg.defineInstance(ISessionAgentProfileCatalog, stubProfileCatalog());
          reg.defineInstance(IModelService, stubModelService());
          reg.definePartialInstance(ISessionSubagentService, {
            hooks: createHooks<AgentTaskHooks, keyof AgentTaskHooks>(['onWillStartAgentTask']),
            onDidStopAgentTask: Event.None as Event<AgentTaskStopHookContext>,
          });
        },
      });
      ix.set(IExternalHooksRunnerService, stubHookRunner(hookEngine));
      ix.set(ISessionExternalHooksService, new SyncDescriptor(SessionExternalHooksService));
      ix.get(ISessionExternalHooksService);

      await vi.advanceTimersByTimeAsync(120_000);
      expect(fired).toEqual([]);

      heartbeatEnabled = true;
      reloadEmitter.fire();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fired).toEqual(['SessionHeartbeat']);

      heartbeatEnabled = false;
      reloadEmitter.fire();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(fired).toEqual(['SessionHeartbeat']);
    } finally {
      await ix?.dispose();
      await disposables.dispose();
      vi.useRealTimers();
    }
  });

  it('delivers a UserPromptSubmit hook result through the observable user channel', async () => {
    const disposables = new DisposableStore();
    let ix: TestInstantiationService | undefined;
    try {
      const context = stubContextMemory();
      const promptHooks = createHooks<
        { onBeforeSubmitPrompt: PromptSubmitContext },
        'onBeforeSubmitPrompt'
      >(['onBeforeSubmitPrompt']);
      const hookEngine = {
        trigger: async () => [{ action: 'allow', stdout: 'remember the lint rule' }],
        triggerBlock: async () => undefined,
        fireAndForgetTrigger: async () => [],
      };

      ix = createServices(disposables, {
        strict: true,
        additionalServices: (reg) => {
          registerStateServices(reg);
          registerTestAgentWireServices(reg, 'wire/external-hooks');
          reg.defineInstance(IBootstrapService, stubBootstrap());
          reg.defineInstance(ISessionContext, stubSessionContext());
          reg.defineInstance(ISessionMetadata, stubSessionMetadata());
          reg.definePartialInstance(IConfigService, {});
          reg.definePartialInstance(IPluginService, {});
          reg.defineInstance(IAgentContextMemoryService, context);
          reg.defineInstance(IAgentLoopService, stubLoopWithHooks());
          reg.define(IEventBus, EventBusService);
          reg.definePartialInstance(IAgentPromptService, { hooks: promptHooks });
          reg.defineInstance(IAgentToolExecutorService, stubToolExecutor());
          reg.definePartialInstance(IAgentPermissionGate, {});
          reg.definePartialInstance(IAgentFullCompactionService, {
            hooks: createHooks(['onWillCompact']),
          });
          reg.definePartialInstance(IAgentTaskService, {});
          reg.definePartialInstance(IAgentProfileService, { getRecipeScriptHooks: async () => [] });
        },
      });
      ix.set(IExternalHooksRunnerService, stubHookRunner(hookEngine));
      ix.set(IAgentExternalHooksService, new SyncDescriptor(AgentExternalHooksService));
      ix.get(IAgentExternalHooksService);

      const promptMessage: ContextMessage = {
        role: 'user',
        content: [{ type: 'text', text: 'fix the lint error' }],
        toolCalls: [],
        origin: { kind: 'user' },
      };
      await promptHooks.onBeforeSubmitPrompt.run({ promptMessage, isSteer: false, block: false });

      expect(context.messages).toHaveLength(1);
      expect(context.messages[0]?.origin).toEqual({
        kind: 'hook_result',
        event: 'UserPromptSubmit',
      });
      expect(context.messages[0]?.content).toEqual([
        {
          type: 'text',
          text: '<system-reminder>\n<hook_result hook_event="UserPromptSubmit">\nremember the lint rule\n</hook_result>\n</system-reminder>',
        },
      ]);
      expect(context.observableMessages).toEqual([context.messages[0]]);
    } finally {
      await ix?.dispose();
      await disposables.dispose();
    }
  });

  it.each(['root', 'subagent'] as const)('delivers rich %s context and routes only its stop event on stdin JSON', async (agentRole) => {
    const agentId = agentRole === 'root' ? 'main' : 'agent-sub-7';
    const parentAgentId = agentRole === 'root' ? undefined : 'main';
    const disposables = new DisposableStore();
    let ix: TestInstantiationService | undefined;
    const logPath = hookLogPath();
    const recordCommand = stdinScript([
      'const fs = require("node:fs");',
      `fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(parsed) + "\\n");`,
    ].join('\n'));
    try {
      const context = stubContextMemory();
      const loop = stubLoopWithHooks();
      const promptHooks = createHooks<
        { onBeforeSubmitPrompt: PromptSubmitContext },
        'onBeforeSubmitPrompt'
      >(['onBeforeSubmitPrompt']);
      const sessionCtx = {
        ...stubSessionContext(),
        cwd: process.cwd(),
      };
      const engine = makeHookRunner([
        { event: 'UserPromptSubmit', command: recordCommand, timeout: 5 },
        { event: 'UserPromptQueued', command: recordCommand, timeout: 5 },
        { event: 'TurnStarted', command: recordCommand, timeout: 5 },
        { event: 'PreToolUse', command: recordCommand, timeout: 5 },
        { event: 'PostToolUse', command: recordCommand, timeout: 5 },
        { event: 'Stop', command: recordCommand, timeout: 5 },
        { event: 'SubagentStop', command: recordCommand, timeout: 5 },
      ]);

      ix = createServices(disposables, {
        strict: true,
        additionalServices: (reg) => {
          registerStateServices(reg);
          registerTestAgentWireServices(reg, 'wire/rich-context-hooks');
          reg.defineInstance(IBootstrapService, stubBootstrap());
          reg.defineInstance(ISessionContext, sessionCtx);
          reg.defineInstance(ISessionMetadata, stubSessionMetadata('Deep Research Session'));
          reg.defineInstance(
            IAgentScopeContext,
            makeAgentScopeContext({
              agentId,
              agentScope: `agents/${agentId}`,
              parentAgentId,
            }),
          );
          reg.defineInstance(ISessionHookWorkspace, {
            _serviceBrand: undefined,
            root: process.cwd(),
            trust: {} as ISessionHookWorkspace['trust'],
            runtime: {
              identity: { workspaceId: 'ws-research', runtimeId: 'local', generation: '1' },
            } as ISessionHookWorkspace['runtime'],
          });
          reg.definePartialInstance(IModelService, {
            resolveId: (alias: string) => (alias === 'research-alias' ? 'canonical/research-model' : alias),
            get: (id: string) =>
              id === 'canonical/research-model'
                ? ({ provider: 'example-provider', model: 'vendor-wire-v2', maxContextSize: 200_000 } as ReturnType<IModelService['get']>)
                : undefined,
          });
          reg.definePartialInstance(IProviderService, {
            getDefaultProvider: () => 'example-provider',
            get: (id: string) =>
              id === 'example-provider'
                ? ({ type: 'openai_responses' } as ReturnType<IProviderService['get']>)
                : undefined,
          });
          reg.definePartialInstance(IAgentPermissionModeService, {
            mode: 'auto',
          });
          reg.definePartialInstance(IAgentProfileService, {
            data: () => ({
              modelAlias: 'research-alias',
              profileName: 'researcher',
              profileDefinitionId: 'builtin/researcher',
              routeId: 'deep-route',
              thinkingLevel: 'high',
              effectiveThinkingLevel: 'high',
              executorId: 'native',
              boundProfile: { sourcePath: '/profiles/researcher.md' },
            } as ReturnType<IAgentProfileService['data']>),
            getEffectiveThinkingLevel: () => 'high',
            getRecipeScriptHooks: async () => [],
          });
          reg.definePartialInstance(IConfigService, {});
          reg.definePartialInstance(IPluginService, {});
          reg.defineInstance(IAgentContextMemoryService, context);
          reg.define(IAgentToolExecutorService, AgentToolExecutorService);
          reg.define(IAgentToolRegistryService, AgentToolRegistryService);
          reg.definePartialInstance(IAgentToolResultTruncationService, {
            truncateForModel: async (input) => input.result,
          });
          reg.defineInstance(IAgentLoopService, loop);
          reg.define(IEventBus, EventBusService);
          reg.definePartialInstance(IAgentPromptService, { hooks: promptHooks });
          reg.definePartialInstance(IAgentPermissionGate, {});
          reg.definePartialInstance(IAgentFullCompactionService, {
            hooks: createHooks(['onWillCompact']),
          });
          reg.definePartialInstance(IAgentTaskService, {});
        },
      });
      ix.set(IExternalHooksRunnerService, engine);
      ix.set(IAgentExternalHooksService, new SyncDescriptor(AgentExternalHooksService));
      ix.get(IAgentExternalHooksService);
      await flushMicrotasks();

      const eventBus = ix.get(IEventBus);
      const executor = ix.get(IAgentToolExecutorService);
      ix.get(IAgentToolRegistryService).register({
        name: 'ReadFixture',
        foregroundPolicy: 'instant',
        description: 'Reads fixture',
        parameters: { type: 'object' },
        resolveExecution: () => ({
          approvalRule: 'ReadFixture',
          accesses: ToolAccesses.none(),
          execute: async () => ({ output: 'fixture content' }),
        }),
      });

      const imOrigin: NonNullable<ContextMessage['origin']> = {
        kind: 'user',
        im: {
          provider_kind: 'telegram',
          provider_instance_id: 'tg-1',
          account_id: 'bot-1',
          identity: {
            chat_id: 'chat-42',
            sender_id: 'user-9',
            topic_id: '0',
          },
        },
      };
      const promptMessage: ContextMessage = {
        id: 'msg-submit-1',
        role: 'user',
        content: [
          { type: 'text', text: '<system-reminder>internal context</system-reminder>' },
          { type: 'text', text: '请帮我调研 Hook 参数' },
        ],
        toolCalls: [],
        origin: imOrigin,
      };
      await promptHooks.onBeforeSubmitPrompt.run({
        promptId: 'prompt-submit-1',
        userMessageId: 'user-msg-1',
        promptMessage,
        isSteer: false,
        block: false,
      });

      eventBus.publish(
        new TurnStarted({
          turnId: 12,
          promptId: 'prompt-submit-1',
          origin: imOrigin,
          prompt: '请帮我调研 Hook 参数',
        }),
      );
      eventBus.publish(
        new TurnStepStarted({
          turnId: 12,
          step: 3,
          stepId: 'step-12-3',
        }),
      );
      eventBus.publish(
        new PromptQueued({
          promptId: 'prompt-queued-2',
          userMessageId: 'user-msg-2',
          origin: imOrigin,
          content: [{ type: 'text', text: '补充调研范围' }],
          queueLength: 1,
        }),
      );

      const signal = new AbortController().signal;
      for await (const _item of executor.execute(
        [{ id: 'call-read-1', name: 'ReadFixture', type: 'function', arguments: '{"path":"README.md"}' }],
        { turnId: 12, signal },
      )) {
        void _item;
      }

      await loop.hooks.onDidFinishStep.run({
        ...makeAfterStep(signal),
        turnId: 12,
        step: 3,
      });

      for (let attempt = 0; attempt < 40 && readHookLog(logPath).length < 6; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }

      const entries = readHookLog(logPath);
      expect(entries).toHaveLength(6);
      const byEvent = new Map(entries.map((entry) => [entry['hook_event_name'], entry]));

      const expectedCommon = {
        session_id: 'session-1',
        session_title: 'Deep Research Session',
        workspace_id: 'ws-research',
        execution_target: 'local',
        cwd: process.cwd(),
        agent_id: agentId,
        agent_role: agentRole,
        ...(parentAgentId === undefined ? {} : { parent_agent_id: parentAgentId }),
        profile_id: 'builtin/researcher',
        profile_name: 'researcher',
        profile_path: '/profiles/researcher.md',
        route_id: 'deep-route',
        model_alias: 'research-alias',
        model_id: 'vendor-wire-v2',
        provider_id: 'example-provider',
        provider_type: 'openai_responses',
        thinking_effort: 'high',
        executor_id: 'native',
        permission_mode: 'auto',
      };

      expect(byEvent.get('UserPromptSubmit')).toMatchObject({
        ...expectedCommon,
        prompt_id: 'prompt-submit-1',
        user_message_id: 'user-msg-1',
        origin: imOrigin,
        channel: 'telegram',
        prompt_text: '请帮我调研 Hook 参数',
        is_steer: false,
      });
      expect(byEvent.get('TurnStarted')).toMatchObject({
        ...expectedCommon,
        turn_id: 12,
        prompt_id: 'prompt-submit-1',
        origin: imOrigin,
        origin_kind: 'user',
        channel: 'telegram',
      });
      expect(byEvent.get('UserPromptQueued')).toMatchObject({
        ...expectedCommon,
        turn_id: 12,
        step: 3,
        prompt_id: 'prompt-queued-2',
        user_message_id: 'user-msg-2',
        origin: imOrigin,
        channel: 'telegram',
        prompt_text: '补充调研范围',
      });
      expect(byEvent.get('PreToolUse')).toMatchObject({
        ...expectedCommon,
        turn_id: 12,
        step: 3,
        tool_name: 'ReadFixture',
        tool_call_id: 'call-read-1',
        tool_input: { path: 'README.md' },
      });
      expect(byEvent.get('PostToolUse')).toMatchObject({
        ...expectedCommon,
        turn_id: 12,
        step: 3,
        tool_name: 'ReadFixture',
        tool_call_id: 'call-read-1',
        tool_input: { path: 'README.md' },
        tool_output: 'fixture content',
      });
      const stopEvent = agentRole === 'root' ? 'Stop' : 'SubagentStop';
      expect(byEvent.has(agentRole === 'root' ? 'SubagentStop' : 'Stop')).toBe(false);
      expect(byEvent.get(stopEvent)).toMatchObject({
        ...expectedCommon,
        turn_id: 12,
        step: 3,
        stop_hook_active: false,
      });
    } finally {
      await ix?.dispose();
      await disposables.dispose();
    }
  });

  it('includes timeout and exit-code details for effective UserPromptSubmit blocks while failing open on non-explicit faults', () => {
    expect(renderUserPromptHookBlockResult([{ action: 'block', timedOut: true }])).toBeUndefined();
    expect(renderUserPromptHookBlockResult([{ action: 'block', exitCode: 1 }])).toBeUndefined();
    expect(renderUserPromptHookBlockResult([{ action: 'block', exitCode: 127 }])).toBeUndefined();
    expect(
      renderUserPromptHookBlockResult([{ action: 'block', exitCode: 0, reason: 'Hook produced invalid protocol JSON output' }]),
    ).toBeUndefined();
    expect(renderUserPromptHookBlockResult([{ action: 'block', timedOut: true, failClosed: true }])).toEqual({
      event: 'UserPromptSubmit',
      message: 'Blocked by UserPromptSubmit hook (timed out)',
      text: '<hook_result hook_event="UserPromptSubmit">\nBlocked by UserPromptSubmit hook (timed out)\n</hook_result>',
    });
    expect(renderUserPromptHookBlockResult([{ action: 'block', exitCode: 1, failClosed: true }])).toEqual({
      event: 'UserPromptSubmit',
      message: 'Blocked by UserPromptSubmit hook (exit code 1)',
      text: '<hook_result hook_event="UserPromptSubmit">\nBlocked by UserPromptSubmit hook (exit code 1)\n</hook_result>',
    });
    expect(renderUserPromptHookBlockResult([{ action: 'block', exitCode: 2 }])).toEqual({
      event: 'UserPromptSubmit',
      message: 'Blocked by UserPromptSubmit hook (exit code 2)',
      text: '<hook_result hook_event="UserPromptSubmit">\nBlocked by UserPromptSubmit hook (exit code 2)\n</hook_result>',
    });
    expect(
      renderUserPromptHookBlockResult([
        { action: 'block', exitCode: 0, structuredOutput: true, reason: 'explicit json block' },
      ]),
    ).toEqual({
      event: 'UserPromptSubmit',
      message: 'explicit json block',
      text: '<hook_result hook_event="UserPromptSubmit">\nexplicit json block\n</hook_result>',
    });
  });

  it('fails open on crashing or timed-out UserPromptSubmit and PreToolUse hooks in AgentExternalHooksService while honoring explicit and failClosed blocks', async () => {
    const disposables = new DisposableStore();
    let ix: TestInstantiationService | undefined;
    const warn = vi.fn();
    const runner = makeHookRunner(
      [
        { event: 'UserPromptSubmit', matcher: 'fault-exit1', command: nodeCommand('process.stderr.write("script crash"); process.exit(1);'), timeout: 5 },
        { event: 'UserPromptSubmit', matcher: 'fault-timeout', command: nodeCommand('setTimeout(() => {}, 10000);'), timeout: 0.05 },
        { event: 'UserPromptSubmit', matcher: 'fault-badjson', command: nodeCommand('process.stdout.write("{\\"hookSpecificOutput\\":");'), timeout: 5 },
        { event: 'UserPromptSubmit', matcher: 'explicit-deny', command: nodeCommand('process.stdout.write(JSON.stringify({ decision: "block", reason: "no secrets" }));'), timeout: 5 },
        { event: 'UserPromptSubmit', matcher: 'strict-fault', command: nodeCommand('process.stderr.write("hard gate down"); process.exit(1);'), timeout: 5, failClosed: true },
        { event: 'PreToolUse', matcher: 'FaultTool', command: nodeCommand('process.exit(1);'), timeout: 5 },
        { event: 'PreToolUse', matcher: 'StrictFaultTool', command: nodeCommand('process.stderr.write("strict tool gate"); process.exit(1);'), timeout: 5, failClosed: true },
      ],
      { log: { warn } as unknown as ILogService },
    );
    try {
      const context = stubContextMemory();
      const promptHooks = createHooks<
        { onBeforeSubmitPrompt: PromptSubmitContext },
        'onBeforeSubmitPrompt'
      >(['onBeforeSubmitPrompt']);

      ix = createServices(disposables, {
        strict: true,
        additionalServices: (reg) => {
          registerStateServices(reg);
          registerTestAgentWireServices(reg, 'wire/fail-open-agent');
          reg.defineInstance(IBootstrapService, stubBootstrap());
          reg.defineInstance(ISessionContext, stubSessionContext());
          reg.defineInstance(ISessionMetadata, stubSessionMetadata());
          reg.definePartialInstance(IConfigService, {});
          reg.definePartialInstance(IPluginService, {});
          reg.defineInstance(IAgentContextMemoryService, context);
          reg.defineInstance(IAgentLoopService, stubLoopWithHooks());
          reg.define(IEventBus, EventBusService);
          reg.definePartialInstance(IAgentPromptService, { hooks: promptHooks });
          reg.define(IAgentToolExecutorService, AgentToolExecutorService);
          reg.define(IAgentToolRegistryService, AgentToolRegistryService);
          reg.definePartialInstance(IAgentToolResultTruncationService, {
            truncateForModel: async (input) => input.result,
          });
          reg.definePartialInstance(IAgentPermissionGate, {});
          reg.definePartialInstance(IAgentFullCompactionService, {
            hooks: createHooks(['onWillCompact']),
          });
          reg.definePartialInstance(IAgentTaskService, {});
          reg.definePartialInstance(IAgentProfileService, { getRecipeScriptHooks: async () => [] });
        },
      });
      ix.set(IExternalHooksRunnerService, runner);
      ix.set(IAgentExternalHooksService, new SyncDescriptor(AgentExternalHooksService));
      ix.get(IAgentExternalHooksService);

      for (const text of ['fault-exit1', 'fault-timeout', 'fault-badjson']) {
        const ctx: PromptSubmitContext = {
          promptMessage: {
            role: 'user',
            content: [{ type: 'text', text }],
            toolCalls: [],
            origin: { kind: 'user' },
          },
          isSteer: false,
          block: false,
        };
        await promptHooks.onBeforeSubmitPrompt.run(ctx);
        expect(ctx.block, text).toBe(false);
      }
      expect(context.messages).toEqual([]);

      const explicitCtx: PromptSubmitContext = {
        promptMessage: {
          role: 'user',
          content: [{ type: 'text', text: 'explicit-deny' }],
          toolCalls: [],
          origin: { kind: 'user' },
        },
        isSteer: false,
        block: false,
      };
      await promptHooks.onBeforeSubmitPrompt.run(explicitCtx);
      expect(explicitCtx.block).toBe(true);
      expect(context.messages.at(-1)?.content[0]).toEqual({
        type: 'text',
        text: '<hook_result hook_event="UserPromptSubmit">\nno secrets\n</hook_result>',
      });

      const strictCtx: PromptSubmitContext = {
        promptMessage: {
          role: 'user',
          content: [{ type: 'text', text: 'strict-fault' }],
          toolCalls: [],
          origin: { kind: 'user' },
        },
        isSteer: false,
        block: false,
      };
      await promptHooks.onBeforeSubmitPrompt.run(strictCtx);
      expect(strictCtx.block).toBe(true);
      expect(context.messages.at(-1)?.content[0]).toEqual({
        type: 'text',
        text: '<hook_result hook_event="UserPromptSubmit">\nhard gate down\n</hook_result>',
      });

      const faultToolSpy = vi.fn(async () => ({ output: 'tool ran' }));
      const strictToolSpy = vi.fn(async () => ({ output: 'should not run' }));
      const registry = ix.get(IAgentToolRegistryService);
      registry.register({
        name: 'FaultTool',
        foregroundPolicy: 'instant',
        description: 'Fixture',
        parameters: { type: 'object' },
        resolveExecution: () => ({ approvalRule: 'FaultTool', accesses: ToolAccesses.none(), execute: faultToolSpy }),
      });
      registry.register({
        name: 'StrictFaultTool',
        foregroundPolicy: 'instant',
        description: 'Fixture',
        parameters: { type: 'object' },
        resolveExecution: () => ({ approvalRule: 'StrictFaultTool', accesses: ToolAccesses.none(), execute: strictToolSpy }),
      });

      const executor = ix.get(IAgentToolExecutorService);
      const faultResults: Array<{ readonly result: { readonly isError?: boolean; readonly output: unknown } }> = [];
      for await (const item of executor.execute(
        [{ id: 'c1', name: 'FaultTool', type: 'function', arguments: '{}' }],
        { turnId: 0, signal: new AbortController().signal },
      )) {
        faultResults.push(item);
      }
      expect(faultToolSpy).toHaveBeenCalledOnce();
      expect(faultResults[0]?.result.isError).toBeUndefined();
      expect(faultResults[0]?.result.output).toBe('tool ran');

      const strictResults: Array<{ readonly result: { readonly isError?: boolean; readonly output: unknown } }> = [];
      for await (const item of executor.execute(
        [{ id: 'c2', name: 'StrictFaultTool', type: 'function', arguments: '{}' }],
        { turnId: 0, signal: new AbortController().signal },
      )) {
        strictResults.push(item);
      }
      expect(strictToolSpy).not.toHaveBeenCalled();
      expect(strictResults[0]?.result.isError).toBe(true);
      expect(String(strictResults[0]?.result.output)).toContain('strict tool gate');
      expect(warn).toHaveBeenCalledWith(
        'PreToolUse hook failed; failing open',
        expect.objectContaining({ event: 'PreToolUse', exitCode: 1 }),
      );
    } finally {
      await ix?.dispose();
      await disposables.dispose();
      await runner.dispose();
    }
  }, 15_000);
});

describe('UserPromptSubmit hook during cancelled prompt launch', () => {
  it('aborts the hook signal and drops a late block when the launching prompt is cancelled', async () => {
    const promptSubmitHook = vi.fn<IExternalHooksRunnerService['trigger']>(async () => []);
    const ctx = testAgent({
      hookEngine: {
        trigger: (event, args) =>
          event === 'UserPromptSubmit' ? promptSubmitHook(event, args) : Promise.resolve([]),
        triggerBlock: async () => undefined,
        fireAndForgetTrigger: async () => [],
      },
    });
    try {
      ctx.mockNextResponse({ type: 'text', text: 'second answer' });
      const prompt = ctx.get(IAgentPromptService);
      const hookResults: HookResult[] = [];
      ctx.get(IEventBus).subscribe(HookResult, (event) => hookResults.push(event));

      let markHookEntered!: () => void;
      const hookEntered = new Promise<void>((resolve) => {
        markHookEntered = resolve;
      });
      let finishHook!: () => void;
      const hookFinished = new Promise<void>((resolve) => {
        finishHook = resolve;
      });
      let hookAbortedOnReturn: boolean | undefined;
      promptSubmitHook.mockImplementationOnce(async (_event, args) => {
        markHookEntered();
        await hookFinished;
        hookAbortedOnReturn = args?.signal?.aborted;
        return [{ action: 'block', message: 'blocked by policy' }];
      });

      let markHookChainSettled!: () => void;
      const hookChainSettled = new Promise<void>((resolve) => {
        markHookChainSettled = resolve;
      });
      prompt.hooks.onBeforeSubmitPrompt.register(
        'test-observe-external-hooks',
        async (_ctx, next) => {
          try {
            await next();
          } finally {
            markHookChainSettled();
          }
        },
        { before: 'externalHooks' },
      );

      const first = await prompt.enqueue({
        id: 'first',
        message: { role: 'user', content: [{ type: 'text', text: 'first' }], toolCalls: [], origin: { kind: 'user' } },
        waitForLaunch: false,
      });
      await hookEntered;
      expect(prompt.abort('first')).toBe(true);
      finishHook();
      await hookChainSettled;
      await expect(first.completion).resolves.toMatchObject({ promptId: 'first', state: 'cancelled' });

      const second = await prompt.enqueue({
        id: 'second',
        message: { role: 'user', content: [{ type: 'text', text: 'second' }], toolCalls: [], origin: { kind: 'user' } },
      });
      await expect(second.completion).resolves.toMatchObject({ promptId: 'second', state: 'completed' });

      expect(hookAbortedOnReturn).toBe(true);
      expect(promptSubmitHook).toHaveBeenCalledTimes(2);
      expect(hookResults).toEqual([]);
      expect(ctx.context.get().filter((entry) => entry.origin?.kind === 'hook_result')).toEqual([]);
      const allText = ctx.context
        .get()
        .flatMap((entry) => entry.content.map((part) => (part.type === 'text' ? part.text : '')))
        .join('\n');
      expect(allText).not.toContain('blocked by policy');
    } finally {
      await ctx.dispose();
    }
  });
});

describe('Stop and SubagentStop turn-scoped response plumbing', () => {
  it('passes current-turn response to root Stop hooks and never leaks a previous turn response', async () => {
    const disposables = new DisposableStore();
    let ix: TestInstantiationService | undefined;
    try {
      const loop = stubLoopWithHooks();
      const context = stubContextMemory();
      const observedStops: Array<{ event: string; inputData?: Record<string, unknown> }> = [];
      const hookEngine = {
        trigger: async () => [],
        fireAndForgetTrigger: async () => [],
        triggerBlock: async (event: string, args: { inputData?: Record<string, unknown> }) => {
          observedStops.push({ event, inputData: args.inputData });
          return undefined;
        },
      };

      ix = createServices(disposables, {
        strict: true,
        additionalServices: (reg) => {
          registerStateServices(reg);
          registerTestAgentWireServices(reg, 'wire/stop-response-root');
          reg.defineInstance(IBootstrapService, stubBootstrap());
          reg.defineInstance(ISessionContext, stubSessionContext());
          reg.defineInstance(ISessionMetadata, stubSessionMetadata());
          reg.definePartialInstance(IConfigService, {});
          reg.definePartialInstance(IPluginService, {});
          reg.defineInstance(IAgentContextMemoryService, context);
          reg.defineInstance(IAgentLoopService, loop);
          reg.define(IEventBus, EventBusService);
          reg.definePartialInstance(IAgentPromptService, {
            hooks: createHooks(['onBeforeSubmitPrompt']),
          });
          reg.defineInstance(IAgentToolExecutorService, stubToolExecutor());
          reg.definePartialInstance(IAgentPermissionGate, {});
          reg.definePartialInstance(IAgentFullCompactionService, {
            hooks: createHooks(['onWillCompact']),
          });
          reg.definePartialInstance(IAgentTaskService, {});
          reg.definePartialInstance(IAgentProfileService, { getRecipeScriptHooks: async () => [] });
        },
      });
      ix.set(IExternalHooksRunnerService, stubHookRunner(hookEngine));
      ix.set(IAgentExternalHooksService, new SyncDescriptor(AgentExternalHooksService));
      ix.get(IAgentExternalHooksService);
      const eventBus = ix.get(IEventBus);
      const signal = new AbortController().signal;

      context.append({
        role: 'assistant',
        content: [{ type: 'text', text: 'turn 1 final delivery' }],
        toolCalls: [],
        source: { turnId: 1, step: 1 },
      });
      await loop.hooks.onDidFinishStep.run({ ...makeAfterStep(signal), turnId: 1, step: 1 });
      eventBus.publish(new TurnEnded({ turnId: 1, reason: 'completed', durationMs: 0 }));

      context.append({
        role: 'user',
        content: [{ type: 'text', text: 'next prompt' }],
        toolCalls: [],
        origin: { kind: 'user' },
        source: { turnId: 2 },
      });
      await loop.hooks.onDidFinishStep.run({ ...makeAfterStep(signal), turnId: 2, step: 1 });
      eventBus.publish(new TurnEnded({ turnId: 2, reason: 'completed', durationMs: 0 }));

      context.append({
        role: 'assistant',
        content: [{ type: 'text', text: 'turn 3 answer' }],
        toolCalls: [],
        source: { turnId: 3, step: 1 },
      });
      await loop.hooks.onDidFinishStep.run({ ...makeAfterStep(signal), turnId: 3, step: 1 });

      expect(observedStops).toEqual([
        { event: 'Stop', inputData: expect.objectContaining({ turnId: 1, response: 'turn 1 final delivery' }) },
        { event: 'Stop', inputData: expect.objectContaining({ turnId: 2, response: '' }) },
        { event: 'Stop', inputData: expect.objectContaining({ turnId: 3, response: 'turn 3 answer' }) },
      ]);
    } finally {
      await ix?.dispose();
      await disposables.dispose();
    }
  });

  it('scopes SubagentStop response to the current turn without leaking prior turn text', async () => {
    const disposables = new DisposableStore();
    let ix: TestInstantiationService | undefined;
    try {
      const loop = stubLoopWithHooks();
      const context = stubContextMemory();
      const observedStops: Array<{ event: string; inputData?: Record<string, unknown> }> = [];
      const hookEngine = {
        trigger: async () => [],
        fireAndForgetTrigger: async () => [],
        triggerBlock: async (event: string, args: { inputData?: Record<string, unknown> }) => {
          observedStops.push({ event, inputData: args.inputData });
          return undefined;
        },
      };

      ix = createServices(disposables, {
        strict: true,
        additionalServices: (reg) => {
          registerStateServices(reg);
          registerTestAgentWireServices(reg, 'wire/stop-response-subagent');
          reg.defineInstance(IBootstrapService, stubBootstrap());
          reg.defineInstance(ISessionContext, stubSessionContext());
          reg.defineInstance(ISessionMetadata, stubSessionMetadata());
          reg.defineInstance(
            IAgentScopeContext,
            makeAgentScopeContext({ agentId: 'child-1', agentScope: 'subagent', parentAgentId: 'main' }),
          );
          reg.definePartialInstance(IConfigService, {});
          reg.definePartialInstance(IPluginService, {});
          reg.defineInstance(IAgentContextMemoryService, context);
          reg.defineInstance(IAgentLoopService, loop);
          reg.define(IEventBus, EventBusService);
          reg.definePartialInstance(IAgentPromptService, {
            hooks: createHooks(['onBeforeSubmitPrompt']),
          });
          reg.defineInstance(IAgentToolExecutorService, stubToolExecutor());
          reg.definePartialInstance(IAgentPermissionGate, {});
          reg.definePartialInstance(IAgentFullCompactionService, {
            hooks: createHooks(['onWillCompact']),
          });
          reg.definePartialInstance(IAgentTaskService, {});
          reg.definePartialInstance(IAgentProfileService, { getRecipeScriptHooks: async () => [] });
        },
      });
      ix.set(IExternalHooksRunnerService, stubHookRunner(hookEngine));
      ix.set(IAgentExternalHooksService, new SyncDescriptor(AgentExternalHooksService));
      ix.get(IAgentExternalHooksService);
      const eventBus = ix.get(IEventBus);
      const signal = new AbortController().signal;

      context.append({
        role: 'assistant',
        content: [{ type: 'text', text: 'stale subagent turn 1' }],
        toolCalls: [],
        source: { turnId: 1, step: 1 },
      });
      await loop.hooks.onDidFinishStep.run({ ...makeAfterStep(signal), turnId: 1, step: 1 });
      eventBus.publish(new TurnEnded({ turnId: 1, reason: 'completed', durationMs: 0 }));

      await loop.hooks.onDidFinishStep.run({ ...makeAfterStep(signal), turnId: 2, step: 1 });

      expect(observedStops).toEqual([
        { event: 'SubagentStop', inputData: expect.objectContaining({ turnId: 1, response: 'stale subagent turn 1' }) },
        { event: 'SubagentStop', inputData: expect.objectContaining({ turnId: 2, response: '' }) },
      ]);
    } finally {
      await ix?.dispose();
      await disposables.dispose();
    }
  });

  it('recovers Stop continuation guard across real execution pause/resume on the same turnId without disabling the next turn', async () => {
    const observedStops: Array<{ readonly event: string; readonly turnId?: unknown; readonly step?: unknown; readonly stopHookActive?: unknown }> = [];
    let pauseOnBlock: (() => Promise<void>) | undefined;
    const hookEngine = {
      trigger: async () => [],
      fireAndForgetTrigger: async () => [],
      triggerBlock: async (event: string, args: { inputData?: Record<string, unknown> }) => {
        observedStops.push({
          event,
          turnId: args.inputData?.['turnId'],
          step: args.inputData?.['step'],
          stopHookActive: args.inputData?.['stopHookActive'],
        });
        if (event === 'Stop') {
          if (pauseOnBlock !== undefined) {
            const runPause = pauseOnBlock;
            pauseOnBlock = undefined;
            await runPause();
          }
          return { reason: 'verify before stopping' };
        }
        return undefined;
      },
    };
    const agent = createTestAgent(
      appService(IExternalHooksRunnerService, stubHookRunner(hookEngine)),
    );
    try {
      const control = agent.get(ISessionExecutionControl);
      const loop = agent.get(IAgentLoopService);
      const context = agent.get(IAgentContextMemoryService);
      const states = agent.get(IAgentStateService);

      pauseOnBlock = async () => {
        await control.pause({ operationId: 'pause-after-stop-block' });
      };
      agent.mockNextResponse({ type: 'text', text: 'turn 1 step 1' });
      agent.mockNextResponse({ type: 'text', text: 'turn 1 step 2 after resume' });

      await agent.rpc.prompt({ input: [{ type: 'text', text: 'first turn' }] });
      await vi.waitFor(async () => expect(await control.read()).toMatchObject({ phase: 'paused' }));
      const point = control.resumePoint('main');
      expect(point).toBeDefined();
      const firstTurnId = point!.turnId;
      expect(observedStops).toEqual([
        { event: 'Stop', turnId: firstTurnId, step: 1, stopHookActive: false },
      ]);
      expect(
        context.get().some(
          (message) =>
            message.origin?.kind === 'system_trigger' &&
            message.origin.name === 'stop_hook' &&
            message.source?.turnId === firstTurnId,
        ),
      ).toBe(true);

      expect(loop.preservePausedForExit?.()).toBe(true);
      await loop.settled();

      states.set(externalHooksStopHookContinuationUsedKey, false);

      const internalLoop = loop as unknown as {
        parkedForExit: boolean;
        resumeExecution(resumePoint?: unknown): Promise<{ id: number; result: Promise<unknown> } | undefined>;
        pumpTurns(): void;
      };
      internalLoop.parkedForExit = false;
      const resumedTurn = await internalLoop.resumeExecution(point);
      expect(resumedTurn?.id).toBe(firstTurnId);
      await control.cancelPause({ operationId: 'release-after-stop-block', pauseOperationId: 'pause-after-stop-block' });
      internalLoop.pumpTurns();
      await resumedTurn!.result;
      await loop.settled();

      expect(observedStops).toEqual([
        { event: 'Stop', turnId: firstTurnId, step: 1, stopHookActive: false },
      ]);

      agent.mockNextResponse({ type: 'text', text: 'turn 2 step 1' });
      agent.mockNextResponse({ type: 'text', text: 'turn 2 step 2' });
      await agent.rpc.prompt({ input: [{ type: 'text', text: 'second turn' }] });
      await agent.untilTurnEnd();
      await loop.settled();

      expect(observedStops).toEqual([
        { event: 'Stop', turnId: firstTurnId, step: 1, stopHookActive: false },
        { event: 'Stop', turnId: firstTurnId + 1, step: 1, stopHookActive: false },
      ]);
    } finally {
      await agent.dispose();
    }
  });

  it('recovers SubagentStop guard and session/autonomous marks on same-turn re-materialization', async () => {
    const disposables = new DisposableStore();
    try {
      const context = stubContextMemory();
      const observedStops: Array<{ readonly event: string; readonly turnId?: unknown; readonly stopHookActive?: unknown }> = [];
      const hookEngine = {
        trigger: async () => [],
        fireAndForgetTrigger: async () => [],
        triggerBlock: async (event: string, args: { inputData?: Record<string, unknown> }) => {
          observedStops.push({
            event,
            turnId: args.inputData?.['turnId'],
            stopHookActive: args.inputData?.['stopHookActive'],
          });
          return { reason: 'subagent continue' };
        },
      };

      const mountSubagent = (sessionMark: (agentId: string) => void) => {
        const loop = stubLoopWithHooks();
        const ix = createServices(disposables, {
          strict: true,
          additionalServices: (reg) => {
            registerStateServices(reg);
            registerTestAgentWireServices(reg, `wire/subagent-stop-recover-${Math.random()}`);
            reg.defineInstance(IBootstrapService, stubBootstrap());
            reg.defineInstance(ISessionContext, stubSessionContext());
            reg.defineInstance(ISessionMetadata, stubSessionMetadata());
            reg.defineInstance(
              IAgentScopeContext,
              makeAgentScopeContext({ agentId: 'child-recover', agentScope: 'subagent', parentAgentId: 'main' }),
            );
            reg.definePartialInstance(IConfigService, {});
            reg.definePartialInstance(IPluginService, {});
            reg.defineInstance(IAgentContextMemoryService, context);
            reg.defineInstance(IAgentLoopService, loop);
            reg.define(IEventBus, EventBusService);
            reg.definePartialInstance(IAgentPromptService, {
              hooks: createHooks(['onBeforeSubmitPrompt']),
            });
            reg.defineInstance(IAgentToolExecutorService, stubToolExecutor());
            reg.definePartialInstance(IAgentPermissionGate, {});
            reg.definePartialInstance(IAgentFullCompactionService, {
              hooks: createHooks(['onWillCompact']),
            });
            reg.definePartialInstance(IAgentTaskService, {});
            reg.definePartialInstance(IAgentProfileService, { getRecipeScriptHooks: async () => [] });
            reg.definePartialInstance(ISessionExternalHooksService, {
              markSubagentStopEvaluated: sessionMark,
            });
          },
        });
        ix.set(IExternalHooksRunnerService, stubHookRunner(hookEngine));
        ix.set(IAgentExternalHooksService, new SyncDescriptor(AgentExternalHooksService));
        const service = ix.get(IAgentExternalHooksService);
        return { ix, loop, bus: ix.get(IEventBus), states: ix.get(IAgentStateService), service };
      };

      const signal = new AbortController().signal;
      const firstMark = vi.fn();
      const first = mountSubagent(firstMark);
      first.bus.publish(new TurnStarted({ turnId: 4, origin: { kind: 'user' }, parentReceiptManaged: true }));
      await first.loop.hooks.onDidFinishStep.run({ ...makeAfterStep(signal), turnId: 4, step: 1 });
      expect(observedStops).toHaveLength(1);
      expect(firstMark).toHaveBeenCalledWith('child-recover');

      const secondMark = vi.fn();
      const resumed = mountSubagent(secondMark);
      resumed.bus.publish(new TurnStarted({ turnId: 4, origin: { kind: 'user' }, parentReceiptManaged: true }));
      await resumed.loop.hooks.onDidFinishStep.run({ ...makeAfterStep(signal), turnId: 4, step: 2 });
      expect(observedStops).toHaveLength(1);
      expect(secondMark).toHaveBeenCalledWith('child-recover');
      resumed.bus.publish(new TurnEnded({ turnId: 4, reason: 'completed', durationMs: 0 }));

      resumed.states.contributeState(autonomousReceiptsKey);
      resumed.states.set(autonomousReceiptsKey, {
        pending: {
          5: {
            turnId: 5,
            result: 'auto result',
            endedAt: 1,
          } as never,
        },
      });
      resumed.bus.publish(new TurnStarted({ turnId: 5, origin: { kind: 'user' }, parentReceiptManaged: false }));
      await resumed.loop.hooks.onDidFinishStep.run({ ...makeAfterStep(signal), turnId: 5, step: 1 });
      expect(observedStops).toHaveLength(2);

      const thirdMark = vi.fn();
      const resumedAuto = mountSubagent(thirdMark);
      resumedAuto.states.contributeState(autonomousReceiptsKey);
      resumedAuto.states.set(autonomousReceiptsKey, {
        pending: {
          5: {
            turnId: 5,
            result: 'auto result',
            endedAt: 1,
          } as never,
        },
      });
      resumedAuto.bus.publish(new TurnStarted({ turnId: 5, origin: { kind: 'user' }, parentReceiptManaged: false }));
      await resumedAuto.loop.hooks.onDidFinishStep.run({ ...makeAfterStep(signal), turnId: 5, step: 2 });
      expect(observedStops).toHaveLength(2);
      resumedAuto.bus.publish(new TurnEnded({ turnId: 5, reason: 'completed', durationMs: 0 }));
      expect(resumedAuto.service.consumeAutonomousStop(5)).toBe(true);
    } finally {
      await disposables.dispose();
    }
  });

  it('N1: does not let an inherited turn-0 stop_hook suppress a branch child SubagentStop on turn 0 while preserving genuine same-child turn-0 recovery', async () => {
    const disposables = new DisposableStore();
    try {
      const context = stubContextMemory();
      context.append({
        id: 'parent-t0-stop',
        role: 'user',
        content: [{ type: 'text', text: '<system-reminder>parent turn 0 stop block</system-reminder>' }],
        toolCalls: [],
        origin: { kind: 'system_trigger', name: 'stop_hook' },
        source: { turnId: 0, step: 1 },
        inheritedSeed: true,
      });

      const observedStops: Array<{ readonly event: string; readonly turnId?: unknown; readonly step?: unknown }> = [];
      const hookEngine = {
        trigger: async () => [],
        fireAndForgetTrigger: async () => [],
        triggerBlock: async (event: string, args: { inputData?: Record<string, unknown> }) => {
          observedStops.push({
            event,
            turnId: args.inputData?.['turnId'],
            step: args.inputData?.['step'],
          });
          return { reason: 'child turn 0 continue' };
        },
      };

      const mountBranchChild = (sessionMark: (agentId: string) => void) => {
        const loop = stubLoopWithHooks();
        const ix = createServices(disposables, {
          strict: true,
          additionalServices: (reg) => {
            registerStateServices(reg);
            registerTestAgentWireServices(reg, `wire/branch-stop-n1-${Math.random()}`);
            reg.defineInstance(IBootstrapService, stubBootstrap());
            reg.defineInstance(ISessionContext, stubSessionContext());
            reg.defineInstance(ISessionMetadata, stubSessionMetadata());
            reg.defineInstance(
              IAgentScopeContext,
              makeAgentScopeContext({ agentId: 'branch-child-n1', agentScope: 'subagent', parentAgentId: 'main', isBranch: true }),
            );
            reg.definePartialInstance(IConfigService, {});
            reg.definePartialInstance(IPluginService, {});
            reg.defineInstance(IAgentContextMemoryService, context);
            reg.defineInstance(IAgentLoopService, loop);
            reg.define(IEventBus, EventBusService);
            reg.definePartialInstance(IAgentPromptService, {
              hooks: createHooks(['onBeforeSubmitPrompt']),
            });
            reg.defineInstance(IAgentToolExecutorService, stubToolExecutor());
            reg.definePartialInstance(IAgentPermissionGate, {});
            reg.definePartialInstance(IAgentFullCompactionService, {
              hooks: createHooks(['onWillCompact']),
            });
            reg.definePartialInstance(IAgentTaskService, {});
            reg.definePartialInstance(IAgentProfileService, { getRecipeScriptHooks: async () => [] });
            reg.definePartialInstance(ISessionExternalHooksService, {
              markSubagentStopEvaluated: sessionMark,
            });
          },
        });
        ix.set(IExternalHooksRunnerService, stubHookRunner(hookEngine));
        ix.set(IAgentExternalHooksService, new SyncDescriptor(AgentExternalHooksService));
        const service = ix.get(IAgentExternalHooksService);
        return { ix, loop, bus: ix.get(IEventBus), service };
      };

      const signal = new AbortController().signal;
      const firstMark = vi.fn();
      const first = mountBranchChild(firstMark);
      first.bus.publish(new TurnStarted({ turnId: 0, origin: { kind: 'user' }, parentReceiptManaged: true }));
      expect(firstMark).not.toHaveBeenCalled();

      await first.loop.hooks.onDidFinishStep.run({ ...makeAfterStep(signal), turnId: 0, step: 1 });
      expect(observedStops).toEqual([
        { event: 'SubagentStop', turnId: 0, step: 1 },
      ]);
      expect(firstMark).toHaveBeenCalledWith('branch-child-n1');

      const secondMark = vi.fn();
      const resumed = mountBranchChild(secondMark);
      resumed.bus.publish(new TurnStarted({ turnId: 0, origin: { kind: 'user' }, parentReceiptManaged: true }));
      await resumed.loop.hooks.onDidFinishStep.run({ ...makeAfterStep(signal), turnId: 0, step: 2 });
      expect(observedStops).toEqual([
        { event: 'SubagentStop', turnId: 0, step: 1 },
      ]);
      expect(secondMark).toHaveBeenCalledWith('branch-child-n1');
    } finally {
      await disposables.dispose();
    }
  });
});
