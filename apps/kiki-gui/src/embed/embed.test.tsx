// @vitest-environment jsdom
import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  buildPromptContent,
  type ComposerAttachment,
  type SelectionQuote,
} from '@kiki/session-core/composer';
import { createViewState } from '@kiki/session-core/session';
import { ApiError } from '@kiki/session-core/transport';

import { serializeSelectionCarryover } from '../components/agent-workspace/useConversationAnnotations';
import { Transcript } from '../components/Transcript';
import { I18nProvider, useI18n } from '../i18n';
import { EmbedApp } from './EmbedApp';
import {
  EmbedModeContext,
  fallbackOnEmbedForbidden,
  isForbiddenHttpError,
  shouldRetryInEmbed,
} from './embedContext';
import { createEmbedContextBridge } from './embedContextBridge';
import {
  applyEmbedContextMessage,
  emptyEmbedContextOwnership,
  pruneEmbedAttachmentOwnership,
  pruneEmbedOwnershipForLiveState,
  pruneEmbedQuoteOwnership,
  restoreEmbedOwnership,
} from './embedContextState';
import {
  fileMentionFromEmbedFile,
  imageAttachmentFromEmbedImage,
  parseEmbedInboundMessage,
  parseEmbedMode,
  quoteFromEmbedQuote,
  resolveEmbedTheme,
} from './protocol';

const ONE_PIXEL_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=';
const ONE_PIXEL_PNG_DATA_URL = `data:image/png;base64,${ONE_PIXEL_PNG_BASE64}`;

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let activeRoot: Root | null = null;
let activeContainer: HTMLDivElement | null = null;

function mountElement(element: ReactElement): {
  container: HTMLDivElement;
  rerender: (next: ReactElement) => void;
} {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  activeContainer = container;
  activeRoot = root;
  act(() => {
    root.render(element);
  });
  return {
    container,
    rerender: (next: ReactElement) => {
      act(() => {
        root.render(next);
      });
    },
  };
}

afterEach(() => {
  if (activeRoot !== null) {
    act(() => {
      activeRoot?.unmount();
    });
    activeRoot = null;
  }
  activeContainer?.remove();
  activeContainer = null;
  localStorage.clear();
});

describe('I18nProvider overrides', () => {
  function CopyProbe() {
    const { t } = useI18n();
    return (
      <div>
        <span data-testid="placeholder">{t('composer.placeholder')}</span>
        <span data-testid="blank">{t('transcript.blank')}</span>
        <span data-testid="interpolated">{t('composer.inheritServer', { model: 'g4n' })}</span>
      </div>
    );
  }

  it('applies per-locale overrides with parameter interpolation when provided and falls back to native copy otherwise', () => {
    localStorage.setItem('kiki.locale', 'en');
    const { container, rerender } = mountElement(
      <I18nProvider
        overrides={{
          en: {
            'composer.placeholder': 'Tell the AI…',
            'transcript.blank': 'Nothing here yet.',
            'composer.inheritServer': 'Server default ({model})',
          },
        }}
      >
        <CopyProbe />
      </I18nProvider>,
    );

    expect(container.querySelector('[data-testid="placeholder"]')?.textContent).toBe('Tell the AI…');
    expect(container.querySelector('[data-testid="blank"]')?.textContent).toBe('Nothing here yet.');
    expect(container.querySelector('[data-testid="interpolated"]')?.textContent).toBe('Server default (g4n)');

    // Studio mode omits overrides: native Kiki copy must remain intact.
    rerender(
      <I18nProvider overrides={undefined}>
        <CopyProbe />
      </I18nProvider>,
    );
    expect(container.querySelector('[data-testid="placeholder"]')?.textContent).not.toBe('Tell the AI…');
    expect(container.querySelector('[data-testid="blank"]')?.textContent).not.toBe('Nothing here yet.');
  });
});

