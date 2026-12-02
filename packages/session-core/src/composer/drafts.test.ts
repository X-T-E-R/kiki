// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PermissionMode } from '@kiki/protocol';

import type { ComposerAttachment } from './attachments';
import { preserveSubmission, isSubmissionInFlight, readUnconfirmedSubmissions, forgetUnconfirmedSubmission } from './submissionRecovery';
import { configureSpaceStorage } from '../storage/spaceStorage';
import { addAnnotation, removeAnnotation } from './selectionQuote';
import {
  agentDraftKey,
  appendAttachmentToDraft,
  appendToDraft,
  beginPendingSubmissionFlight,
  clearComposerState,
  clearNewSessionDraft,
  clearStoredDrafts,
  finishPendingSubmissionFlight,
  flushDrafts,
  INPUT_HISTORY_LIMIT,
  invalidatePendingSubmissionRetry,
  isPendingSubmissionInFlight,
  pushInputHistory,
  qualifyPlaceDraftKey,
  readComposerState,
  readDraft,
  readPendingSubmission,
  recoverSubmittedDraft,
  readInputHistory,
  readNewSessionDraft,
  resetComposerMemoryForTests,
  resetDraftMemoryForTests,
  resetInputHistoryForTests,
  resolveActiveDraftKey,
  restorePromptToDraft,
  resolveComposerModelOverrides,
  settlePendingSubmission,
  subscribeDraftAppends,
  subscribePendingSubmissions,
  writeComposerState,
  writeDraft,
  writeNewSessionDraft,
} from './drafts';
import { executionChoice, executionSelectionOf, isBareExternalChoice, sameExecutionChoice, sendsLegacyControl } from './executionSelection';

function emptyState(patch: Partial<Parameters<typeof writeComposerState>[1]> = {}) {
  return {
    attachments: [],
    annotations: [],
    permissionMode: undefined,
    planMode: undefined,
    planGate: undefined,
    goalObjective: undefined,
    modelOverride: undefined,
    effortOverride: undefined,
    ...patch,
  };
}

beforeEach(() => {
  clearStoredDrafts();
});

describe('composer model selection ownership', () => {
  const binding = { model: 'example/new-model', thinking: 'max' };
  const resolve = (draft: Parameters<typeof resolveComposerModelOverrides>[0]) => resolveComposerModelOverrides(draft);
  it('retires legacy restored display values once a conversation has a durable binding', () => {
    expect(resolve({ modelOverride: 'example/old-model', effortOverride: 'high', conversationStarted: true, pendingBinding: false, binding }))
      .toMatchObject({ modelOverride: undefined, effortOverride: undefined });
  });
  it('preserves new-session and pending profile or engine choices', () => {
    for (const state of [{ conversationStarted: false, pendingBinding: false }, { conversationStarted: true, pendingBinding: true }]) {
      expect(resolve({ modelOverride: 'example/old-model', effortOverride: 'high', ...state, binding }))
        .toMatchObject({ modelOverride: 'example/old-model', effortOverride: 'high' });
    }
  });
  it('keeps an explicit choice after the current binding, then retires it when that binding changes', () => {
    const draft = { modelOverride: 'example/old-model', effortOverride: 'high', modelChoice: binding, effortChoice: binding,
      conversationStarted: true, pendingBinding: false, binding };
    expect(resolve(draft)).toMatchObject({ modelOverride: 'example/old-model', effortOverride: 'high' });
    expect(resolve({ ...draft, binding: { ...binding, thinking: 'high' } })).toMatchObject({ modelOverride: undefined, effortOverride: undefined });
  });
  it('rebases only a matching accepted transition, not queued or unrelated binding changes', () => {
    const previous = { model: 'example/old', thinking: 'low' };
    const next = { model: 'example/accepted', thinking: 'high' };
    const draft = { modelOverride: 'example/newer-pick', effortOverride: 'max', modelChoice: previous, effortChoice: previous,
      conversationStarted: true, pendingBinding: false, acceptedBindingChange: { previous, next } };
    expect(resolve({ ...draft, binding: previous })).toMatchObject({ modelChoice: previous, effortChoice: previous });
    const rebased = resolve({ ...draft, binding: next });
    expect(rebased).toEqual({ modelOverride: 'example/newer-pick', effortOverride: 'max', modelChoice: next, effortChoice: next, modelSwitchMode: undefined });
    expect(resolve({ ...draft, binding: next, modelChoice: undefined, effortChoice: { model: 'example/unrelated' } }))
      .toMatchObject({ modelOverride: undefined, effortOverride: undefined });
    expect(resolve({ ...draft, binding: { model: 'example/foreign', thinking: 'high' } }))
      .toMatchObject({ modelOverride: undefined, effortOverride: undefined });
    writeComposerState('accepted-choice', emptyState(rebased));
    resetComposerMemoryForTests();
    const restored = readComposerState('accepted-choice');
    expect(restored).not.toHaveProperty('acceptedBindingChange');
    expect(resolve({ ...restored, conversationStarted: true, pendingBinding: false, binding: next }))
      .toMatchObject({ modelOverride: 'example/newer-pick', effortOverride: 'max' });
    expect(resolve({ ...restored, conversationStarted: true, pendingBinding: false, binding: previous }))
      .toMatchObject({ modelOverride: undefined, effortOverride: undefined });
  });
  it('persists per-control choice provenance across restart without persisting attachments or run controls', () => {
    writeComposerState('model-choice', emptyState({ modelOverride: 'example/old-model', modelChoice: binding, effortOverride: 'high' }));
    resetComposerMemoryForTests();
    const draft = readComposerState('model-choice');
    expect(draft.modelChoice).toEqual(binding);
    expect(draft.effortChoice).toBeUndefined();
    expect(resolve({ ...draft, conversationStarted: true, pendingBinding: false, binding }))
      .toMatchObject({ modelOverride: 'example/old-model', effortOverride: undefined });
  });
  it.each(['direct', 'compact', 'fresh'] as const)('keeps confirmed %s selection through binding refresh and cold draft restore', (modelSwitchMode) => {
    const draft = { modelOverride: 'example/target', effortOverride: 'high', modelChoice: binding, effortChoice: binding, modelSwitchMode };
    const refreshed = { model: 'example/still-running', thinking: 'low' };
    expect(resolve({ ...draft, conversationStarted: true, pendingBinding: false, binding: refreshed })).toEqual(draft);
    writeComposerState('confirmed-choice', emptyState(draft));
    resetComposerMemoryForTests();
    const restored = readComposerState('confirmed-choice');
    expect(resolve({ ...restored, conversationStarted: true, pendingBinding: false, binding: refreshed })).toEqual(draft);
    clearComposerState('confirmed-choice');
    expect(readComposerState('confirmed-choice')).toEqual({});
  });
  it('does not turn a mode without choice provenance into an accepted selection', () => {
    expect(resolve({ modelOverride: 'example/target', modelSwitchMode: 'compact', conversationStarted: true, pendingBinding: false, binding }))
      .toMatchObject({ modelOverride: undefined, modelSwitchMode: undefined });
  });
});

