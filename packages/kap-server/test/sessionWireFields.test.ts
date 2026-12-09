import { describe, expect, it, vi } from 'vitest';

import {
  IAgentActivityView,
  IAgentLifecycleService,
  IAgentProfileService,
  IAgentTokenCountingService,
  IAgentUsageService,
  IBootstrapService,
  IFileSystemStorageService,
  ISessionContext,
  ILogService,
  ISessionActivityView,
  ISessionDeliveryService,
  ISessionManager,
  ISessionMetadata,
  InMemoryStorageService,
  summarizeUsageFacts,
  type SessionUsageSummary,
  type Scope,
} from '@kiki/agent-core-v2';
import {
  COLD_CHECKPOINT_ARCHIVE_GZ_KEY,
  COLD_CHECKPOINT_ARCHIVE_ZST_KEY,
  COLD_CHECKPOINT_PROJECTION_KEY,
  REPLAY_CHECKPOINT_PRIMARY_KEY,
  REPLAY_CHECKPOINT_SUBSCOPE,
} from '@kiki/agent-core-v2/session/replayCheckpointArchive';

import { IModelPricingService } from '../src/pricing/modelPricingService';
import { updateSessionProfile } from '../src/routes/sessionProfile';
import { PROMOTED_FROM_KEY } from '@kiki/agent-core-v2/session/sessionMetadata/sessionMetadata';
import {
  coldSessionArtifactStats,
  resolveSessionFacts,
  toWireSession,
  type SessionFacts,
  type SessionWireFields,
} from '../src/routes/sessions';

const fields: SessionWireFields = {
  id: 's1',
  workspaceId: 'w1',
  createdAt: 1,
  updatedAt: 2,
  archived: false,
};

const coldFacts: SessionFacts = {
  busy: false,
  mainTurnActive: false,
  pendingInteraction: 'none',
  live: false,
};

describe('session profile metadata projection', () => {
  it('preserves goal and promotion metadata while returning the full live session field set', async () => {
    const promotedFrom = { sessionId: 'source-session', agentId: 'source-agent', profile: 'explore', promotedAt: 4 };
    let current: Record<string, unknown> = {
      id: 's1', title: 'Session', lastPrompt: 'Prompt', createdAt: 1, updatedAt: 2, activityUpdatedAt: 3,
      archived: false, private: true, archivedAt: 5, executionPhase: 'paused',
      custom: { goal: 'Keep this goal', [PROMOTED_FROM_KEY]: promotedFrom, stale: 'drop' },
      worktree: { worktreeId: 'wt1', branch: 'branch', sourceRoot: '/source', baseRef: 'HEAD' },
      promotedFrom, delivery: 'message', agents: { main: { type: 'main' } }, lastTurnReason: 'failed',
    };
    const metadata = {
      setTitle: vi.fn(),
      update: vi.fn(async (patch: { readonly custom?: Record<string, unknown> }) => {
        current = { ...current, ...patch, updatedAt: 6 };
      }),
      read: vi.fn(async () => current),
    };
    const context = { workspaceId: 'w1', cwd: '/workspace' };
    const session = {
      accessor: {
        get: (service: unknown) => service === ISessionMetadata ? metadata : service === ISessionContext ? context : undefined,
      },
    };
    const result = await updateSessionProfile(session as never, { metadata: { label: 'after' } });
    expect(metadata.update).toHaveBeenCalledWith({ custom: {
      goal: 'Keep this goal', [PROMOTED_FROM_KEY]: promotedFrom, label: 'after',
    } });
    expect(result).toMatchObject({
      id: 's1', workspaceId: 'w1', root: '/workspace', ownUpdatedAt: 6, activityUpdatedAt: 3,
      worktree: current['worktree'], promotedFrom, delivery: 'message', agents: current['agents'], lastTurnReason: 'failed',
    });
  });
});

