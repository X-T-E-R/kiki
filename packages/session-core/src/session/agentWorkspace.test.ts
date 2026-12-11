import { describe, expect, it, vi } from 'vitest';

import { buildAgentForest, type AgentForest } from './agentTree';
import {
  selectAgentCapabilities,
  selectAgentSummary,
  selectAgentTimelineState,
  sessionHasStartedConversation,
  type AgentWorkspaceSource,
} from './agentWorkspace';
import { isNonRetryableModelSwitchError } from './modelSwitchQueue';
import { createViewState, type SessionViewState } from './transcript';

function source(options: {
  main?: Partial<SessionViewState>;
  child?: Partial<SessionViewState>;
  forest?: AgentForest;
} = {}): AgentWorkspaceSource {
  const empty = createViewState('session-shared');
  const main = { ...empty, ...options.main };
  const child = { ...empty, ...options.child };
  return {
    sessionId: 'session-shared',
    getState: () => main,
    getAgentState: vi.fn((id) => id === 'child-1' ? child : empty),
    getAgentTranscriptCursor: (id) => id === 'child-1' && child.transcriptReady ? { seq: 7, epoch: 'child-epoch' } : undefined,
    getForest: () => options.forest,
  };
}

describe('agent workspace selectors', () => {
  it('separates session loaded from target transcript ready and never fills a missing child from main', () => {
    const runtime = source({ main: {
      loaded: true, transcriptReady: true, busy: true, model: 'main-model',
      profile: 'main-profile', thinkingEffort: 'high', usage: { byModel: {} },
      blocks: [{ kind: 'notice', id: 'main-only', text: 'main-only', tone: 'neutral' }],
    } });
    expect(selectAgentSummary(runtime, 'child-1')).toMatchObject({
      target: { sessionId: 'session-shared', agentId: 'child-1' }, kind: 'child',
      busy: undefined, model: undefined, profile: undefined, thinkingEffort: undefined, usage: undefined,
    });
    expect(selectAgentTimelineState(runtime, 'child-1')).toMatchObject({
      sessionLoaded: true, status: 'loading', ready: false, blocks: [], cursor: undefined,
    });
    expect(selectAgentCapabilities(runtime, 'child-1').inspect).toEqual({ enabled: false, unavailableReason: 'agent-not-loaded' });
    expect(selectAgentSummary(runtime, 'main')).toMatchObject({ kind: 'main', busy: true, model: 'main-model', profile: 'main-profile' });
    expect(selectAgentTimelineState(runtime, 'main').blocks).toBe(runtime.getState().blocks);
    expect(runtime.getAgentState).not.toHaveBeenCalledWith('main');
  });

  it('projects child identity and configuration from only its own state and forest node', () => {
    const forest = buildAgentForest([], [{
      agentId: 'child-1', parentAgentId: 'parent-1', name: 'Research', model: 'roster-model',
      thinkingEffort: 'medium', status: 'completed',
    }, { agentId: 'parent-1', name: 'Parent' }]);
    const runtime = source({
      main: { loaded: true, model: 'main-model', usage: { byModel: {} } },
      child: { loaded: true, transcriptReady: true, model: 'child-model', profile: 'child-profile', busy: false },
      forest,
    });
    expect(selectAgentSummary(runtime, 'child-1')).toMatchObject({
      name: 'Research', parentAgentId: 'parent-1', lifecycle: 'completed', busy: false,
      model: 'child-model', profile: 'child-profile', thinkingEffort: 'medium', usage: undefined,
    });
    expect(selectAgentSummary(runtime, 'missing').model).toBeUndefined();
  });

  it('exposes target pagination, reset generation and transcript cursor without mixing session cursors', () => {
    const runtime = source({
      main: { loaded: true, cursor: { seq: 900, epoch: 'session-epoch' }, transcriptResetVersion: 15, resyncing: true },
      child: {
        loaded: true, transcriptReady: true, transcriptResetVersion: 2, hasMoreHistory: true,
        oldestMessageId: 'oldest-child', loadingOlder: true, olderError: 'page unavailable',
        blocks: [{ kind: 'notice', id: 'child-only', text: 'child-only', tone: 'neutral' }],
      },
    });
    expect(selectAgentTimelineState(runtime, 'child-1')).toMatchObject({
      sessionLoaded: true, status: 'ready', ready: true, resetGeneration: 2,
      cursor: { seq: 7, epoch: 'child-epoch' }, hasMoreHistory: true,
      oldestMessageId: 'oldest-child', loadingOlder: true, olderError: 'page unavailable', resyncing: true,
    });
    expect(selectAgentTimelineState(runtime, 'child-1').blocks).toBe(runtime.getAgentState('child-1').blocks);
  });

  it('keeps session errors distinct from a child transcript load error', () => {
    const runtime = source({ main: { loadError: 'session unavailable' }, child: { loadError: 'child unavailable' } });
    expect(selectAgentTimelineState(runtime, 'child-1')).toMatchObject({
      status: 'error', error: 'child unavailable', sessionError: 'session unavailable', sessionLoaded: false,
    });
    expect(selectAgentTimelineState(runtime, 'missing')).toMatchObject({
      status: 'loading', error: undefined, sessionError: 'session unavailable',
    });
  });

  it('permits historical inspection without inferring runtime command authority', () => {
    const runtime = source({ main: { loaded: true }, child: { loaded: true, transcriptReady: true } });
    for (const id of ['main', 'child-1']) {
      const capabilities = selectAgentCapabilities(runtime, id);
      expect(capabilities.inspect).toEqual({ enabled: true });
      for (const key of ['send', 'stop', 'configure', 'interactions'] as const) {
        expect(capabilities[key]).toEqual({ enabled: false, unavailableReason: 'not-reported' });
      }
    }
  });
});