describe('embed mode, theme & postMessage protocol parsing', () => {
  it('resolves chat vs studio mode and default themes without regressing chat defaults', () => {
    expect(parseEmbedMode(null)).toBe('chat');
    expect(parseEmbedMode('chat')).toBe('chat');
    expect(parseEmbedMode('studio')).toBe('studio');
    expect(parseEmbedMode('unknown')).toBe('chat');

    expect(resolveEmbedTheme(null, 'chat')).toBe('dark');
    expect(resolveEmbedTheme('light', 'chat')).toBe('light');
    expect(resolveEmbedTheme(null, 'studio')).toBe('light');
    expect(resolveEmbedTheme('dark', 'studio')).toBe('dark');
    expect(resolveEmbedTheme('invalid', 'studio')).toBe('light');
  });

  it('parses valid kiki-embed inbound messages and rejects malformed payloads', () => {
    expect(parseEmbedInboundMessage({ type: 'kiki-embed:theme', theme: 'dark' })).toEqual({
      type: 'kiki-embed:theme',
      theme: 'dark',
    });
    expect(parseEmbedInboundMessage({ type: 'kiki-embed:theme', theme: 'sepia' })).toBeNull();

    expect(parseEmbedInboundMessage({ type: 'kiki-embed:session', sessionId: '  sess-42  ' })).toEqual({
      type: 'kiki-embed:session',
      sessionId: 'sess-42',
    });
    expect(parseEmbedInboundMessage({ type: 'kiki-embed:session', sessionId: '   ' })).toBeNull();

    expect(
      parseEmbedInboundMessage({
        type: 'kiki-embed:context',
        action: 'upsert',
        contextKey: 'card-1',
        files: [{ path: 'src/App.tsx', isDir: false }],
        images: [{ name: 'shot.png', mediaType: 'image/png', dataUrl: ONE_PIXEL_PNG_DATA_URL }],
        quotes: [{ id: 'q1', quote: 'Check header padding', source: 'Preview' }],
        text: 'Please review this card.',
      }),
    ).toEqual({
      type: 'kiki-embed:context',
      action: 'upsert',
      contextKey: 'card-1',
      files: [{ path: 'src/App.tsx', isDir: false }],
      images: [{ name: 'shot.png', mediaType: 'image/png', dataUrl: ONE_PIXEL_PNG_DATA_URL }],
      quotes: [{ id: 'q1', quote: 'Check header padding', source: 'Preview' }],
      text: 'Please review this card.',
    });

    expect(parseEmbedInboundMessage({ type: 'kiki-embed:context', action: 'replace' })).toBeNull();
    expect(parseEmbedInboundMessage({ type: 'other:event' })).toBeNull();
    expect(parseEmbedInboundMessage(null)).toBeNull();
  });

  it('converts files, base64 dataUrl images, and quotes to native composer primitives', () => {
    const file = fileMentionFromEmbedFile({ path: 'apps/kiki-gui/src/embed/EmbedApp.tsx' });
    expect(file).toEqual({
      kind: 'file',
      path: 'apps/kiki-gui/src/embed/EmbedApp.tsx',
      name: 'EmbedApp.tsx',
      isDir: false,
    });

    const image = imageAttachmentFromEmbedImage({
      name: 'canvas.png',
      mediaType: 'image/png',
      dataUrl: ONE_PIXEL_PNG_DATA_URL,
    });
    expect(image).not.toBeNull();
    expect(image?.kind).toBe('image');
    expect(image?.mediaType).toBe('image/png');
    expect(image?.data).toBe(ONE_PIXEL_PNG_BASE64);
    expect(image?.size).toBeGreaterThan(0);

    expect(
      imageAttachmentFromEmbedImage({
        mediaType: 'image/svg+xml',
        dataUrl: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
      }),
    ).toBeNull();

    // [B4] Reject MIME spoofing (SVG disguised as PNG) and declared/dataUrl MIME mismatches
    expect(
      imageAttachmentFromEmbedImage({
        mediaType: 'image/png',
        dataUrl: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
      }),
    ).toBeNull();
    expect(
      imageAttachmentFromEmbedImage({
        mediaType: 'image/png',
        dataUrl: `data:image/jpeg;base64,${ONE_PIXEL_PNG_BASE64}`,
      }),
    ).toBeNull();

    // [B4] Reject malformed base64 padding ('====', inline '=') and oversized dataUrl
    expect(
      imageAttachmentFromEmbedImage({
        mediaType: 'image/png',
        dataUrl: 'data:image/png;base64,====',
      }),
    ).toBeNull();
    expect(
      imageAttachmentFromEmbedImage({
        mediaType: 'image/png',
        dataUrl: 'data:image/png;base64,AA=A',
      }),
    ).toBeNull();
    expect(
      imageAttachmentFromEmbedImage({
        mediaType: 'image/png',
        dataUrl: `data:image/png;base64,${'A'.repeat(14_500_000)}`,
      }),
    ).toBeNull();

    const quote = quoteFromEmbedQuote('sel-1', 0, {
      id: 'node-9',
      quote: 'Tighten card contrast',
      source: 'Inspector',
    });
    expect(quote).toEqual({
      id: 'embed:sel-1:node-9',
      quote: 'Inspector: Tighten card contrast',
    });
  });
});