describe('toWireSession privacy', () => {
  it('projects privacy and replaces measured or failed usage with the empty wire shape', () => {
    const wire = toWireSession({ ...fields, private: true }, '/example', {
      ...coldFacts,
      usage: {
        input_tokens: 12,
        output_tokens: 34,
        cache_read_tokens: 5,
        cache_creation_tokens: 6,
        total_cost_usd: 0.42,
        context_tokens: 70,
        context_limit: 100,
        turn_count: 2,
      },
      usageError: 'read-failed',
    });
    expect(wire.private).toBe(true);
    expect(wire.usage).toEqual({
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
      total_cost_usd: 0,
      context_tokens: 0,
      context_limit: 0,
      turn_count: 0,
    });
    expect(wire.usage_error).toBeUndefined();
  });
});

describe('toWireSession execution activity', () => {
  it.each([true, false, undefined])('preserves executing=%s separately from unfinished work', (executing) => {
    const wire = toWireSession(fields, '/example', { ...coldFacts, busy: true, executing });
    expect(wire.busy).toBe(true);
    expect(wire.executing).toBe(executing);
  });

  it('preserves structured cleanup while the session remains busy and stops counting execution', () => {
    const facts = { ...coldFacts, live: true, busy: true, executing: false, cleanupPending: true };
    expect(toWireSession(fields, '/example', facts)).toMatchObject({ busy: true, executing: false, cleanup_pending: true });
    expect(toWireSession(fields, '/example', { ...facts, busy: false, cleanupPending: undefined }).cleanup_pending).toBeUndefined();
  });

  it('projects the persisted execution phase for cold sessions', () => {
    expect(toWireSession({ ...fields, executionPhase: 'paused' }, '/example', coldFacts).execution_phase).toBe('paused');
    expect(toWireSession(fields, '/example', coldFacts).execution_phase).toBeUndefined();
  });
});

describe('toWireSession independent recency', () => {
  it('retains aggregate recency but projects the original metadata time for live and cold sessions', () => {
    const live = toWireSession({ ...fields, updatedAt: 10, activityUpdatedAt: 100 }, '/example', coldFacts);
    const cold = toWireSession({ ...fields, updatedAt: 100, ownUpdatedAt: 10 }, '/example', coldFacts);
    for (const wire of [live, cold]) {
      expect(wire.updated_at).toBe(new Date(100).toISOString());
      expect(wire.own_updated_at).toBe(new Date(10).toISOString());
    }
    const fresh = toWireSession({ ...fields, updatedAt: 200, activityUpdatedAt: 100 }, '/example', coldFacts);
    expect(fresh.updated_at).toBe(new Date(200).toISOString());
    expect(fresh.own_updated_at).toBe(fresh.updated_at);
  });
});

describe('toWireSession creator metadata', () => {
  it('projects persisted creator IDs into session.metadata for session lists', () => {
    const wire = toWireSession({
      ...fields,
      custom: { created_by_session_id: 'source-session', created_by_agent_id: 'main' },
    }, '/tmp/ws', coldFacts);
    expect(wire.metadata).toEqual({
      cwd: '/tmp/ws', created_by_session_id: 'source-session', created_by_agent_id: 'main',
    });
  });

  it('does not invent creator or fork ancestry for ordinary sessions', () => {
    expect(toWireSession(fields, '/tmp/ws', coldFacts).metadata).toEqual({ cwd: '/tmp/ws' });
  });
});

describe('toWireSession last_turn_reason', () => {
  it('falls back to the persisted outcome for a cold session', () => {
    const wire = toWireSession({ ...fields, lastTurnReason: 'failed' }, '/tmp/ws', coldFacts);
    expect(wire.last_turn_reason).toBe('failed');
  });

  it('prefers the live fact for a warm session', () => {
    const wire = toWireSession({ ...fields, lastTurnReason: 'failed' }, '/tmp/ws', {
      ...coldFacts,
      lastTurnReason: 'completed',
    });
    expect(wire.last_turn_reason).toBe('completed');
  });

  it('omits the outcome when neither side has one', () => {
    expect(toWireSession(fields, '/tmp/ws', coldFacts).last_turn_reason).toBeUndefined();
  });

  it('never falls back for a live session mid-turn (no stale outcome)', () => {
    const busyFacts: SessionFacts = { busy: true, mainTurnActive: true, pendingInteraction: 'none', live: true };
    const wire = toWireSession({ ...fields, lastTurnReason: 'failed' }, '/tmp/ws', busyFacts);
    expect(wire.last_turn_reason).toBeUndefined();
  });

  it('a warm session without a live outcome does not read the persisted one', () => {
    const wire = toWireSession(
      { ...fields, lastTurnReason: 'failed' },
      '/tmp/ws',
      { ...coldFacts, live: true },
    );
    expect(wire.last_turn_reason).toBeUndefined();
  });
});

