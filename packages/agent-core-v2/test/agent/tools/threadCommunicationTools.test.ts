import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SyncDescriptor } from '#/_base/di/descriptors';
import type { IAgentScopeHandle, ISessionScopeHandle } from '#/_base/di/scope';
import { DisposableStore } from '#/_base/di/lifecycle';
import type { ServicesAccessor } from '#/_base/di/instantiation';
import { TestInstantiationService } from '#/_base/di/test';
import { IAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import { IAgentContextMemoryService } from '#/agent/contextMemory/contextMemory';
import { buildContextCompactionShape } from '#/agent/contextMemory/compactionHandoff';
import { computeUndoCut } from '#/agent/contextMemory/contextOps';
import { isUndoAnchor } from '#/agent/contextMemory/conversationTime';
import { IAgentPermissionModeService } from '#/agent/permissionMode/permissionMode';
import type { PermissionMode } from '#/agent/permissionPolicy/types';
import { IAgentLoopService } from '#/agent/loop/loop';
import { IAgentPromptService } from '#/agent/prompt/prompt';
import { IAgentProfileService } from '#/agent/profile/profile';
import { getAgentToolContributions } from '#/agent/toolRegistry/toolContribution';
import { IAgentPlanService } from '#/features/plan/plan';
import { IThreadCreateTool, ThreadCreateTool, ThreadCreateToolInputSchema } from '#/agent/tools/thread-communication/threadCreateTool';
import {
  ListThreadsToolInputSchema,
  IReadThreadTool,
  ReadThreadTool,
  ReadThreadToolInputSchema,
  SendMessageToThreadToolInputSchema,
  SendMessageToThreadTool,
  ISendMessageToThreadTool,
  WaitThreadsToolInputSchema,
  IRoomReadTool, RoomReadTool, RoomReadToolInputSchema,
  IRoomAddTool, RoomAddTool, RoomAddToolInputSchema,
} from '#/agent/tools/thread-communication/threadCommunicationTools';
import { CREATED_BY_AGENT_ID_KEY, CREATED_BY_SESSION_ID_KEY, SESSION_GROUP_ID_KEY } from '#/app/sessionIndex/sessionIndex';
import { ISessionManager } from '#/app/sessionManager/sessionManager';
import { IThreadCommunicationService } from '#/app/threadCommunication/threadCommunication';
import { IRoomService, type RoomDocument } from '#/app/room/room';
import {
  SEND_PEER_THREAD_MESSAGE,
  type IThreadPeerSendCapability,
} from '#/app/threadCommunication/peerThreadCapability';
import { IAgentLifecycleService } from '#/session/agentLifecycle/agentLifecycle';
import { ISessionAgentProfileCatalog } from '#/session/sessionAgentProfileCatalog/sessionAgentProfileCatalog';
import { ISessionContext } from '#/session/sessionContext/sessionContext';
import { ISessionMetadata, type AgentMeta } from '#/session/sessionMetadata/sessionMetadata';

function roomFixture(overrides: Partial<RoomDocument> = {}): RoomDocument {
  return { version: 1, id: 'room-a', name: 'Room', host: 'thread-a', paused: false, mode: 'mention',
    workspace: 'workspace-a', createdAt: '2026-01-01T00:00:00Z', generation: 1, budget: { botMessagesPerUserMessage: 12 },
    budgetUsed: 0, userMessageCount: 0, cursors: {}, members: [
      { kind: 'thread', sessionId: 'thread-a', muted: true, queueWhenBusy: false, joinedAt: '2026-01-01T00:00:00Z' },
      { kind: 'thread', sessionId: 'thread-b', muted: false, queueWhenBusy: false, joinedAt: '2026-01-01T00:00:00Z' },
    ], ...overrides };
}

describe('thread communication tools', () => {
  it('keeps sending and room access main-only and leaves the other four tools to shared opt-in policy', () => {
    const records = getAgentToolContributions().filter(
      (record) => record.options.domain === 'threadCommunication',
    );
    expect(records.map((record) => record.options.name).toSorted()).toEqual([
      'RoomAdd', 'RoomRead', 'ThreadCreate', 'ThreadList', 'ThreadRead', 'ThreadSend', 'ThreadWait',
    ]);
    const mainOnly = new Set(['ThreadSend', 'RoomRead', 'RoomAdd']);
    for (const record of records) {
      if (mainOnly.has(record.options.name)) {
        expect(record.options.when?.(accessorFor('main'))).toBe(true);
        expect(record.options.when?.(accessorFor('worker-1'))).toBe(false);
      } else expect(record.options.when).toBeUndefined();
    }
  });

  it('enforces strict bounded input schemas', () => {
    const ref = { host_id: 'host', workspace_id: 'workspace', session_id: 'session' };
    expect(ListThreadsToolInputSchema.safeParse({ limit: 101 }).success).toBe(false);
    expect(ReadThreadToolInputSchema.safeParse({ thread: ref, extra: true }).success).toBe(false);
    expect(
      SendMessageToThreadToolInputSchema.safeParse({
        thread: ref,
        content: 'hello',
      }).success,
    ).toBe(true);
    expect(
      ReadThreadToolInputSchema.safeParse({
        thread: { session_id: 'session_bare_only' },
      }).success,
    ).toBe(true);
    expect(
      SendMessageToThreadToolInputSchema.safeParse({
        thread: { session_id: 'session_bare_only', connection_id: '44444444-4444-4444-8444-444444444444' },
        content: 'hello remote without workspace',
      }).success,
    ).toBe(true);
    expect(
      SendMessageToThreadToolInputSchema.safeParse({
        thread: {
          host_id: 'host',
          workspace_id: 'workspace',
          session_id: 'session',
          bridge_id: '33333333-3333-4333-8333-333333333333',
          connection_id: '44444444-4444-4444-8444-444444444444',
        },
        content: 'hello',
      }).success,
    ).toBe(true);
    expect(
      SendMessageToThreadToolInputSchema.safeParse({
        thread: ref,
        content: 'hello',
        idempotency_key: 'key',
      }).success,
    ).toBe(true);
    expect(
      SendMessageToThreadToolInputSchema.safeParse({
        thread: ref,
        content: 'hello',
        idempotency_key: 'key',
        source: ref,
      }).success,
    ).toBe(false);
    expect(
      WaitThreadsToolInputSchema.safeParse({
        threads: Array.from({ length: 9 }, () => ({ thread: ref })),
      }).success,
    ).toBe(false);
  });

  it('describes preparation pages as incomplete rather than an empty thread', async () => {
    const ix = new TestInstantiationService();
    try {
      ix.stub(IThreadCommunicationService, { isWorkspaceEnabled: async () => true });
      ix.stub(ISessionContext, { sessionId: 'thread-a', workspaceId: 'workspace-a' });
      ix.set(IReadThreadTool, new SyncDescriptor(ReadThreadTool));
      const description = ix.get(IReadThreadTool).description;
      expect(description).toContain('turns: []');
      expect(description).toContain('incomplete: "history_preparing"');
      expect(description).toContain('opaque `nextCursor`');
      expect(description).toContain('stable contentRefs');
      expect(description).toContain('16,384 UTF-16 units');
      expect(description).toContain('history rewrite or generation change can invalidate a cursor');
    } finally { await ix.dispose(); }
  });

  it('forwards content_ref and preserves a bounded local continuation segment', async () => {
    const ix = new TestInstantiationService();
    const contentRef = { source: { kind: 'turn' as const, id: '7' }, revision: 'wire-generation-span', path: ['output'], kind: 'text' as const, offset: 0, total: 32768 };
    const next = { ...contentRef, offset: 16384 };
    const readThread = vi.fn(async (input: Parameters<IThreadCommunicationService['readThread']>[0]) => ({
      thread: input.thread,
      turns: [],
      view: { segment: { ref: contentRef, value: 'x'.repeat(16384), next, contentRefs: [] } },
    }));
    try {
      ix.stub(IThreadCommunicationService, { isWorkspaceEnabled: async () => true, readThread });
      ix.stub(ISessionContext, { sessionId: 'thread-a', workspaceId: 'workspace-a' });
      ix.set(IReadThreadTool, new SyncDescriptor(ReadThreadTool));
      const execution = ix.get(IReadThreadTool).resolveExecution(ReadThreadToolInputSchema.parse({
        thread: { host_id: 'local', workspace_id: 'workspace-b', session_id: 'thread-b' }, content_ref: contentRef,
      }));
      if (!('execute' in execution)) throw new Error('Expected executable read tool.');
      const result = JSON.parse((await execution.execute({ signal: new AbortController().signal } as never)).output as string);
      expect(readThread).toHaveBeenCalledWith(expect.objectContaining({ contentRef, thread: { hostId: 'local', workspaceId: 'workspace-b', sessionId: 'thread-b' } }));
      expect(result.view.segment.value).toHaveLength(16384);
      expect(result.view.segment.next).toEqual(next);
    } finally { await ix.dispose(); }
  });

  it('reads a member roster and bounded saved log without waking or joining anyone', async () => {
    const ix = new TestInstantiationService();
    const room = roomFixture({ host: 'persona-host', members: [
      { kind: 'persona', personaId: 'persona-host', sessionId: 'thread-a', muted: true },
      { kind: 'thread', sessionId: 'thread-b', muted: false, queueWhenBusy: false, joinedAt: '2026-01-01T00:00:00Z' },
    ] });
    const log = vi.fn<IRoomService['log']>(async () => ({ entries: [
      { id: 'message-a', text: 'Saved body', at: '2026-01-01T00:00:00Z', kind: 'message', from: 'thread-b', mentions: [] },
    ], nextCursor: 'message-a' }));
    const addMember = vi.fn();
    try {
      ix.stub(IThreadCommunicationService, { isWorkspaceEnabled: async () => true });
      ix.stub(ISessionContext, { sessionId: 'thread-a', workspaceId: 'workspace-a' });
      ix.stub(IAgentScopeContext, { agentId: 'main' });
      ix.stub(IRoomService, { get: async () => room, log, addMember });
      ix.set(IRoomReadTool, new SyncDescriptor(RoomReadTool));
      const execution = ix.get(IRoomReadTool).resolveExecution({ room: 'room-a', after_id: 'prior', limit: 2 });
      if (!('execute' in execution)) throw new Error('Expected executable room read.');
      const result = await execution.execute({} as never);
      expect(log).toHaveBeenCalledExactlyOnceWith('room-a', { afterId: 'prior', limit: 2 });
      expect(JSON.parse(result.output as string)).toMatchObject({ host: 'persona-host', members: [
        { id: 'persona-host', muted: true }, { id: 'thread-b', queueWhenBusy: false },
      ], entries: [{ text: 'Saved body' }], nextCursor: 'message-a' });
      expect(addMember).not.toHaveBeenCalled();
    } finally { await ix.dispose(); }
  });

  it('adds only an existing thread and leaves a duplicate member and host unchanged', async () => {
    const ix = new TestInstantiationService();
    const room = roomFixture({ host: 'thread-b' });
    const addMember = vi.fn<IRoomService['addMember']>(async () => ({ ...room, members: [...room.members,
      { kind: 'thread', sessionId: 'thread-c', muted: false, queueWhenBusy: true, joinedAt: '2026-01-01T00:00:00Z' },
    ] }));
    try {
      ix.stub(IThreadCommunicationService, { isWorkspaceEnabled: async () => true });
      ix.stub(ISessionContext, { sessionId: 'thread-a', workspaceId: 'workspace-a' });
      ix.stub(IAgentScopeContext, { agentId: 'main' });
      ix.stub(IRoomService, { get: async () => room, addMember });
      ix.set(IRoomAddTool, new SyncDescriptor(RoomAddTool));
      const tool = ix.get(IRoomAddTool);
      for (const sessionId of ['thread-c', 'thread-b']) {
        const execution = tool.resolveExecution({ room: 'room-a', session_id: sessionId });
        if (!('execute' in execution)) throw new Error('Expected executable room add.');
        const result = JSON.parse((await execution.execute({} as never)).output as string);
        expect(result).toMatchObject({ host: 'thread-b', added: sessionId === 'thread-c' });
        expect(result.members[0]).toMatchObject({ muted: true, queueWhenBusy: false });
      }
      expect(addMember).toHaveBeenCalledExactlyOnceWith('room-a', { kind: 'thread', sessionId: 'thread-c' });
      expect(RoomAddToolInputSchema.safeParse({ room: 'room-a', persona_id: 'new-persona' }).success).toBe(false);
      expect(RoomReadToolInputSchema.safeParse({ room: 'room-a', limit: 101 }).success).toBe(false);
    } finally { await ix.dispose(); }
  });

  it.each([
    { agentId: 'worker-1', enabled: true, member: true },
    { agentId: 'main', enabled: false, member: true },
    { agentId: 'main', enabled: true, member: false },
  ])('rejects room read and add for agent=$agentId enabled=$enabled member=$member', async ({ agentId, enabled, member }) => {
    const ix = new TestInstantiationService();
    const log = vi.fn();
    const addMember = vi.fn();
    try {
      ix.stub(IThreadCommunicationService, { isWorkspaceEnabled: async () => enabled });
      ix.stub(ISessionContext, { sessionId: 'thread-a', workspaceId: 'workspace-a' });
      ix.stub(IAgentScopeContext, { agentId });
      ix.stub(IRoomService, { get: async () => {
        const room = roomFixture();
        return member ? room : { ...room, members: room.members.filter((entry) => entry.sessionId !== 'thread-a') };
      }, log, addMember });
      ix.set(IRoomReadTool, new SyncDescriptor(RoomReadTool));
      ix.set(IRoomAddTool, new SyncDescriptor(RoomAddTool));
      const executions = [ix.get(IRoomReadTool).resolveExecution({ room: 'room-a' }), ix.get(IRoomAddTool).resolveExecution({ room: 'room-a', session_id: 'thread-b' })];
      for (const execution of executions) {
        if (!('execute' in execution)) throw new Error('Expected executable room tool.');
        await expect(execution.execute({} as never)).rejects.toThrow();
      }
      expect(log).not.toHaveBeenCalled();
      expect(addMember).not.toHaveBeenCalled();
    } finally { await ix.dispose(); }
  });

  it('derives peer provenance from the ambient session', async () => {
    const sent: unknown[] = [];
    const service = {
      _serviceBrand: undefined,
      hostId: 'local-host',
      isWorkspaceEnabled: async () => true,
      [SEND_PEER_THREAD_MESSAGE]: async (input: unknown) => {
        sent.push(input);
        return {
          messageId: 'message-1',
          targetSeq: 1,
          acceptedAt: 1,
          deduplicated: false,
          delivery: 'pending' as const,
        };
      },
    } as unknown as IThreadCommunicationService & IThreadPeerSendCapability;
    const session = {
      _serviceBrand: undefined,
      sessionId: 'ambient-a',
      workspaceId: 'workspace-a',
    } as ISessionContext;
    const ix = new TestInstantiationService();
    try {
      ix.set(IThreadCommunicationService, service);
      ix.set(ISessionContext, session);
      ix.stub(IRoomService, {});
      ix.stub(IAgentScopeContext, { agentId: 'main' });
      ix.stub(IAgentContextMemoryService, { get: () => [] });
      ix.set(ISendMessageToThreadTool, new SyncDescriptor(SendMessageToThreadTool));
      const tool = ix.get(ISendMessageToThreadTool);
    const execution = tool.resolveExecution({
      thread: {
        host_id: 'local-host',
        workspace_id: 'workspace-b',
        session_id: 'target-b',
      },
      content: 'from ambient',
      idempotency_key: 'ambient-key',
    });

    expect('execute' in execution).toBe(true);
    if (!('execute' in execution)) throw new Error('Expected executable send tool resolution.');
    const result = await execution.execute({} as never);
    expect('allowsTurnEndWithSendMessage' in result ? result.allowsTurnEndWithSendMessage : undefined).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      source: {
        hostId: 'local-host',
        workspaceId: 'workspace-a',
        sessionId: 'ambient-a',
      },
      executingAgentId: 'main',
      target: {
        hostId: 'local-host',
        workspaceId: 'workspace-b',
        sessionId: 'target-b',
      },
      content: 'from ambient',
      idempotencyKey: 'ambient-key',
    });
    } finally { await ix.dispose(); }
  });

  it('defaults peer thread idempotency_key to toolCallId when omitted and accepts ThreadList refs', async () => {
    const sent: unknown[] = [];
    const service = {
      _serviceBrand: undefined,
      hostId: 'local-host',
      isWorkspaceEnabled: async () => true,
      [SEND_PEER_THREAD_MESSAGE]: async (input: unknown) => {
        sent.push(input);
        return { messageId: 'message-1', targetSeq: 1, acceptedAt: 1, deduplicated: false, delivery: 'delivered' as const };
      },
    } as unknown as IThreadCommunicationService & IThreadPeerSendCapability;
    const ix = new TestInstantiationService();
    try {
      ix.set(IThreadCommunicationService, service);
      ix.set(ISessionContext, { sessionId: 'thread-a', workspaceId: 'workspace-a' } as ISessionContext);
      ix.stub(IRoomService, {});
      ix.stub(IAgentScopeContext, { agentId: 'main' });
      ix.stub(IAgentContextMemoryService, { get: () => [] });
      ix.set(ISendMessageToThreadTool, new SyncDescriptor(SendMessageToThreadTool));
      const parsed = SendMessageToThreadToolInputSchema.parse({
        thread: {
          host_id: 'local-host',
          workspace_id: 'workspace-b',
          session_id: 'target-b',
          bridge_id: '33333333-3333-4333-8333-333333333333',
          connection_id: '44444444-4444-4444-8444-444444444444',
        },
        content: 'hello without explicit key',
      });
      const execution = ix.get(ISendMessageToThreadTool).resolveExecution(parsed);
      if (!('execute' in execution)) throw new Error('Expected executable send tool resolution.');
      const result = await execution.execute({ toolCallId: 'peer-call-42' } as never);
      expect('allowsTurnEndWithSendMessage' in result ? result.allowsTurnEndWithSendMessage : undefined).toBe(true);
      expect(sent).toEqual([
        expect.objectContaining({
          target: {
            hostId: 'local-host',
            workspaceId: 'workspace-b',
            sessionId: 'target-b',
            bridgeId: '33333333-3333-4333-8333-333333333333',
            connectionId: '44444444-4444-4444-8444-444444444444',
          },
          content: 'hello without explicit key',
          idempotencyKey: 'peer-call-42',
        }),
      ]);
    } finally { await ix.dispose(); }
  });

  it.each([
    { delivery: 'delivered' as const, allows: true },
    { delivery: 'pending' as const, allows: true },
    { delivery: 'undeliverable' as const, allows: undefined },
  ])('sets peer completion eligibility for $delivery delivery', async ({ delivery, allows }) => {
    const service = {
      _serviceBrand: undefined,
      hostId: 'local-host',
      isWorkspaceEnabled: async () => true,
      [SEND_PEER_THREAD_MESSAGE]: async () => ({
        messageId: 'message-1', targetSeq: 1, acceptedAt: 1, deduplicated: false, delivery,
      }),
    } as unknown as IThreadCommunicationService & IThreadPeerSendCapability;
    const ix = new TestInstantiationService();
    try {
      ix.set(IThreadCommunicationService, service);
      ix.set(ISessionContext, { sessionId: 'thread-a', workspaceId: 'workspace-a' } as ISessionContext);
      ix.stub(IRoomService, {});
      ix.stub(IAgentScopeContext, { agentId: 'main' });
      ix.stub(IAgentContextMemoryService, { get: () => [] });
      ix.set(ISendMessageToThreadTool, new SyncDescriptor(SendMessageToThreadTool));
      const execution = ix.get(ISendMessageToThreadTool).resolveExecution({
        thread: { host_id: 'local-host', workspace_id: 'workspace-b', session_id: 'target-b' },
        content: 'peer message', idempotency_key: 'peer-key',
      });
      if (!('execute' in execution)) throw new Error('Expected executable send tool resolution.');
      const result = await execution.execute({} as never);
      expect('allowsTurnEndWithSendMessage' in result ? result.allowsTurnEndWithSendMessage : undefined).toBe(allows);
      expect(result.isError).not.toBe(true);
    } finally { await ix.dispose(); }
  });

  it.each([
    { agentId: 'child-1', enabled: true, error: 'Subagents cannot speak in rooms' },
    { agentId: 'main', enabled: false, error: 'disabled' },
  ])('rejects room sends from $agentId when communication enabled=$enabled', async ({ agentId, enabled, error }) => {
    const posted: unknown[] = [];
    const ix = new TestInstantiationService();
    try {
      ix.set(IThreadCommunicationService, { _serviceBrand: undefined, hostId: 'local-host', isWorkspaceEnabled: async () => enabled } as unknown as IThreadCommunicationService);
      ix.set(ISessionContext, { _serviceBrand: undefined, sessionId: 'thread-a', workspaceId: 'workspace-a' } as ISessionContext);
      ix.stub(IRoomService, { postBotMessage: async (...args: unknown[]) => { posted.push(args); return undefined; } });
      ix.stub(IAgentScopeContext, { agentId });
      ix.stub(IAgentContextMemoryService, {});
      ix.set(ISendMessageToThreadTool, new SyncDescriptor(SendMessageToThreadTool));
      const execution = ix.get(ISendMessageToThreadTool).resolveExecution({ room: 'room-a', content: 'hello room' });
      if (!('execute' in execution)) throw new Error('Expected executable send tool resolution.');
      await expect(execution.execute({ toolCallId: 'call-1' } as never)).rejects.toThrow(error);
      expect(posted).toEqual([]);
    } finally { await ix.dispose(); }
  });

  it('explains room mentions without promising a host wake and preserves the logged receipt', async () => {
    const posted: unknown[] = [];
    const ix = new TestInstantiationService();
    try {
      ix.set(IThreadCommunicationService, { _serviceBrand: undefined, hostId: 'local-host', isWorkspaceEnabled: async () => true } as unknown as IThreadCommunicationService);
      ix.set(ISessionContext, { _serviceBrand: undefined, sessionId: 'thread-a', workspaceId: 'workspace-a' } as ISessionContext);
      ix.stub(IRoomService, { postBotMessage: async (...args: unknown[]) => { posted.push(args); return { id: 'room-message-1' } as never; } });
      ix.stub(IAgentScopeContext, { agentId: 'main' });
      ix.stub(IAgentContextMemoryService, {});
      ix.set(ISendMessageToThreadTool, new SyncDescriptor(SendMessageToThreadTool));
      const tool = ix.get(ISendMessageToThreadTool);
      expect(tool.description).toContain('exact member IDs (thread session id or persona id), not display names');
      expect(tool.description).toContain('A message from a member wakes only the members it mentions');
      expect(tool.description).toContain('A user message with no mention goes to the room host');
      expect(tool.description).toContain('Text in this thread stays in this thread');
      expect(tool.description).toContain('Room `delivered` means the room log has the message');
      expect(tool.description).toContain('a successful catch-up covers older queued notifications');
      const execution = tool.resolveExecution({ room: 'room-a', content: 'hello room' });
      if (!('execute' in execution)) throw new Error('Expected executable send tool resolution.');
      const result = await execution.execute({ toolCallId: 'call-1' } as never);
      expect('allowsTurnEndWithSendMessage' in result ? result.allowsTurnEndWithSendMessage : undefined).toBe(true);
      expect(posted).toEqual([['room-a', { sessionId: 'thread-a', toolCallId: 'call-1', text: 'hello room', mentions: undefined }]]);
      expect(JSON.parse(result.output as string)).toEqual({ roomId: 'room-a', messageId: 'room-message-1', delivery: 'delivered' });
    } finally { await ix.dispose(); }
  });

  it('leaves room completion eligibility unset when the post is undeliverable', async () => {
    const ix = new TestInstantiationService();
    try {
      ix.set(IThreadCommunicationService, { _serviceBrand: undefined, hostId: 'local-host', isWorkspaceEnabled: async () => true } as unknown as IThreadCommunicationService);
      ix.set(ISessionContext, { _serviceBrand: undefined, sessionId: 'thread-a', workspaceId: 'workspace-a' } as ISessionContext);
      ix.stub(IRoomService, { postBotMessage: async () => undefined });
      ix.stub(IAgentScopeContext, { agentId: 'main' });
      ix.stub(IAgentContextMemoryService, {});
      ix.set(ISendMessageToThreadTool, new SyncDescriptor(SendMessageToThreadTool));
      const execution = ix.get(ISendMessageToThreadTool).resolveExecution({ room: 'room-a', content: 'hello room' });
      if (!('execute' in execution)) throw new Error('Expected executable send tool resolution.');
      const result = await execution.execute({ toolCallId: 'call-2' } as never);
      expect('allowsTurnEndWithSendMessage' in result ? result.allowsTurnEndWithSendMessage : undefined).toBeUndefined();
      expect(result.isError).not.toBe(true);
      expect(JSON.parse(result.output as string)).toEqual({ roomId: 'room-a', messageId: undefined, delivery: 'undeliverable' });
    } finally { await ix.dispose(); }
  });

  it('delegates cross-space creation and returns a reusable thread reference', async () => {
    const { tool, create, createThread } = createThreadFixture();
    const bridgeId = '33333333-3333-4333-8333-333333333333';
    const result = await executeThreadCreate(tool, ThreadCreateToolInputSchema.parse({
      bridge_id: bridgeId, workspace_id: 'remote-workspace', prompt: 'Start',
    }));
    expect(create).not.toHaveBeenCalled();
    expect(createThread).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      caller: { workspaceId: 'ambient-workspace', sessionId: 'ambient-a', agentId: 'main' },
      bridgeId, workspaceId: 'remote-workspace', idempotencyKey: 'fixture-tool-call', permissionMode: 'auto', prompt: 'Start',
    }));
    expect(JSON.parse(result.output as string)).toMatchObject({
      id: 'remote-session', title: 'Start', profile: 'agent', prompt_started: true,
      thread: { host_id: 'remote', workspace_id: 'remote-workspace', session_id: 'remote-session', bridge_id: bridgeId, connection_id: 'remote-connection' },
    });
  });

  it.each([
    [{ cwd: 'relative' }, 'cwd cannot be specified'],
    [{ from_subagent: 'child-1' }, 'only promotes a local subagent'],
    [{ permission_mode: 'yolo' }, 'exceeds the cross-space auto ceiling'],
    [{ permission_mode: 'auto' }, 'exceeds the caller'],
  ] as const)('rejects invalid cross-space controls: %o', async (options, reason) => {
    const { tool, create, createThread } = createThreadFixture({ callerMode: 'manual' });
    const result = await executeThreadCreate(tool, { workspace_id: 'remote-workspace', ...options });
    expect(result).toMatchObject({ isError: true, output: expect.stringContaining(reason) });
    expect(create).not.toHaveBeenCalled();
    expect(createThread).not.toHaveBeenCalled();
  });

  it('creates a top-level session in an existing directory outside the current workspace', async () => {
    const external = await mkdtemp(join(tmpdir(), 'thread-create-external-'));
    try {
      const { tool, create, metadata } = createThreadFixture();
      const result = await executeThreadCreate(tool, { title: 'Separate topic', cwd: external });
      expect(create).toHaveBeenCalledExactlyOnceWith({
        workDir: external,
        title: 'Separate topic',
        initialCustom: { [CREATED_BY_SESSION_ID_KEY]: 'ambient-a', [CREATED_BY_AGENT_ID_KEY]: 'main' },
        mainAgentBinding: undefined,
      });
      expect(metadata.setTitle).toHaveBeenCalledExactlyOnceWith('Separate topic');
      expect(JSON.parse(result.output as string)).toMatchObject({
        id: 'session-new', title: 'Separate topic', cwd: external, profile: 'agent', prompt_started: false,
        message: expect.stringContaining('ThreadSend and ThreadWait'),
      });
    } finally {
      await rm(external, { recursive: true, force: true });
    }
  });

  it('releases ThreadWait immediately when steerSignal aborts', async () => {
    const { WaitThreadsTool } = await import('#/agent/tools/thread-communication/threadCommunicationTools');
    const waitThreads = vi.fn<IThreadCommunicationService['waitThreads']>(({ signal }) => new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => {
        const error = new Error('steered');
        error.name = 'AbortError';
        reject(error);
      }, { once: true });
    }));
    const threads = {
      _serviceBrand: undefined,
      hostId: 'local-host',
      isWorkspaceEnabled: async () => true,
      waitThreads,
    } as unknown as IThreadCommunicationService;
    const session = { _serviceBrand: undefined, workspaceId: 'ws-1', sessionId: 's-1', cwd: '/ws' } as unknown as ISessionContext;
    const instantiation = { _serviceBrand: undefined, invokeFunction: () => undefined } as unknown as ConstructorParameters<typeof WaitThreadsTool>[2];
    const tool = new WaitThreadsTool(threads, session, instantiation);
    const execution = tool.resolveExecution({
      threads: [{ thread: { workspace_id: 'ws-1', session_id: 's-2' } }],
      timeout_ms: 30_000,
    });
    if ('isError' in execution && execution.isError) throw new Error(String(execution.output));
    const steer = new AbortController();
    const pending = execution.execute({
      turnId: 0,
      toolCallId: 'wait-steer',
      signal: new AbortController().signal,
      steerSignal: steer.signal,
    });
    await vi.waitFor(() => expect(waitThreads).toHaveBeenCalledTimes(1));
    steer.abort(new Error('send now'));
    const result = await pending;
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(result.output as string)).toMatchObject({
      interrupted: true,
      reason: 'steer',
    });
  });

  it('uses the ambient workspace and leaves the thread empty without a prompt', async () => {
    const { tool, create, metadata, prompt, lifecycle } = createThreadFixture({ custom: { retained: true } });
    const result = await executeThreadCreate(tool, {});
    expect(create).toHaveBeenCalledExactlyOnceWith({
      workDir: '/ambient/workspace',
      title: undefined,
      initialCustom: { [CREATED_BY_SESSION_ID_KEY]: 'ambient-a', [CREATED_BY_AGENT_ID_KEY]: 'main' },
      mainAgentBinding: undefined,
    });
    expect(metadata.setTitle).not.toHaveBeenCalled();
    expect(metadata.update).toHaveBeenCalledExactlyOnceWith({
      custom: {
        retained: true,
        [CREATED_BY_SESSION_ID_KEY]: 'ambient-a',
        [CREATED_BY_AGENT_ID_KEY]: 'main',
      },
    }, { touchUpdatedAt: false });
    expect((await metadata.read()).custom).not.toHaveProperty('parent_session_id');
    expect((await metadata.read()).custom).not.toHaveProperty('child_session_kind');
    expect(lifecycle.create).toHaveBeenCalledExactlyOnceWith({ agentId: 'main' });
    expect(lifecycle.broadcastPermissionMode).toHaveBeenCalledExactlyOnceWith('review');
    expect(prompt.enqueue).not.toHaveBeenCalled();
    expect(JSON.parse(result.output as string)).toMatchObject({
      id: 'session-new', title: 'Untitled session', cwd: '/ambient/workspace', profile: 'agent', prompt_started: false,
    });
  });

  it('records a child creator without making the created thread a child session', async () => {
    const { tool, metadata, lifecycle, targetPermission } = createThreadFixture({ callerAgentId: 'worker-1', callerMode: 'auto' });
    const result = await executeThreadCreate(tool, {});
    expect(result.isError).not.toBe(true);
    expect((await metadata.read()).custom).toEqual({ [CREATED_BY_SESSION_ID_KEY]: 'ambient-a', [CREATED_BY_AGENT_ID_KEY]: 'worker-1' });
    expect(lifecycle.create).toHaveBeenCalledExactlyOnceWith({ agentId: 'main' });
    expect(targetPermission.setModeCeiling).toHaveBeenCalledExactlyOnceWith('auto');
    expect(lifecycle.broadcastPermissionMode).toHaveBeenCalledExactlyOnceWith('auto');
  });

  it('does not auto-stamp group_id into initialCustom even when ensureSessionGroup is available', async () => {
    const ensureSessionGroup = vi.fn(async () => ({ groupId: 'grp-ensured-1', originKey: 'home:local' }));
    const { tool, create } = createThreadFixture({ ensureSessionGroup });
    const result = await executeThreadCreate(tool, { title: 'Independent peer thread' });
    expect(result.isError).not.toBe(true);
    expect(ensureSessionGroup).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledExactlyOnceWith({
      workDir: '/ambient/workspace',
      title: 'Independent peer thread',
      initialCustom: {
        [CREATED_BY_SESSION_ID_KEY]: 'ambient-a',
        [CREATED_BY_AGENT_ID_KEY]: 'main',
      },
      mainAgentBinding: undefined,
    });
    expect(create.mock.calls[0]?.[0]?.initialCustom).not.toHaveProperty(SESSION_GROUP_ID_KEY);
  });

  it('binds an enabled main profile to the new session', async () => {
    const { tool, create, lifecycle } = createThreadFixture();
    const result = await executeThreadCreate(tool, { profile: 'main-alt' });
    const binding = { profile: 'main-alt', persona: undefined, model: undefined, thinking: undefined, strictThinking: false };
    expect(create).toHaveBeenCalledExactlyOnceWith({
      workDir: '/ambient/workspace',
      title: undefined,
      initialCustom: { [CREATED_BY_SESSION_ID_KEY]: 'ambient-a', [CREATED_BY_AGENT_ID_KEY]: 'main' },
      mainAgentBinding: binding,
    });
    expect(lifecycle.create).toHaveBeenCalledWith({ agentId: 'main', binding });
    expect(JSON.parse(result.output as string)).toMatchObject({ profile: 'main-alt', prompt_started: false });
  });

  it('passes model and explicit effort to the main-agent binding before the first prompt', async () => {
    const { tool, create, lifecycle, prompt } = createThreadFixture();
    await executeThreadCreate(tool, { model_alias: 'configured-alias', effort: 'high', prompt: 'Start' });
    const binding = { profile: 'agent', persona: undefined, model: 'configured-alias', thinking: 'high', strictThinking: true };
    expect(create).toHaveBeenCalledExactlyOnceWith({
      workDir: '/ambient/workspace',
      title: 'Start',
      initialCustom: { [CREATED_BY_SESSION_ID_KEY]: 'ambient-a', [CREATED_BY_AGENT_ID_KEY]: 'main' },
      mainAgentBinding: binding,
    });
    expect(lifecycle.create).toHaveBeenCalledWith({ agentId: 'main', binding });
    expect(prompt.enqueue).toHaveBeenCalledOnce();
  });

  it('uses the profile/default effort when no effort is requested', async () => {
    const { tool, create } = createThreadFixture();
    await executeThreadCreate(tool, { model_alias: 'configured-alias' });
    expect(create).toHaveBeenCalledExactlyOnceWith({
      workDir: '/ambient/workspace',
      title: undefined,
      initialCustom: { [CREATED_BY_SESSION_ID_KEY]: 'ambient-a', [CREATED_BY_AGENT_ID_KEY]: 'main' },
      mainAgentBinding: { profile: 'agent', persona: undefined, model: 'configured-alias', thinking: undefined, strictThinking: false },
    });
  });

  it('passes persona-only bindings without injecting the default profile', async () => {
    const { tool, create } = createThreadFixture();
    await executeThreadCreate(tool, { persona: 'xiao-you' });
    expect(create).toHaveBeenCalledExactlyOnceWith({
      workDir: '/ambient/workspace',
      title: undefined,
      initialCustom: { [CREATED_BY_SESSION_ID_KEY]: 'ambient-a', [CREATED_BY_AGENT_ID_KEY]: 'main' },
      mainAgentBinding: { profile: undefined, persona: 'xiao-you', model: undefined, thinking: undefined, strictThinking: false },
    });
  });

  it('reports and validates the profile actually selected by a persona binding', async () => {
    const { tool } = createThreadFixture({ boundProfile: 'main-alt' });
    const result = await executeThreadCreate(tool, { persona: 'fixture-persona' });
    expect(JSON.parse(result.output as string)).toMatchObject({ profile: 'main-alt' });
    const invalid = createThreadFixture({ boundProfile: 'worker' });
    await expect(executeThreadCreate(invalid.tool, { persona: 'fixture-persona', prompt: 'Start' }))
      .rejects.toThrow('not a main-agent profile');
    expect(invalid.remove).toHaveBeenCalledExactlyOnceWith('session-new');
    expect(invalid.prompt.enqueue).not.toHaveBeenCalled();
  });

  it('applies initial runtime controls before starting the first prompt', async () => {
    const { tool, lifecycle, calls, plan, prompt } = createThreadFixture();
    await executeThreadCreate(tool, {
      permission_mode: 'review', plan_mode: true, prompt: 'Start',
    });
    expect(lifecycle.broadcastPermissionMode).toHaveBeenCalledExactlyOnceWith('review');
    expect(plan.enter).toHaveBeenCalledOnce();
    expect(calls).toEqual(['permission', 'plan', 'prompt']);
    expect(prompt.enqueue).toHaveBeenCalledOnce();
  });

  it('rejects an auto caller requesting yolo before creating a thread or launching a prompt', async () => {
    const { tool, create, prompt, lifecycle } = createThreadFixture({ callerMode: 'auto' });
    const result = await executeThreadCreate(tool, { permission_mode: 'yolo', prompt: 'Start' });
    expect(result).toMatchObject({ isError: true, output: expect.stringContaining('exceeds') });
    expect(create).not.toHaveBeenCalled();
    expect(lifecycle.broadcastPermissionMode).not.toHaveBeenCalled();
    expect(prompt.enqueue).not.toHaveBeenCalled();
  });

  it('inherits the effective mode even if the thread default would be higher', async () => {
    const { tool, lifecycle, targetPermission } = createThreadFixture({ callerMode: 'manual' });
    await executeThreadCreate(tool, {});
    expect(targetPermission.setModeCeiling).toHaveBeenCalledExactlyOnceWith('manual');
    expect(lifecycle.broadcastPermissionMode).toHaveBeenCalledExactlyOnceWith('manual');
  });

  it('rejects review for an auto caller but allows auto for a review caller', async () => {
    const auto = createThreadFixture({ callerMode: 'auto' });
    expect(await executeThreadCreate(auto.tool, { permission_mode: 'review' })).toMatchObject({ isError: true });
    const review = createThreadFixture({ callerMode: 'review' });
    await executeThreadCreate(review.tool, { permission_mode: 'auto' });
    expect(review.lifecycle.broadcastPermissionMode).toHaveBeenCalledExactlyOnceWith('auto');
  });

  it('keeps initial plan state when it already matches the requested state', async () => {
    const { tool, plan, lifecycle } = createThreadFixture({ planActive: true });
    await executeThreadCreate(tool, { plan_mode: true });
    expect(plan.enter).not.toHaveBeenCalled();
    expect(plan.exit).not.toHaveBeenCalled();
    expect(lifecycle.create).toHaveBeenCalledExactlyOnceWith({ agentId: 'main' });
  });

  it.each([
    { profile: 'missing', reason: 'unavailable or disabled' },
    { profile: 'disabled', reason: 'unavailable or disabled' },
    { profile: 'worker', reason: 'not a main-agent profile' },
  ])('rejects an invalid main profile and removes the new empty session: %o', async ({ profile, reason }) => {
    const { tool, remove, metadata, prompt } = createThreadFixture();
    await expect(executeThreadCreate(tool, { profile, prompt: 'Start work' })).rejects.toThrow(reason);
    expect(remove).toHaveBeenCalledExactlyOnceWith('session-new');
    expect(metadata.update).not.toHaveBeenCalled();
    expect(prompt.enqueue).not.toHaveBeenCalled();
  });

  it('deletes the new session when creator metadata cannot be persisted', async () => {
    const { tool, metadata, remove, prompt } = createThreadFixture();
    metadata.update.mockRejectedValueOnce(new Error('metadata write failed'));
    await expect(executeThreadCreate(tool, { prompt: 'Start' })).rejects.toThrow('metadata write failed');
    expect(remove).toHaveBeenCalledExactlyOnceWith('session-new');
    expect(prompt.enqueue).not.toHaveBeenCalled();
  });

  it('submits the first prompt with thread-created provenance and waits for its turn to launch', async () => {
    let launch!: (value: { id: number }) => void;
    const launched = new Promise<{ id: number }>((resolve) => { launch = resolve; });
    const { tool, prompt, lifecycle, metadata } = createThreadFixture({ launched });
    const firstLine = 'A'.repeat(90);
    const content = `${firstLine}\nAdditional instructions`;
    const pending = executeThreadCreate(tool, { prompt: content });
    await vi.waitFor(() => expect(prompt.enqueue).toHaveBeenCalledOnce());
    expect(prompt.enqueue).toHaveBeenCalledExactlyOnceWith({
      message: {
        role: 'user', content: [{ type: 'text', text: content }], toolCalls: [], origin: { kind: 'system_trigger', name: 'thread_create' },
      },
    });
    const createdPrompt = prompt.enqueue.mock.calls[0]![0].message;
    expect(isUndoAnchor(createdPrompt)).toBe(true);
    expect(computeUndoCut([createdPrompt], 1)).toEqual({ cutIndex: 0, removedCount: 1, stoppedAtCompaction: false });
    const compacted = buildContextCompactionShape([createdPrompt], { summary: 'task handoff', compactedCount: 1, tokensBefore: 100 });
    expect(compacted.messages[0]).toEqual(createdPrompt);
    expect(compacted.messages[0]?.origin).toEqual({ kind: 'system_trigger', name: 'thread_create' });
    expect(metadata.setTitle).toHaveBeenCalledExactlyOnceWith('A'.repeat(80));
    expect(lifecycle.create).toHaveBeenCalledExactlyOnceWith({ agentId: 'main' });
    let returned = false;
    void pending.then(() => { returned = true; });
    await Promise.resolve();
    expect(returned).toBe(false);
    launch({ id: 1 });
    const result = await pending;
    expect(JSON.parse(result.output as string)).toMatchObject({
      title: 'A'.repeat(80), profile: 'agent', prompt_started: true,
    });
  });

  it('delivers a new thread prompt to a real agent loop and starts its turn', async () => {
    const { createTestAgent, InMemoryWireRecordPersistence } = await import('../../harness/agent');
    const persistence = new InMemoryWireRecordPersistence();
    const target = createTestAgent({ persistence });
    try {
      target.mockNextResponse({ type: 'text', text: 'new thread answered' });
      const agent: IAgentScopeHandle = {
        id: 'main', kind: 'agent', accessor: { get: (id) => target.get(id) }, dispose() {},
      };
      const session: ISessionScopeHandle = {
        id: 'session-new', kind: 'session', dispose() {},
        accessor: {
          get(id) {
            if (id === IAgentLifecycleService) return { create: async () => agent } as never;
            if (id === ISessionContext) return { cwd: '/target/workspace' } as never;
            return target.get(id);
          },
        },
      };
      const ix = disposables.add(new TestInstantiationService());
      ix.stub(ISessionContext, { cwd: '/ambient/workspace', sessionId: 'ambient-a' });
      ix.stub(IAgentScopeContext, { agentId: 'main' });
      ix.stub(IAgentPermissionModeService, { mode: 'auto' });
      ix.stub(ISessionManager, { create: async () => session, delete: async () => {} });
      ix.set(IThreadCreateTool, new SyncDescriptor(ThreadCreateTool));

      const result = await executeThreadCreate(ix.get(IThreadCreateTool), { prompt: 'Work in the new thread' });
      expect(JSON.parse(result.output as string)).toMatchObject({ prompt_started: true, cwd: '/target/workspace' });
      await target.get(IAgentLoopService).settled();
      expect(target.llmCalls).toHaveLength(1);
      expect(target.contextData().history).toEqual(expect.arrayContaining([
        expect.objectContaining({
          role: 'user', origin: { kind: 'system_trigger', name: 'thread_create' },
          content: [{ type: 'text', text: 'Work in the new thread' }],
        }),
      ]));
      expect(persistence.records).toEqual(expect.arrayContaining([
        expect.objectContaining({ type: 'turn.prompt', origin: { kind: 'system_trigger', name: 'thread_create' } }),
        expect.objectContaining({ type: 'turn.ended', turnId: 0, reason: 'completed' }),
      ]));
      await target.expectResumeMatches();
    } finally {
      await target.dispose();
    }
  }, 90_000);

  it('prefers an explicit title when launching a prompt', async () => {
    const { tool, metadata } = createThreadFixture();
    await executeThreadCreate(tool, { title: 'Chosen', prompt: 'First line\nNext line' });
    expect(metadata.setTitle).toHaveBeenCalledExactlyOnceWith('Chosen');
  });

  it('rejects relative cwd before creating a session and surfaces missing-directory errors', async () => {
    const { tool, create } = createThreadFixture();
    expect(await executeThreadCreate(tool, { cwd: 'relative/path' })).toMatchObject({
      isError: true, output: expect.stringContaining('absolute path'),
    });
    expect(create).not.toHaveBeenCalled();
    const missing = join(tmpdir(), 'missing-thread-create-workspace');
    create.mockRejectedValueOnce(new Error(`workspace root ${missing} does not exist`));
    await expect(executeThreadCreate(tool, { cwd: missing })).rejects.toThrow('does not exist');
    expect(create).toHaveBeenCalledExactlyOnceWith({
      workDir: missing,
      title: undefined,
      initialCustom: { [CREATED_BY_SESSION_ID_KEY]: 'ambient-a', [CREATED_BY_AGENT_ID_KEY]: 'main' },
      mainAgentBinding: undefined,
    });
  });

  it('promotes a direct child into its own workDir and preserves promotion provenance', async () => {
    const promotedFrom = { session_id: 'ambient-a', agent_id: 'child-1', agent_name: 'Researcher' };
    const { tool, create, promoteAgent, metadata } = createThreadFixture({ custom: { promoted_from: promotedFrom } });
    const result = await executeThreadCreate(tool, { from_subagent: 'child-1', title: 'Independent research' });
    expect(promoteAgent).toHaveBeenCalledExactlyOnceWith({
      sourceSessionId: 'ambient-a', agentId: 'child-1', title: 'Independent research',
      profile: undefined, model: undefined, thinking: undefined, groupId: undefined,
      initialCustom: { [CREATED_BY_SESSION_ID_KEY]: 'ambient-a', [CREATED_BY_AGENT_ID_KEY]: 'main' },
    });
    expect(create).not.toHaveBeenCalled();
    expect(JSON.parse(result.output as string)).toMatchObject({ id: 'session-new', cwd: '/repo/feature', prompt_started: false });
    expect((await metadata.read()).custom).toMatchObject({
      promoted_from: promotedFrom,
      [CREATED_BY_SESSION_ID_KEY]: 'ambient-a',
      [CREATED_BY_AGENT_ID_KEY]: 'main',
    });
  });

  it('rejects a subagent owned by another caller and never promotes main itself', async () => {
    const foreign = createThreadFixture({ sourceAgents: { 'child-1': { type: 'sub', parentAgentId: 'other' } } });
    await expect(executeThreadCreate(foreign.tool, { from_subagent: 'child-1' })).rejects.toThrow('not a subagent started by this agent');
    expect(foreign.promoteAgent).not.toHaveBeenCalled();
    const main = createThreadFixture();
    await expect(executeThreadCreate(main.tool, { from_subagent: 'main' })).rejects.toThrow('not a subagent started by this agent');
    expect(main.promoteAgent).not.toHaveBeenCalled();
  });

  it('rejects cwd and persona combinations and hosts without the promotion lifecycle', async () => {
    const fixture = createThreadFixture();
    expect(await executeThreadCreate(fixture.tool, { from_subagent: 'child-1', cwd: '/repo/other' })).toMatchObject({
      isError: true, output: expect.stringContaining('omit cwd'),
    });
    expect(await executeThreadCreate(fixture.tool, { from_subagent: 'child-1', persona: 'xiao-you' })).toMatchObject({
      isError: true, output: expect.stringContaining('cannot be combined with persona'),
    });
    expect(fixture.promoteAgent).not.toHaveBeenCalled();
    const unavailable = createThreadFixture({ promoteAvailable: false });
    await expect(executeThreadCreate(unavailable.tool, { from_subagent: 'child-1' })).rejects.toThrow('unavailable on this host');
  });

  it('accepts only supported ThreadCreate inputs and rejects invalid runtime controls', () => {
    const { tool } = createThreadFixture();
    expect(ThreadCreateToolInputSchema.safeParse({}).success).toBe(true);
    expect(ThreadCreateToolInputSchema.safeParse({ title: '', cwd: '/example' }).success).toBe(false);
    expect(ThreadCreateToolInputSchema.safeParse({ prompt: '', agent_config: {} }).success).toBe(false);
    expect(ThreadCreateToolInputSchema.safeParse({
      profile: 'agent', persona: 'xiao-you', model_alias: 'configured-alias', effort: 'high',
      permission_mode: 'review', plan_mode: true, prompt: 'Start',
    }).success).toBe(true);
    expect(ThreadCreateToolInputSchema.safeParse({ model_alias: '   ' }).success).toBe(false);
    expect(ThreadCreateToolInputSchema.safeParse({ from_subagent: '   ' }).success).toBe(false);
    expect(ThreadCreateToolInputSchema.safeParse({ effort: '   ' }).success).toBe(false);
    expect(ThreadCreateToolInputSchema.safeParse({ permission_mode: 'unsafe' }).success).toBe(false);
    expect(ThreadCreateToolInputSchema.safeParse({ plan_mode: 'true' }).success).toBe(false);
    expect(ThreadCreateToolInputSchema.safeParse({ unsupported: true }).success).toBe(false);
    expect(Object.keys(tool.parameters['properties'] as Record<string, unknown>)).toEqual([
      'title', 'cwd', 'from_subagent', 'profile', 'persona', 'model_alias', 'effort', 'permission_mode', 'plan_mode', 'prompt', 'notify_on_terminal',
      'bridge_id', 'connection_id', 'workspace_id', 'idempotency_key',
    ]);
    expect(tool.description).toContain('only when the user explicitly asks');
    expect(tool.description).toContain('the new thread is user-owned, does not report its work back');
  });

  it('allows cross-space permission_mode yolo only when both caller and bridge ceiling permit yolo', async () => {
    const allowed = createThreadFixture({ callerMode: 'yolo', bridgeCeiling: 'yolo' });
    const allowedResult = await executeThreadCreate(allowed.tool, {
      connection_id: 'conn-trusted',
      permission_mode: 'yolo',
      prompt: 'Run build',
      notify_on_terminal: true,
    });
    expect(allowed.createThread).toHaveBeenCalledWith(expect.objectContaining({
      connectionId: 'conn-trusted',
      permissionMode: 'yolo',
      prompt: 'Run build',
      notifyOnTerminal: true,
    }));
    expect(JSON.parse(allowedResult.output as string)).toMatchObject({
      id: 'remote-session',
      prompt_started: true,
      notify_on_terminal: true,
    });

    const omittedTrusted = createThreadFixture({ callerMode: 'yolo', bridgeCeiling: 'yolo' });
    await executeThreadCreate(omittedTrusted.tool, {
      connection_id: 'conn-trusted',
      prompt: 'Use remote default_permission_mode',
    });
    expect(omittedTrusted.createThread).toHaveBeenCalledWith(expect.objectContaining({
      connectionId: 'conn-trusted',
      permissionMode: undefined,
      prompt: 'Use remote default_permission_mode',
    }));

    const restrictedBridge = createThreadFixture({ callerMode: 'yolo', bridgeCeiling: 'auto' });
    expect(await executeThreadCreate(restrictedBridge.tool, {
      connection_id: 'conn-restricted',
      permission_mode: 'yolo',
      prompt: 'Run build',
    })).toMatchObject({
      isError: true,
      output: expect.stringContaining('exceeds the cross-space auto ceiling'),
    });
    expect(restrictedBridge.createThread).not.toHaveBeenCalled();

    const restrictedCaller = createThreadFixture({ callerMode: 'auto', bridgeCeiling: 'yolo' });
    expect(await executeThreadCreate(restrictedCaller.tool, {
      connection_id: 'conn-trusted',
      permission_mode: 'yolo',
      prompt: 'Run build',
    })).toMatchObject({
      isError: true,
      output: expect.stringContaining('exceeds the caller\'s effective auto mode'),
    });
    expect(restrictedCaller.createThread).not.toHaveBeenCalled();
  });

  it('validates notify_on_terminal on ThreadCreate and ThreadSend schemas and execution', async () => {
    const fixture = createThreadFixture({ callerMode: 'yolo' });
    expect(await executeThreadCreate(fixture.tool, {
      title: 'No prompt',
      notify_on_terminal: true,
    })).toMatchObject({
      isError: true,
      output: expect.stringContaining('notify_on_terminal requires prompt'),
    });

    const localResult = await executeThreadCreate(fixture.tool, {
      title: 'With prompt',
      prompt: 'Finish this task',
      notify_on_terminal: true,
    });
    expect(fixture.waitThreads).toHaveBeenCalledWith(expect.objectContaining({ timeoutMs: 0 }));
    expect(fixture.watchTerminal).toHaveBeenCalledWith(expect.objectContaining({
      cursor: 'cursor-baseline',
      target: expect.objectContaining({ sessionId: 'session-new' }),
    }));
    expect(JSON.parse(localResult.output as string)).toMatchObject({ notify_on_terminal: true });

    expect(SendMessageToThreadToolInputSchema.safeParse({
      thread: { host_id: 'h', workspace_id: 'w', session_id: 's' },
      content: 'ping',
      notify_on_terminal: true,
    }).success).toBe(true);
    expect(SendMessageToThreadToolInputSchema.safeParse({
      room: 'room-a',
      content: 'ping',
      notify_on_terminal: true,
    }).success).toBe(false);
  });

  it('propagates binding validation errors from session creation without starting a prompt', async () => {
    const { tool, create, prompt } = createThreadFixture();
    create.mockRejectedValueOnce(new Error('Unknown model alias: unavailable'));
    await expect(executeThreadCreate(tool, { model_alias: 'unavailable', prompt: 'Start' }))
      .rejects.toThrow('Unknown model alias');
    create.mockRejectedValueOnce(new Error('Unsupported thinking effort: extreme'));
    await expect(executeThreadCreate(tool, { effort: 'extreme', prompt: 'Start' }))
      .rejects.toThrow('Unsupported thinking effort');
    expect(prompt.enqueue).not.toHaveBeenCalled();
  });

  it('removes an empty session if an initial runtime control fails', async () => {
    const { tool, plan, remove, prompt } = createThreadFixture();
    plan.enter.mockRejectedValueOnce(new Error('plan unavailable'));
    await expect(executeThreadCreate(tool, { plan_mode: true, prompt: 'Start' }))
      .rejects.toThrow('plan unavailable');
    expect(remove).toHaveBeenCalledExactlyOnceWith('session-new');
    expect(prompt.enqueue).not.toHaveBeenCalled();
  });
});