describe('debounced composer drafts', () => {
  beforeEach(() => {
    resetDraftMemoryForTests();
    vi.useFakeTimers();
  });
  afterEach(() => {
    resetDraftMemoryForTests();
    vi.useRealTimers();
  });

  it('coalesces typing across sessions, keeps synchronous reads, and restores after flush', () => {
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    try {
      writeDraft('one', 'a');
      writeDraft('one', 'ab');
      writeDraft('two', 'b');
      expect(readDraft('one')).toBe('ab');
      expect(localStorage.getItem('kiki.drafts')).toBeNull();
      vi.advanceTimersByTime(399);
      expect(localStorage.getItem('kiki.drafts')).toBeNull();
      vi.advanceTimersByTime(1);
      expect(writes.mock.calls.filter(([key]) => key === 'kiki.drafts')).toHaveLength(1);
      expect(JSON.parse(localStorage.getItem('kiki.drafts') ?? '{}')).toEqual({ one: 'ab', two: 'b' });
      resetDraftMemoryForTests();
      expect(readDraft('one')).toBe('ab');
    } finally {
      writes.mockRestore();
    }
  });

  it('flushes pending input on pagehide, preserving other-tab edits', () => {
    writeDraft('one', 'my draft');
    localStorage.setItem('kiki.drafts', JSON.stringify({ other: 'another tab' }));
    window.dispatchEvent(new Event('pagehide'));
    expect(JSON.parse(localStorage.getItem('kiki.drafts') ?? '{}')).toEqual({ other: 'another tab', one: 'my draft' });
    resetDraftMemoryForTests();
    expect(readDraft('one')).toBe('my draft');
  });

  it('flushes each pending draft into the space captured at edit time', () => {
    localStorage.clear();
    try {
      configureSpaceStorage({ homeId: 'space-one' });
      writeDraft('same-id', 'draft in one');
      configureSpaceStorage({ homeId: 'space-two' });
      writeDraft('same-id', 'draft in two');
      flushDrafts();

      expect(JSON.parse(localStorage.getItem('kiki.space.space-one.kiki.drafts') ?? '{}')).toEqual({ 'same-id': 'draft in one' });
      expect(JSON.parse(localStorage.getItem('kiki.space.space-two.kiki.drafts') ?? '{}')).toEqual({ 'same-id': 'draft in two' });
    } finally {
      configureSpaceStorage(null);
    }
  });

  it('isolates in-memory drafts, composer chrome, history, and lazy disk hydration across in-place main <-> remote space switches', () => {
    localStorage.clear();
    resetComposerMemoryForTests();
    resetInputHistoryForTests();
    const remoteSpace = { homeId: 'remote:srv-42' };
    try {
      // Pre-seed persisted drafts in remote space before main hydrates.
      localStorage.setItem(
        'kiki.space.remote:srv-42.kiki.drafts',
        JSON.stringify({ new: 'persisted remote new', 'shared-sess': 'persisted remote shared' }),
      );
      localStorage.setItem(
        'kiki.space.remote:srv-42.kiki.composerStates',
        JSON.stringify({ new: { modelOverride: 'remote/model' } }),
      );

      // Hydrate and edit in main space (zero reload, pending flush still in flight).
      configureSpaceStorage(null);
      expect(readDraft('new')).toBe('');
      writeDraft('new', 'main unsent new');
      writeDraft('shared-sess', 'main unsent shared');
      writeComposerState('new', emptyState({
        attachments: [{ kind: 'file', path: 'main.ts', name: 'main.ts', isDir: false }],
        modelOverride: 'main/model',
        permissionMode: 'yolo',
      }));
      writeComposerState('shared-sess', emptyState({ modelOverride: 'main/shared-model' }));
      pushInputHistory('new', 'main prompt');
      const mainFlight = beginPendingSubmissionFlight('shared-sess', {
        scope: 'main-scope',
        connectionScopeId: 'conn-main',
        payload: '["main unsent shared"]',
        key: 'k-main',
        draftText: 'main unsent shared',
      });

      // Switch in-place to remote space without flushing or reloading.
      configureSpaceStorage(remoteSpace);

      // Remote space must lazily hydrate its own persisted drafts and never see main's in-memory state.
      expect(readDraft('new')).toBe('persisted remote new');
      expect(readDraft('shared-sess')).toBe('persisted remote shared');
      expect(readComposerState('new')).toEqual({
        modelOverride: 'remote/model',
        effortOverride: undefined,
        modelChoice: undefined,
        effortChoice: undefined,
        modelSwitchMode: undefined,
      });
      expect(readComposerState('shared-sess')).toEqual({});
      expect(readInputHistory('new')).toEqual([]);
      expect(isPendingSubmissionInFlight('shared-sess')).toBe(false);

      // Clearing/editing in remote space must not mutate main's in-memory state.
      writeDraft('new', '');
      writeDraft('shared-sess', 'edited remote shared');
      clearComposerState('new');
      writeComposerState('shared-sess', emptyState({ modelOverride: 'remote/shared-model' }));
      pushInputHistory('new', 'remote prompt');

      // Finishing main's in-flight submission while remote is active settles main's flight cleanly.
      finishPendingSubmissionFlight('shared-sess', mainFlight.generation);

      // Delayed timer flush persists each space's pending writes to its originating storage key.
      vi.advanceTimersByTime(400);
      expect(JSON.parse(localStorage.getItem('kiki.drafts') ?? '{}')).toEqual({
        new: 'main unsent new',
        'shared-sess': 'main unsent shared',
      });
      expect(JSON.parse(localStorage.getItem('kiki.space.remote:srv-42.kiki.drafts') ?? '{}')).toEqual({
        'shared-sess': 'edited remote shared',
      });

      // Switching back to main restores main's untouched in-memory draft, chrome, and history.
      configureSpaceStorage(null);
      expect(readDraft('new')).toBe('main unsent new');
      expect(readDraft('shared-sess')).toBe('main unsent shared');
      expect(readComposerState('new')).toMatchObject({
        attachments: [{ kind: 'file', path: 'main.ts', name: 'main.ts', isDir: false }],
        modelOverride: 'main/model',
        permissionMode: 'yolo',
      });
      expect(readComposerState('shared-sess').modelOverride).toBe('main/shared-model');
      expect(readInputHistory('new')).toEqual(['main prompt']);
      expect(isPendingSubmissionInFlight('shared-sess')).toBe(false);
      expect(readPendingSubmission('shared-sess')).toMatchObject({ key: 'k-main', scope: 'main-scope' });

      // clearStoredDrafts in remote must not cancel a newly pending draft captured for main.
      writeDraft('new', 'main pending again');
      configureSpaceStorage(remoteSpace);
      clearStoredDrafts();
      vi.advanceTimersByTime(400);
      expect(JSON.parse(localStorage.getItem('kiki.drafts') ?? '{}')).toMatchObject({
        new: 'main pending again',
      });
      expect(localStorage.getItem('kiki.space.remote:srv-42.kiki.drafts')).toBeNull();
    } finally {
      configureSpaceStorage(null);
      resetComposerMemoryForTests();
      resetInputHistoryForTests();
    }
  });

  it('does not resurrect cleared or deleted drafts on a late timer', () => {
    writeDraft('one', 'discarded');
    clearStoredDrafts();
    vi.runAllTimers();
    expect(localStorage.getItem('kiki.drafts')).toBeNull();
    writeDraft('one', 'kept');
    writeDraft('one', '');
    flushDrafts();
    expect(localStorage.getItem('kiki.drafts')).toBeNull();
  });

  it('isolates /h/:homeId and /p/:connectionId drafts, composer state, and recovery on identical session IDs without mutating global configureSpaceStorage', () => {
    configureSpaceStorage(null);
    const mainKey = qualifyPlaceDraftKey('local', 'shared-sess');
    const childKey = qualifyPlaceDraftKey('local:h-niatavern01', 'shared-sess');
    const remoteKey = qualifyPlaceDraftKey('remote:mac-1', 'shared-sess');

    expect(mainKey).toBe('shared-sess');
    expect(childKey).toBe('@space:h-niatavern01/shared-sess');
    expect(remoteKey).toBe('@space:remote:mac-1/shared-sess');

    writeDraft(mainKey, 'main draft text');
    writeDraft(childKey, 'siyu child draft text');
    writeDraft(remoteKey, 'mac remote draft text');
    flushDrafts();

    writeComposerState(mainKey, emptyState({ modelOverride: 'axon/main-model' }));
    writeComposerState(childKey, emptyState({ modelOverride: 'axon/siyu-model' }));
    pushInputHistory(mainKey, 'main history 1');
    pushInputHistory(childKey, 'siyu history 1');
    preserveSubmission({
      sessionId: childKey,
      agentId: 'main',
      promptId: 'msg-child-1',
      content: [{ type: 'text', text: 'unconfirmed child prompt' }],
      createdAt: new Date().toISOString(),
    });

    // Global storage namespace remains main (`null`), yet each target writes its own isolated key!
    expect(JSON.parse(localStorage.getItem('kiki.drafts') ?? '{}')).toEqual({
      'shared-sess': 'main draft text',
    });
    expect(JSON.parse(localStorage.getItem('kiki.space.h-niatavern01.kiki.drafts') ?? '{}')).toEqual({
      'shared-sess': 'siyu child draft text',
    });
    expect(JSON.parse(localStorage.getItem('kiki.space.remote:mac-1.kiki.drafts') ?? '{}')).toEqual({
      'shared-sess': 'mac remote draft text',
    });

    expect(readDraft(mainKey)).toBe('main draft text');
    expect(readDraft(childKey)).toBe('siyu child draft text');
    expect(readDraft(remoteKey)).toBe('mac remote draft text');
    expect(readComposerState(mainKey).modelOverride).toBe('axon/main-model');
    expect(readComposerState(childKey).modelOverride).toBe('axon/siyu-model');
    expect(readInputHistory(mainKey)).toEqual(['main history 1']);
    expect(readInputHistory(childKey)).toEqual(['siyu history 1']);
    expect(readUnconfirmedSubmissions(mainKey, 'main')).toEqual([]);
    expect(readUnconfirmedSubmissions(childKey, 'main')).toHaveLength(1);

    // Clearing child draft leaves main's identical session ID completely intact!
    writeDraft(childKey, '');
    clearComposerState(childKey);
    forgetUnconfirmedSubmission(childKey, 'msg-child-1', 'main');
    flushDrafts();
    expect(readDraft(mainKey)).toBe('main draft text');
    expect(readComposerState(mainKey).modelOverride).toBe('axon/main-model');
    expect(readDraft(childKey)).toBe('');
  });
});