describe('embed context state transitions & carryover serialization', () => {
  it('handles upsert idempotency, scoped remove, clear, and preserves user-added items', () => {
    const manualFile: ComposerAttachment = {
      kind: 'file',
      path: 'README.md',
      name: 'README.md',
      isDir: false,
    };
    const manualQuote: SelectionQuote = {
      id: 'user-quote-1',
      quote: 'User own quote',
    };

    let state = {
      draft: 'User opening note',
      attachments: [manualFile] as readonly ComposerAttachment[],
      quotes: [manualQuote] as readonly SelectionQuote[],
      ownership: emptyEmbedContextOwnership(),
    };

    state = applyEmbedContextMessage(state, {
      type: 'kiki-embed:context',
      action: 'upsert',
      contextKey: 'panel-a',
      files: [{ path: 'src/a.ts' }],
      images: [{ name: 'a.png', mediaType: 'image/png', dataUrl: ONE_PIXEL_PNG_DATA_URL }],
      quotes: [{ id: 'qa', quote: 'First finding' }],
      text: 'Inspect panel A',
    });
    expect(state.attachments).toHaveLength(3);
    expect(state.quotes).toHaveLength(2);
    expect(state.draft).toBe('User opening note\n\nInspect panel A');

    // Re-upsert key A (idempotent replacement, no duplicates)
    state = applyEmbedContextMessage(state, {
      type: 'kiki-embed:context',
      action: 'upsert',
      contextKey: 'panel-a',
      files: [{ path: 'README.md' }, { path: 'src/a-updated.ts' }],
      images: [{ name: 'a2.png', mediaType: 'image/png', dataUrl: ONE_PIXEL_PNG_DATA_URL }],
      quotes: [{ id: 'qa', quote: 'Updated finding' }],
      text: 'Inspect panel A v2',
    });
    expect(state.attachments).toHaveLength(3);
    expect(state.attachments.map((a) => a.name)).toEqual(['README.md', 'a-updated.ts', 'a2.png']);
    expect(state.quotes.map((q) => q.quote)).toEqual(['User own quote', 'Updated finding']);
    expect(state.draft).toBe('User opening note\n\nInspect panel A v2');

    // Upsert key B alongside key A
    state = applyEmbedContextMessage(state, {
      type: 'kiki-embed:context',
      action: 'upsert',
      contextKey: 'panel-b',
      files: [{ path: 'src/b.ts' }],
      quotes: [{ id: 'qb', quote: 'Second finding' }],
    });
    expect(state.attachments).toHaveLength(4);
    expect(state.quotes).toHaveLength(3);

    // Remove only key A: key B and manual items stay intact
    state = applyEmbedContextMessage(state, {
      type: 'kiki-embed:context',
      action: 'remove',
      contextKey: 'panel-a',
    });
    expect(state.attachments.map((a) => a.name)).toEqual(['README.md', 'b.ts']);
    expect(state.quotes.map((q) => q.quote)).toEqual(['User own quote', 'Second finding']);
    expect(state.draft).toBe('User opening note');

    // Clear removes remaining embed-owned key B while keeping manual items
    state = applyEmbedContextMessage(state, {
      type: 'kiki-embed:context',
      action: 'clear',
    });
    expect(state.attachments).toEqual([manualFile]);
    expect(state.quotes).toEqual([manualQuote]);
    expect(state.draft).toBe('User opening note');
    expect(state.ownership.byKey.size).toBe(0);
  });

  it('prunes ownership cleanly on manual × dismissal and serializes quotes/files into prompt content', () => {
    const state = applyEmbedContextMessage(
      {
        draft: '',
        attachments: [],
        quotes: [],
        ownership: emptyEmbedContextOwnership(),
      },
      {
        type: 'kiki-embed:context',
        action: 'upsert',
        contextKey: 'card-x',
        files: [{ path: 'src/x.ts' }],
        quotes: [{ id: 'qx', quote: 'Remove me' }],
      },
    );

    let ownership = pruneEmbedAttachmentOwnership(state.ownership, state.attachments.slice(1));
    ownership = pruneEmbedQuoteOwnership(ownership, state.quotes.slice(1));
    expect(ownership.byKey.size).toBe(0);

    const carry = serializeSelectionCarryover([], 'Fix this issue', undefined, state.quotes);
    const parts = buildPromptContent(carry.quotedText, state.attachments, carry.presentation);
    expect(parts).not.toBeNull();
    const textPart = parts?.find((part) => part.type === 'text');
    expect(textPart?.type === 'text' ? textPart.text : '').toContain('Remove me');
    expect(textPart?.type === 'text' ? textPart.text : '').toContain('@src/x.ts');
  });

  it('preserves concurrent ownership on release and restores ownership on failed normal/steer recovery', () => {
    // Seed key A, capture submission snapshot, then concurrently upsert key B before release
    const beforeSend = applyEmbedContextMessage(
      {
        draft: '',
        attachments: [],
        quotes: [],
        ownership: emptyEmbedContextOwnership(),
      },
      {
        type: 'kiki-embed:context',
        action: 'upsert',
        contextKey: 'panel-a',
        files: [{ path: 'src/a.ts' }],
        quotes: [{ id: 'qa', quote: 'Quote A' }],
        text: 'Draft A',
      },
    );
    const capturedOwnership = beforeSend.ownership;

    // Concurrent key B arrives while A is in flight; A's quote clears on release, B stays live
    const withB = applyEmbedContextMessage(beforeSend, {
      type: 'kiki-embed:context',
      action: 'upsert',
      contextKey: 'panel-b',
      files: [{ path: 'src/b.ts' }],
      quotes: [{ id: 'qb', quote: 'Quote B' }],
    });
    const afterPartialReleaseLive = {
      draft: withB.draft,
      attachments: withB.attachments,
      quotes: withB.quotes.filter((q) => q.id !== 'embed:panel-a:qa'),
    };
    const prunedAfterRelease = pruneEmbedOwnershipForLiveState(withB.ownership, afterPartialReleaseLive);
    expect(prunedAfterRelease.byKey.has('panel-b')).toBe(true);
    expect(prunedAfterRelease.byKey.get('panel-a')?.quoteIds).toEqual([]);

    // Full release clears A (draft + attachments + quotes), then send/steer fails and recovers A
    const afterFullRelease = pruneEmbedOwnershipForLiveState(beforeSend.ownership, {
      draft: '',
      attachments: [],
      quotes: [],
    });
    expect(afterFullRelease.byKey.size).toBe(0);

    // Concurrent key B arrives after full release, then A is recovered on failure
    const liveWithB = applyEmbedContextMessage(
      {
        draft: '',
        attachments: [],
        quotes: [],
        ownership: afterFullRelease,
      },
      {
        type: 'kiki-embed:context',
        action: 'upsert',
        contextKey: 'panel-b',
        files: [{ path: 'src/b.ts' }],
        quotes: [{ id: 'qb', quote: 'Quote B' }],
      },
    );
    const recoveredLive = {
      draft: beforeSend.draft,
      attachments: [...beforeSend.attachments, ...liveWithB.attachments],
      quotes: [...beforeSend.quotes, ...liveWithB.quotes],
    };
    const restoredOwnership = restoreEmbedOwnership(
      liveWithB.ownership,
      capturedOwnership,
      recoveredLive,
    );
    expect(restoredOwnership.byKey.has('panel-a')).toBe(true);
    expect(restoredOwnership.byKey.has('panel-b')).toBe(true);

    // Subsequent remove('panel-a') removes recovered A cleanly without touching B
    const afterRemoveA = applyEmbedContextMessage(
      { ...recoveredLive, ownership: restoredOwnership },
      { type: 'kiki-embed:context', action: 'remove', contextKey: 'panel-a' },
    );
    expect(afterRemoveA.draft).toBe('');
    expect(afterRemoveA.attachments.map((item) => item.name)).toEqual(['b.ts']);
    expect(afterRemoveA.quotes.map((item) => item.quote)).toEqual(['Quote B']);
  });

  it('keeps a shared file attachment alive until every embed context referencing it is removed, while preserving manual files', () => {
    const manualFile: ComposerAttachment = {
      kind: 'file',
      path: 'src/manual.ts',
      name: 'manual.ts',
      isDir: false,
    };
    const base = {
      draft: '',
      attachments: [manualFile],
      quotes: [],
      ownership: emptyEmbedContextOwnership(),
    };
    const withA = applyEmbedContextMessage(base, {
      type: 'kiki-embed:context',
      action: 'upsert',
      contextKey: 'ctx-a',
      files: [{ path: 'src/shared.ts' }],
    });
    const withAB = applyEmbedContextMessage(withA, {
      type: 'kiki-embed:context',
      action: 'upsert',
      contextKey: 'ctx-b',
      files: [{ path: 'src/shared.ts' }],
    });
    expect(withAB.attachments.map((item) => (item.kind === 'file' ? item.path : item.name))).toEqual([
      'src/manual.ts',
      'src/shared.ts',
    ]);

    // Removing A first keeps shared.ts for B; removing B drops shared.ts while keeping manual.ts
    const removeAThenB1 = applyEmbedContextMessage(withAB, {
      type: 'kiki-embed:context',
      action: 'remove',
      contextKey: 'ctx-a',
    });
    expect(removeAThenB1.attachments.map((item) => (item.kind === 'file' ? item.path : item.name))).toEqual([
      'src/manual.ts',
      'src/shared.ts',
    ]);
    const removeAThenB2 = applyEmbedContextMessage(removeAThenB1, {
      type: 'kiki-embed:context',
      action: 'remove',
      contextKey: 'ctx-b',
    });
    expect(removeAThenB2.attachments.map((item) => (item.kind === 'file' ? item.path : item.name))).toEqual([
      'src/manual.ts',
    ]);

    // Reverse order: removing B first keeps shared.ts for A; removing A drops shared.ts
    const removeBThenA1 = applyEmbedContextMessage(withAB, {
      type: 'kiki-embed:context',
      action: 'remove',
      contextKey: 'ctx-b',
    });
    expect(removeBThenA1.attachments.map((item) => (item.kind === 'file' ? item.path : item.name))).toEqual([
      'src/manual.ts',
      'src/shared.ts',
    ]);
    const removeBThenA2 = applyEmbedContextMessage(removeBThenA1, {
      type: 'kiki-embed:context',
      action: 'remove',
      contextKey: 'ctx-a',
    });
    expect(removeBThenA2.attachments.map((item) => (item.kind === 'file' ? item.path : item.name))).toEqual([
      'src/manual.ts',
    ]);

    // Upserting an embed context with a path already attached manually never claims or removes the manual attachment
    const withManualOverlap = applyEmbedContextMessage(base, {
      type: 'kiki-embed:context',
      action: 'upsert',
      contextKey: 'ctx-manual',
      files: [{ path: 'src/manual.ts' }],
    });
    const afterRemoveManualCtx = applyEmbedContextMessage(withManualOverlap, {
      type: 'kiki-embed:context',
      action: 'remove',
      contextKey: 'ctx-manual',
    });
    expect(afterRemoveManualCtx.attachments).toEqual([manualFile]);
  });

  it('prevents cross-session context leaks across cold-boot switches, rapid switches, and stale receiver mounts', () => {
    // (a) Early context queued for session A -> session switches to B before A mounts -> B gets ZERO messages from A
    const readyA = vi.fn<(sessionId: string) => void>();
    const appliedB: string[] = [];
    const bridgeCold = createEmbedContextBridge(readyA, 'sess-a');
    bridgeCold.dispatch({
      type: 'kiki-embed:context',
      action: 'upsert',
      contextKey: 'from-a',
      text: 'Secret A draft',
    });
    bridgeCold.resetPendingForSession('sess-b');
    bridgeCold.registerReceiver({
      sessionId: 'sess-b',
      apply: (msg) => { appliedB.push(msg.contextKey ?? 'default'); },
    });
    expect(appliedB).toEqual([]);
    expect(readyA).toHaveBeenCalledExactlyOnceWith('sess-b');

    // (b) Rapid A -> B -> C switches while unmounted discard B's queued context before C mounts
    const readyC = vi.fn<(sessionId: string) => void>();
    const appliedC: string[] = [];
    const bridgeRapid = createEmbedContextBridge(readyC, 'sess-a');
    bridgeRapid.resetPendingForSession('sess-b');
    bridgeRapid.dispatch({
      type: 'kiki-embed:context',
      action: 'upsert',
      contextKey: 'from-b',
      text: 'Transient B draft',
    });
    bridgeRapid.resetPendingForSession('sess-c');
    bridgeRapid.registerReceiver({
      sessionId: 'sess-c',
      apply: (msg) => { appliedC.push(msg.contextKey ?? 'default'); },
    });
    expect(appliedC).toEqual([]);
    expect(readyC).toHaveBeenCalledExactlyOnceWith('sess-c');

    // (c) Stale receiver A mounting after target switched to B must NOT steal B's queued context or emit ready
    const readyStale = vi.fn<(sessionId: string) => void>();
    const appliedStaleA: string[] = [];
    const appliedRealB: string[] = [];
    const bridgeStale = createEmbedContextBridge(readyStale, 'sess-a');
    bridgeStale.resetPendingForSession('sess-b');
    bridgeStale.dispatch({
      type: 'kiki-embed:context',
      action: 'upsert',
      contextKey: 'for-b-only',
      text: 'Only for B',
    });
    const staleUnreg = bridgeStale.registerReceiver({
      sessionId: 'sess-a',
      apply: (msg) => { appliedStaleA.push(msg.contextKey ?? 'default'); },
    });
    expect(appliedStaleA).toEqual([]);
    expect(readyStale).not.toHaveBeenCalled();
    expect(bridgeStale.getMountedSessionId()).toBeNull();
    staleUnreg();

    bridgeStale.registerReceiver({
      sessionId: 'sess-b',
      apply: (msg) => { appliedRealB.push(msg.contextKey ?? 'default'); },
    });
    expect(appliedRealB).toEqual(['for-b-only']);
    expect(readyStale).toHaveBeenCalledExactlyOnceWith('sess-b');
  });

  it('queues early context messages in EmbedContextBridge and flushes them once SessionView registers', () => {
    const readySpy = vi.fn<(sessionId: string) => void>();
    const applied: string[] = [];
    const bridge = createEmbedContextBridge(readySpy);

    bridge.dispatch({
      type: 'kiki-embed:context',
      action: 'upsert',
      contextKey: 'early-1',
      text: 'Early payload',
    });
    expect(readySpy).not.toHaveBeenCalled();

    const unregister1 = bridge.registerReceiver({
      sessionId: 'sess-1',
      apply: (msg) => { applied.push(`sess-1:${msg.contextKey}`); },
    });
    expect(applied).toEqual(['sess-1:early-1']);
    expect(readySpy).toHaveBeenCalledWith('sess-1');

    bridge.resetPendingForSession('sess-2');
    bridge.dispatch({
      type: 'kiki-embed:context',
      action: 'upsert',
      contextKey: 'for-sess-2',
      text: 'Second session payload',
    });
    expect(applied).toEqual(['sess-1:early-1']);

    unregister1();
    bridge.registerReceiver({
      sessionId: 'sess-2',
      apply: (msg) => { applied.push(`sess-2:${msg.contextKey}`); },
    });
    expect(applied).toEqual(['sess-1:early-1', 'sess-2:for-sess-2']);
    expect(readySpy).toHaveBeenLastCalledWith('sess-2');
  });
});