interface FakeAgent {
  readonly id: string;
  readonly accessor: { get(id: unknown): unknown };
  readonly services: Map<unknown, unknown>;
  readonly unreadable?: boolean;
}

function agentOf(id: string, services: Map<unknown, unknown>): FakeAgent {
  const agent: FakeAgent = {
    id,
    services,
    accessor: {
      get: (service) => {
        if (!services.has(service)) throw new Error(`unexpected service in agent ${id}`);
        return services.get(service);
      },
    },
  };
  return agent;
}

function unreadableAgent(id: string): FakeAgent {
  return { id, services: new Map(), accessor: { get: () => { throw new Error('usage store offline'); } }, unreadable: true };
}

const USAGE_STATUS = {
  total: { inputOther: 5, output: 6, inputCacheRead: 7, inputCacheCreation: 8 },
  byModel: {},
};

function liveSession(agents: readonly FakeAgent[], summary?: SessionUsageSummary) {
  const warns: { readonly message: string; readonly payload: unknown }[] = [];
  let usageThrows = false;
  const main = agentOf('main', new Map<unknown, unknown>([
    [IAgentProfileService, {
      data: () => undefined,
      getModel: () => 'example-model',
      getModelCapabilities: () => ({ max_context_tokens: 200_000 }),
    }],
    [IAgentUsageService, { status: () => {
      if (usageThrows) throw new Error('usage store offline');
      return USAGE_STATUS;
    } }],
    [IAgentTokenCountingService, { statusSize: () => 42 }],
    [IAgentActivityView, { state: () => ({}) }],
  ]));
  const listed = [main, ...agents];
  const sessionAccessor = new Map<unknown, unknown>([
    [IAgentLifecycleService, { list: () => listed }],
    [ISessionMetadata, { usage: () => summary }],
    [ISessionActivityView, { state: () => ({ busy: false, mainTurnActive: false, pendingInteraction: 'none' }) }],
    [ISessionDeliveryService, { mode: () => 'reply' }],
  ]);
  const handle = { id: 's1', accessor: { get: (service: unknown) => sessionAccessor.get(service) } };
  const core = {
    accessor: {
      get: (service: unknown) => {
        if (service === ISessionManager) return { get: () => handle };
        if (service === IModelPricingService) return { calculate: () => undefined };
        if (service === ILogService) {
          return { warn: (message: string, payload: unknown) => { warns.push({ message, payload }); } };
        }
        throw new Error('unexpected core service');
      },
    },
  } as unknown as Scope;
  return { core, warns, failUsageRead: () => { usageThrows = true; } };
}