describe('per-session composer state (memory-only)', () => {
  beforeEach(() => {
    resetComposerMemoryForTests();
  });

  it('returns an empty object for an unseen session', () => {
    expect(readComposerState('s-unseen')).toEqual({});
  });

  it('round-trips attachments and pill overrides per session', () => {
    const attachments: ComposerAttachment[] = [
      { kind: 'file', path: 'src/app.ts', name: 'app.ts', isDir: false },
    ];
    const state = emptyState({
      attachments,
      permissionMode: 'auto' as PermissionMode,
      planMode: true,
      planGate: 'gated' as const,
      goalObjective: 'ship the fix',
      modelOverride: 'kimi/k2',
      effortOverride: 'high',
    });
    writeComposerState('s1', state);
    expect(readComposerState('s1')).toEqual(state);

    writeComposerState('s2', emptyState({ planMode: true }));
    expect(readComposerState('s1').permissionMode).toBe('auto');
    expect(readComposerState('s2').planMode).toBe(true);
  });

  it('keeps unsent annotations when leaving and reopening a session, without leaking to another', () => {
    const first = addAnnotation([], 'selected source', 'first comment');
    writeComposerState('session-a', emptyState({ annotations: first }));

    const second = addAnnotation([], 'other source', 'other comment');
    writeComposerState('session-b', emptyState({ annotations: second }));
    expect(readComposerState('session-b').annotations).toEqual(second);

    const restored = readComposerState('session-a').annotations ?? [];
    expect(restored).toEqual(first);
    writeComposerState('session-a', emptyState({ annotations: removeAnnotation(restored, first[0]!.id) }));
    expect(readComposerState('session-a').annotations).toEqual([]);
    expect(readComposerState('session-b').annotations).toEqual(second);

    resetComposerMemoryForTests();
    expect(readComposerState('session-a').annotations).toBeUndefined();
  });

  it('clears one session without touching its neighbours', () => {
    writeComposerState('s1', emptyState({ permissionMode: 'yolo' }));
    writeComposerState('s2', emptyState({ permissionMode: 'manual' }));
    clearComposerState('s1');
    expect(readComposerState('s1')).toEqual({});
    expect(readComposerState('s2').permissionMode).toBe('manual');
  });

  it('persists scalar model and effort overrides across memory resets without persisting permissions, attachments or annotations', () => {
    const attachments: ComposerAttachment[] = [
      { kind: 'file', path: 'src/app.ts', name: 'app.ts', isDir: false },
      {
        kind: 'image',
        name: 'example.png',
        mediaType: 'image/png',
        data: 'aW1hZ2U=',
        size: 5,
        previewUrl: 'data:image/png;base64,aW1hZ2U=',
      },
    ];
    writeComposerState('s1', emptyState({
      attachments,
      annotations: addAnnotation([], 'selected source', 'private comment'),
      permissionMode: 'auto',
      planMode: true,
      planGate: 'gated',
      goalObjective: 'dangerous target',
      modelOverride: 'kimi/k2',
      effortOverride: 'high',
    }));
    expect(JSON.parse(localStorage.getItem('kiki.composerStates') ?? '{}')).toEqual({
      s1: { modelOverride: 'kimi/k2', effortOverride: 'high' },
    });

    // Reset memory as if app rebooted / reloaded
    resetComposerMemoryForTests();

    const restored = readComposerState('s1');
    expect(restored.modelOverride).toBe('kimi/k2');
    expect(restored.effortOverride).toBe('high');
    expect(restored.permissionMode).toBeUndefined();
    expect(restored.planMode).toBeUndefined();
    expect(restored.planGate).toBeUndefined();
    expect(restored.goalObjective).toBeUndefined();
    expect(restored.attachments).toBeUndefined();
    expect(restored.annotations).toBeUndefined();
  });

  it('ignores malformed stored scalars and removes non-whitelisted fields when updating a neighbour', () => {
    localStorage.setItem('kiki.composerStates', JSON.stringify({
      malformed: { modelOverride: 7, effortOverride: { value: 'high' } },
      previous: { modelOverride: 'fixture/model', permissionMode: 'yolo', attachments: [{ data: 'base64' }] },
    }));
    expect(readComposerState('malformed')).toEqual({});
    expect(readComposerState('previous')).toEqual({ modelOverride: 'fixture/model', effortOverride: undefined, modelChoice: undefined, effortChoice: undefined, modelSwitchMode: undefined });
    writeComposerState('next', emptyState({ effortOverride: 'high' }));
    expect(JSON.parse(localStorage.getItem('kiki.composerStates') ?? '{}')).toEqual({
      previous: { modelOverride: 'fixture/model' }, next: { effortOverride: 'high' },
    });
  });

  it('round-trips and clears persisted /new draft settings', () => {
    writeNewSessionDraft({
      workspaceId: 'wd-1',
      cwd: '/path/to/work',
      profile: 'agent',
      modelOverride: 'kimi/k2',
      effortOverride: 'medium',
    });
    expect(readNewSessionDraft()).toEqual({
      workspaceId: 'wd-1',
      cwd: '/path/to/work',
      profile: 'agent',
      modelOverride: 'kimi/k2',
      effortOverride: 'medium',
    });
    clearNewSessionDraft();
    expect(readNewSessionDraft()).toEqual({});
  });
});

