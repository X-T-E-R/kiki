import { describe, expect, it, vi } from 'vitest';
import type { Session } from '@kiki/protocol';

import { API_CODES, ApiError } from '../transport';
import {
  forkSession,
  hasGoalPausedDetail,
  promoteAgentToThread,
  sessionActionErrorKey,
  type SessionActionClient,
  type SessionActionContext,
} from './sessionActions';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function makeSession(id: string): Session {
  return {
    id,
    workspace_id: 'ws-1',
    title: id,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    busy: false,
    main_turn_active: false,
    pending_interaction: 'none',
    archived: false,
    metadata: { cwd: '/workspace' },
    agent_config: { model: 'fixture' },
    usage: {
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
      total_cost_usd: 0,
      context_tokens: 0,
      context_limit: 0,
      turn_count: 0,
    },
    permission_rules: [],
    message_count: 0,
    last_seq: 0,
  };
}

function makeContext(overrides?: Partial<SessionActionClient>): {
  readonly ctx: SessionActionContext;
  readonly client: SessionActionClient;
  readonly refreshSessions: ReturnType<typeof vi.fn>;
  readonly navigate: ReturnType<typeof vi.fn>;
} {
  const client: SessionActionClient = {
    forkSession: vi.fn(async () => makeSession('forked-1')),
    promoteAgent: vi.fn(async () => makeSession('promoted-1')),
    undoSession: vi.fn(async () => ({})),
    compactSession: vi.fn(async () => ({ accepted: true })),
    exportSession: vi.fn(async () => ({ blob: new Blob(), filename: 'export.zip' })),
    ...overrides,
  };
  const refreshSessions = vi.fn();
  const navigate = vi.fn();
  return {
    ctx: { client, host: {}, refreshSessions, navigate },
    client,
    refreshSessions,
    navigate,
  };
}