describe('resolveSessionFacts usage failures', () => {
  it.each([true, false])('preserves known subtotal and session subject for live=%s without changing legacy usage', (live) => {
    const known = { inputOther: 10, output: 0, inputCacheRead: 0, inputCacheCreation: 0 };
    const missing = { ...known, inputOther: 7 };
    const summary: SessionUsageSummary = { total: { ...known, inputOther: 17 }, byModel: { model: { ...known, inputOther: 17 } }, wireComplete: true, accounting: summarizeUsageFacts([{ time: 1, model: 'model', usage: known, usageKnown: true }, { time: 2, model: 'model', usage: missing, usageKnown: false }]) };
    const { core } = liveSession([], summary);
    const selected = live ? core : { accessor: { get: (id: unknown) => id === ISessionManager ? { get: () => undefined } : core.accessor.get(id as typeof IModelPricingService) } } as unknown as Scope;
    const wire = toWireSession(fields, '/example', resolveSessionFacts(selected, 's1', summary));
    expect(wire.usage.input_tokens).toBe(17);
    expect(wire.usage.accounting).toMatchObject({ version: 2, subject: { session_id: 's1', scope: 'session' }, complete: true, tokens: { input_other: 10 }, tokens_unknown: true, cost_unknown: true });
    expect(wire.usage.context_tokens).toBe(live ? 42 : 0);
  });

  it('projects live usage with no error marker when every read succeeds', () => {
    const { core, warns } = liveSession([]);
    const facts = resolveSessionFacts(core, 's1');
    expect(facts.live).toBe(true);
    expect(facts.usageError).toBeUndefined();
    expect(facts.usage).toMatchObject({
      input_tokens: 5,
      output_tokens: 6,
      cache_read_tokens: 7,
      cache_creation_tokens: 8,
      context_tokens: 42,
      context_limit: 200_000,
    });
    expect(warns).toEqual([]);
  });

  it('reads every live agent when the session has no aggregated summary yet', () => {
    const child = agentOf('worker-1', new Map<unknown, unknown>([
      [IAgentUsageService, {
        status: () => ({ total: { inputOther: 1, output: 2, inputCacheRead: 3, inputCacheCreation: 4 }, byModel: {} }),
      }],
    ]));
    const { core, warns } = liveSession([child]);
    const facts = resolveSessionFacts(core, 's1');
    expect(facts.usageError).toBeUndefined();
    expect(facts.usage).toMatchObject({ input_tokens: 6, output_tokens: 8, cache_read_tokens: 10, cache_creation_tokens: 12 });
    expect(warns).toEqual([]);
  });

  it('keeps the totals it read and reports a skipped agent instead of dropping the failure', () => {
    const { core, warns } = liveSession([unreadableAgent('partial-worker')]);
    const facts = resolveSessionFacts(core, 's1');
    expect(facts.usage).toMatchObject({ input_tokens: 5, output_tokens: 6 });
    expect(facts.usageError).toBe('agent-read-failed');
    expect(toWireSession(fields, '/tmp/ws', facts).usage_error).toBe('agent-read-failed');
    expect(warns).toEqual([
      { message: 'session usage: agent usage unavailable', payload: { agent_id: 'partial-worker', error: 'usage store offline' } },
    ]);
  });

  it('reports a failed read with no usage and logs why, instead of an empty usage', () => {
    const { core, warns, failUsageRead } = liveSession([]);
    failUsageRead();
    const facts = resolveSessionFacts(core, 's1');
    expect(facts.usage).toBeUndefined();
    expect(facts.usageError).toBe('read-failed');
    const wire = toWireSession(fields, '/tmp/ws', facts);
    expect(wire.usage_error).toBe('read-failed');
    expect(wire.usage).toMatchObject({ input_tokens: 0, output_tokens: 0, turn_count: 0 });
    expect(warns).toEqual([
      { message: 'session usage: read failed', payload: { error: 'usage store offline' } },
    ]);
  });
});

describe('toWireSession harness snapshot', () => {
  const negotiated = { agentVersion: '1.2.3', image: false, audio: true, fork: false,
    nativeSteering: true, questionForm: false, planApproval: true };
  const expected = { agent_version: '1.2.3', image: false, audio: true, fork: false,
    native_steering: true, question_form: false, plan_approval: true };

  it('projects the same persisted snapshot from metadata and cold list summaries', () => {
    for (const data of [{ agents: { main: { executor: 'example-acp', negotiated } } },
      { executorId: 'example-acp', negotiated }]) {
      expect(toWireSession({ ...fields, ...data }, '/tmp/ws', coldFacts)).toMatchObject({ executor_id: 'example-acp', negotiated: expected });
    }
  });

  it('clears obsolete capabilities when a live binding switches executors', () => {
    const wire = toWireSession({ ...fields, executorId: 'example-acp', negotiated }, '/tmp/ws', { ...coldFacts, executorId: 'native' });
    expect(wire.executor_id).toBe('native');
    expect(wire.negotiated).toBeUndefined();
  });

  it('keeps old sessions without a handshake compatible', () => {
    expect(toWireSession(fields, '/tmp/ws', coldFacts).negotiated).toBeUndefined();
  });
});