describe('persisted /new draft scalars', () => {
  it('round-trips a file-backed execution without registering a profile or losing explicit overrides', () => {
    const selection = { executor: 'example-acp', profile_file: '/workspace/example/profile.md', overrides: { model: 'example/model', thinking: null, allow_kiki_subagents: false } };
    const choice = executionChoice(selection);
    writeNewSessionDraft({ execution: choice });
    resetComposerMemoryForTests();
    expect(readNewSessionDraft().execution).toEqual(choice);
    expect(executionSelectionOf(choice)).toEqual(selection);
    expect(isBareExternalChoice(choice)).toBe(false);
    expect(sendsLegacyControl(choice, 'permission_mode', false)).toBe(false);
    expect(sendsLegacyControl(choice, 'permission_mode', true)).toBe(true);
    expect(sendsLegacyControl(choice, 'thinking', false)).toBe(false);
    expect(sameExecutionChoice(choice, { ...choice, profile_file: '/workspace/example/other.md' })).toBe(false);
  });

  it('does not restore malformed or conflicting execution sources', () => {
    localStorage.setItem('kiki.newSessionDraft', JSON.stringify({ execution: { executor: 'native', profile: 'agent', profile_file: '/workspace/example/profile.md' } }));
    expect(readNewSessionDraft().execution).toBeUndefined();
    localStorage.setItem('kiki.newSessionDraft', JSON.stringify({ execution: { executor: 'example-acp', overrides: { thinking: 123 } } }));
    expect(readNewSessionDraft().execution).toBeUndefined();
  });

  it('restores a bare engine and explicit engine overrides without native defaults', () => {
    const execution = { executor: 'claude-acp', profile: undefined, profile_file: undefined, overrides: { model: 'vendor/model-id', thinking: null } };
    writeNewSessionDraft({ execution });
    expect(readNewSessionDraft().execution).toEqual(execution);
    localStorage.setItem('kiki.newSessionDraft', JSON.stringify({ execution: { executor: 42 } }));
    expect(readNewSessionDraft().execution).toBeUndefined();
  });

  it('restores a draft that runs a profile file, and refuses one that also names a profile', () => {
    const execution = { executor: 'native', profile: undefined, profile_file: '/home/dev/profiles/research.md', overrides: undefined };
    writeNewSessionDraft({ execution });
    expect(readNewSessionDraft().execution).toEqual(execution);
    localStorage.setItem('kiki.newSessionDraft', JSON.stringify({
      execution: { executor: 'native', profile: 'agent', profile_file: '/home/dev/profiles/research.md' },
    }));
    expect(readNewSessionDraft().execution).toBeUndefined();
  });

  const draft = {
    workspaceId: 'wd-1',
    cwd: '/workspace/example',
    profile: 'workspace-main',
    modelOverride: 'provider/example',
    effortOverride: 'high',
    modelFromProfile: true,
    effortFromProfile: false,
    prefillSource: JSON.stringify(['wd-1', 'workspace-main', 'entry-fixture']),
    dismissedPersonaSource: JSON.stringify(['assistant-persona', 'entry-fixture']),
  };
  const transientState = {
    permissionMode: 'yolo',
    planMode: true,
    planGate: 'gated',
    goalObjective: 'Do not restore this objective',
    base64: 'aW1hZ2U=',
    attachments: [{
      kind: 'image',
      name: 'example.png',
      mediaType: 'image/png',
      data: 'aW1hZ2U=',
      size: 5,
      previewUrl: 'data:image/png;base64,aW1hZ2U=',
    }],
  };

  it.each([
    [true, true],
    [false, false],
    [true, false],
    [false, true],
  ])('round-trips modelFromProfile=%s and effortFromProfile=%s independently', (modelFromProfile, effortFromProfile) => {
    const expected = { ...draft, modelFromProfile, effortFromProfile };
    writeNewSessionDraft(expected);
    expect(JSON.parse(localStorage.getItem('kiki.newSessionDraft') ?? '{}')).toEqual(expected);

    resetComposerMemoryForTests();
    resetDraftMemoryForTests();
    expect(readNewSessionDraft()).toEqual(expected);
    clearNewSessionDraft();
    expect(localStorage.getItem('kiki.newSessionDraft')).toBeNull();
    expect(readNewSessionDraft()).toEqual({});
  });

  it('writes only the scalar whitelist, excluding permissions, modes, goal, and image payloads', () => {
    const state = { ...draft, ...transientState };
    writeNewSessionDraft(state);

    expect(JSON.parse(localStorage.getItem('kiki.newSessionDraft') ?? '{}')).toEqual(draft);
    expect(readNewSessionDraft()).toEqual(draft);
  });

  it('reads only the scalar whitelist even if storage contains transient controls and base64', () => {
    localStorage.setItem('kiki.newSessionDraft', JSON.stringify({ ...draft, ...transientState }));

    expect(readNewSessionDraft()).toEqual(draft);
  });

  it('does not coerce non-boolean source markers into profile provenance', () => {
    localStorage.setItem('kiki.newSessionDraft', JSON.stringify({
      ...draft,
      modelFromProfile: 'true',
      effortFromProfile: 1,
      prefillSource: { workspace: 'wd-1' },
      dismissedPersonaSource: 1,
    }));

    expect(readNewSessionDraft()).toEqual({
      ...draft,
      modelFromProfile: undefined,
      effortFromProfile: undefined,
      prefillSource: undefined,
      dismissedPersonaSource: undefined,
    });
  });
});

