import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SyncDescriptor } from '#/_base/di/descriptors';
import { TestInstantiationService } from '#/_base/di/test';
import { Emitter, Event } from '#/_base/event';
import { IAgentContextMemoryService } from '#/agent/contextMemory/contextMemory';
import type { ContextMessage } from '#/agent/contextMemory/types';
import { IAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import { IConfigService } from '#/app/config/config';
import { memoryAdviceKey, advisorStatus, type MemoryAdvice } from '#/app/memory/memoryAdvisorTypes';
import { memoryAuthorityUpdate } from '#/app/memory/memoryProjection';
import { AgentMemorySnapshot, IAgentMemorySnapshot } from '#/app/memory/memorySnapshot';
import { IMemoryStore, type MemoryStoreChange, type MemoryStoreSnapshot } from '#/app/memory/memoryStore';
import { IOptionalCapabilityPolicy } from '#/app/optionalCapability/policy';
import { ISessionContext } from '#/session/sessionContext/sessionContext';
import { ISessionTodoService } from '#/session/todo/sessionTodo';
import { NOTE_SECTIONS, type TodoNotes } from '#/session/todo/todoNotes';

const scope = { kind: 'workspace', workspaceId: 'wd_example_0123456789ab' } as const;
const unit = {
  id: 'm_example_state', type: 'reference', title: 'Artifact status',
  body: 'Artifacts a and b exist; publication of c failed. Check c before retrying; keep a and b.',
  revision: 'example-revision-1', status: 'active', pinned: false,
  created: '2026-10-01T00:00:00Z', updated: '2026-10-01T00:00:00Z',
  source: { writer: 'import' }, reason: 'Observed artifact state', scope,
} as const;
let ix: TestInstantiationService;
let notes: TodoNotes;
let view: MemoryStoreSnapshot;
let enabled: boolean;
let budget: number;
let requestedAgent: string | undefined;

beforeEach(() => {
  notes = {};
  view = { generation: '1', entries: [unit] };
  enabled = true;
  budget = 2_000;
  requestedAgent = undefined;
  ix = new TestInstantiationService();
  ix.stub(IConfigService, { get: <T>() => ({ enabled, approval: 'auto', budget, workspaces: {} }) as T });
  ix.stub(ISessionContext, { sessionId: 'example-session', workspaceId: scope.workspaceId });
  ix.stub(IAgentScopeContext, { agentId: 'example-child' });
  ix.stub(ISessionTodoService, { getNotes: (agentId) => { requestedAgent = agentId; return { notes }; } });
  ix.stub(IMemoryStore, {
    onDidChange: Event.None as Event<import('#/app/memory/memoryStore').MemoryStoreChange>,
    checkpoint: async () => view.generation,
    snapshot: async (scopes) => ({ ...view, entries: view.entries.filter((entry) => scopes.some((visible) => JSON.stringify(visible) === JSON.stringify(entry.scope))) }),
  });
  ix.set(IAgentMemorySnapshot, new SyncDescriptor(AgentMemorySnapshot));
});
afterEach(async () => { await ix.dispose(); });

describe('task-linked complete Memory worksets', () => {
  it.each(NOTE_SECTIONS)('recovers an explicit Memory reference retained in notes.%s', async (section) => {
    notes = { [section]: `Retained link [${unit.id}]` };
    const snapshot = ix.get(IAgentMemorySnapshot);
    const text = await snapshot.refreshIfDirty('Please resume that batch');
    expect(requestedAgent).toBe('example-child');
    expect(text).toContain(unit.body);
    expect(text!.length).toBeLessThanOrEqual(2_000);
    expect(text!.split(unit.body)).toHaveLength(2);
  });

  it('deduplicates note references before the 20-ID limit without searching evidence prose', async () => {
    notes = { decided: '[m_example_missing] '.repeat(25), evidence: `UNRELATED_EVIDENCE_TEXT [${unit.id}]` };
    const snapshot = ix.get(IAgentMemorySnapshot);
    expect(await snapshot.refreshIfDirty('Please resume that batch')).toContain(unit.body);
    expect(snapshot.advisorRequest).not.toContain('UNRELATED_EVIDENCE_TEXT');
    expect(snapshot.advisorRequest?.match(/\[m_example_missing\]/g)).toHaveLength(1);
    notes = { evidence: Array.from({ length: 20 }, (_, index) => `[m_example_${index}]`).join(' ') + ` [${unit.id}]` };
    expect(await snapshot.refreshIfDirty('Please resume that batch')).not.toContain(unit.body);
    expect(snapshot.advisorRequest?.match(/\[m_example_\d+\]/g)).toHaveLength(20);
  });

  it('adopts notes.next and a new generation without republishing equivalent complete units', async () => {
    const snapshot = ix.get(IAgentMemorySnapshot);
    notes = { next: `Review [${unit.id}]` };
    const initial = await snapshot.refreshIfDirty('Continue');
    expect(initial).toContain(unit.body);
    notes = { next: `Publish [${unit.id}]` };
    view = { generation: '2', entries: [unit] };
    expect(await snapshot.refreshIfDirty('Continue')).toBeUndefined();
    expect(snapshot.advisorRequest).toContain(notes.next);
    expect(snapshot.projectionView?.generation).toBe('2');
    expect(await snapshot.get()).toBe(initial);
  });

  it('refreshes linked bodies while preserving inactive, expiry, scope, removal and off boundaries', async () => {
    notes = { files: `[${unit.id}]` };
    const snapshot = ix.get(IAgentMemorySnapshot);
    expect(await snapshot.refreshIfDirty('Please resume that batch')).toContain(unit.body);
    const corrected = { ...unit, body: 'Publication of c succeeded; do not repeat the publication.', revision: 'example-revision-2' };
    view = { generation: '2', entries: [corrected] };
    const changed = await snapshot.refreshIfDirty('Please resume that batch');
    expect(changed).toContain(corrected.body);
    expect(changed).not.toContain(unit.body);
    for (const status of ['pending', 'archived', 'superseded'] as const) {
      view = { generation: status, entries: [{ ...corrected, status }] };
      await snapshot.refreshIfDirty('Please resume that batch');
      expect(await snapshot.get()).not.toContain(corrected.body);
    }
    view = { generation: 'expired', entries: [{ ...corrected, validity: { until: '2000-01-01T00:00:00Z', check: 'Check the current artifact state.' } }] };
    await snapshot.refreshIfDirty('Please resume that batch');
    expect(await snapshot.get()).not.toContain(corrected.body);
    view = { generation: '3', entries: [corrected] };
    snapshot.configurePersona({ id: 'example-persona', shared: [] });
    await snapshot.refreshIfDirty('Please resume that batch');
    expect(await snapshot.get()).not.toContain(corrected.body);
    snapshot.configurePersona();
    expect(await snapshot.refreshIfDirty('Please resume that batch')).toContain(corrected.body);
    notes = {};
    await snapshot.refreshIfDirty('Please resume that batch');
    expect(await snapshot.get()).not.toContain(corrected.body);
    notes = { evidence: `[${unit.id}]` };
    expect(await snapshot.refreshIfDirty('Please resume that batch')).toContain(corrected.body);
    budget = 0;
    expect(await snapshot.refreshIfDirty('Please resume that batch')).toBe('');
    budget = 2_000;
    enabled = false;
    await snapshot.refreshIfDirty('Please resume that batch');
    expect(await snapshot.get()).not.toContain(corrected.body);
  });

  it('reuses same-generation raw authority across query, advice, and expiry changes without rereading store.snapshot', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-01T00:00:00Z'));
    try {
      const expiring = {
        ...unit,
        id: 'm_expiring_rule',
        title: 'Expiring rule',
        body: 'Valid only for one minute.',
        revision: 'rev-exp-1',
        validity: { check: 'Check expiry clock.', until: '2026-10-01T00:01:00Z' },
      };
      const second = {
        ...unit,
        id: 'm_second_rule',
        title: 'Second rule',
        body: 'Applies to release verification.',
        revision: 'rev-sec-1',
      };
      let currentView: MemoryStoreSnapshot = { generation: 'g1', entries: [unit, expiring, second] };
      const snapshotCalls = vi.fn(async (scopes: readonly import('#/app/memory/memoryScopes').MemoryScope[]) => ({
        ...currentView,
        entries: currentView.entries.filter((entry) =>
          scopes.some((visible) => JSON.stringify(visible) === JSON.stringify(entry.scope)),
        ),
      }));
      ix.stub(IConfigService, {
        get: <T>() =>
          ({
            enabled: true,
            approval: 'auto',
            budget: 2_000,
            workspaces: {},
            advisor: { mode: 'rank', selector: { protocol: 'chat_json', model: 'chosen' } },
          }) as T,
      });
      ix.stub(IMemoryStore, {
        onDidChange: Event.None as Event<MemoryStoreChange>,
        checkpoint: async () => currentView.generation,
        snapshot: snapshotCalls,
      });
      const snapshot = ix.get(IAgentMemorySnapshot);

      const first = await snapshot.refreshIfDirty('Artifact status');
      expect(first).toContain(unit.body);
      expect(snapshotCalls).toHaveBeenCalledTimes(1);

      const secondQuery = await snapshot.refreshIfDirty('Expiring rule');
      expect(secondQuery).toContain(expiring.body);
      expect(snapshotCalls).toHaveBeenCalledTimes(1);

      const advice: MemoryAdvice = {
        fingerprint: 'fp-1',
        generation: 'g1',
        mode: 'rank',
        seen: [memoryAdviceKey(second)],
        items: [{ key: memoryAdviceKey(second), revision: second.revision, use: 'apply' }],
        status: advisorStatus('selected'),
      };
      snapshot.setAdvice?.(advice);
      const advised = await snapshot.refreshIfDirty();
      expect(advised).toContain('use=apply');
      expect(advised).toContain(second.body);
      expect(snapshotCalls).toHaveBeenCalledTimes(1);

      vi.setSystemTime(new Date('2026-10-01T00:02:00Z'));
      const afterExpiry = await snapshot.refreshIfDirty();
      expect(afterExpiry).not.toContain(expiring.body);
      expect(snapshotCalls).toHaveBeenCalledTimes(1);

      currentView = { generation: 'g2', entries: [unit, second] };
      await snapshot.refreshIfDirty();
      expect(snapshotCalls).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps refreshView unpublished across getSessionEntries side reads and clears stale advice on rebuilds', async () => {
    const entryA = { ...unit, id: 'm_topic_a', title: 'Alpha topic', body: 'Alpha condition.', revision: 'rev-a1' };
    const entryB = { ...unit, id: 'm_topic_b', title: 'Beta topic', body: 'Beta condition.', revision: 'rev-b1' };
    const currentView: MemoryStoreSnapshot = { generation: 'g1', entries: [entryA, entryB] };
    let messages: ContextMessage[] = [
      { id: 'msg-1', role: 'user', toolCalls: [], origin: { kind: 'user' }, content: [{ type: 'text', text: 'Alpha topic' }] },
    ];
    ix.stub(IConfigService, {
      get: <T>() =>
        ({
          enabled: true,
          approval: 'auto',
          budget: 2_000,
          workspaces: {},
          advisor: { mode: 'select', selector: { protocol: 'chat_json', model: 'chosen' } },
        }) as T,
    });
    ix.stub(IAgentContextMemoryService, { get: () => messages });
    ix.stub(IMemoryStore, {
      onDidChange: Event.None as Event<MemoryStoreChange>,
      checkpoint: async () => currentView.generation,
      snapshot: async () => currentView,
    });
    const snapshot = ix.get(IAgentMemorySnapshot);

    await snapshot.refreshView?.();
    const related = await snapshot.getSessionEntries();
    expect(related.length).toBeGreaterThan(0);
    const published = await snapshot.refreshIfDirty();
    expect(published).toContain(entryA.body);

    snapshot.setAdvice?.({
      fingerprint: 'fp-a',
      generation: 'g1',
      mode: 'select',
      seen: [memoryAdviceKey(entryA), memoryAdviceKey(entryB)],
      items: [
        { key: memoryAdviceKey(entryA), revision: entryA.revision, use: 'apply' },
        { key: memoryAdviceKey(entryB), revision: entryB.revision, use: 'skip' },
      ],
      status: advisorStatus('selected'),
    });
    expect(await snapshot.refreshIfDirty()).toContain('use=apply');

    messages = [
      ...messages,
      { id: 'msg-2', role: 'user', toolCalls: [], origin: { kind: 'user' }, content: [{ type: 'text', text: 'Beta topic' }] },
    ];
    snapshot.invalidate();
    const rebuilt = await snapshot.get();
    expect(rebuilt).toContain(entryB.body);
    expect(rebuilt).not.toContain('use=apply');
  });

  it('invalidates immediately on host switches and discards stale in-flight snapshots when authority or policy changes during await', async () => {
    let hostId = 'host-alpha';
    let admitted = true;
    const policyChanges = new Emitter<{ sessionId?: string }>();
    const storeChanges = new Emitter<MemoryStoreChange>();
    const localAlpha = {
      ...unit,
      id: 'm_host_local',
      title: 'Host local rule',
      body: 'Only valid on host-alpha.',
      revision: 'rev-host-1',
      applicability: 'machine-local' as const,
      origin_host_id: 'host-alpha',
    };
    let generation = 'g1';
    let entries = [localAlpha];
    let holdFirstSnapshot: (() => void) | undefined;
    let firstSnapshotEntered: (() => void) | undefined;
    const firstEntered = new Promise<void>((resolve) => { firstSnapshotEntered = resolve; });
    let holdNext = false;
    const snapshotCalls = vi.fn(async () => {
      const captured = { generation, entries: [...entries] };
      if (holdNext) {
        holdNext = false;
        firstSnapshotEntered?.();
        await new Promise<void>((resolve) => { holdFirstSnapshot = resolve; });
      }
      return captured;
    });
    ix.stub(IBootstrapService, { getEnv: (name: string) => name === 'KIKI_HOST_ID' ? hostId : undefined, homeDir: '/tmp/host-test' });
    ix.stub(IOptionalCapabilityPolicy, {
      load: async () => undefined,
      admit: () => ({ admitted, reason: admitted ? 'admitted' : 'session_off' }),
      onDidChange: policyChanges.event,
    });
    ix.stub(IMemoryStore, {
      onDidChange: storeChanges.event,
      checkpoint: async () => generation,
      snapshot: snapshotCalls,
    });
    const snapshot = ix.get(IAgentMemorySnapshot);

    const onAlpha = await snapshot.refreshIfDirty('Host local rule');
    expect(onAlpha).toContain(localAlpha.body);
    expect(snapshot.projectionView?.entries.map((entry) => entry.id)).toEqual([localAlpha.id]);

    hostId = 'host-beta';
    const onBeta = await snapshot.refreshIfDirty('Host local rule');
    expect(onBeta).not.toContain(localAlpha.body);
    expect(snapshot.projectionView?.entries).toEqual([]);
    const history: ContextMessage[] = [{
      role: 'user',
      toolCalls: [],
      origin: {
        kind: 'injection',
        variant: 'runtime_snapshot',
        disclosure: {
          memoryRange: { start: 0, length: 0 },
          memoryReferences: [{ scope, id: localAlpha.id, observed_revision: localAlpha.revision }],
        },
      },
      content: [{ type: 'text', text: '' }],
    }];
    expect(memoryAuthorityUpdate(history, snapshot.projectionView!)?.content).toContain('"status":"unavailable"');

    hostId = 'host-alpha';
    await snapshot.refreshIfDirty('Host local rule');
    generation = 'g2';
    entries = [{ ...localAlpha, body: 'Old body before await mutation', revision: 'rev-host-2' }];
    holdNext = true;
    const pendingMutation = snapshot.refreshIfDirty('Host local rule');
    await firstEntered;
    generation = 'g3';
    entries = [{ ...localAlpha, body: 'Fresh body after await mutation', revision: 'rev-host-3' }];
    storeChanges.fire({ scope, id: localAlpha.id, operationId: 'op-g3', beforeStatus: 'active', afterStatus: 'active' });
    holdFirstSnapshot?.();
    const afterMutation = await pendingMutation;
    expect(afterMutation).toContain('Fresh body after await mutation');
    expect(afterMutation).not.toContain('Old body before await mutation');

    generation = 'g4';
    holdNext = true;
    let revokeEntered!: () => void;
    const revokeStarted = new Promise<void>((resolve) => { revokeEntered = resolve; });
    firstSnapshotEntered = revokeEntered;
    const pendingRevoke = snapshot.refreshIfDirty('Host local rule');
    await revokeStarted;
    admitted = false;
    policyChanges.fire({ sessionId: 'example-session' });
    holdFirstSnapshot?.();
    const afterRevoke = await pendingRevoke;
    expect(afterRevoke).toContain('status=disabled');
    expect(snapshot.projectionView?.scopes).toEqual([]);
    expect(snapshot.projectionView?.entries).toEqual([]);
    policyChanges.dispose();
    storeChanges.dispose();
  });
});