describe('sessionHasStartedConversation', () => {
  it('stays false for empty or plain-notice fresh sessions without older history', () => {
    expect(sessionHasStartedConversation([], false)).toBe(false);
    expect(sessionHasStartedConversation([
      { kind: 'notice', id: 'n1', text: 'ready', tone: 'neutral' },
    ], false)).toBe(false);
  });

  it('returns true when hasMoreHistory is true even with empty or notice-only tail', () => {
    expect(sessionHasStartedConversation([], true)).toBe(true);
    expect(sessionHasStartedConversation([
      { kind: 'notice', id: 'n1', text: 'ready', tone: 'neutral' },
    ], true)).toBe(true);
  });

  it('returns true for assistant, tool, system, and compaction tail blocks without user blocks', () => {
    expect(sessionHasStartedConversation([
      { kind: 'assistant', id: 'a1', text: 'cron report', streaming: false, createdAt: '2026-12-11T00:00:00.000Z' },
    ], false)).toBe(true);
    expect(sessionHasStartedConversation([
      {
        kind: 'tool', id: 't1', toolCallId: 'tc-1', name: 'Read', argsText: '{}', args: {},
        display: undefined, description: undefined, status: 'done', output: 'ok',
        isError: false, durationMs: 10, progressText: undefined,
      },
    ], false)).toBe(true);
    expect(sessionHasStartedConversation([
      { kind: 'notice', id: 'c1', text: 'compacted', tone: 'neutral', compactionPhase: 'completed' },
    ], false)).toBe(true);
    expect(sessionHasStartedConversation([
      { kind: 'system', id: 's1', variant: 'cron_job', text: 'tick', createdAt: '2026-12-11T00:00:00.000Z' },
    ], false)).toBe(true);
  });
});

describe('isNonRetryableModelSwitchError', () => {
  it('flags deterministic validation/config errors and preserves retry for transient failures', () => {
    expect(isNonRetryableModelSwitchError({ code: 'config.invalid', message: 'unsupported effort' })).toBe(true);
    expect(isNonRetryableModelSwitchError({ code: 'request.invalid', message: 'bad input' })).toBe(true);
    expect(isNonRetryableModelSwitchError({ code: 'route.binding_conflict', message: 'conflict' })).toBe(true);
    expect(isNonRetryableModelSwitchError({ code: 'summary_failed', message: 'timeout' })).toBe(false);
    expect(isNonRetryableModelSwitchError(undefined)).toBe(false);
  });
});
