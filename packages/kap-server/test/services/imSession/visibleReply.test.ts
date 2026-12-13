import { describe, expect, it, vi } from 'vitest';
import { IAgentContextMemoryService, IAgentLifecycleService, IAgentLoopService, IAgentPromptService, IAgentStateService,
  ISessionActivityView, ISessionApprovalService, ISessionInteractionService, ISessionManager, ISessionMediaStore,
  ISessionQuestionService, type Scope } from '@kiki/agent-core-v2';
import { IAgentToolExecutorService } from '@kiki/agent-core-v2/agent/toolExecutor/toolExecutor';
import type { ToolDidExecuteContext } from '@kiki/agent-core-v2/agent/toolExecutor/toolHooks';
import { OrderedHookSlot } from '@kiki/agent-core-v2/hooks';
import { IPluginHostService } from '@kiki/agent-core-v2/app/plugin/pluginHostService';
import type { NotificationService } from '../../../src/services/notifications/notificationService';
import type { ImSessionPorts } from '../../../src/services/imSession/ports';

import type { ImBinding, ImMessageMetadata } from '@nb-corp/im-bridge-core/imSession';
import { createImSessionHost, replyChannelIds, visibleReplyMessages, visibleReplyTurn } from '../../../src/services/imSession/host';

const hostPorts = vi.hoisted(() => ({ current: undefined as ImSessionPorts | undefined }));
vi.mock('../../../src/services/imSession/bridge', () => ({ ImSessionBridge: class {
  constructor({ ports }: { ports: ImSessionPorts }) { hostPorts.current = ports; }
  async whenReady() {}
  async snapshot() { return { policy: { allowed: true, default_enabled: true }, bindings: [
    { id: 'origin', session_id: 'session', provider_instance_id: 'instance', account_id: 'account',
      identity: { chat_id: 'chat', sender_id: 'sender', topic_id: '0' } },
  ] }; }
  async setPolicy() {}
  async close() {}
} }));