describe('restorePromptToDraft', () => {
  beforeEach(() => {
    resetDraftMemoryForTests();
    resetComposerMemoryForTests();
  });

  it('merges interrupted text and original media with an existing draft without replacing composer controls', () => {
    writeDraft('s1', 'new follow-up');
    const previous = emptyState({
      attachments: [{ kind: 'file', path: 'new.ts', name: 'new.ts', isDir: false }],
      annotations: addAnnotation([], 'source', 'comment'), quote: 'unsent quote', permissionMode: 'manual',
      planMode: true, planGate: 'gated', goalObjective: 'goal', modelOverride: 'fixture/model', effortOverride: 'high',
    });
    writeComposerState('s1', previous);
    const image = { type: 'image' as const, source: { kind: 'url' as const, url: 'https://example.com/original.png' } };
    const file = { type: 'file' as const, file_id: 'original-file', name: 'original.pdf', media_type: 'application/pdf', size: 42 };
    const listener = vi.fn();
    const unsubscribe = subscribeDraftAppends(listener);
    try {
      restorePromptToDraft('s1', [{ type: 'text', text: 'interrupted' }, image, file]);
      const restored = [{ kind: 'retained', name: 'image', content: image }, { kind: 'retained', name: 'original.pdf', content: file }];
      expect(readDraft('s1')).toBe('new follow-up\n\ninterrupted');
      expect(readComposerState('s1')).toEqual({ ...previous, attachments: [...previous.attachments, ...restored] });
      expect(listener).toHaveBeenCalledExactlyOnceWith('s1', restored);
      expect(readDraft('s2')).toBe('');
      expect(readComposerState('s2')).toEqual({});
      flushDrafts();
      expect(localStorage.getItem('kiki.drafts')).not.toContain('original-file');
      expect(localStorage.getItem('kiki.composerStates')).not.toContain('original-file');
    } finally {
      unsubscribe();
    }
  });

  it('restores a media-only interruption without changing an existing text draft', () => {
    writeDraft('s1', 'new follow-up');
    const file = { type: 'file' as const, file_id: 'original-file', name: 'original-file', media_type: 'text/plain', size: 1 };
    restorePromptToDraft('s1', [file]);
    expect(readDraft('s1')).toBe('new follow-up');
    expect(readComposerState('s1').attachments).toEqual([{ kind: 'retained', name: 'original-file', content: file }]);
  });
});

