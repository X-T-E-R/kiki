import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DisposableStore } from '#/_base/di/lifecycle';
import { SyncDescriptor } from '#/_base/di/descriptors';
import { ISessionInteractionService } from '#/session/interaction/interaction';
import { SessionInteractionService } from '#/session/interaction/interactionService';
import { SessionApprovalService } from '#/session/approval/approvalService';
import { ISessionStateService } from '#/session/state/sessionState';
import { SessionStateService } from '#/session/state/sessionStateService';
import { ILogService } from '#/_base/log/log';
import { createServices } from '#/_base/di/test';
import type { TestInstantiationService } from '#/_base/di/test';
import { UserCancellationError } from '#/_base/utils/abort';
import type { ResolvedToolExecutionHookContext } from '#/agent/toolExecutor/toolHooks';
import { IAgentPermissionModeService } from '#/agent/permissionMode/permissionMode';
import { IAgentContextMemoryService } from '#/agent/contextMemory/contextMemory';
import { IConfigService } from '#/app/config/config';
import { IModelCatalog } from '#/kosong/model/catalog';
import { IRequestAdmission } from '#/kosong/model/requestAdmission';
import { ISessionWorkspaceContext } from '#/session/workspaceContext/workspaceContext';
import { IAgentRuntimeService } from '#/agent/runtimeBinding/agentRuntime';
import { FakeRuntime } from '#/runtime/fakeRuntime';
import { IGitService } from '#/app/git/git';
import type {
  PermissionMode,
  PermissionPolicyResult,
} from '#/agent/permissionPolicy/types';
import {
  IAgentPermissionRulesService,
  type PermissionApprovalResultRecord,
} from '#/agent/permissionRules/permissionRules';
import { IAgentScopeContext, makeAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import { IAgentToolApprovalService } from '#/agent/toolApproval/toolApproval';
import {
  AgentToolApprovalService,
  PermissionApprovalRequested,
  PermissionApprovalResolved,
} from '#/agent/toolApproval/toolApprovalService';
import { IEventBus } from '#/app/event/eventBus';
import { EventBusService } from '#/app/event/eventBusService';
import type { Event2 } from '#/app/event/event2';
import { ITelemetryService } from '#/app/telemetry/telemetry';
import { OrderedHookSlot } from '#/hooks';
import type { ToolCall } from '#/kosong/contract/message';
import {
  ISessionApprovalService,
  type ApprovalRequest,
  type ApprovalResponse,
} from '#/session/approval/approval';
import { ISessionContext, makeSessionContext } from '#/session/sessionContext/sessionContext';
import { IEventDispatcher } from '#/state/eventDispatcher';
import { ToolAccesses } from '#/tool/toolContract';
import type { ToolInputDisplay } from '#/tool/toolInputDisplay';

import { stubPermissionModeService } from '../permissionMode/stubs';
import { recordingTelemetry, type TelemetryRecord } from '../../app/telemetry/stubs';

const RETRY_GUIDANCE =
  "Try a different approach — don't retry the same call, don't attempt to bypass the restriction.";

interface ContextOptions {
  readonly display?: ToolInputDisplay;
  readonly description?: string;
  readonly approvalRule?: string;
  readonly traceId?: string;
  readonly signal?: AbortSignal;
}

function makeContext(
  toolName: string,
  args: Record<string, unknown> = {},
  options: ContextOptions = {},
): ResolvedToolExecutionHookContext {
  const toolCall: ToolCall = {
    type: 'function',
    id: `call-${toolName}`,
    name: toolName,
    arguments: JSON.stringify(args),
  };
  return {
    turnId: 1,
    signal: options.signal ?? new AbortController().signal,
    trace: options.traceId === undefined ? undefined : { traceId: options.traceId },
    toolCall,
    toolCalls: [toolCall],
    args,
    execution: {
      description: options.description ?? `Approve ${toolName}`,
      display: options.display,
      approvalRule: options.approvalRule ?? toolName,
      sessionApprovalRule: toolName === 'Bash' ? JSON.stringify(['Bash', 'local', '/workspace', args['command']]) : undefined,
      shellContext: toolName === 'Bash' ? { runtimeId: 'local', cwd: '/workspace', pathClass: 'posix' } : undefined,
      execute: () => Promise.resolve({ output: '' }),
    },
  };
}

function ask(
  overrides: Partial<Extract<PermissionPolicyResult, { kind: 'ask' }>> = {},
): Extract<PermissionPolicyResult, { kind: 'ask' }> {
  return { kind: 'ask', ...overrides };
}

describe('AgentToolApprovalService', () => {
  let disposables: DisposableStore;
  let ix: TestInstantiationService;
  let mode: PermissionMode;
  let interactive: boolean;
  let records: TelemetryRecord[];
  let recorded: PermissionApprovalResultRecord[];
  let eventBus: IEventBus;

  beforeEach(() => {
    disposables = new DisposableStore();
    eventBus = disposables.add(new EventBusService());
    mode = 'manual';
    interactive = true;
    records = [];
    recorded = [];
    ix = createServices(disposables, {
      additionalServices: (reg) => {
        reg.defineInstance(
          IAgentScopeContext,
          makeAgentScopeContext({ agentId: 'main', agentScope: 'main' }),
        );
        reg.defineInstance(IAgentPermissionModeService, {
          ...stubPermissionModeService(() => mode),
          get mode() { return mode; },
          get interactive() { return interactive; },
        });
        reg.defineInstance(IAgentPermissionRulesService, {
          _serviceBrand: undefined,
          rules: [],
          sessionApprovalRulePatterns: [],
          addRules: () => {},
          recordApprovalResult: (record) => {
            recorded.push(record);
          },
        });
        reg.defineInstance(ISessionContext, makeSessionContext({
          sessionId: 'test-session',
          workspaceId: 'test-workspace',
          sessionDir: '/tmp/test-session',
          sessionScope: 'sessions/test-workspace/test-session',
          metaScope: 'sessions/test-workspace/test-session/session-meta',
          cwd: '/tmp/test-session',
        }));
        reg.defineInstance(ITelemetryService, recordingTelemetry(records));
        reg.defineInstance(ILogService, { debug: () => {} } as unknown as ILogService);
        reg.defineInstance(IEventBus, eventBus);
        const dispatcher: IEventDispatcher = {
          _serviceBrand: undefined,
          hooks: { onDidRestore: new OrderedHookSlot() },
          dispatch: async (event: Event2) => {
            eventBus.publish(event);
          },
        } as unknown as IEventDispatcher;
        reg.defineInstance(IEventDispatcher, dispatcher);
        reg.define(IAgentToolApprovalService, AgentToolApprovalService);
      },
      strict: true,
    });
  });
  afterEach(async () => {
    await disposables.dispose();
  });

  function make(): IAgentToolApprovalService {
    return ix.get(IAgentToolApprovalService);
  }

  function useBroker(
    request: (approval: ApprovalRequest) => Promise<ApprovalResponse>,
  ): ReturnType<typeof vi.fn<(approval: ApprovalRequest) => Promise<ApprovalResponse>>> {
    const requestSpy = vi.fn(request);
    ix.set(ISessionApprovalService, {
      _serviceBrand: undefined,
      request: requestSpy,
      enqueue: (approval) => ({ ...approval, id: approval.id ?? 'approval-1' }),
      decide: () => {},
      decideSsh: () => {},
      takeSshCredential: () => undefined,
      clearSshCredential: () => {},
      listPending: () => [],
    });
    return requestSpy;
  }

  function useReviewer(outcome: () => 'allow' | 'deny' | 'unsure'): ReturnType<typeof vi.fn> {
    mode = 'review';
    ix.set(IConfigService, { get: () => ({ reviewer: {
      backend: 'model', model: 'review-model', allowThreshold: 0.9, denyThreshold: 0.9,
    } }) } as unknown as IConfigService);
    ix.set(IAgentContextMemoryService, { get: () => [{ role: 'user', origin: { kind: 'user' }, content: [{ type: 'text', text: 'Please proceed' }] }] } as unknown as IAgentContextMemoryService);
    ix.set(ISessionWorkspaceContext, { workDir: '/workspace' } as ISessionWorkspaceContext);
    const request = vi.fn(async function* () {
      yield { type: 'finish', message: { content: [{ type: 'text', text: JSON.stringify({
        outcome: outcome(), confidence: 0.98,
      }) }] } };
    });
    ix.set(IModelCatalog, { getRequester: () => ({ request }) } as unknown as IModelCatalog);
    ix.stub(IRequestAdmission, { acquire: async () => ({ release() {} }) });
    return request;
  }

  function subscribeApprovalEvents(): {
    readonly requested: ReturnType<typeof vi.fn>;
    readonly resolved: ReturnType<typeof vi.fn>;
  } {
    const requested = vi.fn();
    const resolved = vi.fn();
    disposables.add(eventBus.subscribe(PermissionApprovalRequested, requested));
    disposables.add(eventBus.subscribe(PermissionApprovalResolved, resolved));
    return { requested, resolved };
  }

  function useSubagentScope(): void {
    ix.set(
      IAgentScopeContext,
      makeAgentScopeContext({ agentId: 'sub-1', agentScope: 'sub-1' }),
    );
  }

  describe('resolvePermissionResolution', () => {
    it('maps an approve without metadata to undefined', async () => {
      const svc = make();
      await expect(
        svc.resolvePermissionResolution({ kind: 'approve' }, makeContext('Bash'), 'p'),
      ).resolves.toBeUndefined();
    });

    it('passes executionMetadata through on approve', async () => {
      const executionMetadata = { marker: true };
      const svc = make();
      await expect(
        svc.resolvePermissionResolution(
          { kind: 'approve', executionMetadata },
          makeContext('Bash'),
          'p',
        ),
      ).resolves.toEqual({ executionMetadata });
    });

    it('maps a deny to a block with the policy message', async () => {
      const svc = make();
      await expect(
        svc.resolvePermissionResolution(
          { kind: 'deny', message: 'nope' },
          makeContext('Bash'),
          'p',
        ),
      ).resolves.toEqual({ veto: { output: 'nope', isError: true } });
    });

    it('uses a default reason when a deny has no message', async () => {
      const svc = make();
      await expect(
        svc.resolvePermissionResolution({ kind: 'deny' }, makeContext('Bash'), 'p'),
      ).resolves.toEqual({
        veto: { output: 'Tool "Bash" was denied by permission policy.', isError: true },
      });
    });

    it('appends worker guidance to deny messages for subagents', async () => {
      useSubagentScope();
      const svc = make();
      await expect(
        svc.resolvePermissionResolution(
          { kind: 'deny', message: 'nope' },
          makeContext('Bash'),
          'p',
        ),
      ).resolves.toEqual({
        veto: { output: `nope ${RETRY_GUIDANCE}`, isError: true },
      });
    });

    it('strips the kind marker from result resolutions', async () => {
      const svc = make();
      await expect(
        svc.resolvePermissionResolution(
          {
            kind: 'result',
            result: { output: 'Plan review handled.' },
          },
          makeContext('ExitPlanMode'),
          'p',
        ),
      ).resolves.toEqual({
        veto: { output: 'Plan review handled.' },
      });
    });

    it('runs the ask round-trip for ask resolutions', async () => {
      useBroker(async () => ({ decision: 'approved' }));
      const svc = make();
      await expect(
        svc.resolvePermissionResolution(ask(), makeContext('Bash'), 'p'),
      ).resolves.toBeUndefined();
    });

    it('denies ask resolutions in a non-interactive run with recovery guidance', async () => {
      interactive = false;
      const svc = make();
      await expect(
        svc.resolvePermissionResolution(ask(), makeContext('Bash'), 'fallback-ask'),
      ).resolves.toMatchObject({
        veto: {
          isError: true,
          output: 'Tool "Bash" requires approval; non-interactive run denied (use an allow rule or --permission-mode auto).',
        },
      });
    });
  });

  describe('requestToolApproval', () => {
    it.each(['EnterPlanMode', 'ExitPlanMode', 'CreateGoal', 'Bash', 'Read'])(
      'auto-approves %s in YOLO and applies its approval continuation without a prompt', async (toolName) => {
        mode = 'yolo';
        interactive = false;
        const request = useBroker(async () => ({ decision: 'rejected' }));
        const events = subscribeApprovalEvents();
        const resolveApproval = vi.fn(() => ({ kind: 'approve' as const, executionMetadata: { approved: true } }));
        await expect(make().requestToolApproval(makeContext(toolName), ask({ resolveApproval }), 'product-review'))
          .resolves.toEqual({ executionMetadata: { approved: true } });
        expect(resolveApproval).toHaveBeenCalledWith({ decision: 'approved' });
        expect(request).not.toHaveBeenCalled();
        expect(events.requested).not.toHaveBeenCalled();
        expect(recorded[0]?.result).toEqual({ decision: 'approved' });
      },
    );

    it.each(['turn_ended', 'agent_closed', 'no_consumer'] as const)(
      'reports a system cancellation (%s) accurately through the real approval broker', async (reason) => {
        useSubagentScope();
        ix.set(ISessionStateService, new SessionStateService());
        ix.set(ISessionInteractionService, new SyncDescriptor(SessionInteractionService));
        ix.set(ISessionApprovalService, new SyncDescriptor(SessionApprovalService));
        const interaction = ix.get(ISessionInteractionService);
        interaction.acquireConsumer('test');
        const resolveApproval = vi.fn(() => ({ kind: 'approve' as const }));
        const pending = make().requestToolApproval(makeContext('Read'), ask({ resolveApproval }), 'git-control-path-access-ask');
        const approval = interaction.listPending('approval')[0]!;
        expect(approval.origin).toEqual({ agentId: 'sub-1', turnId: 1 });
        interaction.cancelPendingForTurn(1, 'main');
        expect(interaction.listPending()).toHaveLength(1);
        if (reason === 'turn_ended') interaction.cancelPendingForTurn(1, 'sub-1');
        else if (reason === 'no_consumer') interaction.releaseConsumer('test');
        else interaction.respond(approval.id, { cancelled: true, reason });
        await expect(pending).resolves.toEqual({ veto: {
          output: `Tool "Read" was not run because the system cancelled the approval request (${reason}).`,
          isError: true,
        } });
        expect(resolveApproval).not.toHaveBeenCalled();
        expect(recorded[0]?.result).toEqual({ decision: 'cancelled', cancellationReason: reason });
        expect(records).toContainEqual({ event: 'permission_approval_result', properties: expect.objectContaining({ result: 'cancelled' }) });
      },
    );
    it.each([
      { response: { decision: 'rejected' }, expected: 'rejected' },
      { response: { decision: 'rejected', selectedOptionId: 'unknown' }, expected: 'rejected' },
      { response: { decision: 'cancelled' }, expected: 'cancelled' },
      { response: { decision: 'approved' }, expected: 'cancelled' },
      { response: { decision: 'approved', selectedOptionId: 'unknown' }, expected: 'cancelled' },
      { response: { decision: 'approved', selectedOptionId: 'reject' }, expected: 'cancelled' },
      { response: { decision: 'approved', selectedOptionId: 'allow' }, expected: 'approved' },
    ] satisfies { response: ApprovalResponse; expected: ApprovalResponse['decision'] }[])(
      'preserves external $response.decision as $expected through the real broker', async ({ response, expected }) => {
        ix.set(ISessionStateService, new SessionStateService());
        ix.set(ISessionInteractionService, new SyncDescriptor(SessionInteractionService));
        ix.set(ISessionApprovalService, new SyncDescriptor(SessionApprovalService));
        ix.get(ISessionInteractionService).acquireConsumer('test');
        const events = subscribeApprovalEvents();
        const pending = make().requestToolApproval(makeContext('ExternalTool', {}, { display: {
          kind: 'external_permission', summary: 'Provider permission', options: [
            { id: 'allow', label: 'Allow', kind: 'allow_once' },
            { id: 'reject', label: 'Reject', kind: 'reject_once' },
          ],
        } }), ask(), 'fallback-ask');
        const broker = ix.get(ISessionApprovalService);
        broker.decide(broker.listPending()[0]!.id!, response);
        const decision = await pending;
        if (expected === 'approved') expect(decision).toBeUndefined();
        else expect(decision).toMatchObject({ permissionDecision: expected, veto: { isError: true } });
        expect(recorded[0]?.result.decision).toBe(expected);
        expect(events.resolved).toHaveBeenCalledWith(expect.objectContaining({ decision: expected }));
      },
    );

    it.each(['allow', 'deny'] as const)('preserves automatic reviewer %s in non-interactive runs', async (outcome) => {
      const review = useReviewer(() => outcome);
      interactive = false;
      const broker = useBroker(async () => ({ decision: 'approved' }));
      const result = await make().requestToolApproval(makeContext('Bash', { command: 'printf hello' }), ask(), 'fallback-ask');
      if (outcome === 'allow') expect(result).toBeUndefined();
      else expect(result).toMatchObject({ veto: { output: expect.stringContaining('Denied by reviewer') } });
      expect(review).toHaveBeenCalledOnce();
      expect(broker).not.toHaveBeenCalled();
      expect(recorded[0]?.result.decision).toBe(outcome === 'allow' ? 'approved' : 'rejected');
    });

    it('records a reviewer approval with provenance without asking the user or writing a session rule', async () => {
      const review = useReviewer(() => 'allow');
      const broker = useBroker(async () => ({ decision: 'rejected' }));
      const events = subscribeApprovalEvents();
      const svc = make();
      await expect(svc.requestToolApproval(makeContext('Bash', { command: 'printf hello' }), ask(), 'fallback-ask')).resolves.toBeUndefined();
      expect(review).toHaveBeenCalledOnce();
      expect(broker).not.toHaveBeenCalled();
      expect(recorded[0]).toMatchObject({ sessionApprovalRule: undefined, result: {
        decision: 'approved', feedback: 'Approved by reviewer: Reviewer classified the action',
        reviewer: { backend: 'model', reason: 'Reviewer classified the action', confidence: 0.98 },
      } });
      expect(events.resolved).toHaveBeenCalledWith(expect.objectContaining({
        reviewer: expect.objectContaining({ backend: 'model' }),
      }));
    });

    it.each(['enqueue', 'decide'] as const)('asks the user when reviewer %s fails', async (failure) => {
      useReviewer(() => 'allow');
      const broker = useBroker(async () => ({ decision: 'rejected' }));
      ix.set(ISessionApprovalService, {
        _serviceBrand: undefined,
        request: broker,
        enqueue: (approval) => {
          if (failure === 'enqueue') throw new Error('queue failed');
          return { ...approval, id: approval.id! };
        },
        decide: () => { throw new Error('decision failed'); },
        decideSsh: () => {},
        takeSshCredential: () => undefined,
        clearSshCredential: () => {},
        listPending: () => [],
      });
      const events = subscribeApprovalEvents();
      const svc = make();
      await expect(svc.requestToolApproval(makeContext('Bash', { command: 'printf hello' }), ask(), 'fallback-ask'))
        .resolves.toMatchObject({ veto: { output: expect.stringContaining('user rejected') } });
      expect(broker).toHaveBeenCalledOnce();
      const userId = broker.mock.calls[0]![0].id;
      expect(events.requested).toHaveBeenCalledWith(expect.objectContaining({ id: userId }));
      expect(events.resolved).toHaveBeenCalledWith(expect.objectContaining({ id: userId, decision: 'rejected' }));
      expect(recorded[0]?.result).toEqual({ decision: 'rejected' });
    });

    it.each(['user-configured-ask', 'untrusted-tier-guard'])('sends %s to the user in review mode', async (origin) => {
      const review = useReviewer(() => 'allow');
      const broker = useBroker(async () => ({ decision: 'rejected' }));
      const svc = make();
      await expect(svc.requestToolApproval(makeContext('Bash', { command: 'printf hello' }), ask(), origin)).resolves.toMatchObject({
        veto: { output: expect.stringContaining('user rejected') },
      });
      expect(review).not.toHaveBeenCalled();
      expect(broker).toHaveBeenCalledOnce();
      expect(recorded[0]?.result).toEqual({ decision: 'rejected' });
    });

    it('honors a reviewer denial even when an approval continuation would approve', async () => {
      const review = useReviewer(() => 'deny');
      const broker = useBroker(async () => ({ decision: 'approved' }));
      const resolveApproval = vi.fn(() => ({ kind: 'approve' as const }));
      const svc = make();
      await expect(svc.requestToolApproval(
        makeContext('Bash', { command: 'printf hello' }),
        ask({ resolveApproval }),
        'dangerous-bash',
      )).resolves.toMatchObject({ veto: { output: expect.stringContaining('Denied by reviewer') } });
      expect(review).toHaveBeenCalledOnce();
      expect(broker).not.toHaveBeenCalled();
      expect(resolveApproval).not.toHaveBeenCalled();
    });

    it('escalates after three consecutive reviewer denials in the same turn', async () => {
      const review = useReviewer(() => 'deny');
      const broker = useBroker(async () => ({ decision: 'approved' }));
      const svc = make();
      for (let i = 0; i < 3; i++) {
        await expect(svc.requestToolApproval(makeContext('Bash', { command: 'printf hello' }), ask(), 'fallback-ask')).resolves.toMatchObject({
          veto: { output: expect.stringContaining('Denied by reviewer: Reviewer classified the action') },
        });
      }
      expect(broker).not.toHaveBeenCalled();
      await expect(svc.requestToolApproval(makeContext('Bash', { command: 'printf hello' }), ask(), 'fallback-ask')).resolves.toBeUndefined();
      expect(review).toHaveBeenCalledTimes(3);
      expect(broker).toHaveBeenCalledOnce();
      await svc.requestToolApproval({ ...makeContext('Bash', { command: 'printf hello' }), turnId: 2 }, ask(), 'fallback-ask');
      expect(review).toHaveBeenCalledTimes(4);
    });

    it('cancels when no approval broker is registered', async () => {
      const events = subscribeApprovalEvents();
      const svc = make();

      await expect(
        svc.requestToolApproval(makeContext('Bash', { command: 'printf hi' }), ask(), 'fallback-ask'),
      ).resolves.toEqual({
        veto: {
          output: 'Tool "Bash" was not run because the system cancelled the approval request (no_consumer).',
          isError: true,
        },
      });

      expect(events.requested).not.toHaveBeenCalled();
      expect(events.resolved).not.toHaveBeenCalled();
      expect(recorded).toHaveLength(1);
      expect(recorded[0]).toMatchObject({
        toolName: 'Bash',
        sessionApprovalRule: undefined,
        result: { decision: 'cancelled' },
      });
      expect(records).toContainEqual({
        event: 'permission_approval_result',
        properties: expect.objectContaining({
          policy_name: 'fallback-ask',
          tool_name: 'Bash',
          result: 'cancelled',
          session_cache_written: false,
        }),
      });
    });

    it('cancels when approval broker resolution fails', async () => {
      const svc = make();
      const invoke = vi.spyOn(ix, 'invokeFunction').mockImplementationOnce(() => {
        throw new Error('approval broker DI failure');
      });

      try {
        await expect(
          svc.requestToolApproval(makeContext('Bash'), ask(), 'fallback-ask'),
        ).resolves.toMatchObject({
          veto: {
            output: expect.stringContaining('system cancelled the approval request (no_consumer)'),
            isError: true,
          },
        });
        expect(recorded[0]?.result).toEqual({ decision: 'cancelled', cancellationReason: 'no_consumer' });
      } finally {
        invoke.mockRestore();
      }
    });

    it('uses a caller-provided approval id for a scoped approval lifecycle', async () => {
      const request = useBroker(async () => ({ decision: 'approved' }));
      const svc = make();

      await expect(
        svc.requestToolApproval(
          makeContext('EnterPlanMode', {}, { display: { kind: 'plan_enter' } }),
          ask(),
          'enter-plan-mode-review-ask',
          'approval_plan_enter',
        ),
      ).resolves.toBeUndefined();

      expect(request).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'approval_plan_enter' }),
      );
    });

    it('publishes approval events around the broker round-trip', async () => {
      const events = subscribeApprovalEvents();
      const request = useBroker(async () => ({
        decision: 'approved',
        selectedLabel: 'Approve once',
      }));
      const svc = make();

      await expect(
        svc.requestToolApproval(makeContext('Bash', { command: 'printf first' }), ask(), 'fallback-ask'),
      ).resolves.toBeUndefined();

      expect(request).toHaveBeenCalledTimes(1);
      expect(events.requested).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'permission.approval.requested',
          id: expect.stringMatching(/^approval_/),
          sessionId: 'test-session',
          agentId: 'main',
          turnId: 1,
          toolCallId: 'call-Bash',
          toolName: 'Bash',
          action: 'Approve Bash',
          toolInput: { command: 'printf first' },
          display: {
            kind: 'generic',
            summary: 'Approve Bash',
            detail: { command: 'printf first' },
          },
        }),
      );
      expect(events.resolved).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'permission.approval.resolved',
          id: expect.stringMatching(/^approval_/),
          sessionId: 'test-session',
          agentId: 'main',
          turnId: 1,
          toolCallId: 'call-Bash',
          toolName: 'Bash',
          action: 'Approve Bash',
          toolInput: { command: 'printf first' },
          display: {
            kind: 'generic',
            summary: 'Approve Bash',
            detail: { command: 'printf first' },
          },
          decision: 'approved',
          selectedLabel: 'Approve once',
        }),
      );
    });

    it('uses the execution description and display when provided', async () => {
      const request = useBroker(async () => ({ decision: 'approved' }));
      const svc = make();
      const display: ToolInputDisplay = { kind: 'command', command: 'rm -rf build' };

      await svc.requestToolApproval(
        makeContext(
          'Bash',
          { command: 'rm -rf build' },
          { description: 'clean build output', display },
        ),
        ask(),
        'fallback-ask',
      );

      expect(request).toHaveBeenCalledWith({
        id: expect.stringMatching(/^approval_/),
        sessionId: 'test-session',
        agentId: 'main',
        turnId: 1,
        toolCallId: 'call-Bash',
        toolName: 'Bash',
        action: 'clean build output',
        display,
        approvalRule: 'Bash',
      });
    });

    it('includes the shell risk identified by the policy in the approval action', async () => {
      const broker = useBroker(async () => ({ decision: 'rejected' }));
      const command = 'rm -rf fixture-output';
      const display: ToolInputDisplay = { kind: 'command', command };
      const context = makeContext('Bash', { command }, { description: 'clean build output', display });
      await make().requestToolApproval(context, ask({ reason: { dangerous_command: 'rm -rf' } }), 'dangerous-bash');
      expect(broker.mock.calls[0]![0]).toMatchObject({
        action: 'Potentially destructive command (rm -rf): clean build output',
        display,
        approvalRule: undefined,
      });
    });

    it('offers the exact-call rule on a plain fallback ask only', async () => {
      const broker = useBroker(async () => ({ decision: 'approved' }));
      const events = subscribeApprovalEvents();
      const svc = make();
      const context = makeContext('Bash', { command: 'git status' }, { approvalRule: 'Bash(git status)' });
      await svc.requestToolApproval(context, ask(), 'fallback-ask');
      expect(broker.mock.calls[0]![0].approvalRule).toBe('Bash(git status)');
      expect(events.requested.mock.calls[0]![0]).not.toHaveProperty('approvalRule');
      await svc.requestToolApproval(context, ask(), 'user-configured-ask');
      await svc.requestToolApproval(context, ask({ resolveApproval: () => undefined }), 'fallback-ask');
      expect(broker.mock.calls[1]![0].approvalRule).toBeUndefined();
      expect(broker.mock.calls[2]![0].approvalRule).toBeUndefined();
    });

    it('mints one interaction id shared by the broker request and the events', async () => {
      const events = subscribeApprovalEvents();
      const request = useBroker(async () => ({ decision: 'approved' }));
      const svc = make();

      await svc.requestToolApproval(makeContext('Bash'), ask(), 'fallback-ask');

      const brokerId = request.mock.calls[0]![0].id;
      expect(brokerId).toMatch(/^approval_/);
      expect(events.requested.mock.calls[0]![0]).toMatchObject({ id: brokerId });
      expect(events.resolved.mock.calls[0]![0]).toMatchObject({ id: brokerId });
    });

    it('records a session-scope approval rule when approved for session', async () => {
      useBroker(async () => ({
        decision: 'approved',
        scope: 'session',
        selectedLabel: 'Approve for this session',
      }));
      const svc = make();

      await expect(
        svc.requestToolApproval(makeContext('Custom', { query: 'first' }), ask(), 'fallback-ask'),
      ).resolves.toBeUndefined();

      expect(recorded).toHaveLength(1);
      expect(recorded[0]).toMatchObject({
        turnId: 1,
        toolCallId: 'call-Custom',
        toolName: 'Custom',
        action: 'Approve Custom',
        sessionApprovalRule: 'Custom',
        result: { decision: 'approved', scope: 'session' },
      });
      expect(records).toContainEqual({
        event: 'permission_approval_result',
        properties: expect.objectContaining({
          tool_name: 'Custom',
          result: 'approved_for_session',
          session_cache_written: true,
        }),
      });
    });

    it('records the exact resolved Bash identity rather than its persistent command pattern', async () => {
      useBroker(async () => ({ decision: 'approved', scope: 'session' }));
      await make().requestToolApproval(makeContext('Bash', { command: 'printf first; printf second' }, { approvalRule: 'Bash(printf first; printf second)' }), ask(), 'fallback-ask');
      expect(recorded[0]?.sessionApprovalRule).toBe(JSON.stringify(['Bash', 'local', '/workspace', 'printf first; printf second']));
    });

    it('binds a session approval to the sensitive, Git control, and external targets of the approved call', async () => {
      const runtime = new FakeRuntime({ workspaceId: 'test', runtimeId: 'local', generation: 'test' }, { pathClass: 'posix' });
      ix.stub(IAgentRuntimeService, { inspect: () => runtime });
      ix.stub(ISessionWorkspaceContext, { workDir: '/workspace', additionalDirs: [] });
      ix.stub(IGitService, { findWorkTree: async () => null });
      useBroker(async () => ({ decision: 'approved', scope: 'session' }));
      const context = makeContext('SendMessage', { text: 'hi' });
      await make().requestToolApproval({ ...context, execution: { ...context.execution, accesses: [
        ...ToolAccesses.readFile('/workspace/notes.md'),
        ...ToolAccesses.readFile('/workspace/.env'),
        ...ToolAccesses.readFile('/workspace/.git/config'),
        ...ToolAccesses.readFile('/outside/link.txt', true),
        ...ToolAccesses.all(),
      ] } }, ask(), 'sensitive-file-access-ask');
      expect(recorded[0]?.sessionApprovalRule).toBe(JSON.stringify(['SendMessage', 'read:/outside/link.txt', 'read:/workspace/.env', 'read:/workspace/.git/config']));
    });

    it('keeps approved-once responses out of the session cache', async () => {
      useBroker(async () => ({ decision: 'approved' }));
      const svc = make();

      await svc.requestToolApproval(makeContext('Custom'), ask(), 'fallback-ask');

      expect(recorded).toHaveLength(1);
      expect(recorded[0]).toMatchObject({
        sessionApprovalRule: undefined,
        result: { decision: 'approved' },
      });
      expect(records).toContainEqual({
        event: 'permission_approval_result',
        properties: expect.objectContaining({
          result: 'approved',
          session_cache_written: false,
        }),
      });
    });

    it('maps a rejected response to a block', async () => {
      useBroker(async () => ({ decision: 'rejected' }));
      const svc = make();

      await expect(
        svc.requestToolApproval(makeContext('Bash'), ask(), 'fallback-ask'),
      ).resolves.toEqual({
        veto: {
          output: 'Tool "Bash" was not run because the user rejected the approval request.',
          isError: true,
        },
      });
    });

    it('appends worker guidance to rejection messages for subagents', async () => {
      useSubagentScope();
      useBroker(async () => ({ decision: 'rejected', feedback: 'too broad' }));
      const svc = make();

      await expect(
        svc.requestToolApproval(makeContext('Bash'), ask(), 'fallback-ask'),
      ).resolves.toEqual({
        veto: {
          output:
            'Tool "Bash" was not run because the user rejected the approval request.' +
            ` Reason: too broad ${RETRY_GUIDANCE}`,
          isError: true,
        },
      });
    });

    it('tracks cancelled approval requests', async () => {
      useBroker(async () => ({ decision: 'cancelled', feedback: 'request closed' }));
      const svc = make();

      await expect(
        svc.requestToolApproval(makeContext('Bash'), ask(), 'fallback-ask'),
      ).resolves.toMatchObject({
        veto: {
          output: expect.stringContaining('approval request was cancelled'),
          isError: true,
        },
      });

      expect(records).toContainEqual({
        event: 'permission_approval_result',
        properties: expect.objectContaining({
          policy_name: 'fallback-ask',
          tool_name: 'Bash',
          permission_mode: 'manual',
          result: 'cancelled',
          has_feedback: true,
          session_cache_written: false,
        }),
      });
    });

    it.each([
      ['rejected', { decision: 'rejected' }, 'rejected', false],
      ['cancelled', { decision: 'cancelled' }, 'cancelled', false],
      [
        'revise feedback',
        { decision: 'rejected', selectedLabel: 'Revise', feedback: 'Add verification.' },
        'rejected',
        true,
      ],
    ] as const)(
      'tracks ask continuation telemetry for %s',
      async (_name, response, expectedResult, expectedHasFeedback) => {
        useBroker(async () => response);
        const svc = make();
        const display: ToolInputDisplay = {
          kind: 'plan_review',
          plan: '# Plan',
          path: '/tmp/kimi-plan.md',
        };

        await expect(
          svc.requestToolApproval(
            makeContext('ExitPlanMode', {}, { display }),
            ask({
              resolveApproval: () => ({
                kind: 'result',
                result: { output: 'Plan review handled.' },
              }),
            }),
            'exit-plan-mode-review-ask',
          ),
        ).resolves.toEqual({
          veto: { output: 'Plan review handled.' },
        });

        expect(records).toContainEqual({
          event: 'permission_approval_result',
          properties: expect.objectContaining({
            policy_name: 'exit-plan-mode-review-ask',
            tool_name: 'ExitPlanMode',
            permission_mode: 'manual',
            result: expectedResult,
            approval_surface: 'plan_review',
            duration_ms: expect.any(Number),
            session_cache_written: false,
            has_feedback: expectedHasFeedback,
          }),
        });
      },
    );

    it('tracks approval transport errors before rethrowing', async () => {
      const events = subscribeApprovalEvents();
      const error = new Error('approval transport closed');
      useBroker(async () => {
        throw error;
      });
      const svc = make();

      await expect(
        svc.requestToolApproval(makeContext('ExitPlanMode'), ask(), 'exit-plan-mode-review-ask'),
      ).rejects.toThrow('approval transport closed');

      expect(records).toContainEqual({
        event: 'permission_approval_result',
        properties: expect.objectContaining({
          policy_name: 'exit-plan-mode-review-ask',
          tool_name: 'ExitPlanMode',
          result: 'error',
        }),
      });
      expect(events.resolved).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'permission.approval.resolved',
          decision: 'error',
          error: 'approval transport closed',
        }),
      );
    });

    it('folds resolveError continuations into the result instead of rethrowing', async () => {
      useBroker(async () => {
        throw new Error('approval transport closed');
      });
      const svc = make();

      await expect(
        svc.requestToolApproval(
          makeContext('ExitPlanMode'),
          ask({ resolveError: () => ({ kind: 'deny', message: 'review unavailable' }) }),
          'exit-plan-mode-review-ask',
        ),
      ).resolves.toEqual({
        veto: { output: 'review unavailable', isError: true },
      });
    });

    it('rethrows user cancellations without telemetry or resolution events', async () => {
      const events = subscribeApprovalEvents();
      const controller = new AbortController();
      useBroker(() => new Promise<ApprovalResponse>(() => {}));
      const svc = make();

      const promise = svc.requestToolApproval(
        makeContext('Bash', {}, { signal: controller.signal }),
        ask(),
        'fallback-ask',
      );
      const expectation = expect(promise).rejects.toBeInstanceOf(UserCancellationError);
      controller.abort(new UserCancellationError());
      await expectation;

      expect(events.requested).toHaveBeenCalledTimes(1);
      expect(events.resolved).not.toHaveBeenCalled();
      expect(records).toEqual([]);
      expect(recorded).toEqual([]);
    });

    it('merges the request trace id into approval result telemetry', async () => {
      useBroker(async () => ({ decision: 'approved' }));
      const svc = make();

      await svc.requestToolApproval(
        makeContext('bash', {}, { traceId: 'trace-approval-1' }),
        ask(),
        'fallback-ask',
      );

      expect(records).toContainEqual({
        event: 'permission_approval_result',
        properties: expect.objectContaining({
          tool_name: 'bash',
          result: 'approved',
          trace_id: 'trace-approval-1',
        }),
      });
    });
  });

  describe('message formatting', () => {
    it('keeps deny messages plain for the main agent', () => {
      const svc = make();
      expect(svc.formatDenyMessage('nope')).toBe('nope');
    });

    it('appends worker guidance to deny messages for subagents', () => {
      useSubagentScope();
      const svc = make();
      expect(svc.formatDenyMessage('nope')).toBe(`nope ${RETRY_GUIDANCE}`);
    });

    it('includes feedback in rejection messages', () => {
      const svc = make();
      expect(
        svc.formatApprovalRejectionMessage('Bash', {
          decision: 'rejected',
          feedback: 'too broad',
        }),
      ).toBe(
        'Tool "Bash" was not run because the user rejected the approval request. Reason: too broad',
      );
    });

    it('uses the cancelled prefix for cancellations', () => {
      const svc = make();
      expect(svc.formatApprovalRejectionMessage('Bash', { decision: 'cancelled' })).toBe(
        'Tool "Bash" was not run because the approval request was cancelled.',
      );
    });
  });
});