describe('embed-mode 403 resilience & empty healthy transcript', () => {
  it('swallows HTTP 403 only in embed mode and never swallows HTTP 401 AUTH_INVALID_TOKEN (code 40101) or non-403 errors', async () => {
    const forbidden = new ApiError({ code: 40301, msg: 'HTTP 403 forbidden by host proxy', data: null });
    const localOwnerForbidden = new ApiError({ code: 40101, msg: 'local_owner_required', data: null });
    const invalidToken401 = new ApiError({ code: 40101, msg: 'Unauthorized', data: null });
    const bare401 = { code: 40101, msg: 'Unauthorized' };
    const http401 = { status: 401, code: 40101, msg: 'Unauthorized' };
    const serverError = new ApiError({ code: 500, msg: 'internal server error', data: null });

    expect(isForbiddenHttpError(forbidden)).toBe(true);
    expect(isForbiddenHttpError(localOwnerForbidden)).toBe(true);
    expect(isForbiddenHttpError(new Error('HTTP 403 Forbidden'))).toBe(true);
    expect(isForbiddenHttpError({ status: 403 })).toBe(true);
    expect(isForbiddenHttpError({ statusCode: 403 })).toBe(true);

    // [B3] Bare HTTP 401 / AUTH_INVALID_TOKEN (40101) must NEVER be swallowed as 403
    expect(isForbiddenHttpError(invalidToken401)).toBe(false);
    expect(isForbiddenHttpError(bare401)).toBe(false);
    expect(isForbiddenHttpError(http401)).toBe(false);
    expect(isForbiddenHttpError(serverError)).toBe(false);

    await expect(
      fallbackOnEmbedForbidden('studio', () => Promise.reject(forbidden), () => ({ items: [] })),
    ).resolves.toEqual({ items: [] });
    await expect(
      fallbackOnEmbedForbidden('studio', () => Promise.reject(localOwnerForbidden), () => ({ items: [] })),
    ).resolves.toEqual({ items: [] });
    expect(shouldRetryInEmbed('studio', forbidden, true)).toBe(false);

    await expect(
      fallbackOnEmbedForbidden('studio', () => Promise.reject(invalidToken401), () => ({ items: [] })),
    ).rejects.toThrow('Unauthorized');
    await expect(
      fallbackOnEmbedForbidden('studio', () => Promise.reject(bare401), () => ({ items: [] })),
    ).rejects.toEqual(bare401);
    expect(shouldRetryInEmbed('studio', invalidToken401, true)).toBe(true);

    await expect(
      fallbackOnEmbedForbidden('studio', () => Promise.reject(serverError), () => ({ items: [] })),
    ).rejects.toThrow('internal server error');
    expect(shouldRetryInEmbed('studio', serverError, true)).toBe(true);

    await expect(
      fallbackOnEmbedForbidden(null, () => Promise.reject(forbidden), () => ({ items: [] })),
    ).rejects.toThrow('HTTP 403 forbidden by host proxy');
    expect(shouldRetryInEmbed(null, forbidden, true)).toBe(true);
  });

  it('shows calm empty state without a misleading Retry button for empty healthy sessions in embed mode, while keeping real errors visible', () => {
    localStorage.setItem('kiki.locale', 'zh');
    const noop = () => {};
    const noopAsync = () => Promise.resolve();
    const emptyHealthyState = {
      ...createViewState('sess-empty'),
      loaded: true,
      transcriptReady: true,
      historyCoverageKind: 'unknown' as const,
      hasMoreHistory: false,
      blocks: [],
    };

    const { container, rerender } = mountElement(
      <MemoryRouter>
        <I18nProvider>
          <EmbedModeContext.Provider value="studio">
            <Transcript
              state={emptyHealthyState}
              onLoadOlder={() => Promise.resolve(false)}
              onRetryLoad={noop}
              onResolveApproval={noopAsync}
              onAnswerQuestion={noopAsync}
              onDismissQuestion={noopAsync}
            />
          </EmbedModeContext.Provider>
        </I18nProvider>
      </MemoryRouter>,
    );

    const buttons = [...container.querySelectorAll('button')];
    expect(buttons.find((b) => b.textContent?.includes('重试'))).toBeUndefined();
    expect(container.querySelector('[data-history-unverified]')).toBeNull();

    // Real loadError must remain visible with its Retry button
    rerender(
      <MemoryRouter>
        <I18nProvider>
          <EmbedModeContext.Provider value="studio">
            <Transcript
              state={{ ...emptyHealthyState, loadError: 'Session failed to load' }}
              onLoadOlder={() => Promise.resolve(false)}
              onRetryLoad={noop}
              onResolveApproval={noopAsync}
              onAnswerQuestion={noopAsync}
              onDismissQuestion={noopAsync}
            />
          </EmbedModeContext.Provider>
        </I18nProvider>
      </MemoryRouter>,
    );

    expect(container.textContent).toContain('Session failed to load');
    const errorButtons = [...container.querySelectorAll('button')];
    expect(errorButtons.find((b) => b.textContent?.includes('重试'))).toBeDefined();
  });

  it('enforces same-origin postMessage, toggles studio vs chat CSS profile, and rejects cross-origin messages', () => {
    const themeSpy = vi.fn<(theme: 'light' | 'dark') => void>();
    const { container, rerender } = mountElement(
      <I18nProvider>
        <EmbedApp sessionId="" mode="studio" onThemeChange={themeSpy} />
      </I18nProvider>,
    );

    const studioRoot = container.querySelector('[data-embed-mode="studio"]');
    expect(studioRoot).not.toBeNull();
    expect(studioRoot?.classList.contains('kiki-embed--studio')).toBe(true);
    expect(studioRoot?.classList.contains('kiki-embed--chat')).toBe(false);

    // Cross-origin message must be ignored completely
    act(() => {
      window.dispatchEvent(
        new MessageEvent('message', {
          origin: 'https://untrusted.example.test',
          data: { type: 'kiki-embed:theme', theme: 'dark' },
        }),
      );
    });
    expect(themeSpy).not.toHaveBeenCalled();

    // Same-origin message is accepted
    act(() => {
      window.dispatchEvent(
        new MessageEvent('message', {
          origin: window.location.origin,
          data: { type: 'kiki-embed:theme', theme: 'dark' },
        }),
      );
    });
    expect(themeSpy).toHaveBeenCalledTimes(1);
    expect(themeSpy).toHaveBeenCalledWith('dark');

    // Default chat mode retains `.kiki-embed--chat`
    rerender(
      <I18nProvider>
        <EmbedApp sessionId="" mode="chat" onThemeChange={themeSpy} />
      </I18nProvider>,
    );
    const chatRoot = container.querySelector('[data-embed-mode="chat"]');
    expect(chatRoot).not.toBeNull();
    expect(chatRoot?.classList.contains('kiki-embed--chat')).toBe(true);
  });
});
