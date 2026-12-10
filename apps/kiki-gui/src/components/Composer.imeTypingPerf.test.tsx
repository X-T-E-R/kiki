// @vitest-environment jsdom

import React, { act, Profiler, startTransition, Suspense, use, useMemo, useState, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  clearStoredDrafts,
  flushDrafts,
  readDraft,
  resetDraftMemoryForTests,
  writeDraft,
} from '@kiki/session-core/composer';
import {
  createViewState,
  interactiveInputRemainingMs,
  markInteractiveInputActive,
  projectAgentTranscriptView,
  type Block,
  type SessionController,
  type SessionViewState,
} from '@kiki/session-core/session';
import type { AgentTranscriptSnapshot } from '@kiki/transcript';
import { writeSettings } from '@kiki/session-core/settings';
import { I18nProvider } from '../i18n';
import { useConnection } from '../state/connection';
import { createConnectedTranscriptFixture } from '../test/connectedTranscriptFixture';
import { Composer, isSpecialSyntaxEdit } from './Composer';
import { ComposerCodeMirror } from './ComposerCodeMirror';
import { ComposerInput } from './ComposerInput';
import { useComposerWorking } from './composerWorking';
import type { ComposerInputHandle } from '../lib/composerInput';
import { isDeferrableStreamUpdate, useAgentTimeline } from './agent-workspace/useAgentTimeline';
import { useAgentWorkspaceCore } from './agent-workspace/useAgentWorkspaceCore';
import {
  composerInput,
  setComposerInputSelection,
  setComposerInputValue,
  type ComposerInputElement,
} from './composerInputTestUtils';

const connectedFixture = createConnectedTranscriptFixture();
const containers: HTMLDivElement[] = [];
const roots: Root[] = [];
const reactActEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean };

beforeAll(async () => {
  vi.stubGlobal('navigator', { language: 'zh-CN' });
  vi.stubGlobal('__KIKI_PROXY_TARGET__', 'http://127.0.0.1:58627');
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  await connectedFixture.start();
}, 30_000);

beforeEach(() => {
  resetDraftMemoryForTests();
  clearStoredDrafts();
  writeSettings({ sendShortcut: 'enter', draftPersistence: true });
});

afterEach(() => {
  vi.useRealTimers();
  act(() => {
    for (const root of roots.splice(0)) root.unmount();
  });
  for (const container of containers.splice(0)) container.remove();
  resetDraftMemoryForTests();
  clearStoredDrafts();
});

afterAll(async () => {
  await connectedFixture.close();
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = false;
  vi.unstubAllGlobals();
});

async function settle(ms = 30): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

async function renderConnected(root: Root, node: ReactNode): Promise<void> {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await connectedFixture.render(
    <QueryClientProvider client={queryClient}>
      {node}
    </QueryClientProvider>,
    async (wrapped) => {
      await act(async () => {
        root.render(
          <MemoryRouter>
            <I18nProvider>{wrapped}</I18nProvider>
          </MemoryRouter>,
        );
      });
    },
  );
}

function sendBtn(container: HTMLElement): HTMLButtonElement {
  const button = container.querySelector<HTMLButtonElement>('[data-send-timing-root] button');
  if (button === null) throw new Error('send button not found');
  return button;
}

describe('isSpecialSyntaxEdit', () => {
  it('stays false for plain prose edits in drafts that already contain file paths or earlier @ refs', () => {
    expect(
      isSpecialSyntaxEdit(
        '请看 C:/Users/foo/bar.ts 今天把',
        '请看 C:/Users/foo/bar.ts 今天把问',
        '请看 C:/Users/foo/bar.ts 今天把问'.length,
        false,
      ),
    ).toBe(false);

    expect(
      isSpecialSyntaxEdit(
        '查看 /api/v1/users 的返回结果',
        '查看 /api/v1/users 的返回结果正常吗',
        '查看 /api/v1/users 的返回结果正常吗'.length,
        false,
      ),
    ).toBe(false);

    expect(
      isSpecialSyntaxEdit(
        '@old-ref 请帮我看下',
        '@old-ref 请帮我看下这段逻辑',
        '@old-ref 请帮我看下这段逻辑'.length,
        false,
      ),
    ).toBe(false);

    expect(
      isSpecialSyntaxEdit(
        '打开 C:/Users/foo/b',
        '打开 C:/Users/foo/bar.ts',
        '打开 C:/Users/foo/bar.ts'.length,
        false,
      ),
    ).toBe(false);
  });

  it('returns true when the active edit creates, completes, or touches slash, mention, or ref syntax', () => {
    expect(isSpecialSyntaxEdit('', '/', 1, false)).toBe(true);
    expect(isSpecialSyntaxEdit('run /rev', 'run /revi', 9, false)).toBe(true);
    expect(isSpecialSyntaxEdit('run /review', 'run /review ', 12, false)).toBe(true);
    expect(isSpecialSyntaxEdit('ask @rev', 'ask @revi', 9, false)).toBe(true);
    expect(isSpecialSyntaxEdit('ask @agent', 'ask @agent ', 11, false)).toBe(true);
    expect(isSpecialSyntaxEdit('see ', 'see /s/session_123', 18, false)).toBe(true);
    expect(isSpecialSyntaxEdit('see ', 'see kiki://agents/reviewer', 26, false)).toBe(true);
    expect(isSpecialSyntaxEdit('plain', 'plainx', 6, true)).toBe(true);
  });
});