describe('coldSessionArtifactStats archive-aware checkpoint recognition', () => {
  it('recognizes primary, slimmed cold-projection, and compressed archive checkpoints and invalidates revisions on change', async () => {
    const storage = new InMemoryStorageService();
    const bootstrap = { scope: (domain: string) => domain };
    const services = new Map<unknown, unknown>([
      [IFileSystemStorageService, storage],
      [IBootstrapService, bootstrap],
    ]);
    const core = {
      accessor: {
        get: (id: unknown) => {
          if (!services.has(id)) throw new Error('missing service');
          return services.get(id);
        },
      },
    } as unknown as Scope;

    const sessionScope = 'sessions/w1/s1';
    const mainScope = `${sessionScope}/agents/main`;
    const ckptScope = `${mainScope}/${REPLAY_CHECKPOINT_SUBSCOPE}`;
    await storage.write(sessionScope, 'state.json', Buffer.from('{"id":"s1"}'));
    await storage.write(mainScope, 'wire.jsonl', Buffer.from('{"type":"metadata"}\n'));

    const absent = await coldSessionArtifactStats(core, 'w1', 's1');
    expect(absent).toBeDefined();
    expect(absent!.wireRevision.endsWith('#-')).toBe(true);

    await storage.write(ckptScope, REPLAY_CHECKPOINT_PRIMARY_KEY, Buffer.from('{"format":1,"wire":{"size":20}}'));
    const primary = await coldSessionArtifactStats(core, 'w1', 's1');
    expect(primary!.wireRevision).toContain(`#${REPLAY_CHECKPOINT_PRIMARY_KEY}:`);
    expect(primary!.wireRevision).not.toBe(absent!.wireRevision);

    await storage.delete(ckptScope, REPLAY_CHECKPOINT_PRIMARY_KEY);
    await storage.write(ckptScope, COLD_CHECKPOINT_PROJECTION_KEY, Buffer.from('{"format":1,"kind":"cold-projection"}'));
    const projected = await coldSessionArtifactStats(core, 'w1', 's1');
    expect(projected!.wireRevision).toContain(`#${COLD_CHECKPOINT_PROJECTION_KEY}:`);
    expect(projected!.wireRevision).not.toBe(absent!.wireRevision);
    expect(projected!.wireRevision).not.toBe(primary!.wireRevision);

    await storage.write(
      ckptScope,
      COLD_CHECKPOINT_PROJECTION_KEY,
      Buffer.from('{"format":1,"kind":"cold-projection","updated":true}'),
    );
    const projectedUpdated = await coldSessionArtifactStats(core, 'w1', 's1');
    expect(projectedUpdated!.wireRevision).not.toBe(projected!.wireRevision);

    await storage.delete(ckptScope, COLD_CHECKPOINT_PROJECTION_KEY);
    await storage.write(ckptScope, COLD_CHECKPOINT_ARCHIVE_ZST_KEY, Buffer.from('zstd-archive-bytes'));
    const zstOnly = await coldSessionArtifactStats(core, 'w1', 's1');
    expect(zstOnly!.wireRevision).toContain(`#${COLD_CHECKPOINT_ARCHIVE_ZST_KEY}:`);
    expect(zstOnly!.wireRevision).not.toBe(absent!.wireRevision);

    await storage.delete(ckptScope, COLD_CHECKPOINT_ARCHIVE_ZST_KEY);
    await storage.write(ckptScope, COLD_CHECKPOINT_ARCHIVE_GZ_KEY, Buffer.from('gzip-archive-bytes'));
    const gzOnly = await coldSessionArtifactStats(core, 'w1', 's1');
    expect(gzOnly!.wireRevision).toContain(`#${COLD_CHECKPOINT_ARCHIVE_GZ_KEY}:`);
    expect(gzOnly!.wireRevision).not.toBe(absent!.wireRevision);
  });
});
