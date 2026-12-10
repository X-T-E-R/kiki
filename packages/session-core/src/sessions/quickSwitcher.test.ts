import { describe, expect, it } from 'vitest';

import type { Session } from '@kiki/protocol';

import type { SearchMessageHit } from '../transport';
import {
  buildSwitcherItems,
  settingsCardRoute,
  SWITCHER_HIT_LIMIT,
  SWITCHER_RECENT_LIMIT,
  SWITCHER_SETTING_LIMIT,
  SWITCHER_TITLE_MATCH_LIMIT,
  type SwitcherSettingItem,
} from './quickSwitcher';

function session(id: string, updatedAt: string, overrides: Partial<Session> = {}): Session {
  return {
    id,
    workspace_id: 'wd_test',
    title: id,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: updatedAt,
    busy: false,
    metadata: { cwd: 'C:/tmp' },
    agent_config: { model: '' },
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
    ...overrides,
  };
}

function hit(sessionId: string, snippet: string, score = 1): SearchMessageHit {
  return {
    session_id: sessionId,
    workspace_id: 'wd_test',
    session_title: sessionId,
    agent_id: 'main',
    role: 'user',
    snippet,
    time: 1_770_000_000_000,
    score,
  };
}

describe('buildSwitcherItems — empty query', () => {
  it('lists sessions newest-first, capped at the recent limit', () => {
    const sessions = Array.from({ length: SWITCHER_RECENT_LIMIT + 3 }, (_, index) =>
      session(`s${index}`, `2026-01-0${(index % 8) + 1}T00:00:00.000Z`),
    );
    const items = buildSwitcherItems({ query: '', sessions, hits: [], untitled: 'Untitled' });
    expect(items).toHaveLength(SWITCHER_RECENT_LIMIT);
    expect(items.every((item) => item.kind === 'session')).toBe(true);
    const stamps = items.map((item) => (item.kind === 'session' ? item.updatedAt : ''));
    expect(stamps).toEqual(stamps.toSorted().toReversed());
  });

  it('labels an untitled session with the last prompt, then the placeholder', () => {
    const sessions = [
      session('s1', '2026-01-02T00:00:00.000Z', { title: '', last_prompt: 'fix the flaky test' }),
      session('s2', '2026-01-01T00:00:00.000Z', { title: '' }),
    ];
    const items = buildSwitcherItems({ query: '', sessions, hits: [], untitled: 'Untitled' });
    expect(items[0]).toMatchObject({ kind: 'session', title: 'fix the flaky test' });
    expect(items[1]).toMatchObject({ kind: 'session', title: 'Untitled' });
  });

  it('matches the displayed title instead of a hidden machine envelope', () => {
    const sessions = [session('s1', '2026-01-01T00:00:00.000Z', {
      title: '<user_request>hidden</user_request>', last_prompt: '<Composer> layout fix',
    })];
    const search = (query: string) => buildSwitcherItems({ query, sessions, hits: [], untitled: 'Untitled' });
    expect(search('user_request')).toEqual([]);
    expect(search('composer')[0]).toMatchObject({ kind: 'session', title: '<Composer> layout fix' });
  });
});

describe('buildSwitcherItems — with query', () => {
  const sessions = [
    session('persimmon-notes', '2026-01-03T00:00:00.000Z', { title: 'Persimmon notes' }),
    session('renderer', '2026-01-02T00:00:00.000Z', { title: 'Renderer rework' }),
    session('cwd-match', '2026-01-01T00:00:00.000Z', {
      title: 'Unrelated name',
      metadata: { cwd: 'C:/work/persimmon' },
    }),
  ];

  it('matches sessions by title or cwd, newest first, before search hits', () => {
    const items = buildSwitcherItems({
      query: 'persimmon',
      sessions,
      hits: [hit('renderer', '…the persimmon cache…')],
      untitled: 'Untitled',
    });
    const ids = items.map((item) =>
      item.kind === 'action'
        ? item.actionId
        : item.kind === 'setting'
          ? item.cardId
          : item.sessionId,
    );
    expect(ids).toEqual(['persimmon-notes', 'cwd-match', 'renderer']);
    expect(items[2]).toMatchObject({ kind: 'hit', snippet: '…the persimmon cache…' });
  });

  it('retains the agent, turn, and stepId needed to locate a content hit', () => {
    const items = buildSwitcherItems({
      query: 'needle', sessions: [], hits: [{ ...hit('s1', 'needle'), agent_id: 'agent-child', turn: 4, step_id: 't4.2' }],
      untitled: 'Untitled',
    });
    expect(items[0]).toMatchObject({ kind: 'hit', sessionId: 's1', agentId: 'agent-child', turn: 4, stepId: 't4.2' });
  });

  it('is case-insensitive and caps title matches and hits', () => {
    const many = Array.from({ length: SWITCHER_TITLE_MATCH_LIMIT + 4 }, (_, index) =>
      session(`PERSIMMON-${index}`, `2026-01-0${(index % 8) + 1}T00:00:00.000Z`),
    );
    const manyHits = Array.from({ length: SWITCHER_HIT_LIMIT + 4 }, (_, index) =>
      hit('s-other', `persimmon hit ${index}`),
    );
    const items = buildSwitcherItems({
      query: 'persimmon',
      sessions: many,
      hits: manyHits,
      untitled: 'Untitled',
    });
    expect(items.filter((item) => item.kind === 'session')).toHaveLength(SWITCHER_TITLE_MATCH_LIMIT);
    expect(items.filter((item) => item.kind === 'hit')).toHaveLength(SWITCHER_HIT_LIMIT);
  });

  it('returns no session rows when nothing matches', () => {
    const items = buildSwitcherItems({ query: 'zzz', sessions, hits: [], untitled: 'Untitled' });
    expect(items).toEqual([]);
  });
});

