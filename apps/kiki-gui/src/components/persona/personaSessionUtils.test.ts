import { describe, expect, it } from 'vitest';
import { emptySessionUsage, type Session, type SidebarRow } from '@kiki/protocol';
import { sidebarRowToSession } from '@kiki/session-core/sessions';
import {
  canSetPersonaHome,
  isBotOrRoomSession,
  mergePersonaConversations,
  sessionBelongsToPersona,
  sessionMatchesPrivateFilter,
  sessionPersonaId,
  shouldHideFromSessionGroups,
} from './personaSessionUtils';

function session(input: Partial<Session> = {}): Session {
  return {
    id: 'session-a', workspace_id: 'project-a', title: 'Fixture topic', created_at: '2026-10-01T00:00:00Z', updated_at: '2026-10-02T00:00:00Z',
    busy: false, metadata: { cwd: '/fixture/project-a' }, agent_config: { model: '' }, permission_rules: [], usage: emptySessionUsage(), message_count: 0, last_seq: 0,
    ...input,
  };
}

describe('persona session attribution', () => {
  it('reads actual binding, old Bot home and room ownership, never matching only a shared profile', () => {
    const bound = session({ agent_config: { model: '', profile: 'writer', persona: { id: 'a', name: 'A' } } });
    const oldBot = session({ metadata: { cwd: '/fixture/home', bot_persona_id: 'a' } });
    const room = session({ metadata: { cwd: '/fixture/room', room_persona_id: 'a', room_member_of: 'fixture-room' } });
    const legacyMeta = session({ metadata: { cwd: '/fixture/legacy', persona_id: 'a' } });
    expect([bound, oldBot, room, legacyMeta].map((item) => sessionPersonaId(item))).toEqual(['a', 'a', 'a', 'a']);
    expect([bound, oldBot, room, legacyMeta].every((item) => sessionBelongsToPersona(item, 'a'))).toBe(true);
    expect(sessionMatchesPrivateFilter(session({ private: true }), 'hide')).toBe(false);
    expect(sessionMatchesPrivateFilter(session({ private: true }), 'include')).toBe(true);
    expect(sessionMatchesPrivateFilter(session({ private: true }), 'only')).toBe(true);
    expect(sessionMatchesPrivateFilter(session({ private: false }), 'only')).toBe(false);
    expect(sessionBelongsToPersona(session({ agent_config: { model: '', profile: 'writer' } }), 'a')).toBe(false);
    expect(sessionBelongsToPersona(bound, 'b')).toBe(false);
  });

  it('uses one identity when old metadata disagrees with the actual binding', () => {
    const changed = session({ agent_config: { model: '', persona: { id: 'b', name: 'B' } }, metadata: { cwd: '/fixture/project', bot_persona_id: 'a' } });
    expect(sessionBelongsToPersona(changed, 'a')).toBe(false);
    expect(sessionBelongsToPersona(changed, 'b')).toBe(true);
    expect(sessionPersonaId(changed)).toBe('b');
  });

  it('preserves the same persona in two projects without equating their conversations or workspace', () => {
    const a = session({ agent_config: { model: '', persona: { id: 'a', name: 'A' } } });
    const b = session({ id: 'session-b', workspace_id: 'project-b', agent_config: a.agent_config });
    expect([a, b].filter((item) => sessionBelongsToPersona(item, 'a')).map((item) => [item.id, item.workspace_id]))
      .toEqual([['session-a', 'project-a'], ['session-b', 'project-b']]);
  });

  it('hides only the current home with a directory and returns a replaced old Bot home to history', () => {
    const old = session({ metadata: { cwd: '/fixture/home', bot_persona_id: 'a' } });
    const current = session({ id: 'new-home', agent_config: { model: '', persona: { id: 'a', name: 'A' } } });
    const directory = [{ id: 'a', homeSessionId: 'new-home' }];
    expect(isBotOrRoomSession(old)).toBe(true);
    expect(isBotOrRoomSession(old, directory)).toBe(false);
    expect(isBotOrRoomSession(current, directory)).toBe(true);
    expect(isBotOrRoomSession(session({ metadata: { cwd: '/fixture/room', room_member_of: 'fixture-room' } }), directory)).toBe(true);
  });

  it('does not hide someone else based solely on a mismatched home pointer', () => {
    const bound = session({ agent_config: { model: '', persona: { id: 'b', name: 'B' } } });
    expect(isBotOrRoomSession(bound, [{ id: 'a', homeSessionId: bound.id }])).toBe(false);
  });

  it('limits D4 targets to the same persona, persistent, non-room, non-archived and idle', () => {
    const valid = session({ agent_config: { model: '', persona: { id: 'a', name: 'A' } } });
    expect(canSetPersonaHome(valid, 'a')).toBe(true);
    expect(canSetPersonaHome(valid, 'b')).toBe(false);
    expect(canSetPersonaHome({ ...valid, busy: true }, 'a')).toBe(false);
    expect(canSetPersonaHome({ ...valid, ephemeral: true }, 'a')).toBe(false);
    expect(canSetPersonaHome({ ...valid, archived: true }, 'a')).toBe(false);
    expect(canSetPersonaHome({ ...valid, metadata: { ...valid.metadata, room_member_of: 'fixture-room' } }, 'a')).toBe(false);
  });

  it('hides only room members and blank untouched persona home drafts while keeping active persona homes visible in Sessions', () => {
    const blankHome = session({ id: 'home-alpha', title: '', created_at: '2026-10-01T00:00:00Z', updated_at: '2026-10-01T00:00:00Z', message_count: 0, last_seq: 0, metadata: { cwd: '/fixture/alpha', bot_persona_id: 'alpha', persona_home_managed: true } });
    const blankMetadataUpdatedHome = session({
      id: 'home-secret',
      title: 'Secret',
      created_at: '2026-10-01T00:00:00.000Z',
      updated_at: '2026-10-01T00:00:00.050Z',
      own_updated_at: '2026-10-01T00:00:00.050Z',
      message_count: 0,
      last_seq: 0,
      metadata: { cwd: '/fixture/secret', bot_persona_id: 'secret', persona_home_managed: true },
    });
    const activeNamedHome = session({ id: 'home-alpha', title: '微信消息梳理与待办分派', message_count: 0, last_seq: 0, metadata: { cwd: '/fixture/alpha', bot_persona_id: 'alpha', persona_home_managed: true } });
    const coldActiveHome = session({ id: 'home-alpha', title: 'Alpha', message_count: 0, last_seq: 4, metadata: { cwd: '/fixture/alpha', bot_persona_id: 'alpha', persona_home_managed: true } });
    const coldPrunedJournalCompletedHome = session({
      id: 'home-secret',
      title: 'Secret',
      created_at: '2026-10-01T00:00:00Z',
      updated_at: '2026-10-02T05:00:00Z',
      message_count: 0,
      last_seq: 0,
      last_turn_reason: 'completed',
      metadata: { cwd: '/fixture/secret', bot_persona_id: 'secret', persona_home_managed: true },
    });
    const coldSidebarRowWithPrompt: SidebarRow = {
      id: 'home-secret',
      workspace_id: 'ws-1',
      title: 'Secret',
      last_prompt: '总结今天实验数据',
      created_at: '2026-10-01T00:00:00Z',
      updated_at: '2026-10-02T05:00:00Z',
      own_updated_at: '2026-10-02T05:00:00Z',
      busy: false,
      persona_id: 'secret',
      bot_persona_id: 'secret',
      last_seq: 0,
    };
    const projectedColdPromptHome = sidebarRowToSession(coldSidebarRowWithPrompt);
    const threadCreatedHome = session({
      id: 'home-alpha',
      title: '',
      created_at: '2026-10-01T00:00:00Z',
      updated_at: '2026-10-01T00:00:00Z',
      message_count: 0,
      last_seq: 0,
      metadata: { cwd: '/fixture/alpha', created_by_session_id: 'parent-session' },
      agent_config: { model: '', persona: { id: 'alpha', name: 'Alpha' } },
    });
    const replacedHome = session({ id: 'old-alpha', title: '', metadata: { cwd: '/fixture/alpha', bot_persona_id: 'alpha' } });
    const brandNewPersonaHome = session({ id: 'home-fast', title: '', created_at: '2026-10-01T00:00:00Z', updated_at: '2026-10-01T00:00:00Z', metadata: { cwd: '/fixture/fast', bot_persona_id: 'fast-helper', persona_home_managed: true } });
    const roomMember = session({ id: 'room-1', metadata: { cwd: '/fixture/room', room_persona_id: 'alpha', room_member_of: 'room-alpha' } });

    // Before personasQuery resolves (directory === undefined): only room members hide; persona threads remain visible.
    expect(shouldHideFromSessionGroups(blankHome, undefined)).toBe(false);
    expect(shouldHideFromSessionGroups(brandNewPersonaHome, undefined)).toBe(false);
    expect(shouldHideFromSessionGroups(roomMember, undefined)).toBe(true);

    // Once raw directory resolves (including hidden: true entries):
    const directory = [
      { id: 'alpha', name: 'Alpha', homeSessionId: 'home-alpha' },
      { id: 'secret', name: 'Secret', homeSessionId: 'home-secret' },
    ];
    expect(shouldHideFromSessionGroups(blankHome, directory)).toBe(true);
    expect(shouldHideFromSessionGroups(blankMetadataUpdatedHome, directory)).toBe(true);
    expect(shouldHideFromSessionGroups(activeNamedHome, directory)).toBe(false);
    expect(shouldHideFromSessionGroups(coldActiveHome, directory)).toBe(false);
    expect(shouldHideFromSessionGroups(coldPrunedJournalCompletedHome, directory)).toBe(false);
    expect(shouldHideFromSessionGroups(projectedColdPromptHome, directory)).toBe(false);
    expect(shouldHideFromSessionGroups(threadCreatedHome, directory)).toBe(false);
    expect(shouldHideFromSessionGroups(replacedHome, directory)).toBe(false);
    expect(shouldHideFromSessionGroups(brandNewPersonaHome, directory)).toBe(false);
    expect(shouldHideFromSessionGroups({ ...blankHome, archived: true }, directory)).toBe(false);
  });

  it('prefers live local session state when updated_at matches a cached server item, while newer server timestamps still win', () => {
    const staleServerSameTs = session({
      id: 'topic-1',
      busy: false,
      updated_at: '2026-11-18T08:00:00Z',
      agent_config: { model: '', persona: { id: 'alpha', name: 'Alpha' } },
    });
    const liveLocalSameTs = session({
      id: 'topic-1',
      busy: true,
      updated_at: '2026-11-18T08:00:00Z',
      agent_config: { model: '', persona: { id: 'alpha', name: 'Alpha' } },
    });
    const newerServer = session({
      id: 'topic-2',
      title: 'Server renamed',
      updated_at: '2026-11-18T09:00:00Z',
      agent_config: { model: '', persona: { id: 'alpha', name: 'Alpha' } },
    });
    const olderLocal = session({
      id: 'topic-2',
      title: 'Old local title',
      updated_at: '2026-11-18T08:30:00Z',
      agent_config: { model: '', persona: { id: 'alpha', name: 'Alpha' } },
    });

    const merged = mergePersonaConversations(
      [staleServerSameTs, newerServer],
      [liveLocalSameTs, olderLocal],
      'alpha',
    );
    expect(merged.find((item) => item.id === 'topic-1')?.busy).toBe(true);
    expect(merged.find((item) => item.id === 'topic-2')?.title).toBe('Server renamed');
  });

  it('coalesces duplicate session IDs across serverItems and loadedSessions across all early-return and full-merge paths', () => {
    const olderCopy = session({
      id: 'dup-1',
      title: 'Old title',
      updated_at: '2026-11-28T10:00:00Z',
      agent_config: { model: '', persona: { id: 'nia', name: 'Nia' } },
    });
    const newerCopy = session({
      id: 'dup-1',
      title: 'Fresh title',
      updated_at: '2026-11-28T11:00:00Z',
      agent_config: { model: '', persona: { id: 'nia', name: 'Nia' } },
    });
    const secondTopic = session({
      id: 'dup-2',
      title: 'Second topic',
      updated_at: '2026-11-28T09:00:00Z',
      agent_config: { model: '', persona: { id: 'nia', name: 'Nia' } },
    });

    // 1. Both switcherQuery and sessionHeads concatenated in serverItems + empty loadedSessions
    const serverOnly = mergePersonaConversations([olderCopy, secondTopic, newerCopy, secondTopic], [], 'nia');
    expect(serverOnly.map((item) => [item.id, item.title])).toEqual([
      ['dup-1', 'Fresh title'],
      ['dup-2', 'Second topic'],
    ]);

    // 2. serverItems undefined + duplicate loadedSessions
    const loadedOnly = mergePersonaConversations(undefined, [olderCopy, newerCopy], 'nia');
    expect(loadedOnly.map((item) => [item.id, item.title])).toEqual([['dup-1', 'Fresh title']]);

    // 3. Full overlap across serverItems (duplicated) and loadedSessions (duplicated)
    const fullOverlap = mergePersonaConversations(
      [olderCopy, secondTopic, newerCopy],
      [olderCopy, secondTopic, newerCopy],
      'nia',
    );
    expect(fullOverlap.map((item) => item.id)).toEqual(['dup-1', 'dup-2']);
    expect(fullOverlap[0]?.title).toBe('Fresh title');
  });
});