describe('visible IM reply messages', () => {
  it.each([undefined, 14])('bounds five steered prompts without stopping at internal records (%s)', (turnId) => {
    const messages = [
      ...Array.from({ length: 5 }, (_, index) => ({ id: `P${index + 1}`, role: 'user', origin: { kind: 'user' }, source: { turnId } })),
      ...['branch_fold', 'retry', 'injection', 'task', 'hook_result', 'compaction_summary', 'system_trigger', 'skill_activation', 'plugin_command', 'shell_command', 'cron_missed'].map(kind => ({ id: kind, role: 'user', origin: { kind }, source: { turnId } })),
      { id: 'final', role: 'assistant', source: { turnId } },
    ];
    for (let index = 1; index < 5; index++) expect(visibleReplyMessages(messages, `P${index}`, turnId)).toEqual([]);
    expect(visibleReplyMessages(messages, 'P5', turnId).map(message => message.id)).toEqual(['final']);
  });

  it('keeps the pre-steer reply with its original prompt', () => {
    const messages = [
      { id: 'P1', role: 'user', source: { turnId: 14 } },
      { id: 'first', role: 'assistant', source: { turnId: 14 } },
      { id: 'P2', role: 'user', source: { turnId: 14 } },
      { id: 'final', role: 'assistant', source: { turnId: 14 } },
    ];
    expect(visibleReplyMessages(messages, 'P1', 14).map(message => message.id)).toEqual(['first']);
  });

  it('does not claim a compacted prompt when a newer prompt survives', () => {
    const messages = [
      { id: 'P2', role: 'user', source: { turnId: 14 }, origin: { kind: 'user' } },
      { id: 'final', role: 'assistant', source: { turnId: 14 } },
    ];
    expect(visibleReplyMessages(messages, 'P1', 14)).toEqual([]);
  });

  it('allows only the latest prompt to claim orphan replies after compaction', () => {
    const messages = [
      { role: 'user', origin: { kind: 'compaction_summary' } },
      { id: 'final', role: 'assistant', source: { turnId: 14 } },
    ];
    expect(visibleReplyMessages(messages, 'P1', 14, 'P5')).toEqual([]);
    expect(visibleReplyMessages(messages, 'P5', 14, 'P5').map(message => message.id)).toEqual(['final']);
  });

  it.each([
    { delivered_to: ['user'], channels: [{ channel_id: 'im:bound', status: 'delivered' }] },
    { messages: Array.from({ length: 2 }, () => ({ delivered_to: ['user'], channels: [{ channel_id: 'im:bound', status: 'delivered' }] })) },
  ])('suppresses fallback text and media after confirmed delivery: %j', output => {
    const messages = sendMessages(output);
    expect(visibleReplyMessages(messages, 'P1', 14)).toEqual([]);
  });

  it.each([
    { output: { delivered_to: ['Peer Bot'] }, isError: false },
    { output: { delivered_to: ['user'] }, isError: true },
    { output: { delivered_to: [] }, isError: false },
  ])('preserves fallback after handoff or failure: %j', ({ output, isError }) => {
    const messages = sendMessages(output, isError);
    expect(visibleReplyMessages(messages, 'P1', 14).map(message => message.id)).toEqual(['send', 'closing']);
  });

  it('does not suppress a later steered prompt after an earlier SendMessage', () => {
    const messages = [
      ...sendMessages({ delivered_to: ['user'], channels: [{ channel_id: 'im:bound', status: 'delivered' }] }),
      { id: 'P2', role: 'user', source: { turnId: 14 } },
      { id: 'ordinary', role: 'assistant', source: { turnId: 14 } },
    ];
    expect(visibleReplyMessages(messages, 'P2', 14).map(message => message.id)).toEqual(['ordinary']);
  });

  it.each([
    { channels: [{ channel_id: 'internal', status: 'delivered' }, { channel_id: 'im:bound', status: 'failed' }] },
    { channels: [{ channel_id: 'internal', status: 'delivered' }, { channel_id: 'im:bound', status: 'unsupported' }] },
    { channels: [{ channel_id: 'im:other', status: 'delivered', borrowed: true }] },
    { channels: [{ channel_id: 'notify:example', status: 'delivered' }, { channel_id: 'internal', status: 'delivered' }] },
    { channels: [] },
    { messages: [{ delivered_to: ['user'], channels: [{ channel_id: 'im:bound', status: 'delivered' }] },
      { delivered_to: ['user'], channels: [{ channel_id: 'im:bound', status: 'failed' }] }] },
  ])('retains fallback unless every message reaches its bound IM output: %j', receipt => {
    expect(visibleReplyMessages(sendMessages({ delivered_to: ['user'], ...receipt }), 'P1', 14).map(message => message.id))
      .toEqual(['send', 'closing']);
  });

  it('retains confirmed prompt delivery after mid-turn compaction without suppressing a newer steer', () => {
    const messages = [{ role: 'user', origin: { kind: 'compaction_summary' } },
      { role: 'assistant', id: 'closing', source: { turnId: 14 } }];
    expect(visibleReplyMessages(messages, 'P1', 14, 'P1', true)).toEqual([]);
    expect(visibleReplyMessages(messages, 'P2', 14, 'P2', false)).toEqual([messages[1]]);
  });

  it('keeps the originating binding fallback when another bound destination succeeds', () => {
    const messages = sendMessages({ delivered_to: ['user'], channels: [
      { channel_id: 'im:other', status: 'delivered' }, { channel_id: 'im:origin', status: 'failed' },
    ] });
    expect(visibleReplyMessages(messages, 'P1', 14, 'P1', false, ['im:origin']).map(message => message.id)).toEqual(['send', 'closing']);
    expect(visibleReplyMessages(messages, 'P1', 14, 'P1', false, ['im:other'])).toEqual([]);
  });

  it('requires each batch item to reach the same originating destination', () => {
    const messages = sendMessages({ messages: [
      { delivered_to: ['user'], channels: [{ channel_id: 'im:origin', status: 'delivered' }] },
      { delivered_to: ['user'], channels: [{ channel_id: 'im:other', status: 'delivered' }] },
    ] });
    expect(visibleReplyMessages(messages, 'P1', 14, 'P1', false, ['im:origin']).map(message => message.id)).toEqual(['send', 'closing']);
  });

  it('resolves sender, topic and chat destinations only within the session and account', () => {
    const metadata: ImMessageMetadata = { provider_kind: 'telegram', provider_instance_id: 'instance', account_id: 'account',
      identity: { chat_id: 'chat', sender_id: 'sender', topic_id: '42', chat_kind: 'group' } };
    const binding = { session_id: 'session', provider_instance_id: 'instance', account_id: 'account', identity: metadata.identity };
    const bindings = [
      { ...binding, id: 'sender' },
      { ...binding, id: 'other-sender', identity: { ...metadata.identity, sender_id: 'other' } },
      { ...binding, id: 'topic', binding_scope: 'topic', identity: { ...metadata.identity, sender_id: 'other' } },
      { ...binding, id: 'chat', binding_scope: 'chat', identity: { ...metadata.identity, topic_id: '0', sender_id: 'other' } },
      { ...binding, id: 'other-session', session_id: 'other' },
      { ...binding, id: 'other-account', account_id: 'other' },
    ] as ImBinding[];
    expect(replyChannelIds('session', metadata, bindings)).toEqual(['im:sender', 'im:topic', 'im:chat']);
  });

  it('observes bound delivery before compaction and retains it for only that prompt', async () => {
    const hook = new OrderedHookSlot<ToolDidExecuteContext>();
    const im: ImMessageMetadata = { provider_kind: 'telegram', provider_instance_id: 'instance', account_id: 'account',
      identity: { chat_id: 'chat', sender_id: 'sender', topic_id: '0' } };
    let messages = [{ id: 'P1', role: 'user', origin: { kind: 'user', im }, source: { turnId: 14 }, content: [] },
      { id: 'closing', role: 'assistant', source: { turnId: 14 }, content: [{ type: 'text', text: 'closing' }] }];
    const identities = new Map([['P1', { promptId: 'P1', turnId: 14 }]]);
    const agent = { accessor: { get: (key: unknown) => {
      if (key === IAgentToolExecutorService) return { hooks: { onDidExecuteTool: hook } };
      if (key === IAgentPromptService) return { lookup: () => ({ turnId: 14, terminal: true }), list: () => ({ pending: [] }) };
      if (key === IAgentLoopService) return { status: () => ({ activeTurnId: undefined }) };
      if (key === IAgentContextMemoryService) return { get: () => messages };
      if (key === IAgentStateService) return { get: () => identities };
      throw new Error('unexpected_agent_service');
    } } };
    const session = { accessor: { get: (key: unknown) => {
      if (key === IAgentLifecycleService) return { get: () => agent, create: async () => agent };
      if (key === ISessionMediaStore) return {};
      throw new Error('unexpected_session_service');
    } } };
    const core = { instantiation: { provide() {} }, accessor: { get: (key: unknown) => {
      if (key === IPluginHostService) return { attachImAdapters: async () => {} };
      if (key === ISessionManager) return { acquire: async () => ({ handle: session, dispose() {} }) };
      throw new Error('unexpected_app_service');
    } } } as unknown as Scope;
    const bridge = await createImSessionHost({ core, homeDir: '/fixture', notifications: {} as NotificationService, factories: [], logger: { info() {} } });
    try {
      const ports = hostPorts.current!;
      expect((await ports.sessions.readVisible('session', 'P1', 14)).text).toBe('closing');
      const context: ToolDidExecuteContext = { turnId: 14, signal: new AbortController().signal, args: { to: 'user' },
        outcome: 'executed', toolCalls: [], toolCall: { id: 'send', type: 'function', name: 'SendMessage', arguments: '{}' },
        result: { output: JSON.stringify({ delivered_to: ['user'], channels: [{ channel_id: 'im:other', status: 'delivered' }] }) } };
      await hook.run(context);
      messages = [messages[1]!];
      expect((await ports.sessions.readVisible('session', 'P1', 14)).text).toBe('closing');
      messages = [{ ...messages[0]!, id: 'P1', role: 'user', origin: { kind: 'user', im }, content: [] }, ...messages];
      context.result = { output: JSON.stringify({ delivered_to: ['user'], channels: [{ channel_id: 'im:origin', status: 'delivered' }] }) };
      await hook.run(context);
      messages = [messages[1]!];
      expect((await ports.sessions.readVisible('session', 'P1', 14)).text).toBe('');
      identities.set('P2', { promptId: 'P2', turnId: 14 });
      expect((await ports.sessions.readVisible('session', 'P2', 14)).text).toBe('closing');

      messages = [
        { id: 'P3', role: 'user', origin: { kind: 'user', im }, source: { turnId: 15 }, content: [] },
        { ...messages[0]!, source: { turnId: 15 } },
      ];
      identities.set('P3', { promptId: 'P3', turnId: 15 });
      await hook.run({
        ...context,
        turnId: 15,
        result: { output: JSON.stringify({ delivered_to: ['user'], channels: [{ channel_id: 'im:origin', status: 'partial', message_ids: [] }] }) },
      });
      expect((await ports.sessions.readVisible('session', 'P3', 15)).text).toBe('closing');

      await hook.run({
        ...context,
        turnId: 15,
        result: { output: JSON.stringify({ delivered_to: ['user'], channels: [{ channel_id: 'im:origin', status: 'partial', message_ids: ['om_text_1'] }] }) },
      });
      expect((await ports.sessions.readVisible('session', 'P3', 15)).text).toBe('');

      messages = [
        { id: 'P4', role: 'user', origin: { kind: 'user', im }, source: { turnId: 16 }, content: [] },
        { ...messages[1]!, source: { turnId: 16 } },
      ];
      identities.set('P4', { promptId: 'P4', turnId: 16 });
      await hook.run({
        ...context,
        turnId: 16,
        result: { output: JSON.stringify({ delivered_to: ['user'], channels: [{ channel_id: 'im:origin', status: 'partial', message_ids: ['img_1'], detail: 'text_failed:send_failed' }] }) },
      });
      expect((await ports.sessions.readVisible('session', 'P4', 16)).text).toBe('closing');

      await hook.run({
        ...context,
        turnId: 16,
        result: { output: JSON.stringify({ voice_only: true, delivered_to: ['user'], channels: [{ channel_id: 'im:origin', status: 'delivered', message_ids: ['v_1'] }] }) },
      });
      expect((await ports.sessions.readVisible('session', 'P4', 16)).text).toBe('closing');

      await hook.run({
        ...context,
        turnId: 16,
        result: { output: JSON.stringify({ delivered_to: ['user'], channels: [{ channel_id: 'im:origin', status: 'partial', message_ids: [], unsupported: ['voice'], detail: 'wechat_rejected' }] }) },
      });
      expect((await ports.sessions.readVisible('session', 'P4', 16)).text).toBe('');

      messages = [
        { id: 'P5', role: 'user', origin: { kind: 'user', im }, source: { turnId: 17 }, content: [] },
        { ...messages[1]!, source: { turnId: 17 } },
      ];
      identities.set('P5', { promptId: 'P5', turnId: 17 });
      await hook.run({
        ...context,
        turnId: 17,
        result: { output: JSON.stringify({ delivered_to: ['user'], channels: [{ channel_id: 'im:origin', status: 'partial', message_ids: [], detail: 'attachment_partial' }] }) },
      });
      expect((await ports.sessions.readVisible('session', 'P5', 17)).text).toBe('');

      messages = [
        { id: 'P6', role: 'user', origin: { kind: 'user', im }, source: { turnId: 18 }, content: [] },
        { ...messages[1]!, source: { turnId: 18 } },
      ];
      identities.set('P6', { promptId: 'P6', turnId: 18 });
      await hook.run({
        ...context,
        turnId: 18,
        result: {
          output: JSON.stringify({
            messages: [
              { voice_only: true, delivered_to: ['user'], channels: [{ channel_id: 'im:origin', status: 'delivered', message_ids: ['v_1'] }] },
              { delivered_to: ['user'], channels: [{ channel_id: 'im:origin', status: 'delivered', message_ids: ['t_1'] }] },
            ],
          }),
        },
      });
      expect((await ports.sessions.readVisible('session', 'P6', 18)).text).toBe('');
    } finally { await bridge.close(); }
  });

  it('ignores unrelated tool receipts and invalid JSON', () => {
    const messages = sendMessages({ delivered_to: ['user'] });
    const tool = messages[2]!;
    expect(visibleReplyMessages([...messages.slice(0, 2), { ...tool, toolCallId: 'other' }, messages[3]!], 'P1', 14)).toHaveLength(2);
    expect(visibleReplyMessages([...messages.slice(0, 2), { ...tool, content: [{ type: 'text', text: 'failed' }] }, messages[3]!], 'P1', 14)).toHaveLength(2);
  });
  it('returns the assistant text for the prompt turn after an injected reminder', () => {
    const messages = [
      { id: 'im:1', role: 'user', origin: { kind: 'user' }, source: { turnId: 0 }, content: [{ type: 'text', text: 'turn-hello' }] },
      { id: 'reminder', role: 'user', origin: { kind: 'injection', variant: 'runtime_snapshot' }, content: [{ type: 'text', text: '<system-reminder>\nworkspace\n</system-reminder>' }] },
      { id: 'assistant', role: 'assistant', source: { turnId: 0 }, content: [{ type: 'text', text: 'reply-turn-hello' }] },
    ];
    expect(visibleReplyMessages(messages, 'im:1').map((item) => item.content[0]?.text)).toEqual(['reply-turn-hello']);
  });

  it.each([undefined, 0])('does not fall back to another turn when the requested turn has no reply (%s)', (turnId) => {
    const messages = [
      { id: 'im:1', role: 'user', source: { turnId: 0 } },
      { id: 'other-reply', role: 'assistant', source: { turnId: 1 } },
    ];
    expect(visibleReplyMessages(messages, 'im:1', turnId)).toEqual([]);
  });

  it('skips an injection when the prompt has no turn id yet and stops at the next person', () => {
    const messages = [
      { id: 'im:1', role: 'user', origin: { kind: 'user' }, content: [{ type: 'text', text: 'a' }] },
      { id: 'reminder', role: 'user', origin: { kind: 'injection' }, content: [{ type: 'text', text: '<system-reminder>\nx\n</system-reminder>' }] },
      { id: 'assistant', role: 'assistant', content: [{ type: 'text', text: 'one' }] },
      { id: 'im:2', role: 'user', origin: { kind: 'user' }, content: [{ type: 'text', text: 'b' }] },
      { id: 'later', role: 'assistant', content: [{ type: 'text', text: 'two' }] },
    ];
    expect(visibleReplyMessages(messages, 'im:1').map((item) => item.id)).toEqual(['assistant']);
  });

  it('returns only assistant replies generated after an accepted steer prompt in the same turn', () => {
    const messages = [
      { id: 'im:1', role: 'user', origin: { kind: 'user' }, source: { turnId: 0 }, content: [{ type: 'text', text: 'first' }] },
      { id: 'step-1', role: 'assistant', source: { turnId: 0 }, content: [{ type: 'text', text: 'step-one-reply' }] },
      { id: 'im:2', role: 'user', origin: { kind: 'user' }, source: { turnId: 0 }, content: [{ type: 'text', text: 'steered' }] },
      { id: 'reminder', role: 'user', origin: { kind: 'injection' }, content: [{ type: 'text', text: '<system-reminder>\nx\n</system-reminder>' }] },
      { id: 'step-2', role: 'assistant', source: { turnId: 0 }, content: [{ type: 'text', text: 'step-two-reply' }] },
      { id: 'turn-1', role: 'assistant', source: { turnId: 1 }, content: [{ type: 'text', text: 'other-turn' }] },
    ];
    expect(visibleReplyMessages(messages, 'im:2', 0).map((item) => item.id)).toEqual(['step-2']);
    expect(visibleReplyMessages(messages, 'im:2').map((item) => item.id)).toEqual(['step-2']);
  });

  it('keeps live-only IM session queries from cold-resuming evicted sessions, preserves idle age on read-only polls, and keeps readVisible interactive', async () => {
    const acquiredOptions: unknown[] = [];
    const acquireLiveCalls: Array<{ sessionId: string; reason: string; options: unknown }> = [];
    const acquireSpy = vi.fn(async (_sessionId: string, _reason: string, options?: unknown) => {
      acquiredOptions.push(options);
      return { handle: liveSession, dispose() {} };
    });
    const resumeSpy = vi.fn(async () => {
      throw new Error('must_not_resume');
    });
    const liveDisposed: string[] = [];
    const decided: unknown[] = [];
    const decidedSsh: unknown[] = [];
    const answered: unknown[] = [];
    const abortedPrompts: string[] = [];
    const cancelledTurns: number[] = [];

    const now = Date.now();
    const liveAgent = {
      accessor: {
        get: (key: unknown) => {
          if (key === IAgentToolExecutorService) return { hooks: { onDidExecuteTool: new OrderedHookSlot<ToolDidExecuteContext>() } };
          if (key === IAgentPromptService) {
            return {
              lookup: () => ({ turnId: 7, terminal: true }),
              list: () => ({ active: { id: 'p-active' }, pending: [{ id: 'p-queued' }] }),
              abort: (id: string) => { abortedPrompts.push(id); return true; },
            };
          }
          if (key === IAgentLoopService) {
            return {
              status: () => ({ activeTurnId: 7 }),
              cancel: (turnId: number) => { cancelledTurns.push(turnId); return true; },
            };
          }
          if (key === IAgentContextMemoryService) return { get: () => [] };
          if (key === IAgentStateService) return { get: () => new Map() };
          throw new Error('unexpected_agent_service');
        },
      },
    };
    const pendingItems = [
      {
        id: 'apr-1',
        kind: 'approval',
        createdAt: now,
        payload: { toolName: 'Bash', action: 'run ls' },
      },
      {
        id: 'hk-1',
        kind: 'approval',
        createdAt: now,
        payload: { toolName: 'SSH', action: 'verify host', ssh: { kind: 'host_key' } },
      },
      {
        id: 'q-1',
        kind: 'question',
        createdAt: now,
        payload: {
          questions: [{ question: 'Pick one?', options: [{ label: 'Alpha' }, { label: 'Beta' }], multiSelect: false }],
        },
      },
    ];
    const liveSession = {
      accessor: {
        get: (key: unknown) => {
          if (key === IAgentLifecycleService) return { get: () => liveAgent, create: async () => liveAgent };
          if (key === ISessionMediaStore) return {};
          if (key === ISessionActivityView) return { state: () => ({ busy: true, pendingInteraction: 'approval' as const }) };
          if (key === ISessionInteractionService) {
            return {
              listPending: (kind?: string) => (kind === undefined ? pendingItems : pendingItems.filter((item) => item.kind === kind)),
              isRecentlyResolved: () => false,
            };
          }
          if (key === ISessionApprovalService) {
            return {
              decide: (id: string, decision: unknown) => { decided.push({ id, decision }); },
              decideSsh: (id: string, decision: unknown) => { decidedSsh.push({ id, decision }); },
            };
          }
          if (key === ISessionQuestionService) {
            return {
              answer: (id: string, payload: unknown) => { answered.push({ id, payload }); },
            };
          }
          throw new Error('unexpected_session_service');
        },
      },
    };

    const acquireLiveSpy = vi.fn(async (sessionId: string, reason: string, options?: unknown) => {
      acquireLiveCalls.push({ sessionId, reason, options });
      if (sessionId !== 'live-session') return undefined;
      return {
        handle: liveSession,
        dispose: () => { liveDisposed.push(reason); },
      };
    });

    const core = {
      instantiation: { provide() {} },
      accessor: {
        get: (key: unknown) => {
          if (key === IPluginHostService) return { attachImAdapters: async () => {} };
          if (key === ISessionManager) {
            return {
              acquire: acquireSpy,
              acquireLive: acquireLiveSpy,
              resume: resumeSpy,
              get: (sessionId: string) => (sessionId === 'live-session' ? liveSession : undefined),
            };
          }
          throw new Error('unexpected_app_service');
        },
      },
    } as unknown as Scope;

    const bridge = await createImSessionHost({ core, homeDir: '/fixture', notifications: {} as NotificationService, factories: [], logger: { info() {} } });
    try {
      const ports = hostPorts.current!;

      await expect(ports.sessions.listLiveInteractions!('cold-session')).resolves.toBeUndefined();
      await expect(ports.sessions.listInteractions('cold-session')).resolves.toEqual({ approvals: [], questions: [] });
      await expect(ports.sessions.activity('cold-session')).resolves.toEqual({ busy: false, pending: 'none', queueLength: 0 });
      await expect(ports.sessions.abort('cold-session', 'p1', 1)).resolves.toBe(false);
      await expect(ports.sessions.decideApproval({ sessionId: 'cold-session', interactionId: 'apr-1', decision: 'approved' })).resolves.toBe('expired');
      await expect(ports.sessions.decideHostKey({ sessionId: 'cold-session', interactionId: 'hk-1', decision: 'approved' })).resolves.toBe('expired');
      await expect(ports.sessions.answerQuestion({
        sessionId: 'cold-session',
        interactionId: 'q-1',
        response: { kind: 'single', optionIds: ['opt_0_0'], method: 'number_key' },
      })).resolves.toBe('expired');

      expect(acquireSpy).not.toHaveBeenCalled();
      expect(resumeSpy).not.toHaveBeenCalled();

      const liveInteractions = await ports.sessions.listInteractions('live-session');
      await expect(ports.sessions.listLiveInteractions!('live-session')).resolves.toEqual(liveInteractions);
      expect(liveInteractions.approvals.map((item) => item.id)).toEqual(['apr-1', 'hk-1']);
      expect(liveInteractions.questions.map((item) => item.id)).toEqual(['q-1']);
      await expect(ports.sessions.activity('live-session')).resolves.toEqual({
        busy: true,
        pending: 'approval',
        queueLength: 1,
        activePromptId: 'p-active',
        activeTurnId: 7,
      });
      await expect(ports.sessions.abort('live-session', 'p-active', 7)).resolves.toBe(true);
      expect(abortedPrompts).toEqual(['p-active']);
      expect(cancelledTurns).toEqual([7]);
      await expect(ports.sessions.decideApproval({ sessionId: 'live-session', interactionId: 'apr-1', decision: 'approved' })).resolves.toBe('decided');
      await expect(ports.sessions.decideHostKey({ sessionId: 'live-session', interactionId: 'hk-1', decision: 'rejected' })).resolves.toBe('decided');
      await expect(ports.sessions.answerQuestion({
        sessionId: 'live-session',
        interactionId: 'q-1',
        response: { kind: 'single', optionIds: ['opt_0_1'], method: 'number_key' },
      })).resolves.toEqual({ result: 'answered', answers: { q_0: 'Beta', 'Pick one?': 'Beta' } });

      expect(decided).toEqual([{ id: 'apr-1', decision: { decision: 'approved', scope: 'session' } }]);
      expect(decidedSsh).toEqual([{ id: 'hk-1', decision: { decision: 'rejected', scope: 'session' } }]);
      expect(answered).toEqual([{ id: 'q-1', payload: { answers: { q_0: 'Beta', 'Pick one?': 'Beta' }, method: 'number_key' } }]);
      expect(liveDisposed).toHaveLength(7);
      expect(acquireLiveCalls.filter((call) => call.sessionId === 'live-session')).toEqual([
        { sessionId: 'live-session', reason: 'im:list_interactions', options: { preserveIdle: true } },
        { sessionId: 'live-session', reason: 'im:list_interactions', options: { preserveIdle: true } },
        { sessionId: 'live-session', reason: 'im:activity', options: { preserveIdle: true } },
        { sessionId: 'live-session', reason: 'im:abort', options: undefined },
        { sessionId: 'live-session', reason: 'im:decide_approval', options: undefined },
        { sessionId: 'live-session', reason: 'im:decide_host_key', options: undefined },
        { sessionId: 'live-session', reason: 'im:answer_question', options: undefined },
      ]);
      expect(acquireSpy).not.toHaveBeenCalled();
      expect(resumeSpy).not.toHaveBeenCalled();

      const aborted = new AbortController();
      aborted.abort(new Error('cancelled'));
      await expect(ports.sessions.listInteractions('live-session', aborted.signal)).rejects.toThrow('cancelled');
      await expect(ports.sessions.listLiveInteractions!('live-session', aborted.signal)).rejects.toThrow('cancelled');

      await ports.sessions.readVisible('cold-session', 'P1', 14);
      expect(acquireSpy).toHaveBeenCalledTimes(1);
      expect(acquiredOptions).toEqual([undefined]);
    } finally {
      await bridge.close();
    }
  });

  it('reports the final ordinary text and the SendMessage calls of the turn', () => {
    const messages = [
      { id: 'im:1', role: 'user', origin: { kind: 'user' }, source: { turnId: 3 }, content: [{ type: 'text', text: 'where is my order' }] },
      { id: 'step-1', role: 'assistant', source: { turnId: 3 }, content: [{ type: 'text', text: 'Checking.' }], toolCalls: [{ id: 'blank', name: 'SendMessage' }, { id: 'lookup', name: 'Read' }] },
      { id: 'tool', role: 'tool', source: { turnId: 3 }, content: [{ type: 'text', text: 'A message cannot be blank' }] },
      { id: 'step-2', role: 'assistant', source: { turnId: 3 }, content: [{ type: 'think', think: 'plan' }, { type: 'text', text: 'Your order ships ' }, { type: 'text', text: 'today.' }], toolCalls: [] },
    ];
    expect(visibleReplyTurn(visibleReplyMessages(messages, 'im:1', 3), 'im:1', 3)).toEqual({
      key: 'turn:3', finalText: 'Your order ships today.', sendMessageCalls: ['blank'],
    });
    const endedOnTool = [...messages.slice(0, 2)];
    expect(visibleReplyTurn(visibleReplyMessages(endedOnTool, 'im:1', 3), 'im:1', 3).finalText).toBe('');
    const cut = [...messages.slice(0, 3), { ...messages[3]!, partial: true }];
    expect(visibleReplyTurn(visibleReplyMessages(cut, 'im:1', 3), 'im:1', 3).finalText).toBe('');
    expect(visibleReplyTurn([], 'im:9')).toEqual({ key: 'prompt:im:9', finalText: '', sendMessageCalls: [] });
  });
});

function sendMessages(output: unknown, isError = false) {
  return [
    { id: 'P1', role: 'user', source: { turnId: 14 } },
    { id: 'send', role: 'assistant', source: { turnId: 14 }, toolCalls: [{ id: 'call', function: { name: 'SendMessage' } }, { id: 'edit', name: 'Edit' }] },
    { role: 'tool', toolCallId: 'call', source: { turnId: 14 }, isError, content: [{ type: 'text', text: JSON.stringify(output) }] },
    { id: 'closing', role: 'assistant', source: { turnId: 14 }, content: [{ type: 'text', text: 'See the delivery above.' }, { type: 'image_url' }] },
  ];
}