describe('buildSwitcherItems — page actions', () => {
  const usageAction = {
    actionId: 'usage',
    title: 'Open activity and usage',
    route: '/usage',
    keywords: ['activity', 'usage', 'live', 'quotas', '运行', '用量'],
  };
  const sessions = [session('s1', '2026-01-02T00:00:00.000Z')];

  it('pins actions above the recent sessions on an empty query', () => {
    const items = buildSwitcherItems({
      query: '',
      sessions,
      hits: [],
      untitled: 'Untitled',
      actions: [usageAction],
    });
    expect(items[0]).toMatchObject({ kind: 'action', actionId: 'usage', route: '/usage' });
    expect(items[1]).toMatchObject({ kind: 'session', sessionId: 's1' });
  });

  it('matches actions by title substring or keyword alias, ahead of session matches', () => {
    const items = buildSwitcherItems({
      query: 'usage',
      sessions: [session('usage-notes', '2026-01-02T00:00:00.000Z', { title: 'Usage notes' })],
      hits: [],
      untitled: 'Untitled',
      actions: [usageAction],
    });
    expect(items.map((item) => item.kind)).toEqual(['action', 'session']);

    for (const term of ['activity', 'live', '运行', '用量']) {
      const matched = buildSwitcherItems({
        query: term,
        sessions,
        hits: [],
        untitled: 'Untitled',
        actions: [usageAction],
      });
      expect(matched[0]).toMatchObject({ kind: 'action', actionId: 'usage', route: '/usage' });
    }
  });

  it('drops actions whose title does not match the query', () => {
    const items = buildSwitcherItems({
      query: 'persimmon',
      sessions,
      hits: [],
      untitled: 'Untitled',
      actions: [usageAction],
    });
    expect(items.every((item) => item.kind !== 'action')).toBe(true);
  });
});

describe('buildSwitcherItems — settings entries', () => {
  const setting = (cardId: string): SwitcherSettingItem => ({
    kind: 'setting',
    cardId,
    sectionLabel: 'General',
    title: cardId,
    route: settingsCardRoute('general', cardId),
  });

  it('routes a settings pick at the card hash the settings page flashes', () => {
    expect(settingsCardRoute('general', 'st-card-appearance'))
      .toBe('/settings/general#st-card-appearance');
    // Tabbed sections carry the tab so the card is mounted on arrival.
    expect(settingsCardRoute('ai', 'st-card-thinking', 'defaults'))
      .toBe('/settings/ai?tab=defaults#st-card-thinking');
  });

  it('ranks settings below session and message matches, capped at the limit', () => {
    const items = buildSwitcherItems({
      query: 'theme',
      sessions: [session('theme-notes', '2026-01-02T00:00:00.000Z', { title: 'Theme notes' })],
      hits: [hit('s1', '…the theme…')],
      untitled: 'Untitled',
      settings: Array.from({ length: SWITCHER_SETTING_LIMIT + 2 }, (_, index) =>
        setting(`st-card-s${index}`),
      ),
    });
    expect(items.map((item) => item.kind)).toEqual([
      'session',
      'hit',
      'setting',
      'setting',
      'setting',
    ]);
  });

  it('keeps settings out of the empty-query recent list', () => {
    const items = buildSwitcherItems({
      query: '',
      sessions: [session('s1', '2026-01-02T00:00:00.000Z')],
      hits: [],
      untitled: 'Untitled',
      settings: [setting('st-card-appearance')],
    });
    // The caller only searches the settings index for a non-empty query, but
    // the builder must not leak them into the idle recents either way.
    expect(items.every((item) => item.kind === 'session')).toBe(true);
  });

  it('sanitizes machine tool/XML envelopes in session titles with last_prompt -> untitled fallback while keeping legitimate titles', () => {
    const toolEnvelope = session('s_env', '2026-01-03T00:00:00.000Z', {
      title: '<tool_call name="ReadMediaFile" path="case2.png" />',
      last_prompt: '请帮我核查 case2 录音',
    });
    const bothEnvelope = session('s_env2', '2026-01-02T00:00:00.000Z', {
      title: '<function_call name="Bash">',
      last_prompt: '<system-reminder>internal</system-reminder>',
    });
    const legit = session('s_ok', '2026-01-01T00:00:00.000Z', {
      title: '1 < 2 与 ReadMediaFile 核验',
    });
    const items = buildSwitcherItems({
      query: '',
      sessions: [toolEnvelope, bothEnvelope, legit],
      hits: [],
      untitled: 'Untitled',
    });
    expect(items.filter((item) => item.kind === 'session').map((item) => item.title)).toEqual([
      '请帮我核查 case2 录音',
      'Untitled',
      '1 < 2 与 ReadMediaFile 核验',
    ]);
  });
});