describe('appendToDraft', () => {
  beforeEach(() => {
    resetDraftMemoryForTests();
  });

  it('appends to an empty draft verbatim and notifies subscribers', () => {
    const seen: string[] = [];
    const unsubscribe = subscribeDraftAppends((sessionId) => { seen.push(sessionId); });
    appendToDraft('s1', '@src/app.ts');
    expect(readDraft('s1')).toBe('@src/app.ts');
    expect(seen).toEqual(['s1']);
    unsubscribe();
  });

  it('separates from a non-empty draft with a single space', () => {
    writeDraft('s1', 'look at this');
    appendToDraft('s1', '@src/app.ts');
    expect(readDraft('s1')).toBe('look at this @src/app.ts');
    appendToDraft('s1', '@src/boot.ts');
    expect(readDraft('s1')).toBe('look at this @src/app.ts @src/boot.ts');
  });

  it('does not double-separate after trailing whitespace and ignores empty text', () => {
    writeDraft('s1', 'trailing ');
    appendToDraft('s1', '@x.ts');
    expect(readDraft('s1')).toBe('trailing @x.ts');
    appendToDraft('s1', '');
    expect(readDraft('s1')).toBe('trailing @x.ts');
  });

  it('unsubscribed listeners stop firing', () => {
    const seen: string[] = [];
    const unsubscribe = subscribeDraftAppends((sessionId) => { seen.push(sessionId); });
    unsubscribe();
    appendToDraft('s1', '@x.ts');
    expect(seen).toEqual([]);
  });
});

describe('recoverSubmittedDraft', () => {
  beforeEach(() => {
    resetDraftMemoryForTests();
    resetComposerMemoryForTests();
  });

  it('recovers only an empty draft, preserves chrome, and notifies with attachments', () => {
    const attachment: ComposerAttachment = { kind: 'file', path: 'submitted.md', name: 'submitted.md', isDir: false };
    const controls = emptyState({
      permissionMode: 'auto' as PermissionMode,
      planMode: true,
      planGate: 'gated',
      goalObjective: 'keep this goal',
      modelOverride: 'fixture/model',
      effortOverride: 'high',
    });
    writeComposerState('recover', controls);
    const listener = vi.fn();
    const unsubscribe = subscribeDraftAppends(listener);
    try {
      expect(recoverSubmittedDraft('recover', 'submitted prompt', [attachment])).toBe(true);
      expect(readDraft('recover')).toBe('submitted prompt');
      expect(readComposerState('recover')).toEqual({ ...controls, attachments: [attachment] });
      expect(listener).toHaveBeenCalledExactlyOnceWith('recover', [attachment]);

      writeDraft('recover', 'newer mounted draft');
      expect(recoverSubmittedDraft('recover', 'stale submitted prompt', [attachment])).toBe(false);
      expect(readDraft('recover')).toBe('newer mounted draft');
      expect(readComposerState('recover')).toEqual({ ...controls, attachments: [attachment] });
      expect(listener).toHaveBeenCalledTimes(1);

      const occupied = emptyState({ attachments: [attachment], permissionMode: 'manual' as PermissionMode, planMode: false });
      writeComposerState('occupied', occupied);
      expect(recoverSubmittedDraft('occupied', 'should not replace attachment', [])).toBe(false);
      expect(readDraft('occupied')).toBe('');
      expect(readComposerState('occupied')).toEqual(occupied);
      expect(listener).toHaveBeenCalledTimes(1);
    } finally {
      unsubscribe();
    }
  });
});

describe('per-session input history (memory-only)', () => {
  beforeEach(() => {
    resetInputHistoryForTests();
  });

  it('appends newest-last and ignores empty text', () => {
    pushInputHistory('s1', 'first');
    pushInputHistory('s1', '  second  ');
    pushInputHistory('s1', '');
    pushInputHistory('s1', '   ');
    expect(readInputHistory('s1')).toEqual(['first', 'second']);
  });

  it('scopes entries per key and dedupes a consecutive repeat', () => {
    pushInputHistory('s1', 'same');
    pushInputHistory('s1', 'same');
    pushInputHistory('s2', 'same');
    expect(readInputHistory('s1')).toEqual(['same']);
    expect(readInputHistory('s2')).toEqual(['same']);
    // A non-consecutive repeat is a new entry.
    pushInputHistory('s1', 'other');
    pushInputHistory('s1', 'same');
    expect(readInputHistory('s1')).toEqual(['same', 'other', 'same']);
  });

  it('drops the oldest entries past the cap', () => {
    for (let index = 0; index < INPUT_HISTORY_LIMIT + 5; index += 1) {
      pushInputHistory('s1', `prompt ${index}`);
    }
    const list = readInputHistory('s1');
    expect(list).toHaveLength(INPUT_HISTORY_LIMIT);
    expect(list[0]).toBe('prompt 5');
    expect(list.at(-1)).toBe(`prompt ${INPUT_HISTORY_LIMIT + 4}`);
  });
});


