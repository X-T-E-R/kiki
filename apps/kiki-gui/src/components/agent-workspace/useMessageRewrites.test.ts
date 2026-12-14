import { expect, it } from 'vitest';
import { AgentTranscript, agentTranscriptSnapshotSchema, placeTranscriptItems, type TranscriptTurn } from '@kiki/transcript';
import { createViewState, projectAgentTranscriptView } from '@kiki/session-core/session';
import { branchRewriteTargets, mainCompactedBlockIds } from './useMessageRewrites';

function turn(ordinal: number): TranscriptTurn {
  const turnId = `t${ordinal}`;
  const provenance = { source: 'engine' as const };
  return {
    kind: 'turn', ordinal, turnId, origin: { kind: 'user' }, state: 'completed', prompt: `Question ${ordinal}`,
    message: { messageId: `u${ordinal}`, revision: 1, role: 'user', provenance },
    steps: [{
      kind: 'step', turnId, stepId: `s${ordinal}`, ordinal: 1, state: 'completed',
      frames: [{ kind: 'text', role: 'assistant', text: 'Answer', frameId: `f${ordinal}`,
        part: { messageId: `a${ordinal}`, partId: `part${ordinal}`, revision: 1, provenance } }],
    }],
  };
}

it.each(['verbatim', 'compact', 'fresh'])('preserves %s branch eligibility across a 20-turn tail and a client trim', seed => {
  const store = new AgentTranscript('child');
  const base = { kind: 'marker', marker: 'branch.base', markerId: 'branch.base', payload: { seed, parentAgentId: 'main', inheritedCount: 2 } } as const;
  store.replaceItems([turn(0), base, ...Array.from({ length: 21 }, (_, i) => turn(i + 1))], false);
  const eligible = (tailTurns?: number) => {
    const snapshot = store.snapshot({ tailTurns });
    const state = projectAgentTranscriptView(createViewState('session'), 'child', snapshot);
    const targets = branchRewriteTargets(state.blocks);
    return state.blocks.flatMap(block =>
      (block.kind === 'user' || block.kind === 'assistant') && targets.has(block.id) ? [block.turnId] : []);
  };
  const expected = Array.from({ length: 21 }, (_, i) => `t${i + 1}`).flatMap(id => [id, id]);
  expect(eligible()).toEqual(expected);
  expect.soft(eligible(20)).toEqual(expected.slice(2));
  const tail = store.snapshot({ tailTurns: 20 });
  expect(tail.items[0]).toMatchObject({ turnId: 't2' });
  expect(agentTranscriptSnapshotSchema.parse(tail).meta.branchStartOrdinal).toBe(1);
  store.releaseBefore('t2');
  expect(eligible()).toEqual(expected.slice(2));
  store.apply([{ op: 'meta.merge', meta: { activity: 'idle' } }]);
  const page = (items: typeof tail.items) => store.replaceItems(placeTranscriptItems(store.getItems(), items, (_, incoming) => incoming), true);
  page([turn(1)]);
  expect(eligible()).toEqual(expected);
  page([turn(0), base]);
  expect(eligible()).toEqual(expected);
});

it('limits branch rewrites to the live suffix after a completed compaction', () => {
  const user = (id: string) => ({ kind: 'user' as const, id, userMessageId: id, turnId: id, text: id, createdAt: '' });
  const reply = (id: string) => ({ kind: 'assistant' as const, id: `reply-${id}`, turnId: id, text: 'Answer', streaming: false, createdAt: '' });
  const targets = branchRewriteTargets([
    { kind: 'notice', id: 'base', tone: 'neutral', text: 'base', branchBase: { seedMode: 'fresh', sourceAgentId: 'main', inheritedMessages: 0 } },
    user('user1'), reply('user1'),
    { kind: 'notice', id: 'compact', tone: 'neutral', text: 'compacted', compactionPhase: 'completed' },
    user('user2'), reply('user2'),
    { kind: 'notice', id: 'failed', tone: 'danger', text: 'failed', compactionPhase: 'failed' },
  ]);
  expect([...targets]).toEqual(['user2', 'reply-user2']);
});

it('projects the latest completed compaction boundary on main thread rows without disabling post-compaction or failed-compaction rows (E23)', () => {
  const user = (id: string) => ({ kind: 'user' as const, id, userMessageId: id, turnId: id, text: id, createdAt: '' });
  const reply = (id: string) => ({ kind: 'assistant' as const, id: `reply-${id}`, turnId: id, text: 'Answer', streaming: false, createdAt: '' });
  expect(mainCompactedBlockIds([user('u1'), reply('u1')])).toBeUndefined();
  const blocked = mainCompactedBlockIds([
    user('u1'),
    reply('u1'),
    { kind: 'notice', id: 'compact-ok', tone: 'neutral', text: 'compacted', compactionPhase: 'completed' },
    user('u2'),
    reply('u2'),
    { kind: 'notice', id: 'compact-fail', tone: 'danger', text: 'failed', compactionPhase: 'failed' },
    user('u3'),
  ]);
  expect([...(blocked ?? [])]).toEqual(['u1', 'reply-u1']);
});