describe('Composer IME & typing hot-path performance', () => {
  it('performs zero Composer renders during Chinese IME composition and coalesces multi-char commits', async () => {
    const onChange = vi.fn();
    const onSend = vi.fn();
    let composerRenders = 0;

    const container = document.createElement('div');
    document.body.append(container);
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);

    const initialDraft = '请看下 C:/Users/foo/bar.ts ';
    let triggerParentRerender: (() => void) | null = null;
    function ParentRerenderHarness() {
      const [, setTick] = useState(0);
      triggerParentRerender = () => { setTick((n) => n + 1); };
      return (
        <Profiler
          id="composer"
          onRender={() => {
            composerRenders += 1;
          }}
        >
          <Composer
            busy={false}
            disabled={false}
            value={initialDraft}
            onChange={onChange}
            model={undefined}
            defaultModel={undefined}
            serverDefaultModel="fixture/kiki-pro"
            modelSource="server-default"
            agentProfileCatalogMode={{ mode: 'global' }}
            permissionMode="manual"
            planMode={false}
            efforts={undefined}
            effort={undefined}
            attachments={[]}
            onChangeAttachments={() => {}}
            onChangeModel={() => {}}
            onChangePermissionMode={() => {}}
            onChangePlanMode={() => {}}
            onChangeEffort={() => {}}
            onSend={onSend}
          />
        </Profiler>
      );
    }
    await renderConnected(root, <ParentRerenderHarness />);
    for (let i = 0; i < 4; i += 1) await settle();

    const input = composerInput(container);
    await act(async () => {
      input.focus();
      setComposerInputSelection(input, initialDraft.length);
    });
    composerRenders = 0;
    onChange.mockClear();

    // 1) Start Chinese Pinyin IME composition and emit multiple preedit updates.
    let remainingAfterStart = 0;
    await act(async () => {
      input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      remainingAfterStart = interactiveInputRemainingMs();
    });
    expect(remainingAfterStart).toBeGreaterThan(160);

    const preeditSteps = ['n', 'ni', 'nih', 'niha', 'nihao', 'nihaoshijie'];
    let remainingAfterUpdate = 0;
    const applyPreedit = async (preedit: string) => {
      await act(async () => {
        input.dispatchEvent(new CompositionEvent('compositionupdate', { bubbles: true, data: preedit }));
        remainingAfterUpdate = interactiveInputRemainingMs();
        setComposerInputValue(input, initialDraft + preedit);
        setComposerInputSelection(input, (initialDraft + preedit).length);
      });
    };
    for (const preedit of preeditSteps) {
      await applyPreedit(preedit);
    }

    expect(composerRenders).toBe(0);
    expect(onChange).not.toHaveBeenCalled();
    expect(remainingAfterUpdate).toBeGreaterThan(160);
    expect(input.value).toBe(`${initialDraft}nihaoshijie`);

    // Unrelated parent re-render during composition must never clobber CodeMirror preedit DOM.
    await act(async () => {
      triggerParentRerender?.();
    });
    expect(input.value).toBe(`${initialDraft}nihaoshijie`);

    // 2) Commit multi-character Chinese phrase: still coalesces behind 120ms timer (0 sync renders).
    composerRenders = 0;
    const committed = `${initialDraft}你好世界`;
    let remainingAfterEnd = 0;
    await act(async () => {
      setComposerInputValue(input, committed);
      setComposerInputSelection(input, committed.length);
      input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '你好世界' }));
      remainingAfterEnd = interactiveInputRemainingMs();
    });

    expect(composerRenders).toBe(0);
    expect(onChange).not.toHaveBeenCalled();
    expect(remainingAfterEnd).toBeGreaterThan(160);

    // 3) After the 120ms trailing coalesce window, one sync flushes the exact committed text.
    await settle(160);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith(committed);
    expect(composerRenders).toBeLessThanOrEqual(2);

    // 4) Undo restores pre-composition draft, redo restores committed Chinese text.
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true }));
    });
    expect(input.value).toBe(initialDraft);
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
    });
    expect(input.value).toBe(committed);

    // 5) Immediate send right after a fresh IME commit (0ms, before the 120ms coalesce timer) sends exact committed text.
    onChange.mockClear();
    const nextCommitted = `${committed}继续打字`;
    await act(async () => {
      input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      setComposerInputValue(input, nextCommitted);
      setComposerInputSelection(input, nextCommitted.length);
      input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '继续打字' }));
    });
    expect(onChange).not.toHaveBeenCalled(); // Still coalesced (not yet flushed!)
    expect(sendBtn(container).disabled).toBe(false);
    await act(async () => {
      sendBtn(container).click();
    });
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend.mock.calls[0]?.[0]).toBe(nextCommitted);
    expect(onChange).toHaveBeenLastCalledWith(nextCommitted);

    // 6) Immediate Enter right after a burst keystroke (0ms, before the 120ms timer) flushes and sends exact live text.
    onSend.mockClear();
    onChange.mockClear();
    const afterBurst = `${nextCommitted}!`;
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: '!', bubbles: true }));
      setComposerInputValue(input, afterBurst);
      setComposerInputSelection(input, afterBurst.length);
    });
    expect(onChange).not.toHaveBeenCalled();
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend.mock.calls[0]?.[0]).toBe(afterBurst);
  });

  it('flushes coalesced Chinese IME commits synchronously on blur and enables send on empty -> non-empty', async () => {
    const onChange = vi.fn();
    const container = document.createElement('div');
    document.body.append(container);
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);

    await renderConnected(
      root,
      <Composer
        busy={false}
        disabled={false}
        value=""
        onChange={onChange}
        model={undefined}
        defaultModel={undefined}
        serverDefaultModel="fixture/kiki-pro"
        modelSource="server-default"
        agentProfileCatalogMode={{ mode: 'global' }}
        permissionMode="manual"
        planMode={false}
        efforts={undefined}
        effort={undefined}
        attachments={[]}
        onChangeAttachments={() => {}}
        onChangeModel={() => {}}
        onChangePermissionMode={() => {}}
        onChangePlanMode={() => {}}
        onChangeEffort={() => {}}
        onSend={() => {}}
      />,
    );
    for (let i = 0; i < 4; i += 1) await settle();

    const input = composerInput(container);
    expect(sendBtn(container).disabled).toBe(true);

    // Empty -> non-empty Chinese IME commit enables send immediately.
    await act(async () => {
      input.focus();
      input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      setComposerInputValue(input, '你好');
      setComposerInputSelection(input, 2);
      input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '你好' }));
    });
    expect(sendBtn(container).disabled).toBe(false);
    expect(onChange).toHaveBeenLastCalledWith('你好');

    // Subsequent Chinese word coalesces, then blur flushes immediately without waiting 120ms.
    onChange.mockClear();
    await act(async () => {
      input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      setComposerInputValue(input, '你好世界');
      setComposerInputSelection(input, 4);
      input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '世界' }));
    });
    expect(onChange).not.toHaveBeenCalled();

    await act(async () => {
      input.dispatchEvent(new FocusEvent('blur', { bubbles: true }));
    });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith('你好世界');
  });

  it('coalesces rapid prose typing with zero intermediate Composer renders even when draft contains / paths and @ refs', async () => {
    const onChange = vi.fn();
    let composerRenders = 0;
    const initialDraft = '检查 C:/Users/foo/bar.ts 和 /api/v1/users 以及 @old ';

    const container = document.createElement('div');
    document.body.append(container);
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);

    await renderConnected(
      root,
      <Profiler
        id="composer-burst"
        onRender={() => {
          composerRenders += 1;
        }}
      >
        <Composer
          busy={false}
          disabled={false}
          value={initialDraft}
          onChange={onChange}
          model={undefined}
          defaultModel={undefined}
          serverDefaultModel="fixture/kiki-pro"
          modelSource="server-default"
          agentProfileCatalogMode={{ mode: 'global' }}
          permissionMode="manual"
          planMode={false}
          efforts={undefined}
          effort={undefined}
          attachments={[]}
          onChangeAttachments={() => {}}
          onChangeModel={() => {}}
          onChangePermissionMode={() => {}}
          onChangePlanMode={() => {}}
          onChangeEffort={() => {}}
          onSend={() => {}}
        />
      </Profiler>,
    );
    for (let i = 0; i < 4; i += 1) await settle();

    const input = composerInput(container);
    composerRenders = 0;
    onChange.mockClear();

    let current = initialDraft;
    const typeChar = async (ch: string, nextValue: string) => {
      await act(async () => {
        input.dispatchEvent(new KeyboardEvent('keydown', { key: ch, bubbles: true }));
        setComposerInputValue(input, nextValue);
        setComposerInputSelection(input, nextValue.length);
      });
    };
    for (const ch of 'helloworld') {
      current += ch;
      await typeChar(ch, current);
    }

    expect(composerRenders).toBe(0);
    expect(onChange).not.toHaveBeenCalled();

    await settle(160);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith(`${initialDraft}helloworld`);
    // Transition flush performs at most 1 transition render (2 with concurrent commit), vs 10 synchronous renders before.
    expect(composerRenders).toBeLessThanOrEqual(2);
  });

  it('isolates enclosing workspace (useAgentWorkspaceCore) from typing renders and avoids synchronous localStorage spam', async () => {
    let workspaceRenders = 0;
    let latestCore: ReturnType<typeof useAgentWorkspaceCore> | null = null;
    let toggleComposer: ((mounted: boolean) => void) | null = null;

    const target = { sessionId: 'session_perf_iso', agentId: 'main' } as const;

    function WorkspaceHarness() {
      workspaceRenders += 1;
      const [showComposer, setShowComposer] = useState(true);
      toggleComposer = setShowComposer;
      const core = useAgentWorkspaceCore(target, null, {
        mountHost: 'seat',
        busyPlainSendMode: 'queue',
        interactionPlacementMode: 'tray',
        storageKey: 'session_perf_iso',
        syncInitialDraft: false,
        modelSwitchActive: false,
        resolveExecution: () => ({
          currentModel: 'fixture/kiki-pro',
          carriedThinking: undefined,
          profileDefaultEffort: () => undefined,
          autoCompact: {
            enabled: false,
            modelId: 'fixture/kiki-pro',
            modelLabel: 'Kiki Pro',
            maxContextTokens: 128000,
            running: false,
            profileName: 'agent',
            profileCatalog: { mode: 'disabled' as const },
          },
          busy: false,
          externalBindingSetting: undefined,
          sendTimingDefault: undefined,
          sessionRecord: undefined,
          durableIngress: undefined,
        }),
      });
      latestCore = core;

      return showComposer ? (
        <Composer
          {...core.composerProps}
          busy={false}
          disabled={false}
          model={undefined}
          defaultModel={undefined}
          serverDefaultModel="fixture/kiki-pro"
          modelSource="server-default"
          agentProfileCatalogMode={{ mode: 'disabled' }}
          permissionMode="manual"
          planMode={false}
          efforts={undefined}
          effort={undefined}
          onChangeModel={() => {}}
          onChangePermissionMode={() => {}}
          onChangePlanMode={() => {}}
          onChangeEffort={() => {}}
          onSend={() => {}}
        />
      ) : null;
    }

    const container = document.createElement('div');
    document.body.append(container);
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);

    await renderConnected(root, <WorkspaceHarness />);
    for (let i = 0; i < 4; i += 1) await settle();

    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');
    workspaceRenders = 0;
    setItemSpy.mockClear();

    const input: ComposerInputElement = composerInput(container);
    let current = '';
    const typeChar = async (ch: string, nextValue: string) => {
      await act(async () => {
        input.dispatchEvent(new KeyboardEvent('keydown', { key: ch, bubbles: true }));
        setComposerInputValue(input, nextValue);
        setComposerInputSelection(input, nextValue.length);
      });
    };
    for (const ch of 'abcde') {
      current += ch;
      await typeChar(ch, current);
    }

    // Wait past Composer's 120ms coalesce flush, but before drafts.ts 400ms localStorage debounce.
    await settle(160);
    expect(workspaceRenders).toBe(0);
    expect(latestCore!.draftRef.current).toBe('abcde');
    expect(readDraft('session_perf_iso')).toBe('abcde');
    expect(setItemSpy).not.toHaveBeenCalled();

    // After the 400ms localStorage debounce window, persistence writes at most once.
    await settle(450);
    expect(workspaceRenders).toBe(0);
    expect(setItemSpy.mock.calls.length).toBeLessThanOrEqual(1);

    // Unmounting and remounting Composer (like switching to a subagent and back) restores live draft.
    await act(async () => {
      toggleComposer?.(false);
    });
    await act(async () => {
      toggleComposer?.(true);
    });
    await settle();
    expect(composerInput(container).value).toBe('abcde');

    // Authoritative parent clear (`updateDraft('')`) clears Composer even though initial draftBucket.text was ''.
    await act(async () => {
      latestCore!.updateDraft('');
    });
    await settle();
    expect(composerInput(container).value).toBe('');
    expect(latestCore!.draftRef.current).toBe('');

    flushDrafts();
    setItemSpy.mockRestore();
  });

  it('keeps markInteractiveInputActive warm on ComposerInput fallback textarea IME events', async () => {
    // Force narrow viewport so ComposerInput renders the fallback <textarea> before upgrade.
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: query.includes('max-width: 767px'),
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });

    try {
      const container = document.createElement('div');
      document.body.append(container);
      containers.push(container);
      const root = createRoot(container);
      roots.push(root);
      const inputRef = { current: null };

      await act(async () => {
        root.render(
          <ComposerInput
            inputRef={inputRef}
            value=""
            references={[]}
            disabled={false}
            label="Message"
            placeholder="Type..."
            agentId="main"
            onChange={() => {}}
            onSelection={() => {}}
            onKeyDown={() => {}}
            onFocus={() => {}}
            onBlur={() => {}}
            onCompositionStart={() => {}}
            onCompositionEnd={() => {}}
            onPaste={() => {}}
          />,
        );
      });

      const textarea = container.querySelector('textarea');
      expect(textarea).not.toBeNull();

      let remainingStart = 0;
      await act(async () => {
        textarea!.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
        remainingStart = interactiveInputRemainingMs();
      });
      expect(remainingStart).toBeGreaterThan(160);

      let remainingUpdate = 0;
      await act(async () => {
        textarea!.dispatchEvent(new CompositionEvent('compositionupdate', { bubbles: true, data: 'ni' }));
        const nativeSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
        nativeSetter.call(textarea!, 'ni');
        textarea!.dispatchEvent(new Event('input', { bubbles: true }));
        remainingUpdate = interactiveInputRemainingMs();
      });
      expect(remainingUpdate).toBeGreaterThan(160);
      // Fallback textarea stays mounted during active IME composition and preserves preedit text.
      expect(container.querySelector('textarea')).toBe(textarea);
      expect(textarea!.value).toBe('ni');

      let remainingEnd = 0;
      await act(async () => {
        const nativeSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
        nativeSetter.call(textarea!, '你');
        textarea!.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '你' }));
        remainingEnd = interactiveInputRemainingMs();
      });
      expect(remainingEnd).toBeGreaterThan(160);
    } finally {
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        writable: true,
        value: originalMatchMedia,
      });
    }
  });

  it('flushes session A draft to A and clears editor on resident Composer session switch (A -> B -> A)', async () => {
    let switchSession: ((id: string) => void) | null = null;
    let latestCore: ReturnType<typeof useAgentWorkspaceCore> | null = null;

    function ResidentWorkspaceHarness() {
      const [sessionId, setSessionId] = useState('session_switch_a');
      switchSession = setSessionId;
      const core = useAgentWorkspaceCore({ sessionId, agentId: 'main' }, null, {
        mountHost: 'seat',
        busyPlainSendMode: 'queue',
        interactionPlacementMode: 'tray',
        storageKey: sessionId,
        syncInitialDraft: false,
        modelSwitchActive: false,
        resolveExecution: () => ({
          currentModel: 'fixture/kiki-pro',
          carriedThinking: undefined,
          profileDefaultEffort: () => undefined,
          autoCompact: {
            enabled: false,
            modelId: 'fixture/kiki-pro',
            modelLabel: 'Kiki Pro',
            maxContextTokens: 128000,
            running: false,
            profileName: 'agent',
            profileCatalog: { mode: 'disabled' as const },
          },
          busy: false,
          externalBindingSetting: undefined,
          sendTimingDefault: undefined,
          sessionRecord: undefined,
          durableIngress: undefined,
        }),
      });
      latestCore = core;
      return (
        <Composer
          {...core.composerProps}
          busy={false}
          disabled={false}
          model={undefined}
          defaultModel={undefined}
          serverDefaultModel="fixture/kiki-pro"
          modelSource="server-default"
          agentProfileCatalogMode={{ mode: 'disabled' }}
          permissionMode="manual"
          planMode={false}
          efforts={undefined}
          effort={undefined}
          onChangeModel={() => {}}
          onChangePermissionMode={() => {}}
          onChangePlanMode={() => {}}
          onChangeEffort={() => {}}
          onSend={() => {}}
        />
      );
    }

    const container = document.createElement('div');
    document.body.append(container);
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);

    await renderConnected(root, <ResidentWorkspaceHarness />);
    for (let i = 0; i < 4; i += 1) await settle();

    // Type into session A without waiting for the 120ms coalesce timer.
    const input = composerInput(container);
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }));
      setComposerInputValue(input, 'secret-A');
      setComposerInputSelection(input, 8);
    });

    // Switch resident Composer directly to blank session B before 120ms flush.
    await act(async () => {
      switchSession?.('session_switch_b');
    });
    await settle();

    expect(composerInput(container).value).toBe('');
    expect(latestCore!.draftRef.current).toBe('');
    expect(readDraft('session_switch_b')).toBe('');
    expect(readDraft('session_switch_a')).toBe('secret-A');

    // Switching back to session A restores its flushed draft.
    await act(async () => {
      switchSession?.('session_switch_a');
    });
    await settle();
    expect(composerInput(container).value).toBe('secret-A');
    expect(latestCore!.draftRef.current).toBe('secret-A');
  });

  it('sends freshly pasted text immediately on Enter for controlled callers without valueRevision', async () => {
    const onSend = vi.fn();

    function ControlledComposerHarness() {
      const [draft, setDraft] = useState('');
      return (
        <Composer
          busy={false}
          disabled={false}
          value={draft}
          onChange={setDraft}
          model={undefined}
          defaultModel={undefined}
          serverDefaultModel="fixture/kiki-pro"
          modelSource="server-default"
          agentProfileCatalogMode={{ mode: 'disabled' }}
          permissionMode="manual"
          planMode={false}
          efforts={undefined}
          effort={undefined}
          attachments={[]}
          onChangeAttachments={() => {}}
          onChangeModel={() => {}}
          onChangePermissionMode={() => {}}
          onChangePlanMode={() => {}}
          onChangeEffort={() => {}}
          onSend={onSend}
        />
      );
    }

    const container = document.createElement('div');
    document.body.append(container);
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);

    await renderConnected(root, <ControlledComposerHarness />);
    for (let i = 0; i < 4; i += 1) await settle();

    const input = composerInput(container);
    const pasteEvent = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(pasteEvent, 'clipboardData', {
      value: {
        getData: (type: string) => (type === 'text/plain' ? 'pasted prompt from /new' : ''),
        items: [],
        files: [],
      },
    });
    await act(async () => {
      input.focus();
      input.dispatchEvent(pasteEvent);
    });
    await settle();
    expect(input.value).toBe('pasted prompt from /new');

    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend.mock.calls[0]?.[0]).toBe('pasted prompt from /new');
  });

  it('flushes last confirmed Chinese phrase on unmount even if a second composition started within 120ms', async () => {
    const onChange = vi.fn();
    const container = document.createElement('div');
    document.body.append(container);
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);

    await renderConnected(
      root,
      <Composer
        busy={false}
        disabled={false}
        value="前言"
        onChange={onChange}
        model={undefined}
        defaultModel={undefined}
        serverDefaultModel="fixture/kiki-pro"
        modelSource="server-default"
        agentProfileCatalogMode={{ mode: 'disabled' }}
        permissionMode="manual"
        planMode={false}
        efforts={undefined}
        effort={undefined}
        attachments={[]}
        onChangeAttachments={() => {}}
        onChangeModel={() => {}}
        onChangePermissionMode={() => {}}
        onChangePlanMode={() => {}}
        onChangeEffort={() => {}}
        onSend={() => {}}
      />,
    );
    for (let i = 0; i < 4; i += 1) await settle();

    const input = composerInput(container);
    onChange.mockClear();

    // Commit first phrase (coalesced behind 120ms timer), then start a second composition before 120ms elapses.
    await act(async () => {
      input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      setComposerInputValue(input, '前言你好');
      setComposerInputSelection(input, 4);
      input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '你好' }));
      input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      setComposerInputValue(input, '前言你好shijie');
      setComposerInputSelection(input, 10);
    });
    expect(onChange).not.toHaveBeenCalled();

    // Unmount while second composition is in progress: must flush confirmed '前言你好', never preedit 'shijie'.
    await act(async () => {
      root.unmount();
    });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith('前言你好');
  });

  it('reconciles authoritative external reset received mid-composition on compositionend and preserves skill tokens after setValueAndCursor', async () => {
    const container = document.createElement('div');
    document.body.append(container);
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);
    const inputRef: { current: ComposerInputHandle | null } = { current: null };

    const renderEditor = (value: string, skillSpans: readonly { readonly start: number; readonly end: number; readonly skillName: string }[]) => (
      <ComposerCodeMirror
        inputRef={inputRef}
        value={value}
        references={[]}
        skillSpans={skillSpans}
        disabled={false}
        label="Message"
        placeholder="Type..."
        agentId="main"
        onChange={() => {}}
        onSelection={() => {}}
        onKeyDown={() => {}}
        onFocus={() => {}}
        onBlur={() => {}}
        onCompositionStart={() => {}}
        onCompositionEnd={() => {}}
        onPaste={() => {}}
      />
    );

    await act(async () => {
      root.render(renderEditor('/review', [{ start: 0, end: 7, skillName: 'review' }]));
    });
    await settle();

    expect(container.querySelector('.composer-skill-token')?.textContent).toBe('/review');

    // Full-doc replacement via setValueAndCursor (paste path) must preserve skill token styling.
    await act(async () => {
      inputRef.current!.setValueAndCursor('/review pasted text', 19);
    });
    expect(container.querySelector('.composer-skill-token')?.textContent).toBe('/review');

    // External reset arriving mid-composition is queued and applied on compositionend.
    const cmContent = container.querySelector<HTMLElement>('[data-composer-input]')!;
    await act(async () => {
      cmContent.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    });
    await act(async () => {
      root.render(renderEditor('', []));
    });
    // Still untouched during active composition so native IME DOM is not clobbered.
    expect(inputRef.current!.value).toBe('/review pasted text');

    await act(async () => {
      cmContent.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '' }));
    });
    expect(inputRef.current!.value).toBe('');
  });

  it('R2 #1: canceling queue-edit within 120ms (Escape or Cancel button) never overwrites the restored parked draft', async () => {
    for (const cancelMode of ['escape', 'button'] as const) {
      const storageKey = `session_queue_cancel_${cancelMode}`;
      const target = { sessionId: storageKey, agentId: 'main' } as const;
      let latestCore: ReturnType<typeof useAgentWorkspaceCore> | null = null;
      let enterQueueEdit: (() => void) | null = null;

      function QueueCancelHarness() {
        const [queueEditing, setQueueEditing] = useState(false);
        const [attachmentScopeKey, setAttachmentScopeKey] = useState<string | undefined>(undefined);
        const [parkedDraft, setParkedDraft] = useState('');
        const core = useAgentWorkspaceCore(target, null, {
          mountHost: 'seat',
          busyPlainSendMode: 'queue',
          interactionPlacementMode: 'tray',
          storageKey,
          syncInitialDraft: false,
          modelSwitchActive: false,
          resolveExecution: () => ({
            currentModel: 'fixture/kiki-pro',
            carriedThinking: undefined,
            profileDefaultEffort: () => undefined,
            autoCompact: {
              enabled: false,
              modelId: 'fixture/kiki-pro',
              modelLabel: 'Kiki Pro',
              maxContextTokens: 128000,
              running: false,
              profileName: 'agent',
              profileCatalog: { mode: 'disabled' as const },
            },
            busy: true,
            externalBindingSetting: undefined,
            sendTimingDefault: undefined,
            sessionRecord: undefined,
            durableIngress: undefined,
          }),
        });
        latestCore = core;
        enterQueueEdit = () => {
          setParkedDraft(core.draftRef.current);
          setQueueEditing(true);
          setAttachmentScopeKey('queue-edit:item-1');
          core.updateDraft('queued prompt body');
        };
        const handleCancel = () => {
          setQueueEditing(false);
          setAttachmentScopeKey(undefined);
          core.updateDraft(parkedDraft);
        };

        return (
          <Composer
            {...core.composerProps}
            attachmentScopeKey={attachmentScopeKey}
            queueEditing={queueEditing}
            onQueueEditCancel={handleCancel}
            busy={true}
            disabled={false}
            model={undefined}
            defaultModel={undefined}
            serverDefaultModel="fixture/kiki-pro"
            modelSource="server-default"
            agentProfileCatalogMode={{ mode: 'disabled' }}
            permissionMode="manual"
            planMode={false}
            efforts={undefined}
            effort={undefined}
            onChangeModel={() => {}}
            onChangePermissionMode={() => {}}
            onChangePlanMode={() => {}}
            onChangeEffort={() => {}}
            onSend={() => {}}
          />
        );
      }

      const container = document.createElement('div');
      document.body.append(container);
      containers.push(container);
      const root = createRoot(container);
      roots.push(root);

      await renderConnected(root, <QueueCancelHarness />);
      for (let i = 0; i < 4; i += 1) await settle();

      // Seed a parked draft and let it settle.
      const input = composerInput(container);
      await act(async () => {
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'p', bubbles: true }));
        setComposerInputValue(input, 'parked draft before queue edit');
        setComposerInputSelection(input, 'parked draft before queue edit'.length);
      });
      await settle(160);
      expect(latestCore!.draftRef.current).toBe('parked draft before queue edit');

      // Enter queue-edit, type into the queued item, and cancel WITHIN the 120ms coalesce window.
      await act(async () => {
        enterQueueEdit!();
      });
      expect(input.value).toBe('queued prompt body');

      await act(async () => {
        input.dispatchEvent(new KeyboardEvent('keydown', { key: '!', bubbles: true }));
        setComposerInputValue(input, 'queued prompt body!');
        setComposerInputSelection(input, 'queued prompt body!'.length);
      });

      await act(async () => {
        if (cancelMode === 'escape') {
          input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        } else {
          const cancelBtn = container.querySelector<HTMLButtonElement>('[data-queue-edit-banner] button');
          expect(cancelBtn).not.toBeNull();
          cancelBtn!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
          cancelBtn!.click();
        }
      });

      expect(input.value).toBe('parked draft before queue edit');

      // Wait past both 120ms coalesce and 400ms storage debounce: the canceled queue edit must NEVER leak!
      await settle(220);
      flushDrafts();
      expect(input.value).toBe('parked draft before queue edit');
      expect(latestCore!.draftRef.current).toBe('parked draft before queue edit');
      expect(readDraft(storageKey)).toBe('parked draft before queue edit');
    }
  });

  it('R2 #2: controlled /new caller (without valueRevision) undoing back to parent value within 120ms sends undone text on Enter', async () => {
    const onSend = vi.fn();

    function ControlledNewHarness() {
      const [draft, setDraft] = useState('hello');
      return (
        <Composer
          busy={false}
          disabled={false}
          value={draft}
          onChange={setDraft}
          model={undefined}
          defaultModel={undefined}
          serverDefaultModel="fixture/kiki-pro"
          modelSource="server-default"
          agentProfileCatalogMode={{ mode: 'disabled' }}
          permissionMode="manual"
          planMode={false}
          efforts={undefined}
          effort={undefined}
          attachments={[]}
          onChangeAttachments={() => {}}
          onChangeModel={() => {}}
          onChangePermissionMode={() => {}}
          onChangePlanMode={() => {}}
          onChangeEffort={() => {}}
          onSend={onSend}
        />
      );
    }

    const container = document.createElement('div');
    document.body.append(container);
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);

    await renderConnected(root, <ControlledNewHarness />);
    for (let i = 0; i < 4; i += 1) await settle();

    const input = composerInput(container);
    expect(input.value).toBe('hello');

    // Type '!' (coalesced behind 120ms, so parent `draft` is still 'hello'), undo immediately, then press Enter.
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: '!', bubbles: true }));
      setComposerInputValue(input, 'hello!');
      setComposerInputSelection(input, 6);
    });
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true }));
    });
    expect(input.value).toBe('hello');

    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend.mock.calls[0]?.[0]).toBe('hello');
  });

  it('R2 #3: external reset mid-composition survives subsequent preedit + streaming parent re-renders in both CodeMirror and fallback textarea', async () => {
    // Part A: Full <Composer /> + CodeMirror with active composition + preedit + streaming parent re-renders.
    let triggerReset: (() => void) | null = null;
    let triggerStreamingTick: (() => void) | null = null;
    let latestDraft = 'initial draft';

    function StreamingResetHarness() {
      const [draft, setDraft] = useState('initial draft');
      const [revision, setRevision] = useState(0);
      const [streamTick, setStreamTick] = useState(0);
      latestDraft = draft;
      triggerReset = () => {
        setDraft('');
        setRevision((r) => r + 1);
      };
      triggerStreamingTick = () => {
        setStreamTick((t) => t + 1);
      };

      return (
        <div data-stream-tick={streamTick}>
          <Composer
            busy={streamTick % 2 === 1}
            disabled={false}
            value={draft}
            valueRevision={revision}
            onChange={setDraft}
            model={undefined}
            defaultModel={undefined}
            serverDefaultModel="fixture/kiki-pro"
            modelSource="server-default"
            agentProfileCatalogMode={{ mode: 'disabled' }}
            permissionMode="manual"
            planMode={false}
            efforts={undefined}
            effort={undefined}
            attachments={[]}
            onChangeAttachments={() => {}}
            onChangeModel={() => {}}
            onChangePermissionMode={() => {}}
            onChangePlanMode={() => {}}
            onChangeEffort={() => {}}
            onSend={() => {}}
          />
        </div>
      );
    }

    const container = document.createElement('div');
    document.body.append(container);
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);

    await renderConnected(root, <StreamingResetHarness />);
    for (let i = 0; i < 4; i += 1) await settle();

    const input = composerInput(container);
    expect(input.value).toBe('initial draft');

    // Start IME composition and emit first preedit.
    await act(async () => {
      input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      setComposerInputValue(input, 'initial draftni');
      setComposerInputSelection(input, 'initial draftni'.length);
    });

    // Authoritative external reset arrives mid-composition.
    await act(async () => {
      triggerReset!();
    });
    expect(input.value).toBe('initial draftni'); // Native IME session stays undisturbed while composing.

    // User continues typing preedit AND parent re-renders multiple times from streaming ticks.
    await act(async () => {
      setComposerInputValue(input, 'initial draftnihao');
      setComposerInputSelection(input, 'initial draftnihao'.length);
    });
    for (let tick = 0; tick < 3; tick += 1) {
      await act(async () => {
        triggerStreamingTick!();
      });
    }
    expect(input.value).toBe('initial draftnihao');

    // Composition ends: the queued authoritative external reset ('') MUST win, never overwritten by 'initial draft你好'.
    await act(async () => {
      setComposerInputValue(input, 'initial draft你好');
      setComposerInputSelection(input, 'initial draft你好'.length);
      input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '你好' }));
    });
    await settle(160);
    expect(input.value).toBe('');
    expect(latestDraft).toBe('');

    // Part B: Direct <ComposerInput /> fallback <textarea> (phone / narrow viewport before CodeMirror upgrade).
    const origMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query.includes('max-width: 767px'),
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }));
    try {
      const fbContainer = document.createElement('div');
      document.body.append(fbContainer);
      containers.push(fbContainer);
      const fbRoot = createRoot(fbContainer);
      roots.push(fbRoot);
      const fbRef: { current: ComposerInputHandle | null } = { current: null };
      const fbOnChange = vi.fn();

      const renderFallback = (val: string, extRev: number, tick: number) => (
        <div data-tick={tick}>
          <ComposerInput
            inputRef={fbRef}
            value={val}
            externalRevision={extRev}
            ownerKey="s_fb:local:main"
            references={[]}
            disabled={false}
            label="Message"
            placeholder="Type..."
            agentId="main"
            onChange={fbOnChange}
            onSelection={() => {}}
            onKeyDown={() => {}}
            onFocus={() => {}}
            onBlur={() => {}}
            onCompositionStart={() => {}}
            onCompositionEnd={() => {}}
            onPaste={() => {}}
          />
        </div>
      );

      await act(async () => {
        fbRoot.render(renderFallback('', 0, 0));
      });
      const textarea = fbContainer.querySelector<HTMLTextAreaElement>('textarea[data-composer-input]');
      expect(textarea).not.toBeNull();
      expect(textarea!.value).toBe('');

      // Start composition on fallback textarea, emit preedit, receive external reset, emit more preedit + unrelated ticks.
      await act(async () => {
        textarea!.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
        textarea!.value = 'ni';
        textarea!.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => {
        fbRoot.render(renderFallback('', 1, 1));
      });
      expect(textarea!.value).toBe('ni');

      await act(async () => {
        textarea!.value = 'nihao';
        textarea!.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => {
        fbRoot.render(renderFallback('', 1, 2));
        fbRoot.render(renderFallback('', 1, 3));
      });
      expect(textarea!.value).toBe('nihao');

      await act(async () => {
        textarea!.value = '你好';
        textarea!.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '你好' }));
      });
      expect(textarea!.value).toBe('');
      expect(fbRef.current!.value).toBe('');
    } finally {
      window.matchMedia = origMatchMedia;
    }
  });

  it('R2 #4: real CM6 deferred MutationObserver flush after compositionend commits Chinese text from empty draft, enables Send, and undoes in 1 step', async () => {
    const onChange = vi.fn();
    const onSend = vi.fn();
    const container = document.createElement('div');
    document.body.append(container);
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);

    await renderConnected(
      root,
      <Composer
        busy={false}
        disabled={false}
        value=""
        onChange={onChange}
        model={undefined}
        defaultModel={undefined}
        serverDefaultModel="fixture/kiki-pro"
        modelSource="server-default"
        agentProfileCatalogMode={{ mode: 'disabled' }}
        permissionMode="manual"
        planMode={false}
        efforts={undefined}
        effort={undefined}
        attachments={[]}
        onChangeAttachments={() => {}}
        onChangeModel={() => {}}
        onChangePermissionMode={() => {}}
        onChangePlanMode={() => {}}
        onChangeEffort={() => {}}
        onSend={onSend}
      />,
    );
    for (let i = 0; i < 4; i += 1) await settle();

    const input = composerInput(container);
    expect(input instanceof HTMLElement && !(input instanceof HTMLTextAreaElement)).toBe(true);
    expect(sendBtn(container).disabled).toBe(true);
    onChange.mockClear();

    // 1) Start composition and materialize CM6's active preedit Text node while composing (`liveTextRef` in Composer stays '').
    await act(async () => {
      input.focus();
      input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      setComposerInputValue(input, 'nihao');
      setComposerInputSelection(input, 5);
    });
    expect(input.value).toBe('nihao');
    expect(sendBtn(container).disabled).toBe(true);
    expect(onChange).not.toHaveBeenCalled();

    // 2) Mutate CM6's live DOM Text node to final Chinese '你好世界' (queuing a real MutationObserver record)
    //    and fire `compositionend` SYNCHRONOUSLY in the same turn, BEFORE CM6's `Promise.resolve().then(() => view.observer.flush())`!
    let docAtSyncCompositionEnd = '';
    await act(async () => {
      const walker = document.createTreeWalker(input.querySelector('.cm-line')!, NodeFilter.SHOW_TEXT);
      const liveText = walker.nextNode() as Text | null;
      expect(liveText).not.toBeNull();
      liveText!.nodeValue = '你好世界';
      input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '你好世界' }));
      docAtSyncCompositionEnd = input.value;
      await Promise.resolve();
      await Promise.resolve();
    });

    // Proves the real DOMObserver race existed synchronously at `compositionend` and was resolved post-flush!
    expect(docAtSyncCompositionEnd).toBe('nihao');
    expect(input.value).toBe('你好世界');
    expect(sendBtn(container).disabled).toBe(false);

    // Wait past the 120ms coalesce timer: parent receives '你好世界' once (never 'nihao').
    await settle(160);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith('你好世界');

    // Single-step Ctrl+Z undoes '你好世界' straight back to '' without stepping through 'nihao'.
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true }));
    });
    expect(input.value).toBe('');
    expect(sendBtn(container).disabled).toBe(true);
  });

  it('isolates 1s request-governance polling inside ComposerWorkingLine so neither parent shell nor Composer re-renders per poll tick', async () => {
    let shellRenders = 0;
    let composerBodyRenders = 0;
    let pollCalls = 0;
    const startedAt = Date.now() - 4_000;
    const workingProbe = {
      startedAt,
      lastResponseAt: undefined,
      get queued() {
        composerBodyRenders += 1;
        return undefined;
      },
    };

    function GovernanceShell() {
      shellRenders += 1;
      const { client } = useConnection();
      if (!vi.isMockFunction(client.getAgentCapabilities)) {
        vi.spyOn(client, 'getAgentCapabilities').mockResolvedValue({} as Awaited<ReturnType<typeof client.getAgentCapabilities>>);
      }
      if (!vi.isMockFunction(client.listSessionSkills)) {
        vi.spyOn(client, 'listSessionSkills').mockResolvedValue({ skills: [] });
      }
      if (!vi.isMockFunction(client.getRequestGovernance)) {
        vi.spyOn(client, 'getRequestGovernance').mockImplementation(async () => {
          pollCalls += 1;
          return {
            domainId: 'this-service',
            runtimeEpoch: 'ep_gov',
            seq: pollCalls,
            asOf: new Date(1_700_000_000_000 + pollCalls * 1000).toISOString(),
            active: 1,
            queued: 1,
            coverage: { native: 'managed', external: 'unmanaged' },
            dimensions: [],
            rules: [],
            waiting: [
              {
                attemptId: 'att-gov-1',
                providerId: 'fixture',
                purpose: 'chat',
                sessionId: 's_gov_leaf',
                waitedMs: 2_000 + pollCalls * 1_000,
                modelId: 'fixture/kiki-pro',
                blockingRules: ['rpm-cap'],
              },
            ],
          };
        });
      }
      return (
        <Composer
          sessionId="s_gov_leaf"
          busy={true}
          working={workingProbe}
          disabled={false}
          value=""
          onChange={() => {}}
          model={undefined}
          defaultModel={undefined}
          serverDefaultModel="fixture/kiki-pro"
          modelSource="server-default"
          agentProfileCatalogMode={{ mode: 'disabled' }}
          permissionMode="manual"
          planMode={false}
          efforts={undefined}
          effort={undefined}
          attachments={[]}
          onChangeAttachments={() => {}}
          onChangeModel={() => {}}
          onChangePermissionMode={() => {}}
          onChangePlanMode={() => {}}
          onChangeEffort={() => {}}
          onSend={() => {}}
        />
      );
    }

    const container = document.createElement('div');
    document.body.append(container);
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);

    await renderConnected(root, <GovernanceShell />);
    for (let i = 0; i < 8; i += 1) await settle(50);

    const triggerBefore = container.querySelector<HTMLButtonElement>('[data-composer-queued-trigger]');
    expect(triggerBefore).not.toBeNull();
    await act(async () => {
      triggerBefore!.click();
    });
    const popoverBefore = document.body.querySelector('[data-composer-queued-popover]')?.textContent ?? '';
    expect(popoverBefore).not.toBe('');
    const callsBeforePoll = pollCalls;
    expect(callsBeforePoll).toBeGreaterThanOrEqual(1);
    shellRenders = 0;
    composerBodyRenders = 0;

    // Wait across two 1,000ms governance poll ticks: ComposerWorkingLine updates in place while shell & Composer render 0 times.
    await settle(2_200);
    expect(pollCalls).toBeGreaterThan(callsBeforePoll);
    expect(shellRenders).toBe(0);
    expect(composerBodyRenders).toBe(0);
    const popoverAfter = document.body.querySelector('[data-composer-queued-popover]')?.textContent ?? '';
    expect(popoverAfter).not.toBe(popoverBefore);
  }, 15_000);

  it('R2 review #1: narrow-viewport fallback textarea upgrading on same render as an authoritative draft reset mounts CodeMirror with the new text', async () => {
    // Ensure the lazy CodeMirror module is already cached in memory before mounting the narrow-viewport ComposerInput.
    const warmContainer = document.createElement('div');
    document.body.append(warmContainer);
    containers.push(warmContainer);
    const warmRoot = createRoot(warmContainer);
    roots.push(warmRoot);
    const warmRef: { current: ComposerInputHandle | null } = { current: null };
    await act(async () => {
      warmRoot.render(
        <ComposerInput
          inputRef={warmRef}
          value="warm"
          references={[]}
          disabled={false}
          label="Warm"
          placeholder=""
          agentId="main"
          onChange={() => {}}
          onSelection={() => {}}
          onKeyDown={() => {}}
          onFocus={() => {}}
          onBlur={() => {}}
          onCompositionStart={() => {}}
          onCompositionEnd={() => {}}
          onPaste={() => {}}
        />,
      );
    });
    for (let i = 0; i < 4; i += 1) await settle();
    expect(warmContainer.querySelector('[contenteditable="true"]')).not.toBeNull();

    const origMatchMedia = window.matchMedia;
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: query.includes('max-width: 767px'),
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });

    try {
      const container = document.createElement('div');
      document.body.append(container);
      containers.push(container);
      const root = createRoot(container);
      roots.push(root);
      const inputRef: { current: ComposerInputHandle | null } = { current: null };

      const renderNarrow = (val: string, rev: number, tick: number) => (
        <div data-tick={tick}>
          <ComposerInput
            inputRef={inputRef}
            value={val}
            externalRevision={rev}
            ownerKey="s_narrow:local:main"
            references={[]}
            disabled={false}
            label="Message"
            placeholder="Type..."
            agentId="main"
            onChange={() => {}}
            onSelection={() => {}}
            onKeyDown={() => {}}
            onFocus={() => {}}
            onBlur={() => {}}
            onCompositionStart={() => {}}
            onCompositionEnd={() => {}}
            onPaste={() => {}}
          />
        </div>
      );

      await act(async () => {
        root.render(renderNarrow('', 0, 0));
      });
      expect(container.querySelector('textarea[data-composer-input]')).not.toBeNull();
      expect(inputRef.current?.value).toBe('');

      // Authoritative parent reset (e.g. opening Queue Edit with "queued text") flips `useCodeMirror` true in the same render.
      await act(async () => {
        root.render(renderNarrow('queued text', 1, 1));
      });
      const upgraded = container.querySelector('[contenteditable="true"][data-composer-input]');
      expect(upgraded).not.toBeNull();
      expect(inputRef.current?.value).toBe('queued text');

      // Unrelated re-render keeps "queued text" intact.
      await act(async () => {
        root.render(renderNarrow('queued text', 1, 2));
      });
      expect(inputRef.current?.value).toBe('queued text');
    } finally {
      window.matchMedia = origMatchMedia;
    }
  });

  it('R2 review #2: active IME composition crossing a resident owner switch (even when destination draft equals preedit) never leaks commit or undo into destination owner', async () => {
    let switchSession: ((nextSession: 'session_A' | 'session_B') => void) | undefined;
    let latestCore: ReturnType<typeof useAgentWorkspaceCore> | undefined;
    writeDraft('session_A', '');
    writeDraft('session_B', 'nihao');

    function ResidentOwnerSwitchHarness() {
      const [sessionId, setSessionId] = useState<'session_A' | 'session_B'>('session_A');
      switchSession = setSessionId;
      const target = useMemo(() => ({ sessionId, agentId: 'main' }), [sessionId]);
      const core = useAgentWorkspaceCore(target, null, {
        mountHost: 'seat',
        busyPlainSendMode: 'queue',
        interactionPlacementMode: 'tray',
        storageKey: sessionId,
        syncInitialDraft: true,
        modelSwitchActive: false,
        resolveExecution: () => ({
          currentModel: 'fixture/kiki-pro',
          carriedThinking: undefined,
          profileDefaultEffort: () => undefined,
          autoCompact: {
            enabled: false,
            modelId: 'fixture/kiki-pro',
            modelLabel: 'Kiki Pro',
            maxContextTokens: 128000,
            running: false,
            profileName: 'agent',
            profileCatalog: { mode: 'disabled' as const },
          },
          busy: false,
          externalBindingSetting: undefined,
          sendTimingDefault: undefined,
          sessionRecord: undefined,
          durableIngress: undefined,
        }),
      });
      latestCore = core;
      return (
        <Composer
          {...core.composerProps}
          busy={false}
          disabled={false}
          model={undefined}
          defaultModel={undefined}
          serverDefaultModel="fixture/kiki-pro"
          modelSource="server-default"
          agentProfileCatalogMode={{ mode: 'disabled' }}
          permissionMode="manual"
          planMode={false}
          efforts={undefined}
          effort={undefined}
          onChangeModel={() => {}}
          onChangePermissionMode={() => {}}
          onChangePlanMode={() => {}}
          onChangeEffort={() => {}}
          onSend={() => {}}
        />
      );
    }

    const container = document.createElement('div');
    document.body.append(container);
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);

    await renderConnected(root, <ResidentOwnerSwitchHarness />);
    for (let i = 0; i < 4; i += 1) await settle();

    const oldInput = composerInput(container);
    expect(oldInput.value).toBe('');

    // Start IME preedit 'nihao' in session_A, then switch to session_B whose draft is ALREADY 'nihao'.
    await act(async () => {
      oldInput.focus();
      oldInput.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      setComposerInputValue(oldInput, 'nihao');
      setComposerInputSelection(oldInput, 5);
    });
    expect(oldInput.value).toBe('nihao');

    await act(async () => {
      switchSession!('session_B');
    });
    await settle();
    const newInput = composerInput(container);
    expect(newInput).not.toBe(oldInput);
    expect(oldInput.isConnected).toBe(false);
    expect(document.activeElement).toBe(newInput);
    expect(newInput.value).toBe('nihao');
    expect(latestCore!.draftRef.current).toBe('nihao');

    // Firing trailing DOM mutation + compositionend on owner A's unmounted EditorView can never leak into session_B.
    await act(async () => {
      const walker = document.createTreeWalker(oldInput.querySelector('.cm-line')!, NodeFilter.SHOW_TEXT);
      const liveText = walker.nextNode() as Text | null;
      if (liveText !== null) liveText.nodeValue = '你好';
      oldInput.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '你好' }));
      await Promise.resolve();
      await Promise.resolve();
    });
    await settle(160);
    expect(newInput.value).toBe('nihao');
    expect(latestCore!.draftRef.current).toBe('nihao');
    expect(readDraft('session_A')).toBe('');
    expect(readDraft('session_B')).toBe('nihao');

    // Ctrl+Z in session_B must NOT pop session_A's pre-composition '' snapshot.
    await act(async () => {
      newInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true }));
    });
    expect(newInput.value).toBe('nihao');
  });

  it('Seam 1: composing on owner A -> switch to owner B -> immediate 2nd revision on owner B is never clobbered, while non-composing switches keep the resident EditorView', async () => {
    let switchSession: ((nextSession: 'session_A' | 'session_B' | 'session_C') => void) | undefined;
    let latestCore: ReturnType<typeof useAgentWorkspaceCore> | undefined;
    writeDraft('session_A', '');
    writeDraft('session_B', 'draft-B-rev1');
    writeDraft('session_C', 'draft-C');

    function SecondRevisionOwnerSwitchHarness() {
      const [sessionId, setSessionId] = useState<'session_A' | 'session_B' | 'session_C'>('session_A');
      switchSession = setSessionId;
      const target = useMemo(() => ({ sessionId, agentId: 'main' }), [sessionId]);
      const core = useAgentWorkspaceCore(target, null, {
        mountHost: 'seat',
        busyPlainSendMode: 'queue',
        interactionPlacementMode: 'tray',
        storageKey: sessionId,
        syncInitialDraft: true,
        modelSwitchActive: false,
        resolveExecution: () => ({
          currentModel: 'fixture/kiki-pro',
          carriedThinking: undefined,
          profileDefaultEffort: () => undefined,
          autoCompact: {
            enabled: false,
            modelId: 'fixture/kiki-pro',
            modelLabel: 'Kiki Pro',
            maxContextTokens: 128000,
            running: false,
            profileName: 'agent',
            profileCatalog: { mode: 'disabled' as const },
          },
          busy: false,
          externalBindingSetting: undefined,
          sendTimingDefault: undefined,
          sessionRecord: undefined,
          durableIngress: undefined,
        }),
      });
      latestCore = core;
      return (
        <Composer
          {...core.composerProps}
          busy={false}
          disabled={false}
          model={undefined}
          defaultModel={undefined}
          serverDefaultModel="fixture/kiki-pro"
          modelSource="server-default"
          agentProfileCatalogMode={{ mode: 'disabled' }}
          permissionMode="manual"
          planMode={false}
          efforts={undefined}
          effort={undefined}
          onChangeModel={() => {}}
          onChangePermissionMode={() => {}}
          onChangePlanMode={() => {}}
          onChangeEffort={() => {}}
          onSend={() => {}}
        />
      );
    }

    const container = document.createElement('div');
    document.body.append(container);
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);

    await renderConnected(root, <SecondRevisionOwnerSwitchHarness />);
    for (let i = 0; i < 4; i += 1) await settle();

    const ownerAInput = composerInput(container);
    await act(async () => {
      ownerAInput.focus();
      ownerAInput.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      setComposerInputValue(ownerAInput, 'nihao');
      setComposerInputSelection(ownerAInput, 5);
    });

    // Switch to owner B mid-composition -> fresh EditorView mounts with draft-B-rev1.
    await act(async () => {
      switchSession!('session_B');
    });
    const ownerBInput = composerInput(container);
    expect(ownerBInput).not.toBe(ownerAInput);
    expect(ownerAInput.isConnected).toBe(false);
    expect(ownerBInput.value).toBe('draft-B-rev1');

    // Immediately deliver a 2nd authoritative revision on owner B (e.g. pending-submission recovery)
    // BEFORE any trailing timeout or late owner-A compositionend event.
    await act(async () => {
      latestCore!.updateDraft('recovered-B-rev2');
    });
    expect(ownerBInput.value).toBe('recovered-B-rev2');

    // Late compositionend on detached owner A DOM + settling past 160ms must NEVER clobber owner B's 2nd revision.
    await act(async () => {
      ownerAInput.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '你好' }));
      await Promise.resolve();
      await Promise.resolve();
    });
    await settle(160);
    expect(composerInput(container)).toBe(ownerBInput);
    expect(ownerBInput.value).toBe('recovered-B-rev2');
    expect(latestCore!.draftRef.current).toBe('recovered-B-rev2');
    expect(readDraft('session_B')).toBe('recovered-B-rev2');

    // Ordinary non-composing switch (session_B -> session_C) keeps the resident EditorView DOM node intact.
    await act(async () => {
      switchSession!('session_C');
    });
    await settle();
    expect(composerInput(container)).toBe(ownerBInput);
    expect(ownerBInput.value).toBe('draft-C');
  });

  it('Seam 2: Chrome Android back-to-back <16ms compositionend -> compositionstart before DOMObserver.flushSoon() rAF commits phrase #1 cleanly', async () => {
    const origUserAgentDescriptor = Object.getOwnPropertyDescriptor(window.navigator, 'userAgent');
    const origRaf = window.requestAnimationFrame;
    const origCaf = window.cancelAnimationFrame;
    let nextFrameId = 1;
    const pendingFrames = new Map<number, FrameRequestCallback>();
    Object.defineProperty(window.navigator, 'userAgent', {
      configurable: true,
      get: () => 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36',
    });
    window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      const id = nextFrameId++;
      pendingFrames.set(id, cb);
      return id;
    }) as typeof window.requestAnimationFrame;
    window.cancelAnimationFrame = ((id: number) => {
      pendingFrames.delete(id);
    }) as typeof window.cancelAnimationFrame;

    const flushAnimationFrames = () => {
      const batch = [...pendingFrames.entries()];
      pendingFrames.clear();
      for (const [, cb] of batch) cb(performance.now());
    };

    try {
      const onChange = vi.fn();
      const container = document.createElement('div');
      document.body.append(container);
      containers.push(container);
      const root = createRoot(container);
      roots.push(root);

      await renderConnected(
        root,
        <Composer
          busy={false}
          disabled={false}
          value=""
          onChange={onChange}
          model={undefined}
          defaultModel={undefined}
          serverDefaultModel="fixture/kiki-pro"
          modelSource="server-default"
          agentProfileCatalogMode={{ mode: 'disabled' }}
          permissionMode="manual"
          planMode={false}
          efforts={undefined}
          effort={undefined}
          attachments={[]}
          onChangeAttachments={() => {}}
          onChangeModel={() => {}}
          onChangePermissionMode={() => {}}
          onChangePlanMode={() => {}}
          onChangeEffort={() => {}}
          onSend={() => {}}
        />,
      );
      for (let i = 0; i < 4; i += 1) {
        await act(async () => {
          flushAnimationFrames();
        });
        await settle();
      }

      const input = composerInput(container);
      onChange.mockClear();
      expect(sendBtn(container).disabled).toBe(true);

      // Part A: Phrase #1 preedit 'nihao' -> DOM commits '你好' + compositionend -> <16ms compositionstart #2 BEFORE flush/rAF.
      await act(async () => {
        input.focus();
        input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
        setComposerInputValue(input, 'nihao');
        setComposerInputSelection(input, 5);
      });
      expect(input.value).toBe('nihao');

      let docAtSecondStart = '';
      let sendDisabledAtSecondStart = false;
      await act(async () => {
        const walker = document.createTreeWalker(input.querySelector('.cm-line')!, NodeFilter.SHOW_TEXT);
        const liveText = walker.nextNode() as Text | null;
        expect(liveText).not.toBeNull();
        liveText!.nodeValue = '你好';
        input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '你好' }));
        // Back-to-back phrase #2 starts synchronously before DOMObserver / rAF flushes phrase #1.
        input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
        docAtSecondStart = input.value;
        sendDisabledAtSecondStart = sendBtn(container).disabled;
        // Now CM6's DOM flush + rAF run.
        await Promise.resolve();
        await Promise.resolve();
        flushAnimationFrames();
      });

      // Confirm the race existed at compositionstart #2 AND stale preedit 'nihao' was NEVER committed!
      expect(docAtSecondStart).toBe('nihao');
      expect(sendDisabledAtSecondStart).toBe(true);
      expect(onChange).not.toHaveBeenCalledWith('nihao');
      expect(input.value).toBe('你好');
      expect(sendBtn(container).disabled).toBe(false);
      expect(onChange).toHaveBeenLastCalledWith('你好');

      // Phrase #2 is actively composing right after phrase #1 settled: typing preedit 'shijie' emits no premature onChange.
      onChange.mockClear();
      await act(async () => {
        input.dispatchEvent(new CompositionEvent('compositionupdate', { bubbles: true, data: 'shijie' }));
        setComposerInputValue(input, '你好shijie');
        setComposerInputSelection(input, '你好shijie'.length);
      });
      expect(onChange).not.toHaveBeenCalled();

      // Commit phrase #2 ('世界'): final text is '你好世界', and Ctrl+Z steps '你好世界' -> '你好' -> ''.
      await act(async () => {
        const walker = document.createTreeWalker(input.querySelector('.cm-line')!, NodeFilter.SHOW_TEXT);
        const liveText = walker.nextNode() as Text | null;
        expect(liveText).not.toBeNull();
        liveText!.nodeValue = '你好世界';
        input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '世界' }));
        await Promise.resolve();
        await Promise.resolve();
        flushAnimationFrames();
      });
      await settle(160);
      expect(input.value).toBe('你好世界');
      expect(onChange).toHaveBeenLastCalledWith('你好世界');

      await act(async () => {
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true }));
      });
      expect(input.value).toBe('你好');
      await act(async () => {
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true }));
      });
      expect(input.value).toBe('');

      // Part B: Ultra-fast <16ms compositionstart #2 + compositionupdate #2 before phrase #1's rAF never commits phrase #2's preedit.
      onChange.mockClear();
      await act(async () => {
        input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
        setComposerInputValue(input, 'ce');
        setComposerInputSelection(input, 2);
      });
      await act(async () => {
        const walker = document.createTreeWalker(input.querySelector('.cm-line')!, NodeFilter.SHOW_TEXT);
        const liveText = walker.nextNode() as Text | null;
        expect(liveText).not.toBeNull();
        liveText!.nodeValue = '测';
        input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '测' }));
        input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
        liveText!.nodeValue = '测s';
        input.dispatchEvent(new CompositionEvent('compositionupdate', { bubbles: true, data: 's' }));
        await Promise.resolve();
        await Promise.resolve();
        flushAnimationFrames();
      });
      expect(onChange).not.toHaveBeenCalled();

      await act(async () => {
        const walker = document.createTreeWalker(input.querySelector('.cm-line')!, NodeFilter.SHOW_TEXT);
        const liveText = walker.nextNode() as Text | null;
        expect(liveText).not.toBeNull();
        liveText!.nodeValue = '测试';
        input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '试' }));
        await Promise.resolve();
        await Promise.resolve();
        flushAnimationFrames();
      });
      await settle(160);
      expect(input.value).toBe('测试');
      expect(onChange).toHaveBeenCalledTimes(1);
      expect(onChange).toHaveBeenLastCalledWith('测试');
    } finally {
      window.requestAnimationFrame = origRaf;
      window.cancelAnimationFrame = origCaf;
      if (origUserAgentDescriptor !== undefined) {
        Object.defineProperty(window.navigator, 'userAgent', origUserAgentDescriptor);
      } else {
        delete (window.navigator as { userAgent?: string }).userAgent;
      }
    }
  });

  it('R2 review #3: queued item disappearing within <120ms of committing a Chinese edit preserves the committed edit via live workspace draftRef', async () => {
    const storageKey = 's_queue_vanish';
    writeDraft(storageKey, 'parked draft');
    let enterQueueEdit: (() => void) | undefined;
    let triggerQueueLeft: (() => void) | undefined;
    let latestCore: ReturnType<typeof useAgentWorkspaceCore> | undefined;
    let workspaceRenders = 0;

    function QueueVanishHarness() {
      workspaceRenders += 1;
      const target = useMemo(() => ({ sessionId: storageKey, agentId: 'main' }), []);
      const [queueEditing, setQueueEditing] = useState(false);
      const [savedDraft, setSavedDraft] = useState('');
      const [initialBody, setInitialBody] = useState('');
      const core = useAgentWorkspaceCore(target, null, {
        mountHost: 'seat',
        busyPlainSendMode: 'queue',
        interactionPlacementMode: 'tray',
        storageKey,
        syncInitialDraft: true,
        modelSwitchActive: false,
        resolveExecution: () => ({
          currentModel: 'fixture/kiki-pro',
          carriedThinking: undefined,
          profileDefaultEffort: () => undefined,
          autoCompact: {
            enabled: false,
            modelId: 'fixture/kiki-pro',
            modelLabel: 'Kiki Pro',
            maxContextTokens: 128000,
            running: false,
            profileName: 'agent',
            profileCatalog: { mode: 'disabled' as const },
          },
          busy: true,
          externalBindingSetting: undefined,
          sendTimingDefault: undefined,
          sessionRecord: undefined,
          durableIngress: undefined,
        }),
      });
      latestCore = core;
      enterQueueEdit = () => {
        setSavedDraft(core.draftRef.current);
        setInitialBody('queued initial');
        setQueueEditing(true);
        core.updateDraft('queued initial');
      };
      // Mirrors `SessionView.handleQueueEditLeftQueue()` reading `draftRef.current`.
      triggerQueueLeft = () => {
        setQueueEditing(false);
        const currentText = core.draftRef.current;
        if (currentText.trim() !== initialBody.trim()) {
          const merged = savedDraft.trim() !== '' && currentText.trim() !== '' && savedDraft !== currentText
            ? `${savedDraft}\n\n${currentText}`
            : currentText;
          core.updateDraft(merged);
        } else {
          core.updateDraft(savedDraft);
        }
      };

      return (
        <Composer
          {...core.composerProps}
          queueEditing={queueEditing}
          busy={true}
          disabled={false}
          model={undefined}
          defaultModel={undefined}
          serverDefaultModel="fixture/kiki-pro"
          modelSource="server-default"
          agentProfileCatalogMode={{ mode: 'disabled' }}
          permissionMode="manual"
          planMode={false}
          efforts={undefined}
          effort={undefined}
          onChangeModel={() => {}}
          onChangePermissionMode={() => {}}
          onChangePlanMode={() => {}}
          onChangeEffort={() => {}}
          onSend={() => {}}
        />
      );
    }

    const container = document.createElement('div');
    document.body.append(container);
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);

    await renderConnected(root, <QueueVanishHarness />);
    for (let i = 0; i < 4; i += 1) await settle();

    await act(async () => {
      enterQueueEdit!();
    });
    const input = composerInput(container);
    expect(input.value).toBe('queued initial');
    workspaceRenders = 0;

    // Commit a Chinese IME phrase onto the queued item...
    await act(async () => {
      input.focus();
      input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      setComposerInputValue(input, 'queued initial buchong');
      setComposerInputSelection(input, 'queued initial buchong'.length);
    });
    await act(async () => {
      const walker = document.createTreeWalker(input.querySelector('.cm-line')!, NodeFilter.SHOW_TEXT);
      const liveText = walker.nextNode() as Text | null;
      expect(liveText).not.toBeNull();
      liveText!.nodeValue = 'queued initial — 重要补充';
      input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: ' — 重要补充' }));
      await Promise.resolve();
      await Promise.resolve();
    });

    // Zero workspace renders during the commit, yet `draftRef.current` is already up to date (<120ms)!
    expect(workspaceRenders).toBe(0);
    expect(latestCore!.draftRef.current).toBe('queued initial — 重要补充');

    // Queue item disappears immediately (<120ms): `triggerQueueLeft` merges the committed phrase into `savedDraft`!
    await act(async () => {
      triggerQueueLeft!();
    });
    await settle(200);
    expect(input.value).toBe('parked draft\n\nqueued initial — 重要补充');
    expect(latestCore!.draftRef.current).toBe('parked draft\n\nqueued initial — 重要补充');
  });

  it('R2 review #4: same-task compositionend + blur before CM6 MutationObserver flush commits Chinese text atomically and undoes in 1 step', async () => {
    const onChange = vi.fn();
    const container = document.createElement('div');
    document.body.append(container);
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);

    await renderConnected(
      root,
      <Composer
        busy={false}
        disabled={false}
        value=""
        onChange={onChange}
        model={undefined}
        defaultModel={undefined}
        serverDefaultModel="fixture/kiki-pro"
        modelSource="server-default"
        agentProfileCatalogMode={{ mode: 'disabled' }}
        permissionMode="manual"
        planMode={false}
        efforts={undefined}
        effort={undefined}
        attachments={[]}
        onChangeAttachments={() => {}}
        onChangeModel={() => {}}
        onChangePermissionMode={() => {}}
        onChangePlanMode={() => {}}
        onChangeEffort={() => {}}
        onSend={() => {}}
      />,
    );
    for (let i = 0; i < 4; i += 1) await settle();

    const input = composerInput(container);
    onChange.mockClear();

    await act(async () => {
      input.focus();
      input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      setComposerInputValue(input, 'nihao');
      setComposerInputSelection(input, 5);
    });

    // Mutate DOM text node to '你好' AND fire BOTH `compositionend` and `blur` in the SAME synchronous JS task
    // before CM6's `Promise.resolve().then(() => view.observer.flush())` microtask runs!
    await act(async () => {
      const walker = document.createTreeWalker(input.querySelector('.cm-line')!, NodeFilter.SHOW_TEXT);
      const liveText = walker.nextNode() as Text | null;
      expect(liveText).not.toBeNull();
      liveText!.nodeValue = '你好';
      input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '你好' }));
      input.blur();
      await Promise.resolve();
      await Promise.resolve();
    });

    await settle(160);
    expect(input.value).toBe('你好');
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith('你好');

    // Single-step Ctrl+Z MUST restore '' directly, NEVER 'nihao'!
    await act(async () => {
      input.focus();
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true }));
    });
    expect(input.value).toBe('');
  });

  it('Seam 2 (real Android UA before CM6 import): intervening beforeinput(deleteContentBackward) delaying CM6 flush never commits stale preedit', async () => {
    const origUserAgentDescriptor = Object.getOwnPropertyDescriptor(window.navigator, 'userAgent');
    const origRaf = window.requestAnimationFrame;
    const origCaf = window.cancelAnimationFrame;
    let nextFrameId = 1;
    const pendingFrames = new Map<number, FrameRequestCallback>();
    Object.defineProperty(window.navigator, 'userAgent', {
      configurable: true,
      get: () => 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36',
    });
    window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      const id = nextFrameId++;
      pendingFrames.set(id, cb);
      return id;
    }) as typeof window.requestAnimationFrame;
    window.cancelAnimationFrame = ((id: number) => {
      pendingFrames.delete(id);
    }) as typeof window.cancelAnimationFrame;

    const flushOneAnimationFrameBatch = () => {
      const batch = [...pendingFrames.entries()];
      pendingFrames.clear();
      for (const [, cb] of batch) cb(performance.now());
    };

    const androidContainer = document.createElement('div');
    document.body.append(androidContainer);
    let androidRoot: { unmount: () => void } | null = null;
    try {
      // Load React + CodeMirror fresh AFTER stubbing Chrome Android UA so CM6's own
      // module-level `browser.android` / `browser.chrome` flags are genuinely true.
      vi.resetModules();
      const [reactMod, reactDomClientMod, cmMod] = await Promise.all([
        import('react'),
        import('react-dom/client'),
        import('./ComposerCodeMirror'),
      ]);
      const freshAct = reactMod.act;
      const freshCreateRoot = reactDomClientMod.createRoot;
      const FreshComposerCodeMirror = cmMod.ComposerCodeMirror;

      const inputRef: { current: ComposerInputHandle | null } = { current: null };
      const events: string[] = [];
      const root = freshCreateRoot(androidContainer);
      androidRoot = root;

      await freshAct(async () => {
        root.render(
          reactMod.createElement(FreshComposerCodeMirror, {
            inputRef,
            value: '',
            references: [],
            disabled: false,
            label: 'Android Message',
            placeholder: 'Type...',
            agentId: 'main',
            onChange: (next: string) => { events.push(`change:${next}`); },
            onSelection: () => {},
            onKeyDown: () => {},
            onFocus: () => {},
            onBlur: () => {},
            onCompositionStart: () => { events.push(`start:${inputRef.current?.value ?? ''}`); },
            onCompositionEnd: () => { events.push(`end:${inputRef.current?.value ?? ''}`); },
            onPaste: () => {},
          }),
        );
      });

      const cmContent = androidContainer.querySelector<HTMLElement>('[data-composer-input]')!;
      expect(cmContent).not.toBeNull();
      await freshAct(async () => {
        cmContent.focus();
        cmContent.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
        inputRef.current!.setRangeText('nihao', 0, 0);
      });
      events.length = 0;

      // Phrase #1 mutates DOM to '你好', fires compositionend -> compositionstart #2 -> beforeinput(deleteContentBackward)
      // so CM6's `delayAndroidKey()` postpones `DOMObserver.flush()` past the first rAF!
      await freshAct(async () => {
        const walker = document.createTreeWalker(cmContent.querySelector('.cm-line')!, NodeFilter.SHOW_TEXT);
        const liveText = walker.nextNode() as Text | null;
        expect(liveText).not.toBeNull();
        liveText!.nodeValue = '你好';
        cmContent.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '你好' }));
        cmContent.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
        cmContent.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType: 'deleteContentBackward' }));
        // Run animation frame batches until CM6's delayed Android key flush settles.
        flushOneAnimationFrameBatch();
        flushOneAnimationFrameBatch();
      });

      // Must NEVER finalize phrase #1 with stale preedit 'nihao'; phrase #1 commits '你好' BEFORE phrase #2 starts.
      expect(events).not.toContain('end:nihao');
      expect(events).toEqual(['end:你好', 'start:你好']);
      expect(inputRef.current!.value).toBe('你好');
    } finally {
      if (androidRoot !== null) {
        await act(async () => {
          androidRoot!.unmount();
        });
      }
      androidContainer.remove();
      window.requestAnimationFrame = origRaf;
      window.cancelAnimationFrame = origCaf;
      if (origUserAgentDescriptor !== undefined) {
        Object.defineProperty(window.navigator, 'userAgent', origUserAgentDescriptor);
      } else {
        delete (window.navigator as { userAgent?: string }).userAgent;
      }
      vi.resetModules();
    }
  });

  it('Seam 2 (desktop same-task): pending DOM mutation across synchronous compositionend -> compositionstart defers until CM6 flushes', async () => {
    const onChange = vi.fn();
    const container = document.createElement('div');
    document.body.append(container);
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);

    await renderConnected(
      root,
      <Composer
        busy={false}
        disabled={false}
        value=""
        onChange={onChange}
        model={undefined}
        defaultModel={undefined}
        serverDefaultModel="fixture/kiki-pro"
        modelSource="server-default"
        agentProfileCatalogMode={{ mode: 'disabled' }}
        permissionMode="manual"
        planMode={false}
        efforts={undefined}
        effort={undefined}
        attachments={[]}
        onChangeAttachments={() => {}}
        onChangeModel={() => {}}
        onChangePermissionMode={() => {}}
        onChangePlanMode={() => {}}
        onChangeEffort={() => {}}
        onSend={() => {}}
      />,
    );
    for (let i = 0; i < 4; i += 1) await settle();

    const input = composerInput(container);
    onChange.mockClear();

    await act(async () => {
      input.focus();
      input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      setComposerInputValue(input, 'nihao');
      setComposerInputSelection(input, 5);
    });

    await act(async () => {
      const walker = document.createTreeWalker(input.querySelector('.cm-line')!, NodeFilter.SHOW_TEXT);
      const liveText = walker.nextNode() as Text | null;
      expect(liveText).not.toBeNull();
      liveText!.nodeValue = '你好';
      input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '你好' }));
      input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });
    await settle(160);

    expect(onChange).not.toHaveBeenCalledWith('nihao');
    expect(onChange).toHaveBeenLastCalledWith('你好');
    expect(input.value).toBe('你好');
  });

  it('Seam 1 (concurrent safety): suspended React transition to owner B never redirects live owner A callbacks before commit', async () => {
    const onChangeA = vi.fn();
    const onChangeB = vi.fn();
    let resolveGate: (() => void) | null = null;
    const gatePromise = new Promise<void>((resolve) => {
      resolveGate = resolve;
    });
    let gateDone = false;
    void gatePromise.then(() => { gateDone = true; });

    function SuspendedSibling({ shouldSuspend }: { readonly shouldSuspend: boolean }) {
      if (shouldSuspend && !gateDone) {
        use(gatePromise);
      }
      return <span data-suspended-sibling="">ready</span>;
    }

    let triggerOwnerSwitch: (() => void) | null = null;
    function SuspendedTransitionHarness() {
      const [owner, setOwner] = useState<'A' | 'B'>('A');
      triggerOwnerSwitch = () => {
        startTransition(() => {
          setOwner('B');
        });
      };
      return (
        <Suspense fallback={<span>loading</span>}>
          <Composer
            sessionId={owner === 'A' ? 'session_concurrent_A' : 'session_concurrent_B'}
            busy={false}
            disabled={false}
            value={owner === 'A' ? '' : 'owner-B-draft'}
            valueRevision={owner === 'A' ? 0 : 1}
            onChange={owner === 'A' ? onChangeA : onChangeB}
            model={undefined}
            defaultModel={undefined}
            serverDefaultModel="fixture/kiki-pro"
            modelSource="server-default"
            agentProfileCatalogMode={{ mode: 'disabled' }}
            permissionMode="manual"
            planMode={false}
            efforts={undefined}
            effort={undefined}
            attachments={[]}
            onChangeAttachments={() => {}}
            onChangeModel={() => {}}
            onChangePermissionMode={() => {}}
            onChangePlanMode={() => {}}
            onChangeEffort={() => {}}
            onSend={() => {}}
          />
          <SuspendedSibling shouldSuspend={owner === 'B'} />
        </Suspense>
      );
    }

    const container = document.createElement('div');
    document.body.append(container);
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);

    await renderConnected(root, <SuspendedTransitionHarness />);
    for (let i = 0; i < 4; i += 1) await settle();

    const inputA = composerInput(container);
    expect(inputA.getAttribute('data-composer-session')).toBe('session_concurrent_A');
    onChangeA.mockClear();
    onChangeB.mockClear();

    await act(async () => {
      inputA.focus();
      inputA.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      setComposerInputValue(inputA, 'ni');
      setComposerInputSelection(inputA, 2);
    });

    // Start a React transition to owner B that suspends before commit: owner A remains live on screen!
    await act(async () => {
      triggerOwnerSwitch!();
    });
    expect(composerInput(container)).toBe(inputA);
    expect(inputA.getAttribute('data-composer-session')).toBe('session_concurrent_A');

    // Continuing preedit and finishing composition on still-mounted owner A MUST stay bound to owner A!
    await act(async () => {
      setComposerInputValue(inputA, 'nihao');
      setComposerInputSelection(inputA, 5);
    });
    expect(onChangeB).not.toHaveBeenCalled();

    await act(async () => {
      setComposerInputValue(inputA, '你好');
      setComposerInputSelection(inputA, 2);
      inputA.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '你好' }));
      await Promise.resolve();
      await Promise.resolve();
    });
    await settle(160);

    expect(onChangeA).toHaveBeenLastCalledWith('你好');
    expect(onChangeB).not.toHaveBeenCalled();

    // Now let owner B's transition commit cleanly.
    await act(async () => {
      resolveGate!();
      await gatePromise;
    });
    await settle();
    expect(composerInput(container).getAttribute('data-composer-session')).toBe('session_concurrent_B');
    expect(composerInput(container).value).toBe('owner-B-draft');
  });

  it('Seam 1 (focus continuity): preserves focus on fallback->fallback keyed remount and enabled A -> disabled B -> enabled B', async () => {
    // Part A: Focused fallback <textarea> composing on owner A -> enabled fallback <textarea> on owner B.
    const origMatchMedia = window.matchMedia;
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: query.includes('max-width: 767px'),
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
    try {
      const fbContainer = document.createElement('div');
      document.body.append(fbContainer);
      containers.push(fbContainer);
      const fbRoot = createRoot(fbContainer);
      roots.push(fbRoot);
      const fbRef: { current: ComposerInputHandle | null } = { current: null };

      const renderFallbackOwner = (ownerKey: string, value: string, externalRevision: number) => (
        <ComposerInput
          inputRef={fbRef}
          value={value}
          externalRevision={externalRevision}
          ownerKey={ownerKey}
          references={[]}
          disabled={false}
          label="Fallback"
          placeholder="Type..."
          agentId="main"
          onChange={() => {}}
          onSelection={() => {}}
          onKeyDown={() => {}}
          onFocus={() => {}}
          onBlur={() => {}}
          onCompositionStart={() => {}}
          onCompositionEnd={() => {}}
          onPaste={() => {}}
        />
      );

      await act(async () => {
        fbRoot.render(renderFallbackOwner('fb-A', '', 0));
      });
      const textareaA = fbContainer.querySelector<HTMLTextAreaElement>('textarea[data-composer-input]')!;
      expect(textareaA).not.toBeNull();
      await act(async () => {
        textareaA.focus();
        textareaA.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      });
      expect(document.activeElement).toBe(textareaA);

      // Switch owner while composing -> stays in fallback textarea (empty value, narrow viewport, not activated) and remounts with focus!
      await act(async () => {
        fbRoot.render(renderFallbackOwner('fb-B', '', 1));
      });
      const textareaB = fbContainer.querySelector<HTMLTextAreaElement>('textarea[data-composer-input]')!;
      expect(textareaB).not.toBeNull();
      expect(textareaB).not.toBe(textareaA);
      expect(document.activeElement).toBe(textareaB);
      expect(fbRef.current?.element).toBe(textareaB);
    } finally {
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        writable: true,
        value: origMatchMedia,
      });
    }

    // Part B: Enabled focused composing owner A -> disabled owner B -> re-enabled owner B restores focus to B!
    let setHarnessState: ((next: { readonly sessionId: string; readonly disabled: boolean; readonly value: string; readonly rev: number }) => void) | null = null;
    function DisabledOwnerFocusHarness() {
      const [state, setState] = useState({ sessionId: 'focus-A', disabled: false, value: '', rev: 0 });
      setHarnessState = setState;
      return (
        <Composer
          sessionId={state.sessionId}
          busy={false}
          disabled={state.disabled}
          value={state.value}
          valueRevision={state.rev}
          onChange={() => {}}
          model={undefined}
          defaultModel={undefined}
          serverDefaultModel="fixture/kiki-pro"
          modelSource="server-default"
          agentProfileCatalogMode={{ mode: 'disabled' }}
          permissionMode="manual"
          planMode={false}
          efforts={undefined}
          effort={undefined}
          attachments={[]}
          onChangeAttachments={() => {}}
          onChangeModel={() => {}}
          onChangePermissionMode={() => {}}
          onChangePlanMode={() => {}}
          onChangeEffort={() => {}}
          onSend={() => {}}
        />
      );
    }

    const container = document.createElement('div');
    document.body.append(container);
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);

    await renderConnected(root, <DisabledOwnerFocusHarness />);
    for (let i = 0; i < 4; i += 1) await settle();

    const inputA = composerInput(container);
    await act(async () => {
      inputA.focus();
      inputA.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      setComposerInputValue(inputA, 'nihao');
      setComposerInputSelection(inputA, 5);
    });
    expect(document.activeElement).toBe(inputA);

    // Switch to disabled owner B while composing -> remounts disabled B, focus falls back to body without flushing A's preedit.
    await act(async () => {
      setHarnessState!({ sessionId: 'focus-B', disabled: true, value: 'owner-B', rev: 1 });
    });
    const inputB = composerInput(container);
    expect(inputB).not.toBe(inputA);
    expect(inputB.value).toBe('owner-B');
    expect(document.activeElement).toBe(document.body);

    // When owner B re-enables, focus is cleanly restored onto owner B's remounted EditorView!
    await act(async () => {
      setHarnessState!({ sessionId: 'focus-B', disabled: false, value: 'owner-B', rev: 1 });
    });
    expect(composerInput(container)).toBe(inputB);
    expect(document.activeElement).toBe(inputB);
  });

  it('R2 F1/F2/F3: reconfigure never clears pending IME flush, disabled-blur never leaks cross-owner, and remount never steals claimed button focus', async () => {
    // F1: config.reconfigure (placeholder prop change) during pending DOM mutation between compositionend and CM6 flush
    const f1Events: string[] = [];
    const f1Ref: { current: ComposerInputHandle | null } = { current: null };
    const f1Container = document.createElement('div');
    document.body.append(f1Container);
    containers.push(f1Container);
    const f1Root = createRoot(f1Container);
    roots.push(f1Root);

    const renderF1 = (placeholder: string) => (
      <ComposerCodeMirror
        inputRef={f1Ref}
        value=""
        references={[]}
        disabled={false}
        label="F1"
        placeholder={placeholder}
        agentId="main"
        onChange={(next) => { f1Events.push(`change:${next}`); }}
        onSelection={() => {}}
        onKeyDown={() => {}}
        onFocus={() => {}}
        onBlur={() => {}}
        onCompositionStart={() => {}}
        onCompositionEnd={() => { f1Events.push(`end:${f1Ref.current?.value ?? ''}`); }}
        onPaste={() => {}}
      />
    );

    await act(async () => { f1Root.render(renderF1('Initial placeholder')); });
    const f1Content = f1Container.querySelector<HTMLElement>('[data-composer-input]')!;
    await act(async () => {
      f1Content.focus();
      f1Content.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      f1Ref.current!.setRangeText('nihao', 0, 0);
    });
    f1Events.length = 0;

    await act(async () => {
      const walker = document.createTreeWalker(f1Content.querySelector('.cm-line')!, NodeFilter.SHOW_TEXT);
      const liveText = walker.nextNode() as Text | null;
      expect(liveText).not.toBeNull();
      liveText!.nodeValue = '你好';
      f1Content.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '你好' }));
      // Trigger a pure effect-only reconfigure transaction BEFORE CM6's microtask DOMObserver flush runs!
      f1Root.render(renderF1('Updated placeholder'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(f1Events).not.toContain('end:nihao');
    expect(f1Events).toContain('end:你好');
    expect(f1Ref.current!.value).toBe('你好');

    // F2: Programmatic disable-blur on A -> disabled B suppresses onBlur so B's text never flushes into A
    const onBlurF2 = vi.fn();
    const f2Ref: { current: ComposerInputHandle | null } = { current: null };
    const f2Container = document.createElement('div');
    document.body.append(f2Container);
    containers.push(f2Container);
    const f2Root = createRoot(f2Container);
    roots.push(f2Root);

    const renderF2 = (sessionId: string, disabled: boolean, value: string, externalRevision: number) => (
      <ComposerCodeMirror
        inputRef={f2Ref}
        sessionId={sessionId}
        ownerKey={`${sessionId}:main`}
        externalRevision={externalRevision}
        value={value}
        references={[]}
        disabled={disabled}
        label="F2"
        placeholder="Type..."
        agentId="main"
        onChange={() => {}}
        onSelection={() => {}}
        onKeyDown={() => {}}
        onFocus={() => {}}
        onBlur={onBlurF2}
        onCompositionStart={() => {}}
        onCompositionEnd={() => {}}
        onPaste={() => {}}
      />
    );

    await act(async () => { f2Root.render(renderF2('f2-A', false, 'draft-A', 0)); });
    const f2Content = f2Container.querySelector<HTMLElement>('[data-composer-input]')!;
    await act(async () => { f2Content.focus(); });
    expect(document.activeElement).toBe(f2Content);
    onBlurF2.mockClear();

    await act(async () => { f2Root.render(renderF2('f2-B', true, 'draft-B', 1)); });
    expect(onBlurF2).not.toHaveBeenCalled();

    // F3: Clicking an external button while awaiting deferred blur keeps focus on that button across keyed remount
    let switchF3Owner: (() => void) | null = null;
    function F3Harness() {
      const [owner, setOwner] = useState<'A' | 'B'>('A');
      switchF3Owner = () => setOwner('B');
      return (
        <div>
          <button type="button" data-f3-sidebar-btn="">Sidebar Action</button>
          <Composer
            sessionId={owner === 'A' ? 'f3-A' : 'f3-B'}
            busy={false}
            disabled={false}
            value={owner === 'A' ? '' : 'draft-B'}
            valueRevision={owner === 'A' ? 0 : 1}
            onChange={() => {}}
            model={undefined}
            defaultModel={undefined}
            serverDefaultModel="fixture/kiki-pro"
            modelSource="server-default"
            agentProfileCatalogMode={{ mode: 'disabled' }}
            permissionMode="manual"
            planMode={false}
            efforts={undefined}
            effort={undefined}
            attachments={[]}
            onChangeAttachments={() => {}}
            onChangeModel={() => {}}
            onChangePermissionMode={() => {}}
            onChangePlanMode={() => {}}
            onChangeEffort={() => {}}
            onSend={() => {}}
          />
        </div>
      );
    }

    const f3Container = document.createElement('div');
    document.body.append(f3Container);
    containers.push(f3Container);
    const f3Root = createRoot(f3Container);
    roots.push(f3Root);

    await renderConnected(f3Root, <F3Harness />);
    for (let i = 0; i < 4; i += 1) await settle();

    const f3InputA = composerInput(f3Container);
    const sidebarBtn = f3Container.querySelector<HTMLButtonElement>('[data-f3-sidebar-btn]')!;
    await act(async () => {
      f3InputA.focus();
      f3InputA.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      setComposerInputValue(f3InputA, 'nihao');
      setComposerInputSelection(f3InputA, 5);
    });

    await act(async () => {
      const walker = document.createTreeWalker(f3InputA.querySelector('.cm-line')!, NodeFilter.SHOW_TEXT);
      const liveText = walker.nextNode() as Text | null;
      expect(liveText).not.toBeNull();
      liveText!.nodeValue = '你好';
      f3InputA.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '你好' }));
      // User clicks sidebar button -> activeElement moves to sidebarBtn while deferred blur is still pending!
      sidebarBtn.focus();
      switchF3Owner!();
    });
    expect(document.activeElement).toBe(sidebarBtn);
  });

  it('L2: continuous streaming over several seconds triggers 0 Composer re-renders from useComposerWorking 1Hz updates while ComposerWorkingLine tracks elapsed and quiet age', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    const t0 = new Date('2026-12-06T10:00:00.000Z').getTime();
    vi.setSystemTime(t0);
    try {
      let composerCommits = 0;
      let setBlocksExternally: ((blocks: readonly Block[]) => void) | null = null;

      const StreamingWorkingShell = () => {
        const [blocks, setBlocks] = useState<readonly Block[]>([
          {
            kind: 'user',
            id: 'u-stream-1',
            turnId: 't-stream-1',
            text: 'stream long answer',
            createdAt: new Date(t0).toISOString(),
            promptStatus: 'running',
          },
          {
            kind: 'assistant',
            id: 'a-stream-1',
            turnId: 't-stream-1',
            text: 'chunk-0',
            createdAt: new Date(t0).toISOString(),
            streaming: true,
          },
        ]);
        setBlocksExternally = setBlocks;

        const workingTiming = useComposerWorking({
          busy: true,
          scopeKey: 's_l2_stream',
          loaded: true,
          blocks,
          turnStartedAt: t0,
        });
        const workingInfo = useMemo(
          () => ({
            startedAt: workingTiming.startedAt,
            lastResponseAtStore: workingTiming.lastResponseAtStore,
          }),
          [workingTiming.startedAt, workingTiming.lastResponseAtStore],
        );
        // Mirror SessionView's `seat = useMemo(...)` memoization around `<Composer />`.
        const seatComposer = useMemo(
          () => (
            <Profiler
              id="composer-l2"
              onRender={() => {
                composerCommits += 1;
              }}
            >
              <Composer
                sessionId="s_l2_stream"
                busy={true}
                working={workingInfo}
                disabled={false}
                value=""
                onChange={() => {}}
                model={undefined}
                defaultModel={undefined}
                serverDefaultModel="fixture/kiki-pro"
                modelSource="server-default"
                agentProfileCatalogMode={{ mode: 'disabled' }}
                permissionMode="manual"
                planMode={false}
                efforts={undefined}
                effort={undefined}
                attachments={[]}
                onChangeAttachments={() => {}}
                onChangeModel={() => {}}
                onChangePermissionMode={() => {}}
                onChangePlanMode={() => {}}
                onChangeEffort={() => {}}
                onSend={() => {}}
              />
            </Profiler>
          ),
          [workingInfo],
        );
        return <div>{seatComposer}</div>;
      };

      const container = document.createElement('div');
      document.body.append(container);
      containers.push(container);
      const root = createRoot(container);
      roots.push(root);

      await renderConnected(root, <StreamingWorkingShell />);
      for (let i = 0; i < 4; i += 1) await settle();

      const line = () => container.querySelector('[data-composer-working]');
      expect(line()).not.toBeNull();
      expect(line()?.getAttribute('data-last-response-at')).toBe(String(t0));

      // Reset commit counter once initial mount has settled.
      composerCommits = 0;

      const emitStreamChunk = async (sec: number) => {
        await act(async () => {
          vi.advanceTimersByTime(1_000);
          setBlocksExternally!([
            {
              kind: 'user',
              id: 'u-stream-1',
              turnId: 't-stream-1',
              text: 'stream long answer',
              createdAt: new Date(t0).toISOString(),
              promptStatus: 'running',
            },
            {
              kind: 'assistant',
              id: 'a-stream-1',
              turnId: 't-stream-1',
              text: `chunk-${sec}${'x'.repeat(sec * 20)}`,
              createdAt: new Date(t0).toISOString(),
              streaming: true,
            },
          ]);
        });
      };

      // Stream 5 consecutive seconds of token updates (crossing five 1Hz boundaries).
      for (let sec = 1; sec <= 5; sec += 1) {
        await emitStreamChunk(sec);
      }

      // Zero Composer re-renders across all 5 seconds of 1Hz lastResponseAt updates!
      expect(composerCommits).toBe(0);
      expect(line()?.getAttribute('data-last-response-at')).toBe(String(t0 + 5_000));
      expect(line()?.textContent).toMatch(/5[s秒]/);

      // Pause streaming for 12s -> ComposerWorkingLine ticks quiet-age directly in DOM with 0 Composer re-renders.
      await act(async () => {
        vi.advanceTimersByTime(12_000);
      });
      expect(composerCommits).toBe(0);
      expect(line()?.textContent).toMatch(/17\s*[s秒]/);
      expect(line()?.textContent).toMatch(/12\s*[s秒]/);

      // Resume streaming -> quiet-age clears immediately in DOM, still 0 Composer re-renders.
      await act(async () => {
        setBlocksExternally!([
          {
            kind: 'user',
            id: 'u-stream-1',
            turnId: 't-stream-1',
            text: 'stream long answer',
            createdAt: new Date(t0).toISOString(),
            promptStatus: 'running',
          },
          {
            kind: 'assistant',
            id: 'a-stream-1',
            turnId: 't-stream-1',
            text: 'chunk-resumed',
            createdAt: new Date(t0).toISOString(),
            streaming: true,
          },
        ]);
      });
      expect(composerCommits).toBe(0);
      expect(line()?.getAttribute('data-last-response-at')).toBe(String(t0 + 17_000));
      expect(line()?.textContent).not.toMatch(/12\s*[s秒]/);
    } finally {
      vi.useRealTimers();
    }
  });

  it('L1: useAgentTimeline enters startTransition on real projected streaming deltas during typing and commits urgent interactions synchronously', async () => {
    const buildSnapshot = (
      text: string,
      interactions: AgentTranscriptSnapshot['interactions'] = [],
    ): AgentTranscriptSnapshot => ({
      items: [
        {
          kind: 'turn',
          turnId: 't-1',
          ordinal: 1,
          state: 'running',
          origin: { kind: 'user' },
          prompt: 'stream test',
          startedAt: '2026-12-06T10:00:00.000Z',
          steps: [
            {
              kind: 'step',
              stepId: 't-1.1',
              turnId: 't-1',
              ordinal: 1,
              state: 'running',
              frames: [
                { kind: 'text', frameId: 'f-1', role: 'assistant', text },
              ],
            },
          ],
        },
      ],
      tasks: [],
      interactions,
      attachments: [],
      todos: [],
      prompts: [
        {
          promptId: 'p-queued-1',
          status: 'queued',
          content: 'queued follow-up',
          createdAt: '2026-12-06T10:00:00.500Z',
          queuePosition: 1,
        },
      ],
      meta: {
        activity: 'turn',
        promptQueueHold: { reason: 'recovery', count: 1 },
      },
    });

    const listeners = new Set<() => void>();
    const initialProjected = projectAgentTranscriptView(
      createViewState('s_l1_timeline'),
      'main',
      buildSnapshot('start'),
    );
    let liveState: SessionViewState = initialProjected;
    const stubController = {
      sessionId: 's_l1_timeline',
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
      subscribeAgent: (_agentId: string, listener: () => void) => {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
      getState: () => liveState,
      getAgentState: () => liveState,
      getForest: () => ({ roots: [], byId: {}, childrenByParent: {} }),
    } as unknown as SessionController;

    let observedText = '';
    let observedPending = 0;
    const TimelineProbe = () => {
      const { state, pendingInteractionCount } = useAgentTimeline(stubController, 'main', {
        visible: true,
        sessionId: 's_l1_timeline',
      });
      const assistant = state.blocks.find((block) => block.kind === 'assistant');
      observedText = assistant?.kind === 'assistant' ? assistant.text : '';
      observedPending = pendingInteractionCount;
      return <div data-l1-text>{observedText}:{observedPending}</div>;
    };

    const container = document.createElement('div');
    document.body.append(container);
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);

    await renderConnected(root, <TimelineProbe />);
    expect(observedText).toBe('start');
    expect(observedPending).toBe(0);

    const transitionSpy = vi.spyOn(React, 'startTransition');
    try {
      // Real consecutive projection from `projectAgentTranscriptView` preserves
      // `queuedPromptMeta` & `promptQueueHold` reference identity, so
      // `isDeferrableStreamUpdate` returns true and `useAgentTimeline` enters `React.startTransition`.
      const streamedState = projectAgentTranscriptView(liveState, 'main', buildSnapshot('start + streamed delta'));
      expect(streamedState.queuedPromptMeta).toBe(liveState.queuedPromptMeta);
      expect(streamedState.promptQueueHold).toBe(liveState.promptQueueHold);
      expect(isDeferrableStreamUpdate(liveState, streamedState)).toBe(true);

      markInteractiveInputActive(240);
      await act(async () => {
        liveState = streamedState;
        for (const listener of listeners) listener();
      });
      expect(transitionSpy).toHaveBeenCalledTimes(1);
      expect(observedText).toBe('start + streamed delta');

      // Real projected urgent interaction (pending approval) while typing is active ->
      // `isDeferrableStreamUpdate` returns false and commits synchronously without `startTransition`.
      transitionSpy.mockClear();
      const approvalState = projectAgentTranscriptView(
        liveState,
        'main',
        buildSnapshot('start + streamed delta', [
          {
            interactionId: 'app-1',
            interactionKind: 'approval',
            state: 'pending',
            turnId: 't-1',
            stepId: 't-1.1',
            toolCallId: 'call-1',
            toolName: 'Bash',
            action: 'Run command',
            createdAt: '2026-12-06T10:00:01.000Z',
          } as unknown as AgentTranscriptSnapshot['interactions'][number],
        ]),
      );
      expect(isDeferrableStreamUpdate(liveState, approvalState)).toBe(false);

      markInteractiveInputActive(240);
      await act(async () => {
        liveState = approvalState;
        for (const listener of listeners) listener();
      });
      expect(transitionSpy).not.toHaveBeenCalled();
      expect(observedPending).toBe(1);
    } finally {
      transitionSpy.mockRestore();
    }
  });
});