describe('unacknowledged submissions', () => {
  beforeEach(() => { localStorage.clear(); configureSpaceStorage(null); });
  afterEach(() => { configureSpaceStorage(null); });
  const input = (promptId: string) => ({ sessionId: 'session-example', agentId: 'main', promptId,
    content: [{ type: 'text' as const, text: `saved ${promptId}` }, { type: 'image' as const, source: { kind: 'base64' as const, media_type: 'image/png', data: 'AAAA' } }],
    createdAt: '2026-01-01T00:00:00Z' });
  it('persists synchronously across render failure/reload with text, media and order, and never resends', () => {
    const ack = preserveSubmission(input('one'));
    preserveSubmission(input('two'));
    resetDraftMemoryForTests();
    expect(readUnconfirmedSubmissions('session-example')).toEqual([input('one'), input('two')]);
    ack.acknowledge();
    expect(readUnconfirmedSubmissions('session-example')).toEqual([input('two')]);
    forgetUnconfirmedSubmission('session-example', 'two');
    expect(readUnconfirmedSubmissions('session-example')).toEqual([]);
  });
  it('deduplicates a manual same-identity retry and binds a late ack to its original space', () => {
    configureSpaceStorage({ homeId: 'space-one' });
    const ack = preserveSubmission(input('one'));
    preserveSubmission(input('one'));
    expect(readUnconfirmedSubmissions('session-example')).toHaveLength(1);
    configureSpaceStorage({ homeId: 'space-two' });
    preserveSubmission(input('one'));
    ack.acknowledge();
    expect(readUnconfirmedSubmissions('session-example')).toHaveLength(1);
    configureSpaceStorage({ homeId: 'space-one' });
    expect(readUnconfirmedSubmissions('session-example')).toEqual([]);
  });
  it('reports unavailable backup without refusing submission, and cleanup cannot turn an ack into failure', () => {
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota'); });
    const degraded = preserveSubmission(input('one'));
    expect(degraded.persisted).toBe(false);
    expect(degraded.acknowledge).not.toThrow();
    spy.mockRestore();
    const ack = preserveSubmission(input('one'));
    expect(ack.persisted).toBe(true);
    const cleanup = vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => { throw new Error('quota'); });
    expect(ack.acknowledge).not.toThrow();
    cleanup.mockRestore();
  });
  it('keeps an explicitly non-persistent submission only in caller memory', () => {
    localStorage.clear();
    const temporary = preserveSubmission(input('temporary'), { persist: false });
    expect(temporary.persisted).toBe(false);
    expect(readUnconfirmedSubmissions('session-example')).toEqual([]);
    expect(temporary.acknowledge).not.toThrow();
    expect(readUnconfirmedSubmissions('session-example')).toEqual([]);
  });

  it('retains in-flight pending submission latches across edits and settles untrimmed drafts cleanly', () => {
    resetDraftMemoryForTests();
    resetComposerMemoryForTests();
    const events: string[] = [];
    const unsubscribe = subscribePendingSubmissions((sessionId) => events.push(sessionId));
    try {
      writeDraft('target-a', 'send this\n');
      const flight1 = beginPendingSubmissionFlight('target-a', {
        scope: 'scope-a',
        connectionScopeId: 'conn-1',
        payload: '["send this"]',
        key: 'k1',
        draftText: 'send this\n',
      });
      expect(isPendingSubmissionInFlight('target-a', 'scope-a')).toBe(true);
      expect(isPendingSubmissionInFlight('target-a', 'other-scope')).toBe(false);
      expect(settlePendingSubmission('target-a', 'k1')).toBe(true);
      finishPendingSubmissionFlight('target-a', flight1.generation);
      expect(isPendingSubmissionInFlight('target-a', 'scope-a')).toBe(false);
      expect(readDraft('target-a')).toBe('');
      expect(readPendingSubmission('target-a')).toBeUndefined();

      writeDraft('target-b', 'first');
      const flight2 = beginPendingSubmissionFlight('target-b', {
        scope: 'scope-b',
        connectionScopeId: 'conn-1',
        payload: '["first"]',
        key: 'k2',
        draftText: 'first',
      });
      invalidatePendingSubmissionRetry('target-b');
      expect(isPendingSubmissionInFlight('target-b', 'scope-b')).toBe(true);
      writeDraft('target-b', 'edited while sending');
      expect(settlePendingSubmission('target-b', 'k2')).toBe(false);
      finishPendingSubmissionFlight('target-b', flight2.generation);
      expect(isPendingSubmissionInFlight('target-b', 'scope-b')).toBe(false);
      expect(readDraft('target-b')).toBe('edited while sending');
      expect(events.length).toBeGreaterThanOrEqual(4);
    } finally {
      unsubscribe();
    }
  });

  it('isolates unconfirmed submissions by agentId so subagent sends never leak into main recovery', () => {
    preserveSubmission({
      sessionId: 'session-iso',
      agentId: 'main',
      promptId: 'shared-id',
      content: [{ type: 'text', text: 'main prompt' }],
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    preserveSubmission({
      sessionId: 'session-iso',
      agentId: 'sub-1',
      promptId: 'shared-id',
      content: [{ type: 'text', text: 'subagent prompt' }],
      createdAt: '2026-01-01T00:00:01.000Z',
    });

    expect(readUnconfirmedSubmissions('session-iso', 'main').map((item) => item.agentId)).toEqual(['main']);
    expect(readUnconfirmedSubmissions('session-iso', 'sub-1').map((item) => item.agentId)).toEqual(['sub-1']);

    forgetUnconfirmedSubmission('session-iso', 'shared-id', 'sub-1');
    expect(readUnconfirmedSubmissions('session-iso', 'sub-1')).toEqual([]);
    expect(readUnconfirmedSubmissions('session-iso', 'main').map((item) => item.promptId)).toEqual(['shared-id']);

    forgetUnconfirmedSubmission('session-iso', 'shared-id', 'main');
    expect(readUnconfirmedSubmissions('session-iso')).toEqual([]);
  });

  it('resolves active draft keys for main, branch, and subagent targets and appends attachments', () => {
    expect(resolveActiveDraftKey('local', 'sess-1')).toBe('sess-1');
    expect(resolveActiveDraftKey('local', 'sess-1', 'main')).toBe('sess-1');
    expect(resolveActiveDraftKey('local', 'sess-1', 'branch-1')).toBe(JSON.stringify(['local', 'sess-1', 'branch-1']));
    expect(resolveActiveDraftKey(undefined, 'sess-1', 'sub-1')).toBe(JSON.stringify(['', 'sess-1', 'sub-1']));
    expect(resolveActiveDraftKey('', 'sess-1', 'sub-1')).toBe(JSON.stringify(['', 'sess-1', 'sub-1']));
    expect(agentDraftKey(undefined, 'sess-1', 'sub-1')).toBe(JSON.stringify(['', 'sess-1', 'sub-1']));
    expect(agentDraftKey('', 'sess-1', 'main')).toBe('sess-1');
    expect(resolveActiveDraftKey('local', 'sess-1', '/s/sess-1/agent/sub-2')).toBe(
      JSON.stringify(['local', 'sess-1', 'sub-2']),
    );
    expect(resolveActiveDraftKey('remote-1', 'sess-1', '/p/conn-1/s/sess-1/agent/sub-2')).toBe(
      JSON.stringify(['remote-1', 'sess-1', 'sub-2']),
    );
    expect(resolveActiveDraftKey('local', 'sess-1', '/s/other-sess/agent/sub-2')).toBe('sess-1');

    const childKey = resolveActiveDraftKey('local', 'sess-1', 'sub-2')!;
    const received: Array<{ key: string; attachments?: readonly ComposerAttachment[] }> = [];
    const unsubscribe = subscribeDraftAppends((key, attachments) => {
      received.push({ key, attachments });
    });
    try {
      const img: ComposerAttachment = {
        kind: 'image',
        name: 'shot-annotated.png',
        mediaType: 'image/png',
        data: 'AAAA',
        size: 3,
        previewUrl: 'data:image/png;base64,AAAA',
      };
      expect(appendAttachmentToDraft(childKey, img)).toEqual({ added: true });
      expect(readComposerState(childKey).attachments).toEqual([img]);
      expect(received).toEqual([{ key: childKey, attachments: [img] }]);
    } finally {
      unsubscribe();
      clearComposerState(childKey);
    }
  });

  it('preserves audio content parts when restoring interrupted prompts to draft', () => {
    resetDraftMemoryForTests();
    resetComposerMemoryForTests();
    restorePromptToDraft('sess-audio', [
      { type: 'text', text: 'listen to this' },
      { type: 'audio', source: { kind: 'file', file_id: 'aud_1' }, name: 'voice.ogg' },
    ]);
    expect(readDraft('sess-audio')).toBe('listen to this');
    expect(readComposerState('sess-audio').attachments).toEqual([
      {
        kind: 'retained',
        name: 'voice.ogg',
        content: { type: 'audio', source: { kind: 'file', file_id: 'aud_1' }, name: 'voice.ogg' },
      },
    ]);
    clearComposerState('sess-audio');
  });

  it('tracks in-flight submission preservation until releaseFlight or acknowledge', () => {
    const p1 = preserveSubmission(
      { sessionId: 'sess-flight', agentId: 'main', promptId: 'p-flight-1', content: [{ type: 'text', text: 'hello' }], createdAt: '2026-01-01T00:00:00Z' },
      { inFlight: true },
    );
    expect(isSubmissionInFlight('sess-flight', 'p-flight-1', 'main')).toBe(true);
    expect(readUnconfirmedSubmissions('sess-flight', 'main')).toHaveLength(1);
    p1.releaseFlight();
    expect(isSubmissionInFlight('sess-flight', 'p-flight-1', 'main')).toBe(false);
    expect(readUnconfirmedSubmissions('sess-flight', 'main')).toHaveLength(1);
    p1.acknowledge();
    expect(readUnconfirmedSubmissions('sess-flight', 'main')).toHaveLength(0);

    const p2 = preserveSubmission(
      { sessionId: 'sess-flight', agentId: 'main', promptId: 'p-flight-2', content: [{ type: 'text', text: 'hello 2' }], createdAt: '2026-01-01T00:00:01Z' },
      { inFlight: true },
    );
    expect(isSubmissionInFlight('sess-flight', 'p-flight-2', 'main')).toBe(true);
    p2.acknowledge();
    expect(isSubmissionInFlight('sess-flight', 'p-flight-2', 'main')).toBe(false);
    expect(readUnconfirmedSubmissions('sess-flight', 'main')).toHaveLength(0);
  });
});

describe('restorePromptToDraft generated context', () => {
  beforeEach(() => {
    resetDraftMemoryForTests();
    resetComposerMemoryForTests();
  });

  it('restores user text while removing only generated context spans', () => {
    const userText = 'retry /s/session_user';
    const generated = '\n\n<thread_refs>generated</thread_refs>';
    const text = userText + generated;
    restorePromptToDraft('s1', [{
      type: 'text',
      text,
      presentation: { spans: [{ start: userText.length, end: text.length, kind: 'context' }] },
    }]);
    expect(readDraft('s1')).toBe(userText);
  });
});