const disposables = new DisposableStore();
afterEach(() => disposables.clear());

function createThreadFixture(options: {
  launched?: Promise<{ id: number }>;
  planActive?: boolean;
  custom?: Record<string, unknown>;
  callerMode?: PermissionMode;
  callerAgentId?: string;
  boundProfile?: string;
  sourceAgents?: Record<string, AgentMeta>;
  promoteAvailable?: boolean;
  bridgeCeiling?: PermissionMode;
  ensureSessionGroup?: NonNullable<ISessionManager['ensureSessionGroup']>;
} = {}) {
  const ix = disposables.add(new TestInstantiationService());
  let profileName = options.boundProfile;
  let title: string | undefined;
  let custom = options.custom ?? {};
  const calls: string[] = [];
  const metadata = {
    setTitle: vi.fn(async (value: string) => { title = value; }),
    read: vi.fn(async () => ({ title, custom })),
    update: vi.fn(async (patch: { custom?: Record<string, unknown> }) => {
      if (patch.custom !== undefined) custom = patch.custom;
    }),
  };
  const prompt = {
    enqueue: vi.fn(async (_input: Parameters<IAgentPromptService['enqueue']>[0]) => {
      calls.push('prompt');
      return {
        launched: options.launched ?? Promise.resolve({ id: 1 }),
        completion: Promise.resolve({ state: 'completed' }),
      };
    }),
  };
  const plan = {
    status: vi.fn(async () => options.planActive ? { id: 'plan', content: '', path: '' } : null),
    enter: vi.fn(async () => { calls.push('plan'); }),
    exit: vi.fn(),
  };
  const targetPermission = { setModeCeiling: vi.fn() };
  const lifecycle = {
    create: vi.fn<IAgentLifecycleService['create']>(async (input) => {
      profileName ??= input?.binding?.profile;
      return agent;
    }),
    broadcastPermissionMode: vi.fn(() => { calls.push('permission'); }),
  };
  const agent = {
    id: 'main',
    accessor: {
      get(id: unknown) {
        if (id === IAgentPromptService) return prompt;
        if (id === IAgentLifecycleService) return lifecycle;
        if (id === IAgentPlanService) return plan;
        if (id === IAgentPermissionModeService) return targetPermission;
        if (id === IAgentProfileService) return { data: () => ({ profileName }) };
        throw new Error(`Unexpected agent service: ${String(id)}`);
      },
    },
  } as unknown as IAgentScopeHandle;
  const catalog = {
    ready: Promise.resolve(),
    getDefault: () => ({ name: 'agent', main: true }),
    get: (name: string) => ({
      agent: { name: 'agent', main: true },
      'main-alt': { name: 'main-alt', main: true },
      worker: { name: 'worker', main: false },
    })[name as 'agent' | 'main-alt' | 'worker'],
  };
  const target = (cwd: string) => ({
    id: 'session-new',
    kind: 'session' as const,
    dispose() {},
    accessor: {
      get(id: unknown) {
        if (id === ISessionMetadata) return metadata as never;
        if (id === ISessionContext) return { cwd } as never;
        if (id === ISessionAgentProfileCatalog) return catalog as never;
        if (id === IAgentLifecycleService) return lifecycle as never;
        throw new Error(`Unexpected service: ${String(id)}`);
      },
    },
  } as ISessionScopeHandle);
  const create = vi.fn<ISessionManager['create']>(async (input) => {
    if (input.mainAgentBinding !== undefined) {
      await lifecycle.create({ agentId: 'main', binding: input.mainAgentBinding });
    }
    return target(input.workDir);
  });
  const promoteAgent = vi.fn<NonNullable<ISessionManager['promoteAgent']>>(async (input) => {
    profileName ??= input.profile ?? 'agent';
    return target('/repo/feature');
  });
  const remove = vi.fn<ISessionManager['delete']>(async () => {});
  ix.stub(ISessionManager, {
    create,
    delete: remove,
    promoteAgent: options.promoteAvailable === false ? undefined : promoteAgent,
    ensureSessionGroup: options.ensureSessionGroup,
  });
  const createThread = vi.fn<IThreadCommunicationService['createThread']>(async (input) => ({
    ref: { hostId: 'remote', workspaceId: 'remote-workspace', sessionId: 'remote-session', bridgeId: input.bridgeId, connectionId: 'remote-connection' },
    title: 'Start', profile: 'agent', promptStarted: true,
  }));
  const waitThreads = vi.fn<IThreadCommunicationService['waitThreads']>(async (input) => ({
    timedOut: false,
    threads: input.threads.map((item) => ({ thread: item.thread, cursor: 'cursor-baseline', activities: [] })),
  }));
  const watchTerminal = vi.fn<NonNullable<IThreadCommunicationService['watchTerminal']>>(async () => {});
  const resolveBridgePermissionCeiling = vi.fn<NonNullable<IThreadCommunicationService['resolveBridgePermissionCeiling']>>(
    () => options.bridgeCeiling,
  );
  const isWorkspaceEnabled = vi.fn<IThreadCommunicationService['isWorkspaceEnabled']>(async () => true);
  ix.stub(IThreadCommunicationService, {
    hostId: 'local-host',
    isWorkspaceEnabled,
    createThread,
    waitThreads,
    watchTerminal,
    resolveBridgePermissionCeiling,
  });
  ix.stub(ISessionContext, { cwd: '/ambient/workspace', sessionId: 'ambient-a', workspaceId: 'ambient-workspace' });
  ix.stub(IAgentScopeContext, { agentId: options.callerAgentId ?? 'main' });
  ix.stub(IAgentPermissionModeService, { mode: options.callerMode ?? 'review' });
  ix.stub(ISessionMetadata, { read: async () => ({
    id: 'ambient-a', createdAt: 1, updatedAt: 1, archived: false,
    agents: options.sourceAgents ?? {
      'child-1': { type: 'sub', parentAgentId: options.callerAgentId ?? 'main' },
    },
  }) });
  ix.set(IThreadCreateTool, new SyncDescriptor(ThreadCreateTool));
  return {
    tool: ix.get(IThreadCreateTool),
    create,
    createThread,
    waitThreads,
    watchTerminal,
    promoteAgent,
    remove,
    metadata,
    lifecycle,
    targetPermission,
    plan,
    prompt,
    calls,
  };
}

async function executeThreadCreate(tool: IThreadCreateTool, input: Parameters<IThreadCreateTool['resolveExecution']>[0]) {
  const execution = await tool.resolveExecution(input);
  return 'execute' in execution ? execution.execute({ toolCallId: 'fixture-tool-call', signal: new AbortController().signal } as never) : execution;
}

function accessorFor(agentId: string): ServicesAccessor {
  return {
    get(id) {
      if (id === IAgentScopeContext) {
        return { _serviceBrand: undefined, agentId, scope: () => '' } as never;
      }
      throw new Error(`Unexpected service: ${String(id)}`);
    },
  };
}