describe('sessionActions retry-idempotent creation_id', () => {
  it('reuses creation_id across uncertain timeout errors on promoteAgentToThread and rotates after success or 4xx error', async () => {
    const promoteAgent = vi.fn()
      .mockRejectedValueOnce(new ApiError({ code: 50001, msg: 'call timed out after 30000ms', data: null, source: 'transport' }))
      .mockResolvedValueOnce(makeSession('promoted-1'))
      .mockRejectedValueOnce(new ApiError({ code: API_CODES.REQUEST_INVALID, msg: 'bad profile', data: null }))
      .mockResolvedValueOnce(makeSession('promoted-2'));
    const { ctx, navigate, refreshSessions } = makeContext({ promoteAgent });

    await expect(promoteAgentToThread(ctx, 'sess-1', 'agent-1')).rejects.toThrow('call timed out');
    const firstId = (promoteAgent.mock.calls[0]![2] as { creation_id: string }).creation_id;
    expect(firstId).toMatch(UUID_RE);

    await promoteAgentToThread(ctx, 'sess-1', 'agent-1');
    const retryId = (promoteAgent.mock.calls[1]![2] as { creation_id: string }).creation_id;
    expect(retryId).toBe(firstId);
    expect(refreshSessions).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledWith('/s/promoted-1');

    await expect(promoteAgentToThread(ctx, 'sess-1', 'agent-1')).rejects.toThrow('bad profile');
    const thirdId = (promoteAgent.mock.calls[2]![2] as { creation_id: string }).creation_id;
    expect(thirdId).toMatch(UUID_RE);
    expect(thirdId).not.toBe(firstId);

    await promoteAgentToThread(ctx, 'sess-1', 'agent-1');
    const fourthId = (promoteAgent.mock.calls[3]![2] as { creation_id: string }).creation_id;
    expect(fourthId).toMatch(UUID_RE);
    expect(fourthId).not.toBe(thirdId);
  });

  it('reuses creation_id across uncertain timeout errors on forkSession and rotates after success', async () => {
    const forkMock = vi.fn()
      .mockRejectedValueOnce(new ApiError({ code: API_CODES.TIMEOUT, msg: 'timed out', data: null, source: 'transport' }))
      .mockResolvedValueOnce(makeSession('fork-1'))
      .mockResolvedValueOnce(makeSession('fork-2'));
    const { ctx } = makeContext({ forkSession: forkMock });
    const source = makeSession('sess-1');

    await expect(forkSession(ctx, source, { seed: 'compact' })).rejects.toThrow('timed out');
    const firstId = (forkMock.mock.calls[0]![1] as { creation_id: string }).creation_id;
    expect(firstId).toMatch(UUID_RE);

    await forkSession(ctx, source, { seed: 'compact' });
    const retryId = (forkMock.mock.calls[1]![1] as { creation_id: string }).creation_id;
    expect(retryId).toBe(firstId);

    await forkSession(ctx, source, { seed: 'compact' });
    const freshId = (forkMock.mock.calls[2]![1] as { creation_id: string }).creation_id;
    expect(freshId).toMatch(UUID_RE);
    expect(freshId).not.toBe(firstId);
  });

  it('rotates creation_id on server-returned 50001 and prevents late completion from clearing a newer creation_id', async () => {
    const firstDeferred = Promise.withResolvers<Session>();
    let call = 0;
    const promoteAgent = vi.fn(async (_sessionId: string, _agentId: string, _options?: { readonly creation_id?: string }) => {
      call += 1;
      if (call === 1) return firstDeferred.promise;
      if (call === 2) throw new ApiError({ code: 50001, msg: 'disk full', data: null, source: 'server' });
      if (call === 3) throw new ApiError({ code: 50001, msg: 'timeout', data: null, source: 'transport' });
      return makeSession('promoted-final');
    });
    const { ctx } = makeContext({ promoteAgent });

    const slowFirst = promoteAgentToThread(ctx, 'sess-1', 'agent-1');
    const firstId = promoteAgent.mock.calls[0]![2]?.creation_id;
    expect(firstId).toBeTruthy();

    await expect(promoteAgentToThread(ctx, 'sess-1', 'agent-1')).rejects.toThrow('disk full');
    expect(promoteAgent.mock.calls[1]![2]?.creation_id).toBe(firstId);

    await expect(promoteAgentToThread(ctx, 'sess-1', 'agent-1')).rejects.toThrow('timeout');
    const secondId = promoteAgent.mock.calls[2]![2]?.creation_id;
    expect(secondId).toBeTruthy();
    expect(secondId).not.toBe(firstId);

    firstDeferred.resolve(makeSession('promoted-late'));
    await slowFirst;

    await promoteAgentToThread(ctx, 'sess-1', 'agent-1');
    expect(promoteAgent.mock.calls[3]![2]?.creation_id).toBe(secondId);
  });

  it('maps 40901 cleanup timeout errors to error.sessionBusyCleanup', () => {
    const cleanupErr = new ApiError({
      code: API_CODES.SESSION_BUSY,
      msg: 'cleanup timed out',
      data: null,
      details: {
        reason: 'active_turn',
        cleanup: true,
      },
    });
    expect(sessionActionErrorKey(cleanupErr)).toBe('error.sessionBusyCleanup');

    const regularBusy = new ApiError({
      code: API_CODES.SESSION_BUSY,
      msg: 'busy',
      data: null,
      details: {
        reason: 'active_turn',
      },
    });
    expect(sessionActionErrorKey(regularBusy)).toBe('error.sessionBusy');
    expect(hasGoalPausedDetail(cleanupErr)).toBe(false);

    const cleanupGoalPaused = new ApiError({
      code: API_CODES.SESSION_BUSY,
      msg: 'cleanup timed out',
      data: null,
      details: {
        reason: 'active_turn',
        cleanup: true,
        goal_paused: true,
      },
    });
    expect(sessionActionErrorKey(cleanupGoalPaused)).toBe('error.sessionBusyCleanup');
    expect(hasGoalPausedDetail(cleanupGoalPaused)).toBe(true);
  });
});
