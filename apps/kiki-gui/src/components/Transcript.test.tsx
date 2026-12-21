// @vitest-environment jsdom

/**
 * Differential test for streaming markdown segmentation.
 *
 * AssistantMessage renders the settled streaming prefix as independently
 * memoized chunks (splitPrefixSegments) instead of one document, so a
 * paragraph-boundary delta re-parses only the newest chunk. That is only
 * legitimate if chunk-local parsing NEVER diverges from whole-document
 * parsing: this test renders both forms for every append prefix of a
 * simulated stream and requires the produced block-level DOM to be
 * byte-identical.
 *
 * The shiki code-engine loader is mocked out: highlighting is async and
 * would make the comparison timing-dependent; fence STRUCTURE still goes
 * through the production KikiCodeBlock chrome either way.
 *
 * Cases deliberately cover the constructs a naive blank-line splitter gets
 * wrong: >2KiB ``` and ~~~ fences containing blank lines, loose lists,
 * blockquote runs, and reference definitions (which force the single-
 * document fallback).
 */

import { act, useLayoutEffect, useState, type ComponentProps, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { createMemoryRouter, MemoryRouter, Route, Routes, RouterProvider, useLocation, useNavigationType } from 'react-router-dom';
import { clearNavHistory, getCurrentVisit, recordNavigation } from '../lib/navHistory';
import { getReadingSnapshot, saveReadingSnapshot, timelineSnapshotKey, type TimelineReadingSnapshot } from '../lib/navViewState';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import type { ApprovalDecision, QuestionAnswer } from '@kiki/protocol';
import { projectPresentedText, type AgentTranscriptSnapshot, type ContentRef } from '@kiki/transcript';

import {
  annotationOverrideId,
  getAnnotationOverridesSnapshot,
  readDraft,
  resetAnnotationOverridesForTests,
  selectionCarryoverPresentation,
  parseSelectionCarryovers,
  buildPromptContent,
  buildQuotePrefix,
  sourceTextVersion,
  type ComposerAttachment,
} from '@kiki/session-core/composer';
import {
  SessionController,
  agentTranscriptToBlocks,
  assistantMessageIdFromBlockId,
  buildAgentForest,
  createViewState,
  mergeResponseThinking,
  projectAgentTranscriptView,
  sessionAgentForestFromAgentSnapshots,
  type AgentForest,
  type AgentTreeNode,
  type Block,
  type DisplayNode,
  type SessionViewState,
  type SubagentBlock,
  type SystemBlock,
  type ToolBlock,
} from '@kiki/session-core/session';
import { writeSettings } from '@kiki/session-core/settings';
import {
  ASSISTANT_FRAME_ID,
  CHILD_AGENT_ID,
  PROMPT_ID,
  USER_MESSAGE_ID,
  appendOps,
  childAppendOps,
  childResetSnapshot,
  childFailureWireRecords,
  childCancellationWireRecords,
  childRetryWireRecords,
  replayAgentWire,
  completeTurnOps,
  olderTurnSnapshot,
  opsEvent,
  resetEvent,
  emptySnapshot,
  spawnChildOps,
  userTurnSnapshot,
} from '@kiki/session-core/session/__fixtures__/canonicalTranscript';
import { I18nProvider } from '../i18n';
import { translate } from '@kiki/session-core/i18n';
import { createConnectedTranscriptFixture } from '../test/connectedTranscriptFixture';
import { ApiError } from '@kiki/session-core/transport';
import type { AgentTranscriptResponse, KikiClient } from '../lib/client';
import { ConnectionContext, type ConnectionValue } from '../state/connection';
import { revealSubagentCard } from './ActivityHistory';
import { locateInTimeline, normalizeTurnId, registerTimelineLocator, resetTimelineLocatorsForTests } from '../lib/timelineLocate';
import { clearToasts, getToasts } from '../lib/toasts';
import { readTimelineVisitLocator } from '../lib/useTimelineNavigation';
import { Markdown } from './Markdown';
import { InteractionPlacementContext } from './Interactions';
import { RenderedImageScope, useRenderedImageTargets } from './markdown/renderedImages';
import { MediaPartList, MediaPreviewProvider } from './mediaPreview';
import { LazyMediaLightbox, LazyPreviewWorkspace } from './preview/PreviewLoadBoundary';
import { resolveSubagentToolCalls } from './subagentToolCalls';
import { ToolCard, toolIcon, resolvedToolName } from './ToolCard';
import { FloorNavRail, resolveVirtualFloorId } from './FloorNavRail';
import {
  filterMediaNotRenderedInText,
  mergeSubagentRows,
  subagentAutoForm,
  Transcript,
  TranscriptLoading,
  TurnTailLine,
  type TranscriptRowActions,
} from './Transcript';
import { messageLinkHref, mergeLoadedAttachments } from './RowActions';
import { composerInput, setComposerInputValue } from './composerInputTestUtils';
import { ConversationShell } from './ConversationShell';
import { SessionRouteView } from './SessionView';
import { displayUserMessageText, editableUserMessageText } from './message/messageSource';
import { MessageViewContext } from './message/messageViewContext';
import {
  TranscriptRowDispatcher,
  type TranscriptRowDispatcherSharedProps,
  type TranscriptRowRenderers,
} from './timeline/TranscriptRowDispatcher';
import { clearTranscriptSessionCache } from './timeline/transcriptSessionCache';

vi.mock('./markdown/streamdown-plugins', async (importOriginal) => {
  const original = await importOriginal<typeof import('./markdown/streamdown-plugins')>();
  return { ...original, useStreamdownPlugins: () => ({}) };
});

// The gallery order seam wraps every original block in a context provider and
// renders no DOM of its own, so its props are what the seam is observed by;
// the real context still reaches every consumer of the module.
const galleryOrderProbe = vi.hoisted(() => ({ calls: [] as { agentId: string; order: number; blockId: string }[] }));

vi.mock('./mediaPreviewContext', async (importOriginal) => {
  const original = await importOriginal<typeof import('./mediaPreviewContext')>();
  return {
    ...original,
    MediaGalleryOrder: ({ agentId, order, blockId, children }: { agentId: string; order: number; blockId: string; children: ReactNode }) => {
      galleryOrderProbe.calls.push({ agentId, order, blockId });
      return children;
    },
  };
});

const roots: Root[] = [];
const containers: HTMLDivElement[] = [];
const originalElementDescriptors = new Map<PropertyKey, PropertyDescriptor | undefined>();
const elementHeights = new WeakMap<Element, number>();
const blockHeights = new Map<string, number>();
const resizeObservers = new Set<TestResizeObserver>();

class TestResizeObserver {
  readonly observed = new Set<Element>();

  constructor(private readonly callback: ResizeObserverCallback) {
    resizeObservers.add(this);
  }

  observe(target: Element): void {
    this.observed.add(target);
  }

  unobserve(target: Element): void {
    this.observed.delete(target);
  }

  disconnect(): void {
    this.observed.clear();
    resizeObservers.delete(this);
  }

  trigger(target: Element, blockSize: number, inlineSize = 760): void {
    if (!this.observed.has(target)) return;
    this.callback([
      {
        target,
        borderBoxSize: [{ blockSize, inlineSize }],
        contentRect: { height: blockSize, width: inlineSize },
      } as unknown as ResizeObserverEntry,
    ], this as unknown as ResizeObserver);
  }

  triggerWithoutBorderBoxSize(target: Element): void {
    if (!this.observed.has(target)) return;
    this.callback([{ target } as unknown as ResizeObserverEntry], this as unknown as ResizeObserver);
  }
}

function resizeElement(target: Element, blockSize: number, inlineSize = 760): void {
  elementHeights.set(target, blockSize);
  for (const observer of resizeObservers) observer.trigger(target, blockSize, inlineSize);
}

function installElementProperty(key: PropertyKey, descriptor: PropertyDescriptor): void {
  originalElementDescriptors.set(key, Object.getOwnPropertyDescriptor(HTMLElement.prototype, key));
  Object.defineProperty(HTMLElement.prototype, key, { configurable: true, ...descriptor });
}

function restoreElementProperties(): void {
  for (const [key, descriptor] of originalElementDescriptors) {
    if (descriptor === undefined) delete (HTMLElement.prototype as unknown as Record<PropertyKey, unknown>)[key];
    else Object.defineProperty(HTMLElement.prototype, key, descriptor);
  }
}

function makeRoot(): { root: Root; container: HTMLDivElement } {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  containers.push(container);
  return { root, container };
}

/**
 * Render and wait for quiescence. Streamdown commits re-parsed blocks via
 * `startTransition` (streamdown/dist/chunk-*.js: `useEffect(() => {
 * U(() => setBlocks(fe)) })`), so immediately after a flushSync render the
 * DOM still shows the PREVIOUS content — and the transition commit itself
 * chains through further scheduled work (observed: several macrotasks).
 * `await act(...)` drains React's act queue recursively until everything —
 * transitions included — has landed, so both sides are compared settled.
 */
const editFixture = createConnectedTranscriptFixture();

async function renderSettled(root: Root, node: ReactNode, connected = false, initialEntries?: string[]): Promise<void> {
  const paint = async (content: ReactNode) => {
    await act(async () => {
      flushSync(() => {
        root.render(<MemoryRouter initialEntries={initialEntries}><I18nProvider>{content}</I18nProvider></MemoryRouter>);
      });
    });
  };
  if (connected) await editFixture.render(node, paint);
  else await paint(node);
}

beforeAll(() => {
  localStorage.setItem('kiki.locale', 'en');
  vi.stubGlobal('__KIKI_PROXY_TARGET__', 'http://127.0.0.1:58627');
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  installElementProperty('offsetHeight', {
    get(this: HTMLElement) {
      if (this.hasAttribute('data-transcript-scroll')) return 320;
      if (this.parentElement?.hasAttribute('data-content-range-text')) return 240;
      if (this.hasAttribute('data-transcript-virtual-item')) {
        const blockId = this.querySelector<HTMLElement>('[data-block-id]')?.dataset['blockId'];
        return elementHeights.get(this) ?? (blockId === undefined ? undefined : blockHeights.get(blockId)) ?? 96;
      }
      return 0;
    },
  });
  installElementProperty('offsetWidth', {
    get(this: HTMLElement) {
      return this.hasAttribute('data-transcript-scroll') ? 760 : 0;
    },
  });
  installElementProperty('clientHeight', {
    get(this: HTMLElement) {
      if (this.hasAttribute('data-transcript-scroll')) return 320;
      if (this.parentElement?.hasAttribute('data-content-range-text')) return 240;
      return 0;
    },
  });
  installElementProperty('scrollHeight', {
    get(this: HTMLElement) {
      if (!this.hasAttribute('data-transcript-scroll')) return 0;
      const content = this.querySelector<HTMLElement>('[data-transcript-virtual-content]');
      let height = Math.max(320, Number.parseFloat(content?.style.height ?? '0'));
      for (const item of this.querySelectorAll<HTMLElement>('[data-transcript-virtual-item]')) {
        height = Math.max(height, virtualItemStart(item) + item.offsetHeight + 60);
      }
      this.scrollTop = Math.min(this.scrollTop, height - 320);
      return height;
    },
  });
  installElementProperty('scrollTo', {
    value(this: HTMLElement, options: ScrollToOptions | number, y?: number) {
      const requested = typeof options === 'number' ? (y ?? 0) : (options.top ?? this.scrollTop);
      const behavior = typeof options === 'number' ? 'auto' : (options.behavior ?? 'auto');
      const apply = () => {
        this.scrollTop = Math.max(0, Math.min(requested, this.scrollHeight - this.clientHeight));
        this.dispatchEvent(new Event('scroll'));
      };
      // Smooth scrolls are progressive in a real browser. Jumping instantly
      // would put the viewport AT the target before the virtualizer's
      // reconcile tick, flipping its keepSmooth guard off and letting the
      // at-end re-pin yank the scroll back — deferring one frame preserves
      // the production invariant under jsdom.
      if (behavior === 'smooth' && typeof window.requestAnimationFrame === 'function') {
        window.requestAnimationFrame(() => apply());
        return;
      }
      apply();
    },
  });
  vi.stubGlobal('ResizeObserver', TestResizeObserver);
});

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      flushSync(() => {
        root.unmount();
      });
    });
  }
  for (const container of containers.splice(0)) container.remove();
  clearTranscriptSessionCache();
});

afterAll(async () => {
  await editFixture.close();
  restoreElementProperties();
  delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  vi.unstubAllGlobals();
});

describe('AssistantMessage single-root zero-unmount streaming cutover', () => {
  it('preserves committed prefix DOM node identity across streaming appends and streaming: true -> false inside Transcript', async () => {
    const prefix = [
      '# Live Stream Heading',
      '',
      'Committed intro paragraph before code.',
      '',
      '```ts',
      'export const stable = 42;',
      '```',
      '',
      '| Metric | Value |',
      '| --- | --- |',
      '| Unmounts | 0 |',
      '',
      '',
    ].join('\n');

    const { root, container } = makeRoot();
    const draw = (text: string, streaming: boolean) =>
      virtualTranscript({
        ...transcriptState([
          userBlock({ id: 'u-stream-1', text: 'Explain the cutover', turnId: 't1' }),
          assistantBlock('a-stream-1', text, { streaming, turnId: 't1' }),
        ]),
        busy: streaming,
      });

    await renderSettled(root, draw(`${prefix}Streaming tail part 1`, true));
    await settleVirtualizer();

    const prose = container.querySelector<HTMLElement>('[data-block-id="a-stream-1"] [data-assistant-prose]')!;
    expect(prose).not.toBeNull();
    expect(prose?.getAttribute('data-streaming')).toBe('true');
    expect(prose?.getAttribute('data-streaming-caret')).toBe('native');
    expect(prose.querySelector('.kiki-prose-tail')).toBeNull();
    expect(prose.querySelector('.kiki-md-segments')).toBeNull();

    const mdRootBefore = prose.querySelector<HTMLElement>('[data-source-block-id="a-stream-1"]')!;
    const h1Before = prose.querySelector('h1')!;
    const pBefore = prose.querySelector('p')!;
    const codeBefore = prose.querySelector('.kiki-cb')!;
    const tableBefore = prose.querySelector('table')!;
    expect(mdRootBefore).not.toBeNull();
    expect(h1Before.textContent).toBe('Live Stream Heading');
    expect(pBefore.textContent).toBe('Committed intro paragraph before code.');
    expect(codeBefore.textContent).toContain('export const stable = 42;');
    expect(tableBefore.textContent).toContain('Unmounts');

    for (const tail of [
      'Streaming tail part 1, adding **bold',
      'Streaming tail part 1, adding **bold** text',
      'Streaming tail part 1, adding **bold** text and final sentence.',
    ]) {
      await renderSettled(root, draw(`${prefix}${tail}`, true));
    }

    await renderSettled(root, draw(`${prefix}Streaming tail part 1, adding **bold** text and final sentence.`, false));

    expect(prose?.getAttribute('data-streaming')).toBeNull();
    expect(prose?.getAttribute('data-streaming-caret')).toBeNull();
    expect(prose.querySelector('[data-source-block-id="a-stream-1"]')).toBe(mdRootBefore);
    expect(prose.querySelector('h1')).toBe(h1Before);
    expect(prose.querySelector('p')).toBe(pBefore);
    expect(prose.querySelector('.kiki-cb')).toBe(codeBefore);
    expect(prose.querySelector('table')).toBe(tableBefore);
    expect(prose.querySelector('[data-streamdown="strong"]')?.textContent).toBe('bold');
  });

  it('attaches zero scroll-root MutationObservers during normal streaming when Find is closed and ResizeObserver is live', async () => {
    const NativeMutationObserver = globalThis.MutationObserver;
    const NativeResizeObserver = globalThis.ResizeObserver;
    const uaSpy = vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36',
    );
    const observedScrollTargets: Node[] = [];
    class SpyMutationObserver extends NativeMutationObserver {
      override observe(target: Node, options?: MutationObserverInit): void {
        if (target instanceof HTMLElement && target.hasAttribute('data-transcript-scroll')) {
          observedScrollTargets.push(target);
        }
        super.observe(target, options);
      }
    }
    vi.stubGlobal('MutationObserver', SpyMutationObserver);
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });

    try {
      const { root } = makeRoot();
      const draw = (text: string, streaming: boolean) =>
        virtualTranscript({
          ...transcriptState([
            userBlock({ id: 'u-mo-1', text: 'Stream cleanly', turnId: 't1' }),
            assistantBlock('a-mo-1', text, { streaming, turnId: 't1' }),
          ]),
          busy: streaming,
        });

      await renderSettled(root, draw('First chunk.', true));
      await renderSettled(root, draw('First chunk.\n\nSecond chunk **streaming**.', true));
      await renderSettled(root, draw('First chunk.\n\nSecond chunk **streaming**.', false));

      expect(observedScrollTargets).toHaveLength(0);
    } finally {
      uaSpy.mockRestore();
      vi.stubGlobal('MutationObserver', NativeMutationObserver);
      vi.stubGlobal('ResizeObserver', NativeResizeObserver);
    }
  });

  it('updates mounted question speaker head on MessageViewContext persona change and refreshes Row 0 TopEdge onLoadOlder callback', async () => {
    const questionBlock: Block = {
      kind: 'question',
      id: 'q-persona-live',
      request: {
        question_id: 'q-persona-live',
        session_id: 'session-test',
        created_at: '2026-01-01T00:00:00.000Z',
        questions: [{ id: 'q1', question: 'Proceed with rollout?', header: 'Rollout', options: [{ id: 'yes', label: 'Yes', description: 'Continue' }], multi_select: false }],
      },
      outcome: undefined,
    };
    const state = transcriptState([questionBlock], { hasMoreHistory: true });
    const firstLoad = vi.fn(async () => false);
    const secondLoad = vi.fn(async () => false);

    const { root, container } = makeRoot();
    const renderWith = (personaName: string, onLoadOlder: () => Promise<boolean>) =>
      renderSettled(
        root,
        <I18nProvider>
          <MessageViewContext.Provider
            value={{
              persona: { id: 'p-live', name: personaName },
              internalProse: false,
            }}
          >
            <Transcript
              state={state}
              agentId="main"
              view="message"
              onLoadOlder={onLoadOlder}
              onResolveApproval={async () => undefined}
              onAnswerQuestion={async () => undefined}
              onDismissQuestion={async () => undefined}
            />
          </MessageViewContext.Provider>
        </I18nProvider>,
      );

    await renderWith('Nia Alpha', firstLoad);
    await settleVirtualizer();
    expect(container.textContent).toContain('Nia Alpha');

    // Clear any initial auto-load call, then update ONLY persona in context and
    // onLoadOlder callback while keeping `state` identical.
    firstLoad.mockClear();
    await renderWith('Nia Beta', secondLoad);
    expect(container.textContent).toContain('Nia Beta');
    expect(container.textContent).not.toContain('Nia Alpha');

    const loadOlderBtn = container.querySelector<HTMLButtonElement>('[data-mobile-load-older]');
    expect(loadOlderBtn).not.toBeNull();
    await act(async () => { click(loadOlderBtn!); });
    expect(firstLoad).not.toHaveBeenCalled();
    expect(secondLoad).toHaveBeenCalledTimes(1);
  });

  it('skips untouched committed row renders on tail streaming deltas in both Process View and Message View while updating changed quotes', async () => {
    const processCounts = new Map<string, number>();
    const messageCounts = new Map<string, number>();
    const lastQuotedText = new Map<string, string | undefined>();
    const noopAsync = async () => undefined;
    const noop = () => undefined;
    const emptyMap = new Map<string, never>();
    const emptySet = new Set<string>();
    const supersededLookup = {
      isCompactionSuperseded: () => false,
      isModelSwitchSuperseded: () => false,
      isTurnSuperseded: () => false,
    };
    const fakeVirtualizer = {
      measureElement: () => undefined,
    } as unknown as import('@tanstack/react-virtual').Virtualizer<HTMLDivElement, HTMLDivElement>;

    const renderers: TranscriptRowRenderers<TranscriptRowActions> = {
      ProcessRow: ({ node }) => {
        processCounts.set(node.id, (processCounts.get(node.id) ?? 0) + 1);
        return <div data-spy-process={node.id}>{node.id}</div>;
      },
      MessageRow: ({ node, quotedBlock }) => {
        messageCounts.set(node.id, (messageCounts.get(node.id) ?? 0) + 1);
        lastQuotedText.set(node.id, quotedBlock?.kind === 'user' ? quotedBlock.text : quotedBlock?.kind === 'message' ? quotedBlock.text : undefined);
        return <div data-spy-message={node.id}>{node.id}</div>;
      },
      QuestionSpeakerHead: () => <div />,
      renderTopEdge: () => null,
      renderTurnPreviewLease: () => null,
      renderTurnStepsContinuation: () => null,
      renderOffshootRail: () => null,
    };

    const makeShared = (view: 'process' | 'message'): TranscriptRowDispatcherSharedProps<TranscriptRowActions> => ({
      agentId: 'main',
      view,
      visible: true,
      readOnly: false,
      crossThreadBubble: true,
      quietSettledErrors: false,
      approvalShortcutHints: false,
      agentNames: emptyMap,
      senderIdentities: emptyMap,
      childBlocks: emptyMap,
      forest: undefined,
      rowActions: undefined,
      latestFinalAssistantId: undefined,
      stoppedTailTurnId: undefined,
      failedTailTurnId: undefined,
      subagentFormOverrides: emptyMap,
      onToggleSubagentForm: noop,
      openFolds: emptySet,
      onToggleFold: noop,
      onResolveApproval: noopAsync,
      onAnswerQuestion: noopAsync,
      onDismissQuestion: noopAsync,
      onCancelQueued: undefined,
      onRetryPending: undefined,
      onOpenAgent: undefined,
      onLocateDispatch: noop,
      onOpenProcess: undefined,
      onOpenForkSession: undefined,
      onOpenBranchAgent: undefined,
      blockOrder: emptyMap,
      promotedReplyIds: emptySet,
      forkableAssistantIds: emptySet,
    });

    const onLoadOlder = async () => false;
    const makeTopEdge = () => ({
      state: {
        hasMoreHistory: false,
        loadingOlder: false,
        olderError: undefined,
        fetchedOlder: false,
        historyCoverageKind: 'full' as const,
        firstBlockId: 'u-p1',
        topAlreadyEpoch: false,
      },
      readingRestoreFailed: null,
      onLoadOlder,
    });
    const topEdge = makeTopEdge();
    const noticeCtx = { planModeActive: false, hasCompaction: false } as unknown as Parameters<typeof TranscriptRowDispatcher>[0]['noticePlacementContext'];
    const makeItems = (nodes: readonly { id: string }[]) =>
      nodes.map((node, index) => ({
        key: node.id,
        index,
        start: index * 60,
        end: (index + 1) * 60,
        size: 60,
        lane: 0,
      }));

    // 1. Process View: streaming delta on tail assistant skips committed rows (including Row 0 with freshly created TopEdge props).
    const committedUser = userBlock({ id: 'u-p1', text: 'First turn', turnId: 't1' });
    const committedAsst = assistantBlock('a-p1', 'Committed reply', { turnId: 't1' });
    const sharedProcess = makeShared('process');
    const { root: pRoot } = makeRoot();
    const renderProcess = (tailText: string) => {
      const tail = assistantBlock('a-p2', tailText, { streaming: true, turnId: 't2' });
      const nodes = [committedUser, committedAsst, tail] as const;
      return renderSettled(
        pRoot,
        <TranscriptRowDispatcher
          virtualItems={makeItems(nodes)}
          virtualNodes={nodes}
          virtualizer={fakeVirtualizer}
          previousLastIndex={2}
          onDetach={noop}
          topEdge={makeTopEdge()}
          blockById={emptyMap}
          detailLoads={{}}
          supersededIncidents={supersededLookup}
          lastWorkOrReplyVirtualIndex={2}
          executionBadges={emptyMap}
          incompleteTurns={emptySet}
          closedFoldTurns={emptySet}
          nonUserTurns={emptySet}
          noticePlacementContext={noticeCtx}
          offshootsByBlockId={undefined}
          shared={sharedProcess}
          renderers={renderers}
        />,
      );
    };

    await renderProcess('Hello');
    await renderProcess('Hello world');
    expect(processCounts.get('u-p1')).toBe(1);
    expect(processCounts.get('a-p1')).toBe(1);
    expect(processCounts.get('a-p2')).toBe(2);

    // 2. Message View: rebuilt MessageBlock/ActivitySummary wrappers & rebuilt blockById
    //    skip untouched history rows on tail deltas, while updating quote consumers when the quote changes.
    const quotedUserV1 = userBlock({ id: 'u-m1', userMessageId: 'um-1', text: 'Original quote', turnId: 't1' });
    const quotedUserV2 = userBlock({ id: 'u-m1', userMessageId: 'um-1', text: 'Edited quote', turnId: 't1' });
    const committedSource = assistantBlock('a-m1', 'Earlier delivered message', { turnId: 't1' });
    const sharedMessage = makeShared('message');
    const { root: mRoot } = makeRoot();
    const renderMessage = (tailText: string, quotedUser: Block) => {
      // Fresh wrapper objects every render — mirrors buildMessageNodes() output.
      const msg1: Block = {
        kind: 'message',
        id: 'msg-1',
        origin: 'ordinary_final',
        status: 'sent',
        text: 'Earlier delivered message',
        replyTo: 'um-1',
        attachments: [],
        deliveredTo: [],
        turnId: 't1',
        sourceBlock: committedSource,
      };
      const act1 = {
        kind: 'activity-summary' as const,
        id: 'act-1',
        turnId: 't1',
        turnIds: ['t1'],
        members: [committedSource],
        counts: { tools: 1, reads: 1, commands: 0, thinking: 0, subagents: 0, memories: 0 },
        running: false,
        failed: 0,
      };
      const tailMsg: Block = {
        kind: 'message',
        id: 'msg-tail',
        origin: 'send_message',
        status: 'sending',
        text: tailText,
        attachments: [],
        deliveredTo: [],
        turnId: 't2',
      };
      const nodes = [act1, msg1, tailMsg] as const;
      const freshBlockById = new Map<string, Block>([
        [quotedUser.id, quotedUser],
        [committedSource.id, committedSource],
        [tailMsg.id, tailMsg],
      ]);
      return renderSettled(
        mRoot,
        <TranscriptRowDispatcher
          virtualItems={makeItems(nodes)}
          virtualNodes={nodes}
          virtualizer={fakeVirtualizer}
          previousLastIndex={2}
          onDetach={noop}
          topEdge={topEdge}
          blockById={freshBlockById}
          detailLoads={{}}
          supersededIncidents={supersededLookup}
          lastWorkOrReplyVirtualIndex={2}
          executionBadges={emptyMap}
          incompleteTurns={emptySet}
          closedFoldTurns={emptySet}
          nonUserTurns={emptySet}
          noticePlacementContext={noticeCtx}
          offshootsByBlockId={undefined}
          shared={sharedMessage}
          renderers={renderers}
        />,
      );
    };

    await renderMessage('Streaming delta 1', quotedUserV1);
    await renderMessage('Streaming delta 1 + delta 2', quotedUserV1);
    expect(messageCounts.get('act-1')).toBe(1);
    expect(messageCounts.get('msg-1')).toBe(1);
    expect(messageCounts.get('msg-tail')).toBe(2);

    // 3. Row-scoped memoization on tail append & older-page prepend:
    //    Fresh whole-timeline maps (blockOrder, promotedReplyIds, forkableAssistantIds,
    //    latestFinalAssistantId) on tail append skip untouched rows, and shifting `index`
    //    on older-page prepend updates `data-index` without re-rendering untouched row bodies!
    const appendUser = userBlock({ id: 'u-r1', text: 'Earlier prompt', turnId: 't1' });
    const appendAsst1 = assistantBlock('a-r1', 'Earlier reply', { turnId: 't1' });
    const appendAsst2 = assistantBlock('a-r2', 'Second reply', { turnId: 't2' });
    const appendTail = assistantBlock('a-r3', 'New tail reply', { turnId: 't3' });
    const olderPrepended = userBlock({ id: 'u-old-0', text: 'Prepended older prompt', turnId: 't0' });
    const { root: sRoot, container: sContainer } = makeRoot();
    const renderScoped = (
      nodes: readonly Block[],
      opts: {
        blockOrder: ReadonlyMap<string, number>;
        latestFinalAssistantId: string;
        forkableAssistantIds: ReadonlySet<string>;
        promotedReplyIds: ReadonlySet<string>;
        previousLastIndex: number;
      },
    ) => renderSettled(
      sRoot,
      <TranscriptRowDispatcher
        virtualItems={makeItems(nodes)}
        virtualNodes={nodes}
        virtualizer={fakeVirtualizer}
        previousLastIndex={opts.previousLastIndex}
        onDetach={noop}
        topEdge={topEdge}
        blockById={emptyMap}
        detailLoads={{}}
        supersededIncidents={supersededLookup}
        lastWorkOrReplyVirtualIndex={nodes.length - 1}
        executionBadges={emptyMap}
        incompleteTurns={emptySet}
        closedFoldTurns={emptySet}
        nonUserTurns={emptySet}
        noticePlacementContext={noticeCtx}
        offshootsByBlockId={undefined}
        shared={{
          ...sharedProcess,
          blockOrder: opts.blockOrder,
          latestFinalAssistantId: opts.latestFinalAssistantId,
          forkableAssistantIds: opts.forkableAssistantIds,
          promotedReplyIds: opts.promotedReplyIds,
        }}
        renderers={renderers}
      />,
    );

    await renderScoped([appendUser, appendAsst1, appendAsst2], {
      blockOrder: new Map([['u-r1', 0], ['a-r1', 1], ['a-r2', 2]]),
      latestFinalAssistantId: 'a-r2',
      forkableAssistantIds: new Set(['a-r1', 'a-r2']),
      promotedReplyIds: new Set(['a-r1', 'a-r2']),
      previousLastIndex: 2,
    });
    expect(processCounts.get('u-r1')).toBe(1);
    expect(processCounts.get('a-r1')).toBe(1);
    expect(processCounts.get('a-r2')).toBe(1);

    // Tail append with fresh collections: u-r1 and a-r1 MUST NOT re-render;
    // only a-r2 (lost latestFinalAssistantId) and new a-r3 render.
    await renderScoped([appendUser, appendAsst1, appendAsst2, appendTail], {
      blockOrder: new Map([['u-r1', 0], ['a-r1', 1], ['a-r2', 2], ['a-r3', 3]]),
      latestFinalAssistantId: 'a-r3',
      forkableAssistantIds: new Set(['a-r1', 'a-r2', 'a-r3']),
      promotedReplyIds: new Set(['a-r1', 'a-r2', 'a-r3']),
      previousLastIndex: 2,
    });
    expect(processCounts.get('u-r1')).toBe(1);
    expect(processCounts.get('a-r1')).toBe(1);
    expect(processCounts.get('a-r2')).toBe(2);
    expect(processCounts.get('a-r3')).toBe(1);

    // Older-page prepend shifts every existing row's virtual index (+1) while keeping
    // monotonic blockOrder stable: `data-index` updates, yet untouched row bodies skip re-render!
    await renderScoped([olderPrepended, appendUser, appendAsst1, appendAsst2, appendTail], {
      blockOrder: new Map([['u-old-0', -1], ['u-r1', 0], ['a-r1', 1], ['a-r2', 2], ['a-r3', 3]]),
      latestFinalAssistantId: 'a-r3',
      forkableAssistantIds: new Set(['a-r1', 'a-r2', 'a-r3']),
      promotedReplyIds: new Set(['a-r1', 'a-r2', 'a-r3']),
      previousLastIndex: 3,
    });
    expect(sContainer.querySelector('[data-row-key="a-r1"]')?.getAttribute('data-index')).toBe('2');
    expect(sContainer.querySelector('[data-row-key="a-r3"]')?.getAttribute('data-index')).toBe('4');
    // u-r1 was previously `first: true` and became `first: false`, so it updates once;
    // a-r1, a-r2, a-r3 had ZERO content/shared changes and MUST NOT re-render!
    expect(processCounts.get('a-r1')).toBe(1);
    expect(processCounts.get('a-r2')).toBe(2);
    expect(processCounts.get('a-r3')).toBe(1);
    expect(lastQuotedText.get('msg-1')).toBe('Original quote');

    // Now change ONLY the quoted block: msg-1 must re-render with the new quote while act-1 stays untouched.
    await renderMessage('Streaming delta 1 + delta 2', quotedUserV2);
    expect(messageCounts.get('act-1')).toBe(1);
    expect(messageCounts.get('msg-1')).toBe(2);
    expect(messageCounts.get('msg-tail')).toBe(2);
    expect(lastQuotedText.get('msg-1')).toBe('Edited quote');

    // 4. F1 regression: rowChildBlocksEqual must invalidate:
    //    (a) subagent-ended rows keyed by dispatchCardId !== agentId,
    //    (b) subagent rows when childBlocks.get(subagentId) flips isLatestRun (b1 -> b2)
    //        while forest.byId[subagentId].status remains 'running',
    //    (c) parent subagent rows when a nested descendant's childBlocks entry changes.
    const endedBlock: SystemBlock = {
      kind: 'system',
      id: 'ended-note-1',
      variant: 'task',
      taskId: 'task-1',
      turnId: 't1',
      text: 'ended',
      createdAt: '2026-01-01T00:00:02Z',
    };
    const subagentEndedNode: Extract<DisplayNode, { kind: 'subagent-ended' }> = {
      kind: 'subagent-ended',
      id: 'ended:agent-x:run-1',
      agentId: 'agent-x',
      turnId: 't1',
      taskId: 'task-1',
      outcome: 'completed',
      dispatchCardId: 'dispatch-run-1',
      dispatchOnPage: true,
      note: endedBlock,
      task: undefined,
    };
    const subagentCardRun1: SubagentBlock = subagentBlock({
      id: 'dispatch-run-1',
      subagentId: 'agent-x',
      name: 'Alpha v1',
      status: 'completed',
      description: 'First run',
      startedAt: '2026-01-01T00:00:00Z',
      endedAt: '2026-01-01T00:00:01Z',
    });
    const subagentCardRun1Updated: SubagentBlock = { ...subagentCardRun1, name: 'Alpha v2' };
    const subagentCardRun2: SubagentBlock = {
      ...subagentCardRun1,
      id: 'dispatch-run-2',
      status: 'running',
      endedAt: undefined,
    };
    const parentSubagent: SubagentBlock = subagentBlock({
      id: 'dispatch-parent',
      subagentId: 'agent-parent',
      name: 'Parent',
      status: 'running',
      description: 'Parent run',
      startedAt: '2026-01-01T00:00:00Z',
    });
    const childSubagentV1: SubagentBlock = subagentBlock({
      id: 'dispatch-child-1',
      subagentId: 'agent-child',
      name: 'Nested v1',
      status: 'running',
      description: 'Child run',
      startedAt: '2026-01-01T00:00:00Z',
    });
    const childSubagentV2: SubagentBlock = { ...childSubagentV1, name: 'Nested v2', status: 'completed' };
    const runningForest = buildAgentForest([], [
      { agentId: 'main', name: 'Main' },
      { agentId: 'agent-x', parentAgentId: 'main', name: 'Alpha', status: 'running' },
      { agentId: 'agent-parent', parentAgentId: 'main', name: 'Parent', status: 'running' },
      { agentId: 'agent-child', parentAgentId: 'agent-parent', name: 'Nested', status: 'running' },
    ]);
    const subNodes = [subagentEndedNode, subagentCardRun1, parentSubagent] as const;
    const { root: f1Root } = makeRoot();
    const renderSubagentRows = (
      childBlocks: ReadonlyMap<string, SubagentBlock>,
      forest = runningForest,
    ) => renderSettled(
      f1Root,
      <TranscriptRowDispatcher
        virtualItems={makeItems(subNodes)}
        virtualNodes={subNodes}
        virtualizer={fakeVirtualizer}
        previousLastIndex={subNodes.length - 1}
        onDetach={noop}
        topEdge={topEdge}
        blockById={emptyMap}
        detailLoads={{}}
        supersededIncidents={supersededLookup}
        lastWorkOrReplyVirtualIndex={subNodes.length - 1}
        executionBadges={emptyMap}
        incompleteTurns={emptySet}
        closedFoldTurns={emptySet}
        nonUserTurns={emptySet}
        noticePlacementContext={noticeCtx}
        offshootsByBlockId={undefined}
        shared={{
          ...sharedProcess,
          forest,
          childBlocks,
        }}
        renderers={renderers}
      />,
    );

    const map1 = new Map<string, SubagentBlock>([
      ['dispatch-run-1', subagentCardRun1],
      ['agent-x', subagentCardRun1],
      ['agent-parent', parentSubagent],
      ['agent-child', childSubagentV1],
    ]);
    await renderSubagentRows(map1);
    expect(processCounts.get('ended:agent-x:run-1')).toBe(1);
    expect(processCounts.get('dispatch-run-1')).toBe(1);
    expect(processCounts.get('dispatch-parent')).toBe(1);

    // (a) Update ONLY dispatch-run-1 entry (dispatchCardId !== agentId): ended row re-renders; parent stays untouched.
    const map2 = new Map(map1);
    map2.set('dispatch-run-1', subagentCardRun1Updated);
    await renderSubagentRows(map2);
    expect(processCounts.get('ended:agent-x:run-1')).toBe(2);
    expect(processCounts.get('dispatch-parent')).toBe(1);

    // (b) Resume run-2 arrives: childBlocks.get('agent-x') changes b1 -> b2 while forest stays identical.
    // Settled card b1 MUST re-render so isLatestRun flips false and reverts from 'running' to 'done'.
    const map3 = new Map(map2);
    map3.set('agent-x', subagentCardRun2);
    await renderSubagentRows(map3);
    expect(processCounts.get('dispatch-run-1')).toBe(2);
    expect(processCounts.get('ended:agent-x:run-1')).toBe(2);
    expect(processCounts.get('dispatch-parent')).toBe(1);

    // (c) Nested descendant childBlocks.get('agent-child') updates: parent subagent row MUST re-render
    // while unrelated agent-x rows stay untouched.
    const map4 = new Map(map3);
    map4.set('agent-child', childSubagentV2);
    await renderSubagentRows(map4);
    expect(processCounts.get('dispatch-parent')).toBe(2);
    expect(processCounts.get('dispatch-run-1')).toBe(2);
    expect(processCounts.get('ended:agent-x:run-1')).toBe(2);
  });

  it('parses GFM constructs (table, strikethrough, task list) as elements', async () => {
    // Regression: passing Streamdown's `remarkPlugins` prop replaces its
    // default remark-gfm, so these used to render as raw pipe/tilde text.
    const probe = makeRoot();
    await renderSettled(
      probe.root,
      <Markdown
        text={
          '| col a | col b |\n| --- | --- |\n| 1 | 2 |\n\n' +
          '~~gone~~\n\n' +
          '- [x] done\n- [ ] todo\n'
        }
      />,
    );
    const cells = [...probe.container.querySelectorAll('td')].map((td) => td.textContent);
    expect(cells).toEqual(['1', '2']);
    expect(probe.container.querySelector('th')?.textContent).toBe('col a');
    expect(probe.container.querySelector('del')?.textContent).toBe('gone');
    const boxes = probe.container.querySelectorAll('input[type="checkbox"]');
    expect(boxes).toHaveLength(2);
    expect((boxes[0] as HTMLInputElement).checked).toBe(true);
    expect((boxes[1] as HTMLInputElement).checked).toBe(false);
  });

  it('keeps app-page links in the current router while external links open separately', async () => {
    const probe = makeRoot();
    await renderSettled(
      probe.root,
      <Markdown text={'[Usage](/usage) · [Docs](https://example.test/docs)'} />,
    );
    const usage = probe.container.querySelector<HTMLAnchorElement>('a[href="/usage"]');
    const docs = probe.container.querySelector<HTMLAnchorElement>('a[href="https://example.test/docs"]');
    expect(usage?.getAttribute('target')).toBeNull();
    expect(docs?.getAttribute('target')).toBe('_blank');
    expect(docs?.getAttribute('rel')).toContain('noopener');
  });

  const tailBase = (overrides: Record<string, unknown> = {}) => ({
    turnId: '1', endedAt: new Date().toISOString(), durationMs: 4_200,
    ttftMs: undefined, usage: undefined, tokensPerSecond: undefined, ...overrides,
  });

  it('shows per-turn decode throughput in the turn tail', async () => {
    const probe = makeRoot();
    await renderSettled(probe.root, <TurnTailLine tail={tailBase({ ttftMs: 1_500, usage: { inputOther: 100, output: 30, inputCacheRead: 20, inputCacheCreation: 10 }, tokensPerSecond: 19.6 })} />);
    expect(probe.container.querySelector('[data-turn-tail]')?.textContent).toContain('20 tok/s');
  });

  it.each([
    { cancellation: 'recovery' as const, includes: ['Interrupted when Kiki restarted', 'Resume'], excludes: ['Stopped by you'] },
    { cancellation: 'user' as const, includes: ['Stopped'], excludes: ['Interrupted when Kiki restarted'] },
  ])('labels cancelled turn tail ($cancellation)', async ({ cancellation, includes, excludes }) => {
    const probe = makeRoot();
    await renderSettled(probe.root, <TurnTailLine tail={tailBase({ turnId: 't1', state: 'cancelled', cancellation, durationMs: 1000 })} onResume={() => undefined} />);
    const text = probe.container.querySelector('[data-turn-tail]')?.textContent ?? '';
    for (const part of includes) expect(text).toContain(part);
    for (const part of excludes) expect(text).not.toContain(part);
  });

  it('ages the turn-tail clock instead of freezing at first render', async () => {
    const probe = makeRoot();
    await renderSettled(probe.root, <TurnTailLine tail={tailBase({ endedAt: new Date(Date.now() - 9_000).toISOString(), ttftMs: 1_500, usage: { inputOther: 100, output: 30, inputCacheRead: 20, inputCacheCreation: 10 }, tokensPerSecond: 19.6 })} />);
    const text = () => probe.container.querySelector('[data-turn-tail]')?.textContent ?? '';
    expect(text()).toContain('just now');
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 2_200)); });
    expect(text()).toMatch(/\d+s ago/);
    expect(text()).not.toContain('just now');
  });

  const completedTail = (turnId: string) => tailBase({ turnId, state: 'completed' as const, durationMs: 4_000 });

  it.each([
    { work: 'running' as const, key: 'transcript.noReplyBackground' as const, canRetry: false },
    { work: 'idle' as const, key: 'transcript.noReplyIdle' as const, canRetry: true },
    { work: 'unknown' as const, key: 'transcript.noReplyUnknown' as const, canRetry: false },
  ])('names empty-turn gap state ($work) and only offers send-again when idle', async ({ work, key, canRetry }) => {
    const probe = makeRoot();
    const retried = vi.fn();
    await renderSettled(probe.root, <TurnTailLine tail={completedTail('t25')} gap={{ turnId: 't25', work }} onRetry={retried} />);
    const tail = probe.container.querySelector<HTMLElement>('[data-turn-tail]')!;
    expect(tail.dataset['turnTailState']).toBe('completed');
    expect(tail.querySelector(`[data-turn-tail-gap="${work}"]`)).not.toBeNull();
    if (work === 'running') expect(tail.querySelector(`[data-turn-tail-gap="${work}"]`)?.textContent).toBe(translate('en', 'transcript.noReply'));
    expect(tail.querySelector('[data-turn-tail-gap-work]')?.textContent).toBe(translate('en', key));
    expect(retried).not.toHaveBeenCalled();
    const button = tail.querySelector<HTMLButtonElement>('[data-turn-tail-gap-retry]');
    if (canRetry) {
      expect(button?.textContent).toBe(translate('en', 'transcript.promptOutcome.retry'));
      await act(async () => { button?.click(); });
      expect(retried).toHaveBeenCalledTimes(1);
    } else {
      expect(button).toBeNull();
    }
  });

  it('lets a failure and a stop keep their own ending over an empty-turn fact', async () => {
    const failed = makeRoot();
    await renderSettled(failed.root, <TurnTailLine
      tail={{ ...completedTail('t25'), state: 'failed', error: 'provider filtered the response' }}
      gap={{ turnId: 't25', work: 'running' }}
      onRetry={() => undefined}
    />);
    expect(failed.container.querySelector('[data-turn-tail]')?.querySelector('[data-turn-tail-gap]')).toBeNull();
    expect(failed.container.querySelector('[data-turn-tail-retry]')).not.toBeNull();

    const stopped = makeRoot();
    await renderSettled(stopped.root, <TurnTailLine
      tail={{ ...completedTail('t25'), state: 'cancelled', cancellation: 'user' }}
      gap={{ turnId: 't25', work: 'idle' }}
      onResume={() => undefined}
      onRetry={() => undefined}
    />);
    expect(stopped.container.querySelector('[data-turn-tail]')?.querySelector('[data-turn-tail-gap]')).toBeNull();
    expect(stopped.container.querySelector('[data-turn-tail-resume]')).not.toBeNull();
  });

  it('leaves a completed turn that left a reply without any empty-turn line', async () => {
    const probe = makeRoot();
    await renderSettled(probe.root, <TurnTailLine tail={completedTail('t25')} onRetry={() => undefined} />);
    const tail = probe.container.querySelector('[data-turn-tail]');
    expect(tail?.querySelector('[data-turn-tail-gap]')).toBeNull();
    // Send-again belongs to a failure or an empty turn, never to a turn that
    // already answered.
    expect(tail?.querySelector('[data-turn-tail-retry]')).toBeNull();
    expect(tail?.querySelector('[data-turn-tail-gap-retry]')).toBeNull();
  });
});

describe('completed reply gap integration', () => {
  function gapState(executing?: boolean): SessionViewState {
    return transcriptState([userBlock({ id: 'user-gap', text: 'Check the background progress', turnId: 't25' })], {
      sessionId: 'session_gap_recovery',
      session: { ...snapshotResponse().session, id: 'session_gap_recovery', busy: true, executing },
      turnTail: {
        turnId: 't25', state: 'completed', endedAt: '2026-10-01T09:00:05.000Z',
        durationMs: 4_000, ttftMs: undefined, usage: undefined, tokensPerSecond: undefined,
      },
    });
  }

  function surface(state: SessionViewState, connected = true, props: Partial<ComponentProps<typeof Transcript>> = {}) {
    return transcriptEl(state, { connected, ...props });
  }

  it('uses execution rather than busy and restores only a draft when the reader asks', async () => {
    const { root, container } = makeRoot();
    const draftBefore = readDraft('session_gap_recovery');
    await renderSettled(root, surface(gapState(true)));
    expect(container.querySelector('[data-turn-tail-gap="running"]')).not.toBeNull();
    expect(container.querySelector('[data-turn-tail-gap-retry]')).toBeNull();
    expect(container.querySelector('[data-turn-status]')).toBeNull();
    expect(readDraft('session_gap_recovery')).toBe(draftBefore);

    await renderSettled(root, surface(gapState(false)));
    expect(container.querySelector('[data-turn-tail-gap="idle"]')).not.toBeNull();
    const retry = container.querySelector<HTMLButtonElement>('[data-turn-tail-gap-retry]');
    expect(retry).not.toBeNull();
    expect(readDraft('session_gap_recovery')).toBe(draftBefore);
    await act(async () => { retry?.click(); });
    expect(readDraft('session_gap_recovery')).toContain('Check the background progress');

    await renderSettled(root, surface(gapState()));
    expect(container.querySelector('[data-turn-tail-gap="unknown"]')).not.toBeNull();
    expect(container.querySelector('[data-turn-tail-gap-retry]')).toBeNull();
    await renderSettled(root, surface(gapState(true), false));
    expect(container.querySelector('[data-turn-tail-gap="unknown"]')).not.toBeNull();
    expect(container.querySelector('[data-turn-tail-gap-retry]')).toBeNull();
  });

  it('shows the completed gap even when the turn has no prompt or content blocks', async () => {
    const { root, container } = makeRoot();
    await renderSettled(root, surface({ ...gapState(true), blocks: [] }));
    expect(container.querySelector('[data-turn-tail-gap="running"]')).not.toBeNull();
    expect(container.querySelector('[data-turn-tail-gap-retry]')).toBeNull();
  });

  it('clears the gap when the automatic notification opens the next turn or a reply arrives', async () => {
    const { root, container } = makeRoot();
    const previous = gapState(true);
    await renderSettled(root, surface(previous));
    expect(container.querySelector('[data-turn-tail-gap]')).not.toBeNull();
    await renderSettled(root, surface({ ...previous, busy: true, abortableTurnId: 26, turnTail: undefined }));
    expect(container.querySelector('[data-turn-tail-gap]')).toBeNull();
    expect(container.querySelector('[data-turn-status]')).not.toBeNull();
    await renderSettled(root, surface({
      ...gapState(false),
      blocks: [...previous.blocks, assistantBlock('answer', 'The background result is ready.', { turnId: 't25' })],
    }));
    expect(container.querySelector('[data-turn-tail-gap]')).toBeNull();
  });

  it('does not carry a gap through loading or a session switch, or offer recovery in a read-only view', async () => {
    const { root, container } = makeRoot();
    const previous = gapState(false);
    await renderSettled(root, surface(previous, true, { readOnly: true }));
    expect(container.querySelector('[data-turn-tail-gap="idle"]')).not.toBeNull();
    expect(container.querySelector('[data-turn-tail-gap-retry]')).toBeNull();
    await renderSettled(root, surface({ ...previous, transcriptReady: false }));
    expect(container.querySelector('[data-turn-tail-gap]')).toBeNull();
    await renderSettled(root, surface(createViewState('session_other')));
    expect(container.querySelector('[data-turn-tail-gap]')).toBeNull();
    await renderSettled(root, surface(previous, true, { agentId: 'child-agent' }));
    expect(container.querySelector('[data-turn-tail-gap]')).toBeNull();
  });
});

describe('media preview wiring', () => {
  beforeAll(async () => {
    await Promise.all([LazyPreviewWorkspace.preload(), LazyMediaLightbox.preload()]);
  });

  it('renders message image refs as thumbnails that open the lightbox', async () => {
    const probe = makeRoot();
    await renderSettled(
      probe.root,
      <MediaPreviewProvider cwd="/work">
        <MediaPartList
          media={[{ kind: 'image', url: 'data:image/png;base64,AA', mime: 'image/png' }]}
        />
      </MediaPreviewProvider>,
    );
    const thumb = probe.container.querySelector('img');
    expect(thumb).not.toBeNull();
    expect(probe.container.textContent).not.toContain('Load full file');
    expect(probe.container.querySelector('a[download]')).toBeNull();
    expect(thumb?.getAttribute('src')).toBe('data:image/png;base64,AA');
    await act(async () => {
      thumb!.closest('button')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    // The lightbox portals to document.body.
    const dialog = document.body.querySelector('[role="dialog"]');
    expect(dialog?.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,AA');
    // Close the lightbox dialog so it does not leak modal state or escape handlers.
    await act(async () => {
      flushSync(() => {
        probe.root.unmount();
      });
    });
  });

  it('places user message media above the message text', async () => {
    const container = await renderTranscript([
      userBlock({
        id: 'u-media',
        text: 'look at this',
        media: [{ kind: 'image', url: 'data:image/png;base64,AA', mime: 'image/png' }],
      }),
    ]);
    const img = container.querySelector('img');
    expect(container.querySelector('[data-user-media]')?.textContent).not.toContain('Load full file');
    expect(container.querySelector('[data-user-media] a[download]')).toBeNull();
    const bubble = [...container.querySelectorAll('div')].find(
      (div) => div.textContent === 'look at this',
    );
    expect(img).not.toBeNull();
    expect(bubble).not.toBeNull();
    expect(
      img!.compareDocumentPosition(bubble!) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it('renders file refs as chips with name and size', async () => {
    const probe = makeRoot();
    await renderSettled(
      probe.root,
      <MediaPreviewProvider cwd="/work">
        <MediaPartList
          media={[{ kind: 'file', fileId: 'upl_1', name: 'report.pdf', mime: 'application/pdf', size: 4096 }]}
        />
      </MediaPreviewProvider>,
    );
    expect(probe.container.textContent).toContain('report.pdf');
    expect(probe.container.textContent).toContain('4.0 KB');
  });

  it('opens file-id attachments as resource tabs in the preview workspace', async () => {
    const probe = makeRoot();
    await renderSettled(
      probe.root,
      <MediaPreviewProvider cwd="/work" sessionId="session_test">
        <MediaPartList
          media={[{ kind: 'file', fileId: 'upl_1', name: 'report.pdf', mime: 'application/pdf', size: 4096 }]}
        />
      </MediaPreviewProvider>,
    );
    const chip = [...probe.container.querySelectorAll('button')].find(
      (button) => button.textContent?.includes('report.pdf') === true,
    );
    expect(chip).toBeDefined();
    await act(async () => {
      chip!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    const preview = document.body.querySelector('[data-preview-workspace] [data-attachment-preview]');
    expect(preview).not.toBeNull();
    expect(document.body.querySelector('[data-preview-tab]')?.textContent).toContain('report.pdf');
    await act(async () => {
      flushSync(() => {
        probe.root.unmount();
      });
    });
  });

  it('opens the file preview pane from a workspace-relative markdown link', async () => {
    const probe = makeRoot();
    await renderSettled(
      probe.root,
      <MediaPreviewProvider cwd="/work/app">
        <Markdown text={'See [the config](./config/app.toml) for details.'} />
      </MediaPreviewProvider>,
    );
    const link = probe.container.querySelector('a');
    expect(link?.getAttribute('title')).toBe('/work/app/config/app.toml');
    await act(async () => {
      link!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    // The pane portals to document.body; without a connection the body shows
    // the failure notice, but the header still names the file.
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain('app.toml');
      expect(document.querySelector('[data-preview-tab="/work/app/config/app.toml"]')).not.toBeNull();
    });
    await act(async () => {
      flushSync(() => {
        probe.root.unmount();
      });
    });
  });

  it('keeps app routes as router links even inside the preview provider', async () => {
    const probe = makeRoot();
    await renderSettled(
      probe.root,
      <MediaPreviewProvider cwd="/work/app">
        <Markdown text={'[Usage](/usage)'} />
      </MediaPreviewProvider>,
    );
    const link = probe.container.querySelector('a');
    expect(link?.getAttribute('href')).toBe('/usage');
    expect(link?.getAttribute('title')).toBeNull();
    await act(async () => {
      flushSync(() => {
        probe.root.unmount();
      });
    });
  });
});

// ---------------------------------------------------------------------------
// Gallery order seam: the image gallery orders by a block's place in the
// session's own blocks. A block keeps that place whether it stands alone or
// rides a merged row, so a projection never renumbers an image.

/** blockId → the place the seam handed that block (the last render wins; the
 * seam runs on every render, so one block reports more than once). */
function probeOrders(): Record<string, number> {
  return Object.fromEntries(galleryOrderProbe.calls.map((entry) => [entry.blockId, entry.order]));
}

function readToolBlock(id: string): Block {
  return {
    kind: 'tool',
    id,
    toolCallId: id,
    name: 'Read',
    argsText: '',
    args: { file_path: `C:/w/${id}.ts` },
    display: undefined,
    description: undefined,
    status: 'done',
    output: 'ok',
    isError: undefined,
    startedAt: undefined,
    durationMs: undefined,
    progressText: undefined,
  };
}

describe('gallery order seam', () => {
  it('hands every block its index in the session blocks, a merged run included', async () => {
    galleryOrderProbe.calls.length = 0;
    writeSettings({ foldSteps: true });
    try {
      const container = await renderTranscript([
        userBlock({ id: 'u-gallery', text: 'first' }),
        // Three pure reads merge into one display row; each member must still
        // hand over its own index instead of the row's.
        readToolBlock('tool-gallery-1'),
        readToolBlock('tool-gallery-2'),
        readToolBlock('tool-gallery-3'),
        assistantBlock('a-gallery', 'done'),
      ]);
      // Collapsed, the run is one display row: the members have not rendered,
      // and the two rows around it keep their own places (0 and 4).
      expect(container.querySelectorAll('[data-tool-id]')).toHaveLength(0);
      expect(probeOrders()).toEqual({ 'u-gallery': 0, 'a-gallery': 4 });
      expect(galleryOrderProbe.calls.every((entry) => entry.agentId === 'main')).toBe(true);
      const run = container.querySelector('[data-read-run]')!;
      expect(run).not.toBeNull();
      await act(async () => { click(run.querySelector('button')!); });
      // Expanded: each member carries its own index in the session's blocks —
      // 1, 2, 3 — which no display row has (the run itself is display row 1).
      expect(probeOrders()).toEqual({
        'u-gallery': 0,
        'a-gallery': 4,
        'tool-gallery-1': 1,
        'tool-gallery-2': 2,
        'tool-gallery-3': 3,
      });
    } finally {
      writeSettings({ foldSteps: false });
    }
  });
});

function RenderedTargetProbe() {
  const targets = useRenderedImageTargets();
  return <div data-rendered-image-targets={JSON.stringify(targets)} />;
}

/** Targets the production Streamdown image nodes published for this text. */
async function renderedImageTargets(text: string): Promise<string[]> {
  const { root, container } = makeRoot();
  await renderSettled(
    root,
    <RenderedImageScope>
      <Markdown text={text} mode="static" />
      <RenderedTargetProbe />
    </RenderedImageScope>,
  );
  const raw = container.querySelector('[data-rendered-image-targets]')?.getAttribute('data-rendered-image-targets') ?? '[]';
  return JSON.parse(raw) as string[];
}

async function showRemoteImages(container: ParentNode): Promise<void> {
  await act(async () => {
    for (const button of container.querySelectorAll<HTMLButtonElement>('[data-markdown-remote-image]')) button.click();
  });
}

describe('media part deduplication', () => {
  type MediaRef = import('@kiki/session-core/composer/media').MediaRef;

  it.each<{ label: string; media: readonly MediaRef[]; text: string; expected: readonly MediaRef[] | undefined }>([
    {
      label: 'omits media parts already rendered inline in markdown',
      media: [{ kind: 'image', url: 'https://example.test/rendered.png' }],
      text: 'Here is the diagram: ![diagram](https://example.test/rendered.png)',
      expected: undefined,
    },
    {
      label: 'keeps distinct duplicate parts when only one is referenced',
      media: [{ kind: 'image', url: 'https://example.test/img.png' }, { kind: 'image', url: 'https://example.test/img.png' }],
      text: 'First instance: ![img](https://example.test/img.png)',
      expected: [{ kind: 'image', url: 'https://example.test/img.png' }],
    },
    {
      label: 'preserves non-image media parts even if path/name matches text',
      media: [{ kind: 'file', path: '/workspace/doc.pdf', name: 'doc.pdf' }],
      text: 'See [document](/workspace/doc.pdf)',
      expected: [{ kind: 'file', path: '/workspace/doc.pdf', name: 'doc.pdf' }],
    },
    {
      label: 'preserves media parts with same basename but different directory path',
      media: [{ kind: 'image', path: '/workspace/dirA/img.png', name: 'img.png' }],
      text: 'Look at: ![diagram](/workspace/dirB/img.png)',
      expected: [{ kind: 'image', path: '/workspace/dirA/img.png', name: 'img.png' }],
    },
    {
      label: 'preserves media parts with different query strings',
      media: [{ kind: 'image', url: 'https://example.test/pic.png?v=1' }],
      text: 'Look at: ![photo](https://example.test/pic.png?v=2#frame)',
      expected: [{ kind: 'image', url: 'https://example.test/pic.png?v=1' }],
    },
    {
      label: 'never removes video parts even when image markdown uses the same url or path',
      media: [{ kind: 'video', url: 'https://example.test/clip.mp4' }, { kind: 'video', path: '/workspace/clip.mp4' }],
      text: 'Preview: ![video](https://example.test/clip.mp4) and ![local](/workspace/clip.mp4)',
      expected: [{ kind: 'video', url: 'https://example.test/clip.mp4' }, { kind: 'video', path: '/workspace/clip.mp4' }],
    },
  ])('$label', async ({ media, text, expected }) => {
    expect(filterMediaNotRenderedInText(media, await renderedImageTargets(text))).toEqual(expected);
  });

  it('preserves media parts across different messages independently', async () => {
    const part = { kind: 'image' as const, url: 'https://example.test/shared.png' };
    expect(filterMediaNotRenderedInText([part], await renderedImageTargets('Inline: ![pic](https://example.test/shared.png)'))).toBeUndefined();
    expect(filterMediaNotRenderedInText([part], await renderedImageTargets('Just text referring to something else'))).toEqual([part]);
  });

  it('renders inline image without duplicate MediaPartList thumbnail in assistant message', async () => {
    const container = await renderTranscript([
      assistantBlock('asst-1', 'Chart: ![chart](https://example.test/chart.png)', {
        media: [{ kind: 'image', url: 'https://example.test/chart.png' }],
      }),
    ]);
    expect(container.querySelectorAll('[data-markdown-remote-image]')).toHaveLength(1);
    expect(container.querySelector('img[src="https://example.test/chart.png"]')).toBeNull();
    await showRemoteImages(container);
    expect(container.querySelector('img[src="https://example.test/chart.png"]')).not.toBeNull();
    expect(container.querySelectorAll('[data-assistant-prose] > div.flex.flex-wrap')).toHaveLength(0);
  });

  it('renders remaining thumbnail when assistant message has multiple parts and only one is in markdown', async () => {
    const container = await renderTranscript([
      assistantBlock('asst-2', 'Chart: ![chart](https://example.test/chart.png)', {
        media: [{ kind: 'image', url: 'https://example.test/chart.png' }, { kind: 'image', url: 'https://example.test/extra.png' }],
      }),
    ]);
    expect(container.querySelectorAll('[data-markdown-remote-image]')).toHaveLength(2);
    expect(container.querySelector('img[src^="https://example.test/"]')).toBeNull();
    await showRemoteImages(container);
    expect(container.querySelector('img[src="https://example.test/chart.png"]')).not.toBeNull();
    expect(container.querySelector('img[src="https://example.test/extra.png"]')).not.toBeNull();
  });

  it('preserves media parts referenced only within fenced, indented, inline code or escaped syntax', async () => {
    const partFenced = { kind: 'image' as const, url: 'https://example.test/fenced.png' };
    const partTilde = { kind: 'image' as const, url: 'https://example.test/tilde.png' };
    const partInline = { kind: 'image' as const, url: 'https://example.test/inline.png' };
    const partIndented = { kind: 'image' as const, url: 'https://example.test/indented.png' };
    const partEscaped = { kind: 'image' as const, url: 'https://example.test/escaped.png' };
    const text = [
      'Here is fenced code:', '```markdown', '![fenced](https://example.test/fenced.png)', '```',
      'And tilde fence:', '~~~markdown', '![tilde](https://example.test/tilde.png)', '~~~',
      'Here is `![inline](https://example.test/inline.png)` in code span.',
      'And indented code:', '    ![indented](https://example.test/indented.png)',
      'And escaped: \\![escaped](https://example.test/escaped.png)',
    ].join('\n');
    const targets = await renderedImageTargets(text);
    expect(targets).toEqual(['https://example.test/indented.png']);
    expect(filterMediaNotRenderedInText([partFenced, partTilde, partInline, partIndented, partEscaped], targets)?.map((item) => item.url)).toEqual([
      'https://example.test/fenced.png', 'https://example.test/tilde.png', 'https://example.test/inline.png', 'https://example.test/escaped.png',
    ]);
  });

  it('renders thumbnail when media syntax is inside a code block in assistant message', async () => {
    const container = await renderTranscript([
      assistantBlock('asst-code', '```markdown\n![fenced](https://example.test/fenced.png)\n```', {
        media: [{ kind: 'image', url: 'https://example.test/fenced.png' }],
      }),
    ]);
    expect(container.textContent).toContain('![fenced](https://example.test/fenced.png)');
    expect(container.querySelectorAll('[data-markdown-remote-image]')).toHaveLength(1);
    await showRemoteImages(container);
    expect(container.querySelector('[data-assistant-prose] img[src="https://example.test/fenced.png"]')).not.toBeNull();
  });

  it('renders thumbnail for video even if markdown references the video url as an image', async () => {
    const container = await renderTranscript([
      assistantBlock('asst-video', 'Preview: ![video](https://example.test/clip.mp4)', {
        media: [{ kind: 'video', url: 'https://example.test/clip.mp4' }],
      }),
    ]);
    const play = container.querySelector<HTMLButtonElement>('[data-inline-video-url="https://example.test/clip.mp4"]');
    expect(play).not.toBeNull();
    await act(async () => { play!.click(); });
    expect(container.querySelector('video')?.src).toBe('https://example.test/clip.mp4');
  });

  it('resolves a defined reference-style image once and keeps one attachment when a reference-style image remains literal', async () => {
    const resolved = await renderTranscript([
      assistantBlock('asst-ref-defined', 'See ![board][fig]\n\n[fig]: https://example.test/board.png?v=1#crop', {
        media: [{ kind: 'image', url: 'https://example.test/board.png?v=1#crop' }],
      }),
    ]);
    const resolvedProse = resolved.querySelector('[data-block-id="asst-ref-defined"] [data-assistant-prose]');
    expect(resolvedProse?.querySelectorAll('[data-markdown-remote-image]')).toHaveLength(1);
    expect(resolvedProse?.querySelectorAll(':scope > div.flex.flex-wrap')).toHaveLength(0);
    await showRemoteImages(resolved);
    expect(resolvedProse?.querySelectorAll('img[src="https://example.test/board.png?v=1#crop"]')).toHaveLength(1);

    const unresolved = await renderTranscript([
      assistantBlock('asst-ref', 'See ![board][missing-fig]', {
        media: [{ kind: 'image', url: 'https://example.test/board.png?v=1#crop' }],
      }),
    ]);
    const prose = unresolved.querySelector('[data-block-id="asst-ref"] [data-assistant-prose]');
    expect(prose?.textContent).toContain('![board][missing-fig]');
    expect(prose?.querySelectorAll('[data-markdown-remote-image]')).toHaveLength(1);
    await showRemoteImages(unresolved);
    expect(prose?.querySelectorAll('img[src="https://example.test/board.png?v=1#crop"]')).toHaveLength(1);
  });

  it('omits the attachment when a nested-list image renders, and keeps one inside a nested fence', async () => {
    const nested = await renderTranscript([
      assistantBlock('asst-nested', '- notes\n  - ![diagram](https://example.test/nested.png)', {
        media: [{ kind: 'image', url: 'https://example.test/nested.png' }],
      }),
    ]);
    expect(nested.querySelectorAll('[data-markdown-remote-image]')).toHaveLength(1);
    await showRemoteImages(nested);
    expect(nested.querySelector('img[src="https://example.test/nested.png"]')).not.toBeNull();
    expect(nested.querySelector('[data-block-id="asst-nested"] [data-assistant-prose]')?.querySelectorAll(':scope > div.flex.flex-wrap')).toHaveLength(0);

    const fenced = await renderTranscript([
      assistantBlock('asst-nested-fence', '- notes\n\n  ```markdown\n  ![diagram](https://example.test/nested-fence.png)\n  ```', {
        media: [{ kind: 'image', url: 'https://example.test/nested-fence.png' }],
      }),
    ]);
    expect(fenced.textContent).toContain('![diagram](https://example.test/nested-fence.png)');
    expect(fenced.querySelectorAll('[data-markdown-remote-image]')).toHaveLength(1);
    await showRemoteImages(fenced);
    expect(fenced.querySelector('[data-block-id="asst-nested-fence"] [data-assistant-prose] img[src="https://example.test/nested-fence.png"]')).not.toBeNull();
  });

  it('preserves media parts across multiple assistant messages independently in rendered Transcript', async () => {
    const container = await renderTranscript([
      assistantBlock('asst-msg1', 'Rendered: ![shared](https://example.test/shared.png)', { media: [{ kind: 'image', url: 'https://example.test/shared.png' }] }),
      assistantBlock('asst-msg2', 'No image inline here', { media: [{ kind: 'image', url: 'https://example.test/shared.png' }] }),
    ]);
    const msg1Prose = container.querySelector('[data-block-id="asst-msg1"] [data-assistant-prose]');
    expect(msg1Prose?.querySelectorAll('div.flex.flex-wrap')).toHaveLength(0);
    const msg2Prose = container.querySelector('[data-block-id="asst-msg2"] [data-assistant-prose]');
    expect(container.querySelectorAll('[data-markdown-remote-image]')).toHaveLength(2);
    await showRemoteImages(msg2Prose!);
    expect(msg1Prose?.querySelector('img[src="https://example.test/shared.png"]')).toBeNull();
    expect(msg2Prose?.querySelector('img[src="https://example.test/shared.png"]')).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Message-closure row actions + collapsible user messages. These render the
// full Transcript; the ResizeObserver stub from beforeAll covers both the
// virtualizer and the collapse hook's observer path (the hook's synchronous
// first measure is what the collapse tests drive).


function transcriptState(
  blocks: Block[],
  overrides: Partial<SessionViewState> = {},
): SessionViewState {
  return { ...createViewState('session_test'), loaded: true, transcriptReady: true, blocks, ...overrides };
}

function noopActions(): Promise<void> {
  return Promise.resolve();
}

function defaultRowActions(overrides: Partial<TranscriptRowActions> = {}): TranscriptRowActions {
  return { disabled: false, onEditMessage: () => undefined, onRegenerate: () => undefined, onFork: () => undefined, ...overrides };
}

function toolBlock(
  overrides: Partial<Extract<Block, { kind: 'tool' }>> & { toolCallId: string },
): Extract<Block, { kind: 'tool' }> {
  return {
    kind: 'tool', id: `tool-${overrides.toolCallId}`, name: 'Read', argsText: '', args: { path: 'a.ts' },
    display: undefined, description: undefined, status: 'done', output: 'ok', isError: undefined,
    startedAt: undefined, durationMs: undefined, progressText: undefined, ...overrides,
  };
}

function subagentBlock(
  overrides: Partial<Extract<Block, { kind: 'subagent' }>> & { subagentId: string },
): Extract<Block, { kind: 'subagent' }> {
  return {
    kind: 'subagent', id: `subagent-${overrides.subagentId}`, parentAgentId: undefined, parentToolCallId: undefined,
    name: overrides.subagentId, description: undefined, model: undefined, thinkingEffort: undefined, status: 'completed',
    summary: undefined, error: undefined, startedAt: undefined, endedAt: undefined, toolCallCount: 0, transcript: [],
    ...overrides,
  };
}

function turnTailFixture(overrides: Partial<NonNullable<SessionViewState['turnTail']>> = {}): NonNullable<SessionViewState['turnTail']> {
  return {
    turnId: 't1', endedAt: new Date().toISOString(), durationMs: 5_000,
    ttftMs: undefined, usage: undefined, tokensPerSecond: undefined, ...overrides,
  };
}

function transcriptEl(state: SessionViewState, props: Partial<ComponentProps<typeof Transcript>> = {}): ReactNode {
  return (
    <Transcript
      state={state}
      onLoadOlder={() => Promise.resolve(false)}
      onResolveApproval={() => noopActions()}
      onAnswerQuestion={() => noopActions()}
      onDismissQuestion={() => noopActions()}
      {...props}
    />
  );
}

async function renderTranscript(
  blocks: Block[],
  rowActions?: TranscriptRowActions,
  stateOverrides?: Partial<SessionViewState>,
  transcriptProps?: Partial<ComponentProps<typeof Transcript>>,
  _connected = false,
): Promise<HTMLDivElement> {
  const { root, container } = makeRoot();
  await renderSettled(root, transcriptEl(transcriptState(blocks, stateOverrides), { rowActions, ...transcriptProps }), rowActions !== undefined);
  return container;
}

function userBlock(
  overrides: Partial<Extract<Block, { kind: 'user' }>> & { id: string; text: string },
): Extract<Block, { kind: 'user' }> {
  return { kind: 'user', createdAt: '2026-01-01T00:00:00.000Z', ...overrides };
}

function serializedEditFixture() {
  const selections = [
    { quote: 'A', comment: '', source: { blockId: 'source-a', version: 'v1', start: 0, end: 1, text: 'A' } },
    { quote: 'B', comment: 'comment B', source: { blockId: 'source-b', version: 'v2', start: 0, end: 1, text: 'B' } },
    { quote: 'C', comment: '', source: null },
  ];
  const carry = selectionCarryoverPresentation(selections, []);
  const body = 'compare /s/session_first and /s/session_second';
  const first = '<thread_ref id="session_first" host_id="original-host" workspace_id="original-workspace" title="Original title" status="idle"/>';
  const second = '<thread_ref id="session_second" host_id="second-host" workspace_id="second-workspace" title="Second title" status="idle"/>';
  const context = `\n\n<thread_refs>\n${first}\n${second}\nOriginal tool guidance\n</thread_refs>`;
  const text = carry.prefix + body + context;
  const presentation = { spans: [...carry.presentation.spans, { start: carry.prefix.length + body.length, end: text.length, kind: 'context' as const }] };
  const content = JSON.parse(JSON.stringify(buildPromptContent(text, [], presentation))) as NonNullable<ReturnType<typeof buildPromptContent>>;
  return { selections, carry, body, first, second, context, text, presentation, content };
}

function legacyNullSourceEditFixture() {
  const selections = [
    { quote: 'A', comment: '', source: { blockId: 'source-a', version: 'v1', start: 0, end: 1, text: 'A' } },
    { quote: 'B', comment: 'comment B', source: null },
    { quote: 'C', comment: '', source: null },
    { quote: 'D', comment: 'comment D', source: { blockId: 'source-d', version: 'v4', start: 0, end: 1, text: 'D' } },
  ];
  const carry = selectionCarryoverPresentation(selections, []);
  const body = 'legacy typed body';
  const text = carry.prefix + body;
  const content = JSON.parse(JSON.stringify(buildPromptContent(text, []))) as NonNullable<ReturnType<typeof buildPromptContent>>;
  return { selections, carry, body, text, content };
}

function assistantBlock(
  id: string,
  text: string,
  overrides?: Partial<Extract<Block, { kind: 'assistant' }>>,
): Extract<Block, { kind: 'assistant' }> {
  return { kind: 'assistant', id, text, streaming: false, createdAt: '2026-01-01T00:00:01.000Z', ...overrides };
}

/**
 * The row actions split in two surfaces: the flat icons the row shows on hover
 * (`data-row-action`) and the trailing `⋯` popover (`data-row-action-menu` for
 * the breakpoint copies of those icons, plain `data-row-action` for the
 * menu-only link/fork). Each action keeps exactly one `data-row-action` node.
 */
function rowActionButtons(row: Element): string[] {
  return [...row.querySelectorAll('[data-row-action]')].map(
    (el) => el?.getAttribute('data-row-action') ?? '',
  );
}

function rowMenuItems(row: Element): string[] {
  return [...row.querySelectorAll('[data-row-action-menu]')].map(
    (el) => el?.getAttribute('data-row-action-menu') ?? '',
  );
}

function click(element: Element): void {
  element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
}

/**
 * Let one deferred frame land before a test opens a transient menu. The
 * transcript's own scroll (`scrollTo` is stubbed one frame late for smooth
 * jumps) fires a real scroll event, and the row-actions `⋯` closes on scroll by
 * design — so a frame that happens to land after the click would close a menu
 * the test just opened. In a browser the reader's scroll has long settled.
 */
async function drainDeferredFrames(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => { setTimeout(resolve, 40); });
  });
}

describe('user message token projection', () => {
  it('keeps slash-prefixed plain messages as verbatim user text', async () => {
    const container = await renderTranscript([
      userBlock({ id: 'user-slash', text: '/lint please' }),
      userBlock({ id: 'user-session-path', text: '/s/session_example' }),
    ]);

    expect(container.querySelector('[data-block-id="user-slash"]')?.textContent).toContain(
      '/lint please',
    );
    // A session route is a thread link: it renders as a thread chip, never a skill.
    const threadChip = container.querySelector('[data-block-id="user-session-path"] [data-thread-ref-chip="session_example"]');
    expect(threadChip?.getAttribute('href')).toBe('/s/session_example');
    expect(threadChip?.textContent).toContain('Thread example');
    expect(container.querySelector('[data-ref-chip="skill"]')).toBeNull();
    expect(container.querySelector('[data-skill]')).toBeNull();
  });

  it('shows thread links as chips and keeps the model-only context block out of the bubble', async () => {
    const id = 'session_0f8e2a4c-1b3d-4e5f-8a9b-0c1d2e3f4a5b';
    const body = `compare with /s/${id} first`;
    const context = `<thread_refs>\n<thread_ref id="${id}" status="idle"/>\nRead it with ThreadRead.\n</thread_refs>`;
    const sent = `${body}\n\n${context}`;
    const presentation = { spans: [{ start: body.length, end: sent.length, kind: 'context' as const }] };
    const container = await renderTranscript([userBlock({ id: 'user-thread-ref', text: sent, presentation })]);
    const bubble = container.querySelector('[data-block-id="user-thread-ref"]')!;
    expect(bubble.querySelector(`[data-thread-ref-chip="${id}"]`)).not.toBeNull();
    expect(bubble.textContent).toContain('compare with');
    expect(bubble.textContent).toContain('first');
    expect(bubble.textContent).not.toContain('thread_ref');
    expect(bubble.textContent).not.toContain('ThreadRead');
  });

  it('hides a generated thread context and file notice while keeping the attachment chip', async () => {
    const id = 'session_7f8e2a4c-1b3d-4e5f-8a9b-0c1d2e3f4a5b';
    const body = `compare with /s/${id} first`;
    const threadContext = `<thread_refs>\n<thread_ref id="${id}" status="idle"/>\nRead it with ThreadRead.\n</thread_refs>`;
    const fileNotice = 'Attached file "report.pdf" (application/pdf, 4096 bytes): C:/work/report.pdf — open it with the Read tool';
    const sent = `${body}\n\n${threadContext}\n\n${fileNotice}`;
    const threadStart = body.length + 2;
    const attachmentStart = threadStart + threadContext.length + 2;
    const presentation = {
      spans: [
        { start: threadStart, end: threadStart + threadContext.length, kind: 'context' as const },
        {
          start: attachmentStart,
          end: sent.length,
          kind: 'attachment' as const,
          attachment: { path: 'C:/work/report.pdf', name: 'report.pdf', mime: 'application/pdf', size: 4096 },
        },
      ],
    };
    const container = await renderTranscript([userBlock({
      id: 'user-thread-file',
      text: sent,
      presentation,
      media: [{ kind: 'file', path: 'C:/work/report.pdf', name: 'report.pdf', mime: 'application/pdf', size: 4096 }],
    })]);
    const row = container.querySelector('[data-block-id="user-thread-file"]')!;
    expect(row.querySelector(`[data-thread-ref-chip="${id}"]`)).not.toBeNull();
    expect(row.querySelector('[data-user-media]')?.textContent).toContain('report.pdf');
    expect(row.querySelector('[data-user-media]')?.textContent).toContain('4.0 KB');
    expect(row.textContent).not.toContain('thread_ref');
    expect(row.textContent).not.toContain('Attached file');
    expect(row.textContent).not.toContain('C:/work/report.pdf');
  });

  it('keeps user-authored unknown XML, code, quotes, and comments from being stripped as generated context', async () => {
    const raw = [
      '```xml',
      '<thread_refs>',
      '<unknown_ref id="literal"/>',
      '</thread_refs>',
      '<system-reminder>literal reminder</system-reminder>',
      '```',
      '',
      '> A user-authored quote',
      '',
      'Comment: keep this note literal',
    ].join('\n');
    const container = await renderTranscript([userBlock({ id: 'user-raw-envelope', text: raw })]);
    const body = container.querySelector('[data-source-block-id="user-raw-envelope"]')!;
    expect(body.querySelector('pre code')?.textContent).toContain('<unknown_ref id="literal"/>');
    expect(body.querySelector('pre code')?.textContent).toContain('<system-reminder>literal reminder</system-reminder>');
    expect(body.querySelector('blockquote')?.textContent).toContain('A user-authored quote');
    expect(body.textContent).toContain('Comment: keep this note literal');
    expect(container.querySelector('[data-user-context]')).toBeNull();
    expect(container.querySelector('[data-thread-ref-chip]')).toBeNull();
  });

  it('still decorates subagent references without promoting slash prose to a skill', async () => {
    const container = await renderTranscript([
      userBlock({ id: 'user-mixed-reference', text: 'ask @reviewer to inspect /plan' }),
    ]);

    expect(container.querySelector('[data-ref-chip="subagent"]')?.textContent).toBe('@reviewer');
    expect(container.querySelector('[data-ref-chip="skill"]')).toBeNull();
    expect(container.textContent).toContain('/plan');
  });
});

describe('timeline annotations', () => {
  it('marks the passage a draft note quotes and routes popover edits to the draft callbacks', async () => {
    const quote = 'batches transcript blocks into floors';
    const comment = 'Keep the floor boundary explicit';
    const onSave = vi.fn();
    const onRemove = vi.fn();
    const container = await renderTranscript(
      [
        assistantBlock(
          'assistant-annotation-source',
          'The renderer **batches transcript blocks into floors** so long sessions stay cheap.',
        ),
        userBlock({ id: 'user-plain', text: 'noted' }),
      ],
      undefined,
      undefined,
      {
        draftAnnotations: [{ id: 'draft-note-1', quote, comment }],
        onSaveDraftAnnotation: onSave,
        onRemoveDraftAnnotation: onRemove,
      },
    );

    const mark = container.querySelector<HTMLElement>('mark[data-annotation-ref="draft-note-1"]')!;
    expect(mark.textContent).toContain(quote);
    expect(mark.getAttribute('aria-haspopup')).toBe('dialog');

    await act(async () => { click(mark); });
    let panel = document.body.querySelector<HTMLElement>('[data-annotation-panel]')!;
    const input = panel.querySelector<HTMLTextAreaElement>('[data-annotation-panel-input]')!;
    expect(panel.textContent).toContain(quote);
    expect(input.value).toBe(comment);

    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(input, 'edited');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { click(panel.querySelector('[data-annotation-panel-save]')!); });
    expect(onSave).toHaveBeenCalledWith('draft-note-1', 'edited');
    expect(document.body.querySelector('[data-annotation-panel]')).toBeNull();

    await act(async () => { click(mark); });
    panel = document.body.querySelector<HTMLElement>('[data-annotation-panel]')!;
    await act(async () => { click(panel.querySelector('[data-annotation-panel-remove]')!); });
    expect(onRemove).toHaveBeenCalledWith('draft-note-1');
    expect(document.body.querySelector('[data-annotation-panel]')).toBeNull();
    // The draft state is the owner's: without it the local overlay store stays untouched.
    expect(getAnnotationOverridesSnapshot()).toEqual({});
  });

  it('keeps a sent note visible on its source as well as in the message bubble', async () => {
    resetAnnotationOverridesForTests();
    const quote = 'batches transcript blocks into floors';
    const originalComment = 'Floor batching keeps long sessions cheap';
    const carry = selectionCarryoverPresentation([{ quote, comment: originalComment }], null);
    const container = await renderTranscript([
      assistantBlock(
        'assistant-annotation-source',
        'The renderer **batches transcript blocks into floors** so long sessions stay cheap.',
      ),
      userBlock({
        id: 'user-annotation-carrier',
        text: `${carry.prefix}Please factor this in.`,
        presentation: carry.presentation,
      }),
    ]);

    expect(container.querySelector('mark[data-annotation-ref]')?.textContent).toContain(quote);
    const bubble = container.querySelector<HTMLElement>('[data-annotation-bubble="user-annotation-carrier"]')!;
    expect(bubble).not.toBeNull();

    await act(async () => { click(bubble); });
    let panel = document.body.querySelector<HTMLElement>('[data-annotation-bubble-panel]')!;
    expect(panel.textContent).toContain(quote);
    expect(panel.textContent).toContain(originalComment);

    // Edits write the same local overlay store the old timeline editor used.
    const editedComment = 'Keep the floor boundary explicit';
    await act(async () => { click(panel.querySelector('[data-annotation-bubble-edit]')!); });
    panel = document.body.querySelector<HTMLElement>('[data-annotation-bubble-panel]')!;
    const input = panel.querySelector<HTMLTextAreaElement>('[data-annotation-bubble-input]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(input, editedComment);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { click(panel.querySelector('[data-annotation-bubble-save]')!); });
    const noteId = annotationOverrideId(quote, originalComment, 'user-annotation-carrier', 0);
    expect(getAnnotationOverridesSnapshot()[noteId]?.comment).toBe(editedComment);
    expect(document.body.querySelector('[data-annotation-bubble-panel]')!.textContent).toContain(editedComment);

    // Removing the only note folds the bubble away entirely.
    await act(async () => {
      click(document.body.querySelector<HTMLElement>('[data-annotation-bubble-panel] [data-annotation-bubble-remove]')!);
    });
    expect(getAnnotationOverridesSnapshot()[noteId]?.deleted).toBe(true);
    expect(container.querySelector('[data-annotation-bubble]')).toBeNull();
    expect(container.querySelector('mark[data-annotation-ref]')).toBeNull();
    expect(document.body.querySelector('[data-annotation-bubble-panel]')).toBeNull();
    resetAnnotationOverridesForTests();
  });

  it('hides a generated source prefix even when presentation metadata is missing, while preserving code literals', async () => {
    const source = { blockId: 'assistant-source-prefix', version: sourceTextVersion('quoted'), start: 0, end: 6, text: 'quoted' };
    const carry = selectionCarryoverPresentation([], 'quoted', source);
    const presented = await renderTranscript([
      assistantBlock('assistant-source-prefix', 'quoted source'),
      userBlock({ id: 'user-presented-source', text: `${carry.prefix}follow up`, presentation: carry.presentation }),
    ]);
    const raw = await renderTranscript([
      assistantBlock('assistant-raw-source-prefix', 'quoted source'),
      userBlock({ id: 'user-raw-source', text: `${carry.prefix}follow up` }),
    ]);
    expect(presented.querySelector('[data-block-id="user-presented-source"]')?.textContent).not.toContain('kiki-source:');
    expect(raw.querySelector('[data-block-id="user-raw-source"]')?.textContent).not.toContain('kiki-source:');
    expect(raw.querySelector('[data-block-id="user-raw-source"]')?.textContent).toContain('follow up');

    // Code block literal negative test: keeps literal text unchanged
    const codeBlockText = 'Here is how anchor is formatted:\n```html\n<!-- kiki-source:{"blockId":"b1"} -->\n```';
    const codeContainer = await renderTranscript([
      userBlock({ id: 'user-code-literal', text: codeBlockText }),
    ]);
    expect(codeContainer.querySelector('[data-block-id="user-code-literal"]')?.textContent).toContain('<!-- kiki-source:{"blockId":"b1"} -->');
  });

  it('renders two multiline annotations without leaking source anchor comments', async () => {
    const sourceText = 'first second';
    const source = {
      blockId: 'assistant-multiline-source',
      version: sourceTextVersion(sourceText),
      start: 5,
      end: 11,
      text: 'second',
    };
    const carry = selectionCarryoverPresentation([
      { quote: 'first', comment: 'first note\nwith detail' },
      { quote: 'second', comment: 'second note', source },
    ], null);
    const container = await renderTranscript([
      assistantBlock('assistant-multiline-source', sourceText),
      userBlock({ id: 'user-multiline-annotations', text: `${carry.prefix}follow up`, presentation: carry.presentation }),
    ]);
    const row = container.querySelector('[data-block-id="user-multiline-annotations"]')!;
    expect(row.querySelectorAll('[data-annotation-bubble="user-multiline-annotations"]')).toHaveLength(2);
    expect(container.querySelectorAll('mark[data-annotation-ref]')).toHaveLength(2);
    expect(row.textContent).toContain('follow up');
    expect(row.textContent).not.toContain('kiki-source:');
    expect(row.textContent).not.toContain('Comment:');
  });

  it.each([undefined, 'queued'] as const)('marks the captured older message without guessing another source (%s carrier)', async (promptStatus) => {
    const text = 'same same tail';
    const source = { blockId: 'older-source', version: sourceTextVersion(text), start: 4, end: 8, text: 'same' };
    const carry = selectionCarryoverPresentation([
      { quote: 'same', comment: 'second occurrence', source },
      { quote: 'same', comment: 'invalid version', source: { ...source, version: 'stale' } },
      { quote: 'same', comment: 'missing message', source: { ...source, blockId: 'missing' } },
    ], null);
    const container = await renderTranscript([
      assistantBlock('older-source', text), assistantBlock('newer-source', text),
      userBlock({ id: 'carrier', text: `${carry.prefix}follow up`, presentation: carry.presentation, promptStatus }),
    ]);
    const mark = container.querySelector<HTMLElement>('mark')!;
    expect(container.querySelectorAll('mark')).toHaveLength(1);
    expect(mark.closest('[data-source-block-id]')?.getAttribute('data-source-block-id')).toBe('older-source');
    expect(mark.previousSibling?.textContent).toBe('same ');
    await act(async () => { click(mark); });
    expect(document.body.querySelector<HTMLTextAreaElement>('[data-annotation-panel-input]')?.value).toBe('second occurrence');
  });

  it('renders multiple quote chips in selection order alongside annotation bubbles without anchor leaks', async () => {
    const s1 = { blockId: 'assistant-multi-quote-1', version: sourceTextVersion('first text'), start: 0, end: 5, text: 'first' };
    const s2 = { blockId: 'assistant-multi-quote-2', version: sourceTextVersion('second text'), start: 0, end: 6, text: 'second' };
    const quotes = [
      { quote: 'first quote block', source: s1 },
      { quote: 'second quote block', source: s2 },
    ];
    const annotations = [
      { quote: 'annotated passage', comment: 'first note', source: s1 },
    ];
    const carry = selectionCarryoverPresentation(annotations, quotes);
    const container = await renderTranscript([
      assistantBlock('assistant-multi-quote-1', 'first text'),
      assistantBlock('assistant-multi-quote-2', 'second text'),
      userBlock({ id: 'user-multi-quotes', text: `${carry.prefix}combined user query`, presentation: carry.presentation }),
    ]);
    const row = container.querySelector('[data-block-id="user-multi-quotes"]')!;
    const chips = row.querySelectorAll('[data-quote-chip]');
    expect(chips).toHaveLength(2);
    expect(chips[0]?.textContent).toContain('first quote block');
    expect(chips[1]?.textContent).toContain('second quote block');
    expect(row.querySelectorAll('[data-annotation-bubble="user-multi-quotes"]')).toHaveLength(1);
    expect(row.textContent).toContain('combined user query');
    expect(row.textContent).not.toContain('kiki-source:');
  });
});

describe('reasoning completion chrome', () => {
  const reasoningRecords: Parameters<typeof replayAgentWire>[1] = [
    { type: 'turn.prompt', turnId: 1, promptId: 'example-notification', origin: { kind: 'peer_thread' }, input: [{ type: 'text', text: 'Recorded notification' }], time: 1000 },
    { type: 'context.append_loop_event', event: { type: 'step.begin', turnId: '1', step: 1, uuid: 'example-step-1' }, time: 1100 },
    { type: 'context.append_loop_event', event: { type: 'content.part', turnId: '1', step: 1, stepUuid: 'example-step-1', uuid: 'example-think-1', part: { type: 'think', think: 'Recorded reasoning before the tool.', encrypted: 'example-signature' } }, time: 1200 },
    { type: 'context.append_loop_event', event: { type: 'tool.call', turnId: '1', step: 1, stepUuid: 'example-step-1', uuid: 'example-call', toolCallId: 'example-tool', name: 'ExampleTool', args: {} }, time: 1300 },
    { type: 'context.append_loop_event', event: { type: 'tool.result', parentUuid: 'example-step-1', toolCallId: 'example-tool', result: { output: 'Recorded tool result' } }, time: 1400 },
    { type: 'context.append_loop_event', event: { type: 'step.end', turnId: '1', step: 1, uuid: 'example-step-1', finishReason: 'tool_use', providerFinishReason: 'completed' }, time: 1500 },
    { type: 'context.append_loop_event', event: { type: 'step.begin', turnId: '1', step: 2, uuid: 'example-step-2' }, time: 1600 },
    { type: 'context.append_loop_event', event: { type: 'content.part', turnId: '1', step: 2, stepUuid: 'example-step-2', uuid: 'example-think-2', part: { type: 'think', think: 'Recorded reasoning before completion.', encrypted: 'example-signature' } }, time: 1700 },
  ];
  const thinkingEnd = { type: 'context.append_loop_event', event: { type: 'step.end', turnId: '1', step: 2, uuid: 'example-step-2', finishReason: 'end_turn', providerFinishReason: 'completed' }, time: 1800 };
  const emptyContinuation: Parameters<typeof replayAgentWire>[1] = [
    thinkingEnd,
    { type: 'context.append_loop_event', event: { type: 'step.begin', turnId: '1', step: 3, uuid: 'example-step-3' }, time: 1900 },
    { type: 'context.append_loop_event', event: { type: 'step.end', turnId: '1', step: 3, uuid: 'example-step-3', finishReason: 'end_turn', providerFinishReason: 'completed', usage: { inputOther: 10, output: 4, inputCacheRead: 0, inputCacheCreation: 0 } }, time: 2000 },
    { type: 'turn.ended', turnId: 1, reason: 'completed', durationMs: 1000, time: 2001 },
  ];

  it.each([false, true])('settles a signed reasoning then empty completion without inventing a reply (cold=%s)', async (cold) => {
    const snapshot = replayAgentWire('main', [...reasoningRecords, ...emptyContinuation], cold);
    const state = projectAgentTranscriptView(createViewState('example-session'), 'main', snapshot);
    expect(state.busy).toBe(false);
    expect(state.turnTail?.state).toBe('completed');
    expect(state.blocks.some((block) => block.kind === 'assistant')).toBe(false);
    expect(state.blocks.filter((block) => block.kind === 'thinking').every((block) => !block.streaming)).toBe(true);
    const container = await renderTranscript([...state.blocks], undefined, state);
    const fold = container.querySelector('[data-history-fold] button');
    if (fold !== null) await act(async () => { click(fold); });
    expect(container.querySelector('.thinking-row')?.textContent).toContain('Thinking');
    expect([...container.querySelectorAll('.thinking-row')].some((row) => row.textContent?.includes('Recorded reasoning before completion.'))).toBe(true);
    expect(container.querySelector('.thinking-row')?.textContent).not.toContain('Thinking…');
    expect(container.querySelector('[data-streaming]')).toBeNull();
    expect(container.querySelector('[data-turn-status]')).toBeNull();
    // A settled turn reads from its facts alone: end time and duration, no
    // completion label.
    expect(container.querySelector('[data-turn-tail-state="completed"]')?.textContent).toContain('Ran for 1.0s');
    expect(container.querySelector('[data-turn-tail-state="completed"]')?.textContent).not.toContain('Turn finished');
  });

  it.each([false, true])('hides empty signed reasoning after the answer (cold=%s)', async (cold) => {
    const snapshot = replayAgentWire('main', [
      ...reasoningRecords.slice(0, 2),
      { type: 'context.append_loop_event', event: { type: 'content.part', turnId: '1', step: 1, stepUuid: 'example-step-1', uuid: 'example-answer', part: { type: 'text', text: 'Recorded answer' } }, time: 1150 },
      { type: 'context.append_loop_event', event: { type: 'content.part', turnId: '1', step: 1, stepUuid: 'example-step-1', uuid: 'example-signature-only', part: { type: 'think', think: '', encrypted: 'example-signature' } }, time: 1200 },
      { type: 'context.append_loop_event', event: { type: 'step.end', turnId: '1', step: 1, uuid: 'example-step-1', finishReason: 'end_turn', providerFinishReason: 'completed' }, time: 1300 },
      { type: 'turn.ended', turnId: 1, reason: 'completed', time: 1301 },
    ], cold);
    const state = projectAgentTranscriptView(createViewState('example-session'), 'main', snapshot);
    expect(state.blocks.some((block) => block.kind === 'thinking')).toBe(false);
    const container = await renderTranscript([...state.blocks], undefined, state);
    expect(container.textContent).toContain('Recorded answer');
    expect(container.querySelector('.thinking-row')).toBeNull();
  });

  it('keeps long reasoning live until its actual terminal event', async () => {
    const snapshot = replayAgentWire('main', reasoningRecords);
    const state = projectAgentTranscriptView(createViewState('example-session'), 'main', snapshot);
    expect(state.busy).toBe(true);
    const container = await renderTranscript([...state.blocks], undefined, state);
    expect(container.querySelector('.thinking-row[data-streaming]')?.textContent).toContain('Thinking…');
    expect(container.querySelector('[data-turn-tail]')).toBeNull();
    expect(container.textContent).not.toContain('Turn finished');
  });

  it('keeps tool continuation working instead of treating step completion as turn completion', async () => {
    const snapshot = replayAgentWire('main', reasoningRecords.slice(0, -1));
    const state = projectAgentTranscriptView(createViewState('example-session'), 'main', snapshot);
    expect(state.busy).toBe(true);
    const container = await renderTranscript([...state.blocks], undefined, state);
    expect(container.querySelector('[data-turn-status]')?.textContent).toContain('Working');
    expect(container.querySelector('[data-turn-tail]')).toBeNull();
  });

  it.each(['failed', 'cancelled'] as const)('keeps a %s reasoning turn distinct from successful completion', async (reason) => {
    const snapshot = replayAgentWire('main', [
      ...reasoningRecords,
      { type: 'context.append_loop_event', event: { type: 'step.end', turnId: '1', step: 2, uuid: 'example-step-2', finishReason: reason === 'failed' ? 'error' : 'interrupted' }, time: 1800 },
      { type: 'turn.ended', turnId: 1, reason, time: 1801 },
    ], true);
    const state = projectAgentTranscriptView(createViewState('example-session'), 'main', snapshot);
    expect(state.busy).toBe(false);
    const container = await renderTranscript([...state.blocks], undefined, state);
    expect(container.querySelector(`[data-turn-tail-state="${reason}"]`)).not.toBeNull();
    expect(container.querySelector('[data-streaming]')).toBeNull();
    expect(container.textContent).not.toContain('Turn finished');
  });

  it('retains normal final text and its actual completion', async () => {
    const snapshot = replayAgentWire('main', [
      ...reasoningRecords,
      { type: 'context.append_loop_event', event: { type: 'content.part', turnId: '1', step: 2, stepUuid: 'example-step-2', uuid: 'example-answer', part: { type: 'text', text: 'Recorded reply' } }, time: 1750 },
      thinkingEnd,
      { type: 'turn.ended', turnId: 1, reason: 'completed', time: 1801 },
    ], true);
    const state = projectAgentTranscriptView(createViewState('example-session'), 'main', snapshot);
    const container = await renderTranscript([...state.blocks], undefined, state);
    expect(container.textContent).toContain('Recorded reply');
    expect(container.querySelector('[data-turn-tail-state="completed"]')?.textContent).not.toContain('Turn finished');
    expect(container.querySelector('[data-streaming]')).toBeNull();
  });

  it('does not infer completion from an unknown legacy tail state', async () => {
    const { root, container } = makeRoot();
    await renderSettled(root, <TurnTailLine tail={{ turnId: 't1', endedAt: new Date().toISOString(), durationMs: undefined, ttftMs: undefined, usage: undefined, tokensPerSecond: undefined }} />);
    expect(container.textContent).not.toContain('Turn finished');
  });

  it('hides TurnStatusLine and folds the settled main turn when busy stays true only from background subagents, while keeping child TurnStatusLine visible', async () => {
    const settledBlocks: Block[] = [
      userBlock({ id: 'u-1', text: 'Run background audit', turnId: 't1' }),
      toolBlock({ id: 'tool-1', toolCallId: 'tc-1', name: 'Read', turnId: 't1' }),
      toolBlock({ id: 'tool-2', toolCallId: 'tc-2', name: 'TodoList', args: {}, turnId: 't1' }),
      assistantBlock('a-1', 'Dispatched background audit.', { turnId: 't1' }),
    ];
    const mainIdleContainer = await renderTranscript(settledBlocks, undefined, {
      busy: true,
      abortableTurnId: undefined,
      activePromptId: undefined,
      turnStartedAt: Date.now() - 25_000,
      turnTail: turnTailFixture({ turnId: 't1', durationMs: 4_000 }),
      tasks: [{
        id: 'agent-bg-1',
        session_id: 'session_test',
        kind: 'subagent',
        agent_id: 'child-1',
        status: 'running',
        description: 'background audit',
        created_at: '2026-01-01T00:00:01.000Z',
        started_at: '2026-01-01T00:00:01.000Z',
      }],
    });
    expect(mainIdleContainer.querySelector('[data-turn-status]')).toBeNull();
    expect(mainIdleContainer.querySelector('[data-turn-tail]')).not.toBeNull();
    expect(mainIdleContainer.querySelector('[data-history-fold]')).not.toBeNull();

    const childRunningContainer = await renderTranscript(
      [userBlock({ id: 'cu-1', text: 'Audit', turnId: 't1' })],
      undefined,
      {
        busy: true,
        abortableTurnId: undefined,
        turnStartedAt: Date.now() - 20_000,
        session: {
          id: 'session_test',
          workspace_id: 'ws_1',
          metadata: { cwd: '/tmp' },
          title: 'Main',
          created_at: '2026-01-01T00:00:00.000Z',
          updated_at: '2026-01-01T00:00:00.000Z',
          last_seq: 1,
          message_count: 1,
          archived: false,
          busy: true,
          main_turn_active: false,
          agent_config: { model: 'example/model' },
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
        },
      },
      { agentId: 'child-1' },
    );
    expect(childRunningContainer.querySelector('[data-turn-status]')?.textContent).toContain('Working');
  });
});

describe('live and event chrome', () => {
  // Cold start of the queue fixture is several seconds and used to run inside
  // the first row-actions test. That test's 5s budget then expired while the
  // shared boot promise was still pending, and the next case inherited it. The
  // boot itself gets a settled-load budget: the whole suite contends for the
  // same fixture spawn, so the 10s default expires under parallel workers.
  beforeAll(editFixture.start, 30_000);

  it('shows elapsed time after three seconds and cleans up the timer', async () => {
    vi.useFakeTimers();
    const { root, container } = makeRoot();
    try {
      await act(async () => { root.render(<I18nProvider><TranscriptLoading /></I18nProvider>); });
      expect(container.textContent).toContain('Loading…');
      expect(container.textContent).not.toContain('elapsed');
      await act(async () => { vi.advanceTimersByTime(4000); });
      expect(container.textContent).toContain('4s elapsed');
      await act(async () => { root.render(null); });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a loaded shell in the loading state until its transcript arrives', async () => {
    const container = await renderTranscript([], undefined, { transcriptReady: false });
    expect(container.querySelector('[data-transcript-loading]')).not.toBeNull();
    expect(container.textContent).not.toContain('A blank page');
  });

  it('distinguishes an established empty transcript from loading', async () => {
    const container = await renderTranscript([]);
    expect(container.querySelector('[data-transcript-loading]')).toBeNull();
    expect(container.textContent).toContain('A blank page');
    expect(container.querySelector('[data-top-edge]')).toBeNull();
  });

  it('exposes the older-page action when queued prompts leave the timeline empty', async () => {
    const queued = userBlock({ id: 'queued-only', text: 'pending prompt', promptStatus: 'queued' });
    const onLoadOlder = vi.fn(async () => true);
    const { root, container } = makeRoot();
    await renderSettled(root, virtualTranscript(transcriptState([queued], {
      historyCoverageKind: 'tail', hasMoreHistory: true,
    }), onLoadOlder));
    await settleVirtualizer();

    const loadButton = [...container.querySelectorAll<HTMLButtonElement>('button')]
      .find((button) => button.textContent === 'Load earlier messages');
    expect(loadButton).toBeDefined();
    expect(container.textContent).not.toContain('A blank page');
    await act(async () => { click(loadButton!); });
    // The click starts an older-history run; how far a run goes on by itself
    // is pinned by the virtualized paging cases.
    expect(onLoadOlder).toHaveBeenCalled();
  });

  it('renders a stable delivered user row after the older page fills the filtered tail', async () => {
    const queued = userBlock({ id: 'stable-user', text: 'pending prompt', promptStatus: 'queued' });
    const onLoadOlder = vi.fn(async () => true);
    const { root, container } = makeRoot();
    const initial = transcriptState([queued], { historyCoverageKind: 'tail', hasMoreHistory: true });
    await renderSettled(root, virtualTranscript(initial, onLoadOlder));
    await settleVirtualizer();
    const loadButton = [...container.querySelectorAll<HTMLButtonElement>('button')]
      .find((button) => button.textContent === 'Load earlier messages');
    expect(loadButton).toBeDefined();
    await act(async () => { click(loadButton!); });

    const delivered = { ...queued, text: 'delivered prompt', promptStatus: undefined };
    await renderSettled(root, virtualTranscript({
      ...initial,
      blocks: [delivered],
      hasMoreHistory: false,
      fetchedOlder: true,
      historyCoverageKind: 'full',
    }, onLoadOlder));
    await settleVirtualizer();
    expect(container.querySelector('[data-block-id="stable-user"]')?.textContent).toContain('delivered prompt');
  });

  it('keeps a queued prompt on a timeline without a queue strip, after the running turn', async () => {
    const queued = userBlock({ id: 'child-queued', promptId: 'child-queued', text: 'queued for the child', promptStatus: 'queued' });
    const running = userBlock({ id: 'child-running', promptId: 'child-running', text: 'current work', turnId: 't1' });
    const reply = assistantBlock('child-reply', 'still working', { turnId: 't1' });
    const hidden = await renderTranscript([running, queued, reply]);
    expect(hidden.textContent).not.toContain('queued for the child');

    const container = await renderTranscript([running, queued, reply], undefined, undefined, { showQueuedPrompts: true });
    const rows = [...container.querySelectorAll('[data-block-id]')].map((row) => row?.getAttribute('data-block-id'));
    expect(rows.indexOf('child-queued')).toBeGreaterThan(rows.indexOf('child-reply'));
    const queuedRow = container.querySelector('[data-block-id="child-queued"]');
    expect(queuedRow?.textContent).toContain('queued for the child');
    expect(queuedRow?.querySelector('[data-prompt-queued]')?.textContent).toBe('Queued');

    const delivered = await renderTranscript([running, reply, { ...queued, promptStatus: undefined, turnId: 't2' }], undefined, undefined, { showQueuedPrompts: true });
    expect(delivered.querySelectorAll('[data-block-id="child-queued"]')).toHaveLength(1);
    expect(delivered.querySelector('[data-prompt-queued]')).toBeNull();
  });

  it('keeps an older-page failure retryable when queued prompts leave the timeline empty', async () => {
    const queued = userBlock({ id: 'queued-error', text: 'pending prompt', promptStatus: 'queued' });
    const onLoadOlder = vi.fn(async () => true);
    const { root, container } = makeRoot();
    await renderSettled(root, virtualTranscript(transcriptState([queued], {
      historyCoverageKind: 'tail', hasMoreHistory: true, olderError: 'page unavailable',
    }), onLoadOlder));
    await settleVirtualizer();

    expect(container.textContent).toContain('Could not load earlier messages');
    expect(container.textContent).toContain('page unavailable');
    const retry = [...container.querySelectorAll<HTMLButtonElement>('button')]
      .find((button) => button.textContent === 'Retry');
    expect(retry).toBeDefined();
    await act(async () => { click(retry!); });
    expect(onLoadOlder).toHaveBeenCalledOnce();
  });

  it('renders verified empty history as a blank session without a retry warning', async () => {
    const container = await renderTranscript([], undefined, { historyCoverageKind: 'full', hasMoreHistory: false });
    expect(container.textContent).toContain('A blank page');
    expect(container.textContent).not.toContain('not been verified');
    expect([...container.querySelectorAll('button')].some(button => button.textContent === 'Retry')).toBe(false);
  });

  it('auto-loads once for an empty unverified cold read with more history, and keeps Retry when still empty', async () => {
    const retry = vi.fn();
    const loadOlder = vi.fn(async () => false);
    const container = await renderTranscript([], undefined, { historyCoverageKind: 'unknown', hasMoreHistory: true }, { onLoadOlder: loadOlder, onRetryLoad: retry });
    expect(loadOlder).toHaveBeenCalledOnce();
    expect(container.textContent).not.toContain('A blank page');
    expect(container.textContent).not.toContain('Earlier history');
    const status = container.querySelector('[data-history-unverified]');
    expect(status?.getAttribute('aria-label')).toBe('Earlier history unverified');
    expect(status?.getAttribute('title')).toBe('Earlier history unverified');
    expect(status?.querySelector('[data-icon="partial"]')).not.toBeNull();
    expect(container.querySelector('[data-transcript-loading]')).toBeNull();
    const button = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Retry');
    expect(button).toBeDefined();
    await act(async () => { click(button!); });
    expect(loadOlder).toHaveBeenCalledTimes(2);
    expect(retry).not.toHaveBeenCalled();
  });

  it('keeps loaded historical rows visible beside a retryable refresh error', async () => {
    const retry = vi.fn();
    const container = await renderTranscript(
      [userBlock({ id: 'retained-history', text: 'Saved conversation' })],
      undefined,
      { loadError: 'temporary snapshot read failure' },
      { onRetryLoad: retry },
    );
    await settleVirtualizer();
    expect(container.querySelector('[data-block-id="retained-history"]')?.textContent).toContain('Saved conversation');
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('temporary snapshot read failure');
    await act(async () => { click(container.querySelector<HTMLButtonElement>('[role="alert"] button')!); });
    expect(retry).toHaveBeenCalledOnce();
  });

  it('offers retry for a failed transcript before a baseline arrives', async () => {
    const retry = vi.fn();
    const container = await renderTranscript(
      [],
      undefined,
      { transcriptReady: false, resyncFailed: true, resyncError: { message: 'fixture read failed', retryable: true } },
      { onRetryLoad: retry },
    );
    expect(container.textContent).toContain('fixture read failed');
    const button = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Retry');
    expect(button).toBeDefined();
    await act(async () => { click(button!); });
    expect(retry).toHaveBeenCalledOnce();
  });

  it.each([
    { label: 'unknown start omits clock', turnStartedAt: undefined, expectDigit: false },
    { label: 'known start past 15s shows cumulative clock', turnStartedAt: Date.now() - 16_000, expectDigit: true },
  ])('shows working status before live blocks arrive ($label)', async ({ turnStartedAt, expectDigit }) => {
    const container = await renderTranscript([], undefined, { busy: true, turnStartedAt });
    const status = container.querySelector('[data-turn-status]');
    expect(status).not.toBeNull();
    expect(container.querySelector('[role="log"]')).not.toBeNull();
    expect(status?.textContent).toContain('Working');
    expect(/\d/.test(status?.textContent ?? '')).toBe(expectDigit);
  });

  it('drops the working status as soon as busy clears (turn ended)', async () => {
    const { root, container } = makeRoot();
    const state = {
      ...transcriptState([assistantBlock('assistant-m2-0', 'answer')]),
      busy: true,
      turnStartedAt: Date.now() - 16_000,
    };
    await renderSettled(root, transcriptEl(state));
    expect(container.querySelector('[data-turn-status]')).not.toBeNull();
    await renderSettled(root, transcriptEl({ ...state, busy: false, turnStartedAt: undefined, turnTail: turnTailFixture({ durationMs: 16_000 }) }));
    expect(container.querySelector('[data-turn-status]')).toBeNull();
    expect(container.querySelector('[data-turn-tail]')).not.toBeNull();
  });

  it('renders turn tail failure state with full unwrapped message, category title and visible copy action', async () => {
    const container = await renderTranscript(
      [{ kind: 'assistant', id: 'assistant-1', text: 'response', streaming: false, createdAt: undefined }],
      undefined,
      { busy: false, turnTail: turnTailFixture({ state: 'failed', error: 'Provider token quota exceeded' }) },
    );
    const tail = container.querySelector('[data-turn-tail]');
    expect(tail).not.toBeNull();
    expect(tail?.getAttribute('data-turn-tail-state')).toBe('failed');
    expect(tail?.querySelector('[data-timeline-error-callout]')).not.toBeNull();
    expect(tail?.querySelector('[data-error-title]')?.textContent).toContain('Quota exhausted');
    expect(tail?.querySelector('[data-error-message]')?.textContent).toContain('Provider token quota exceeded');
    expect(tail?.querySelector('[data-error-message]')?.className).not.toContain('truncate');
    expect(tail?.querySelector('[data-copy-state]')?.textContent).toContain('copy');
  });

  it('lets the failed tail own the failure instead of repeating it under the bubble', async () => {
    const outcome = { status: 'failed', delivered: true, error: 'Connection error.' } as const;
    const failedTail = turnTailFixture({ turnId: 't2', state: 'failed', error: 'Connection error.' });
    const container = await renderTranscript(
      [
        userBlock({ id: 'user-old', text: 'older failure', turnId: 't1', promptOutcome: outcome }),
        { ...assistantBlock('a1', 'older reply'), turnId: 't1' },
        userBlock({ id: 'user-now', text: 'send me again', turnId: 't2', promptOutcome: outcome }),
        { ...assistantBlock('a2', 'partial reply'), turnId: 't2' },
      ],
      undefined,
      { sessionId: 'session_tail', turnTail: failedTail },
    );
    const lines = [...container.querySelectorAll('[data-prompt-outcome]')];
    expect(lines).toHaveLength(1);
    expect(lines[0]!.closest('[data-block-id]')?.getAttribute('data-block-id')).toBe('user-old');
    const retry = container.querySelector<HTMLButtonElement>('[data-turn-tail] [data-turn-tail-retry]');
    expect(retry?.textContent).toBe('Restore to draft');
    await act(async () => { retry!.click(); });
    expect(readDraft('session_tail')).toContain('send me again');
  });

  it('keeps the bubble failure line when a prompt failed without a tail', async () => {
    const container = await renderTranscript([
      userBlock({ id: 'user-unsent', text: 'never started', promptOutcome: { status: 'failed', delivered: false } }),
    ]);
    expect(container.querySelector('[data-prompt-outcome="failed"]')?.textContent).toContain('Not sent');
    expect(container.querySelector('[data-turn-tail]')).toBeNull();
  });

  it('renders tool stopped status with title and interrupted summary', async () => {
    const container = await renderTranscript([
      toolBlock({ toolCallId: 'c-stop', id: 'tool-stopped-1', name: 'Bash', args: {}, status: 'stopped', output: 'user cancelled the process', isError: false, durationMs: 1200, durationSource: 'frame' }),
    ]);
    const tool = container.querySelector('[data-tool]');
    expect(tool).not.toBeNull();
    expect(tool?.textContent).toContain('Stopped — user cancelled the process');
    expect(tool?.querySelector('[aria-label="stopped"]')?.getAttribute('title')).toBe('user cancelled the process');
  });

  it('renders subagent event row failure with danger styling and error tooltip', async () => {
    const container = await renderTranscript([
      {
        kind: 'subagent-event',
        id: 'event-sub-failed',
        subagentId: 'agent-child-1',
        parentAgentId: 'main',
        name: 'explorer',
        event: 'failed',
        status: 'failed',
        at: new Date().toISOString(),
        error: 'Connection timeout after 30s',
      },
    ]);
    const eventRow = container.querySelector('[data-subagent-event="agent-child-1"]');
    expect(eventRow).not.toBeNull();
    expect(eventRow?.textContent).toContain('explorer');
    expect(eventRow?.textContent).toContain('Failed');
    expect(eventRow?.textContent).toContain('Connection timeout after 30s');
    expect(eventRow?.getAttribute('title')).toBe('Connection timeout after 30s');
  });

  it('renders AgentSend message summary with full hover text and pending delivery status', async () => {
    const message = `Inspect the mailbox delivery path and verify that the injected content remains visible in the child transcript. ${'detail '.repeat(20)}`;
    const container = await renderTranscript([
      {
        kind: 'subagent-event',
        id: 'event-sub-sent',
        subagentId: 'agent-child-1',
        parentAgentId: 'main',
        name: 'explorer',
        event: 'sent',
        status: 'running',
        at: new Date().toISOString(),
        message,
        delivery: 'queued',
      },
    ]);
    const eventRow = container.querySelector('[data-subagent-event="agent-child-1"]');
    const summary = eventRow?.querySelector('[data-agent-message-summary]');
    const delivery = eventRow?.querySelector('[data-agent-message-delivery="queued"]');
    expect(summary?.textContent).toContain('Inspect the mailbox delivery path');
    expect(summary?.textContent).toMatch(/…$/);
    expect(summary?.getAttribute('title')).toBe(message);
    expect(delivery?.textContent).toBe('Pending delivery');
  });

  it.each<{
    label: string;
    locale?: string;
    block: Extract<Block, { kind: 'user' }>;
    snapshotSubagents?: SessionViewState['snapshotSubagents'];
    senderId?: string;
    senderText?: string;
    senderTitle?: string;
    metaText?: string | null;
    metaTitle?: string;
    peerThreadText?: string;
  }>([
    {
      label: 'mailbox-injected main sender without roster',
      block: userBlock({ id: 'user-agent-message-1', text: 'Message from agent "root" (main):\n\ncheck the tests', agentMessage: { senderAgentId: 'main', senderTaskName: 'root' } }),
      senderId: 'main', senderText: 'Main agent injected', metaText: null,
    },
    {
      label: 'subagent-injected sender with profile and model (en)',
      block: userBlock({ id: 'user-agent-message-2', text: 'Message from agent "readme_kiki_worker" (agent-244):\n\nstart the slice', agentMessage: { senderAgentId: 'agent-244', senderTaskName: 'readme_kiki_worker' } }),
      snapshotSubagents: [{ id: 'agent-244', agent_id: 'agent-244', session_id: 'session_test', kind: 'subagent', description: 'readme_kiki_worker', status: 'completed', created_at: '2026-01-01T00:00:00.000Z', profile: 'worker', model: 'axon/gpt-5.6-luna' }],
      senderId: 'agent-244', senderText: 'readme_kiki_worker injected', metaText: 'worker · Unknown model',
      metaTitle: 'Sender Agent: agent-244\nProfile: worker\nModel: axon/gpt-5.6-luna\nTask: readme_kiki_worker',
    },
    {
      label: 'subagent-injected sender with profile and model (zh)',
      locale: 'zh',
      block: userBlock({ id: 'user-agent-message-5', text: 'Message from agent "readme_kiki_worker" (agent-244):\n\nstart the slice', agentMessage: { senderAgentId: 'agent-244', senderTaskName: 'readme_kiki_worker' } }),
      snapshotSubagents: [{ id: 'agent-244', agent_id: 'agent-244', session_id: 'session_test', kind: 'subagent', description: 'readme_kiki_worker', status: 'completed', created_at: '2026-01-01T00:00:00.000Z', profile: 'worker', model: 'axon/gpt-5.6-luna' }],
      senderId: 'agent-244', senderText: 'readme_kiki_worker 注入', metaText: 'worker · 模型名称未知',
      metaTitle: '发送方智能体：agent-244\n角色：worker\n模型：axon/gpt-5.6-luna\n任务：readme_kiki_worker',
    },
    {
      label: 'partial roster facts only',
      block: userBlock({ id: 'user-agent-message-3', text: 'Message from agent "worker" (agent-900):\n\nping', agentMessage: { senderAgentId: 'agent-900', senderTaskName: 'probe' } }),
      snapshotSubagents: [{ id: 'agent-900', agent_id: 'agent-900', session_id: 'session_test', kind: 'subagent', description: 'worker', status: 'running', created_at: '2026-01-01T00:00:00.000Z', model: 'axon/gpt-5.6-luna' }],
      senderId: 'agent-900', senderTitle: 'worker\nSender Agent: agent-900\nProfile: unknown\nModel: axon/gpt-5.6-luna\nTask: probe', metaText: 'Unknown model',
    },
    {
      label: 'subagent-injected sender without roster row',
      block: userBlock({ id: 'user-agent-message-4', text: 'Message from agent "explorer" (agent-901):\n\nping', agentMessage: { senderAgentId: 'agent-901', senderTaskName: 'explorer' } }),
      senderId: 'agent-901', senderText: 'explorer injected', senderTitle: 'Sender Agent: agent-901\nProfile: unknown\nModel: unknown\nTask: explorer', metaText: null,
    },
    {
      label: 'peer-thread source label',
      block: userBlock({ id: 'user-peer-thread-1', text: 'Message from thread "Design review" (sess-source):\n\nping', peerThread: { sessionId: 'sess-source' } }),
      peerThreadText: 'From thread sess-sou',
    },
  ])('labels injected user bubble ($label)', async (c) => {
    if (c.locale) localStorage.setItem('kiki.locale', c.locale);
    try {
      const container = await renderTranscript([c.block], undefined, c.snapshotSubagents ? { snapshotSubagents: c.snapshotSubagents } : undefined);
      expect(container.firstElementChild).not.toBeNull();
      if (c.senderId) {
        const sender = container.querySelector(`[data-agent-message-sender="${c.senderId}"]`);
        if (c.senderText) expect(sender?.textContent).toBe(c.senderText);
        if (c.senderTitle) expect(sender?.getAttribute('title')).toBe(c.senderTitle);
        const meta = container.querySelector(`[data-agent-message-sender-meta="${c.senderId}"]`);
        if (c.metaText === null) expect(meta).toBeNull();
        else if (c.metaText !== undefined) expect(meta?.textContent).toBe(c.metaText);
        if (c.metaTitle) expect(meta?.getAttribute('title')).toBe(c.metaTitle);
      }
      if (c.peerThreadText) expect(container.querySelector('[data-peer-thread="sess-source"]')?.textContent).toBe(c.peerThreadText);
    } finally {
      if (c.locale) localStorage.removeItem('kiki.locale');
    }
  });

  it('uses short roster titles without requiring model or profile and keeps same-name sender ids separate', async () => {
    const open = vi.fn();
    const blocks = ['agent-source-a', 'agent-source-b'].map((id) => userBlock({ id: `user-${id}`, text: 'Message from agent "wire_slug":\n\nResult', agentMessage: { senderAgentId: id, senderTaskName: 'wire_slug' } }));
    const container = await renderTranscript(blocks, undefined, { snapshotSubagents: ['agent-source-a', 'agent-source-b'].map((id) => ({ id, agent_id: id, session_id: 'session_test', kind: 'subagent' as const, description: 'Check history anchors', status: 'completed' as const })) }, { onOpenAgent: open });
    const senders = container.querySelectorAll<HTMLButtonElement>('[data-agent-message-sender]');
    expect([...senders].map((sender) => sender.textContent)).toEqual(['Check history anchors injected', 'Check history anchors injected']);
    expect(senders[0]?.title).toContain('Check history anchors');
    expect(container.querySelector('[data-agent-message-sender-meta]')).toBeNull();
    await act(async () => { senders[1]!.click(); });
    expect(open).toHaveBeenCalledWith('agent-source-b');
  });

  it('opens the injected sender from its name, the same entry the subagent rows use', async () => {
    const opened: string[] = [];
    const container = await renderTranscript(
      [
        {
          kind: 'user',
          id: 'user-agent-open-1',
          text: 'Message from agent "readme_kiki_worker" (agent-244):\n\nstart the slice',
          createdAt: '2026-01-01T00:00:00.000Z',
          agentMessage: { senderAgentId: 'agent-244', senderTaskName: 'readme_kiki_worker' },
        },
      ],
      undefined,
      undefined,
      { onOpenAgent: (agentId) => { opened.push(agentId); } },
    );
    const sender = container.querySelector<HTMLButtonElement>('button[data-agent-message-sender="agent-244"]');
    // A native button: Tab reaches it, Enter and Space activate it, and a tap
    // lands on it. Its label and its real-unknown tooltip are exactly the ones
    // the line already carried.
    expect(sender?.type).toBe('button');
    expect(sender?.textContent).toBe('readme_kiki_worker injected');
    expect(sender?.getAttribute('title')).toBe(
      'Sender Agent: agent-244\nProfile: unknown\nModel: unknown\nTask: readme_kiki_worker',
    );
    await act(async () => { click(sender!); });
    // The sender's real agent id opens the agent; the task name is only a label.
    expect(opened).toEqual(['agent-244']);
  });

  it('opens a main-sender label as main, never as the task name it displays', async () => {
    const opened: string[] = [];
    const container = await renderTranscript(
      [
        {
          kind: 'user',
          id: 'user-agent-open-main',
          text: 'Message from agent "root" (main):\n\ncheck the tests',
          createdAt: '2026-01-01T00:00:00.000Z',
          agentMessage: { senderAgentId: 'main', senderTaskName: 'root' },
        },
      ],
      undefined,
      undefined,
      { onOpenAgent: (agentId) => { opened.push(agentId); } },
    );
    await act(async () => {
      click(container.querySelector('button[data-agent-message-sender="main"]')!);
    });
    // Main stays main: the one open entry routes it to this session's own
    // timeline, never to a subagent page named after its task.
    expect(opened).toEqual(['main']);
  });

  it('keeps the sender name a plain label where no surface can open an agent', async () => {
    const container = await renderTranscript([
      {
        kind: 'user',
        id: 'user-agent-open-null',
        text: 'Message from agent "explorer" (agent-901):\n\nping',
        createdAt: '2026-01-01T00:00:00.000Z',
        agentMessage: { senderAgentId: 'agent-901', senderTaskName: 'explorer' },
      },
    ]);
    const sender = container.querySelector('[data-agent-message-sender="agent-901"]');
    expect(sender?.tagName).toBe('SPAN');
    expect(sender?.textContent).toBe('explorer injected');
    expect(sender?.getAttribute('title')).toBe(
      'Sender Agent: agent-901\nProfile: unknown\nModel: unknown\nTask: explorer',
    );
    expect(container.querySelector('button[data-agent-message-sender]')).toBeNull();
  });

  it('never opens an agent from a plain message or a peer thread', async () => {
    const opened: string[] = [];
    const container = await renderTranscript(
      [
        userBlock({ id: 'user-plain-open', text: 'I wrote this myself', userMessageId: 'm-plain-open' }),
        userBlock({
          id: 'user-peer-open',
          text: 'Message from thread "Design review" (sess-source):\n\nping',
          userMessageId: 'm-peer-open',
          peerThread: { sessionId: 'sess-source' },
        }),
      ],
      undefined,
      undefined,
      { onOpenAgent: (agentId) => { opened.push(agentId); } },
    );
    // An ordinary message has no sender to open; a peer thread is a session,
    // not an agent of this timeline — neither becomes a control.
    expect(container.querySelector('button[data-agent-message-sender]')).toBeNull();
    await act(async () => { click(container.querySelector('[data-source-block-id="user-plain-open"]')!); });
    await act(async () => { click(container.querySelector('[data-peer-thread="sess-source"]')!); });
    expect(opened).toEqual([]);
  });

  it('takes a coarse-pointer tap on the sender name as the open, not as the action-strip summon', async () => {
    // A coarse pointer has no hover, so taming a tap matters: the row's own
    // tap handler ignores controls inside it, so tapping the name opens the
    // sender while the bubble keeps summoning the strip (`hover: none` stub,
    // restored by hand to keep the file-wide ResizeObserver stand-in).
    const media = window as unknown as { matchMedia?: unknown };
    const hadMatchMedia = 'matchMedia' in window;
    const originalMatchMedia = media.matchMedia;
    media.matchMedia = (query: string) => ({
      matches: query === '(hover: none)',
      media: query,
      onchange: null,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
      dispatchEvent: () => false,
    });
    try {
      const opened: string[] = [];
      const container = await renderTranscript(
        [
          {
            kind: 'user',
            id: 'user-agent-open-tap',
            text: 'Message from agent "readme_kiki_worker" (agent-244):\n\nstart the slice',
            createdAt: '2026-01-01T00:00:00.000Z',
            userMessageId: 'm-tap-open',
            agentMessage: { senderAgentId: 'agent-244', senderTaskName: 'readme_kiki_worker' },
          },
        ],
        undefined,
        undefined,
        { onOpenAgent: (agentId) => { opened.push(agentId); } },
      );
      const row = container.querySelector('[data-block-id="user-agent-open-tap"]')!;
      await act(async () => {
        click(row.querySelector('button[data-agent-message-sender="agent-244"]')!);
      });
      expect(opened).toEqual(['agent-244']);
      expect(row.querySelector('[data-actions-open]')).toBeNull();
      const body = row.querySelector('[data-source-block-id="user-agent-open-tap"]')!;
      expect(body.textContent).toBe('start the slice');
      await act(async () => { click(body); });
      expect(row.querySelector('[data-actions-open]')).not.toBeNull();
      expect(opened).toEqual(['agent-244']);
    } finally {
      if (hadMatchMedia) media.matchMedia = originalMatchMedia;
      else delete media.matchMedia;
    }
  });

  it.each([
    {
      label: 'agent-injected body',
      block: userBlock({ id: 'user-agent-body-1', text: 'Message from agent "root" (main):\n\ncheck the tests', agentMessage: { senderAgentId: 'main', senderTaskName: 'root' } }),
      expectedBody: 'check the tests',
      excluded: 'Message from agent',
      sender: { selector: '[data-agent-message-sender="main"]', text: 'Main agent injected', count: 1 },
    },
    {
      label: 'peer-thread body',
      block: userBlock({ id: 'user-peer-body-1', text: 'Message from thread "Design review" (sess-source):\n\nping', peerThread: { sessionId: 'sess-source' } }),
      expectedBody: 'ping',
      excluded: 'Message from thread',
      peer: { selector: '[data-peer-thread="sess-source"]', text: 'From thread sess-sou', titleContains: 'sess-source' },
    },
    {
      label: 'literal "Message from" without metadata stays verbatim',
      block: userBlock({ id: 'user-literal-1', text: 'Message from agent "root" (main):\n\nI wrote this myself', userMessageId: 'm-literal-1' }),
      expectedBody: 'Message from agent "root" (main):I wrote this myself',
      noSender: true,
    },
    {
      label: 'later mention of envelope stays intact',
      block: userBlock({ id: 'user-agent-inline-1', text: 'notes quoting Message from agent "root" (main): inline', agentMessage: { senderAgentId: 'main', senderTaskName: 'root' } }),
      expectedBody: 'notes quoting Message from agent "root" (main): inline',
    },
  ])('projects bubble envelope ($label)', async ({ block, expectedBody, excluded, sender, peer, noSender }) => {
    const container = await renderTranscript([block]);
    const toggle = container.querySelector<HTMLElement>('[data-activity-toggle]');
    if (toggle !== null) {
      expect(container.querySelector('.bg-bubble-user')).toBeNull();
      expect(container.querySelector('[data-activity-detail]')?.textContent).toBe(expectedBody);
      await act(async () => { click(toggle); });
    }
    expect(container.querySelector(`[data-source-block-id="${block.id}"]`)?.textContent).toBe(expectedBody);
    if (excluded) expect(container.textContent).not.toContain(excluded);
    if (sender) {
      const senders = container.querySelectorAll(sender.selector);
      expect(senders).toHaveLength(sender.count);
      expect(senders[0]?.textContent).toBe(sender.text);
    }
    if (peer) {
      expect(container.querySelector(peer.selector)?.textContent).toBe(peer.text);
      expect(container.querySelector(peer.selector)?.getAttribute('title')).toContain(peer.titleContains);
    }
    if (noSender) expect(container.querySelector('[data-agent-message-sender]')).toBeNull();
  });

  it('copies the displayed body of an agent-injected bubble', async () => {
    const writeText = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    const container = await renderTranscript(
      [
        userBlock({
          id: 'user-agent-copy-1',
          text: 'Message from agent "worker" (agent-7):\n\nhandoff notes',
          userMessageId: 'm-agent-copy-1',
          agentMessage: { senderAgentId: 'agent-7', senderTaskName: 'worker' },
        }),
      ],
      { disabled: false, onEditMessage: () => undefined, onRegenerate: () => undefined, onFork: () => undefined },
    );
    const row = container.querySelector('[data-block-id="user-agent-copy-1"]')!;
    await act(async () => { click(row.querySelector('[data-row-action="copy"]')!); });
    expect(writeText).toHaveBeenCalledWith('handoff notes');
  });

  it('opens the editor with the verbatim text so a source envelope survives a rewrite', async () => {
    const raw = 'Message from agent "worker" (agent-7):\n\noriginal brief';
    const onEditMessage = vi.fn();
    const rowActions: TranscriptRowActions = {
      disabled: false,
      onEditMessage,
      onRegenerate: () => undefined,
      onFork: () => undefined,
    };
    const container = await renderTranscript(
      [
        userBlock({
          id: 'user-agent-edit-1',
          text: raw,
          userMessageId: 'm-agent-edit-1',
          agentMessage: { senderAgentId: 'agent-7', senderTaskName: 'worker' },
        }),
      ],
      rowActions,
    );
    const row = container.querySelector('[data-block-id="user-agent-edit-1"]')!;
    await act(async () => {
      flushSync(() => {
        click(row.querySelector('[data-row-action="edit"]')!);
      });
    });
    expect(composerInput(container.querySelector('[data-edit-editor]')!).value).toBe(raw);
  });

  it('keeps the envelope in the editor when the presentation marks it as the message source', async () => {
    const envelope = 'Message from thread "Design review" (sess-source):\n\n';
    const body = 'ping the reviewer';
    const context = '<thread_refs>\n<thread_ref id="sess-source" status="idle"/>\nRead it with ThreadRead.\n</thread_refs>';
    const raw = `${envelope}${body}\n\n${context}`;
    // The producer's own marks: the opening envelope is a `source` span, and
    // the composer's generated context block keeps its `context` span. The
    // envelope is durable text a rewrite must carry; the context is not.
    const presentation = {
      spans: [
        { start: 0, end: envelope.length, kind: 'source' as const },
        { start: envelope.length + body.length, end: raw.length, kind: 'context' as const },
      ],
    };
    const container = await renderTranscript(
      [
        userBlock({
          id: 'user-thread-edit-1',
          text: raw,
          presentation,
          userMessageId: 'm-thread-edit-1',
          peerThread: { sessionId: 'sess-source' },
        }),
      ],
      { disabled: false, onEditMessage: () => undefined, onRegenerate: () => undefined, onFork: () => undefined },
    );
    const row = container.querySelector('[data-block-id="user-thread-edit-1"]')!;
    expect(row.querySelector('[data-source-block-id="user-thread-edit-1"]')?.textContent).toBe(body);
    expect(row.textContent).not.toContain('<thread_refs>');
    await act(async () => {
      flushSync(() => {
        click(row.querySelector('[data-row-action="edit"]')!);
      });
    });
    expect(composerInput(container.querySelector('[data-edit-editor]')!).value).toBe(`${envelope}${body}`);
  });

  describe('displayUserMessageText', () => {
    it.each([
      { label: 'agent envelope with metadata', input: { text: 'Message from agent "root" (main):\n\nbody', agentMessage: { senderAgentId: 'main', senderTaskName: 'root' } }, expected: 'body' },
      { label: 'agent envelope without metadata', input: { text: 'Message from agent "root" (main):\n\nbody' }, expected: 'Message from agent "root" (main):\n\nbody' },
      { label: 'external-agent envelope', input: { text: 'Message from external agent "deploy" (external:acme):\n\nshipped', agentMessage: { senderAgentId: 'external:acme', senderTaskName: 'deploy' } }, expected: 'shipped' },
      { label: 'quoted thread envelope', input: { text: 'Message from thread "Design review" (sess-1):\n\nping', peerThread: { sessionId: 'sess-1' } }, expected: 'ping' },
      { label: 'bare thread envelope', input: { text: 'Message from thread sess-1:\n\nping', peerThread: { sessionId: 'sess-1' } }, expected: 'ping' },
      { label: 'non-matching shape with agent metadata', input: { text: 'plain words', agentMessage: { senderAgentId: 'main' } }, expected: 'plain words' },
      { label: 'literal thread shape without metadata', input: { text: 'Message from thread sess-1:\n\nmy own words' }, expected: 'Message from thread sess-1:\n\nmy own words' },
    ])('$label', ({ input, expected }) => {
      expect(displayUserMessageText(input).text).toBe(expected);
    });

    it('strips the bridged envelope and shifts presentation spans past the cut', () => {
      const envelope = 'Verified message from space home-a · thread sess-9 (local):\n\n';
      const cut = envelope.length;
      const display = displayUserMessageText({
        text: `${envelope}body`,
        presentation: {
          spans: [
            { start: 4, end: 8, kind: 'context' },
            { start: cut + 1, end: cut + 3, kind: 'attachment', attachment: { path: '/tmp/a.txt', name: 'a.txt', mime: 'text/plain', size: 3 } },
          ],
        },
        bridgedPeer: { sourceHomeId: 'home-a' },
      });
      expect(display.text).toBe('body');
      expect(display.presentation?.spans).toEqual([
        { start: 1, end: 3, kind: 'attachment', attachment: { path: '/tmp/a.txt', name: 'a.txt', mime: 'text/plain', size: 3 } },
      ]);
    });

    it('strips the branch merge envelope and history pointer footer when branchFold metadata is present', () => {
      const raw = [
        'Merged branch branch-1 (Retry audit):', '', 'Retry cap verified at 60s.', '',
        'Branch history: HistoryList({ agent_id: "branch-1" }) · HistoryRead({ agent_id: "branch-1", turn: 2 })',
      ].join('\n');
      const branchFold = { foldId: 'fold_1', branchId: 'branch-1', branchTitle: 'Retry audit', throughTurnId: 2, done: true };
      expect(displayUserMessageText({ text: raw, branchFold }).text).toBe('Retry cap verified at 60s.');
      expect(displayUserMessageText({ text: raw }).text).toBe(raw);
      expect(editableUserMessageText({ text: raw, branchFold })).toBe(raw);
    });
  });

  describe('editableUserMessageText', () => {
    it('keeps the envelope bytes the presentation marks as the message source', () => {
      const envelope = 'Message from thread "Design review" (sess-1):\n\n';
      const body = 'ping';
      const context = '<thread_refs>\n<thread_ref id="sess-1" status="idle"/>\nRead it with ThreadRead.\n</thread_refs>';
      const text = `${envelope}${body}\n\n${context}`;
      const presentation = {
        spans: [
          { start: 0, end: envelope.length, kind: 'source' as const },
          { start: envelope.length + body.length, end: text.length, kind: 'context' as const },
        ],
      };
      expect(editableUserMessageText({ text, presentation, peerThread: { sessionId: 'sess-1' } })).toBe(`${envelope}${body}`);
      // The metadata, not the span, is the authority: the same text without it
      // is the user's own voice and keeps the ordinary projection.
      expect(editableUserMessageText({ text, presentation })).toBe('ping');
    });

    it('keeps the envelope of a source message whose presentation marks no span', () => {
      const text = 'Message from agent "worker" (agent-7):\n\noriginal brief';
      expect(editableUserMessageText({ text, agentMessage: { senderAgentId: 'agent-7' } })).toBe(text);
    });

    it('clips a span that crosses the envelope cut to the body side', () => {
      const envelope = 'Message from thread "Review" (sess-source):\n\n';
      const text = `${envelope}body`;
      // Legal for the contract: one span may run from the envelope's last bytes
      // into the body. Only the body half of it may be projected out.
      const presentation = {
        spans: [{ start: envelope.length - 2, end: envelope.length + 2, kind: 'context' as const }],
      };
      expect(editableUserMessageText({ text, presentation, peerThread: { sessionId: 'sess-source' } })).toBe(`${envelope}dy`);
    });
  });

  it('hides the working status while assistant text streams even when busy', async () => {
    const { root, container } = makeRoot();
    await renderSettled(
      root,
      <Transcript
        state={{
          ...transcriptState([
            { kind: 'assistant', id: 'assistant-live', text: 'typing', streaming: true, createdAt: undefined },
          ]),
          busy: true,
          turnStartedAt: Date.now() - 20_000,
        }}
        onLoadOlder={() => Promise.resolve(false)}
        onResolveApproval={() => noopActions()}
        onAnswerQuestion={() => noopActions()}
        onDismissQuestion={() => noopActions()}
      />,
    );
    expect(container.querySelector('[data-turn-status]')).toBeNull();
  });

  it('renders projected model changes as one timeline divider using resolved display names', async () => {
    const snapshot = replayAgentWire('main', [
      { type: 'profile.bind', modelAlias: 'example/old', time: 1000 },
      { type: 'config.update', modelAlias: 'example/old', thinkingEffort: 'high', time: 2000 },
      { type: 'config.update', modelAlias: 'example/new', time: 3000 },
    ]);
    const state = projectAgentTranscriptView(createViewState('model-switch'), 'main', snapshot);
    const catalog = [
      { id: 'example/old', remote_id: 'old', provider_id: 'example', display_name: 'Old Model' },
      { id: 'example/new', remote_id: 'new', provider_id: 'example', display_name: 'New Model' },
    ];
    const container = await renderTranscript([...state.blocks], undefined, undefined, { modelCatalog: catalog });
    const dividers = container.querySelectorAll('[data-timeline-divider][data-notice-key="transcript.marker.modelSwitch"]');
    expect(dividers).toHaveLength(1);
    expect(dividers[0]?.textContent).toBe('Model changed from Old Model to New Model');
  });

  it('names each real goal change as visible activity and keeps accounting updates out of the timeline', async () => {
    const snapshot = replayAgentWire('main', [
      { type: 'turn.prompt', turnId: 1, promptId: 'p1', time: 1000, origin: { kind: 'user' }, input: [{ type: 'text', text: 'Take the input area down to what is really waiting' }] },
      { type: 'goal.create', objective: 'Remove the composer noise that never ends', time: 1100 },
      { type: 'goal.update', tokensUsed: 1, time: 1200 },
      { type: 'goal.update', tokensUsed: 2, turnsUsed: 1, wallClockMs: 900, time: 1300 },
      { type: 'goal.update', status: 'paused', reason: 'waiting for the reader', time: 1400 },
      { type: 'goal.update', tokensUsed: 3, turnsUsed: 2, time: 1500 },
      { type: 'goal.update', status: 'active', time: 1600 },
      { type: 'turn.prompt', turnId: 2, promptId: 'p2', time: 1700, origin: { kind: 'user' }, input: [{ type: 'text', text: 'Continue with the transcript labels' }] },
    ]);
    const state = projectAgentTranscriptView(createViewState('goal-changes'), 'main', snapshot);
    const container = await renderTranscript([...state.blocks]);
    expect(container.querySelectorAll('[data-timeline-divider][data-notice-key="transcript.marker.goal"]')).toHaveLength(0);
    const rows = [...container.querySelectorAll('[data-activity-row][data-goal-change]')];
    expect(rows.map((row) => row?.getAttribute('data-goal-change'))).toEqual(['created', 'paused', 'resumed']);
    expect(rows[0]?.textContent).toContain('Goal set');
    expect(rows[1]?.textContent).toContain('Goal paused');
    expect(rows[1]?.textContent).toContain('waiting for the reader');
    expect(rows[2]?.textContent).toContain('Goal resumed');
    expect(container.textContent).toContain('Take the input area down to what is really waiting');
    expect(container.textContent).toContain('Continue with the transcript labels');
  });

  it('keeps the generic compaction label when the wire carries no strategy and expands every summary', async () => {
    const snapshot = replayAgentWire('main', [1000, 2000, 3000].map((time, index) => ({
      type: 'context.apply_compaction', summary: `summary ${index + 1}`, time, reasonCodes: [index === 0 ? 'notes_missing' : 'tool_error'],
    })));
    const state = projectAgentTranscriptView(createViewState('session_test'), 'main', snapshot);
    const container = await renderTranscript([...state.blocks]);
    const toggle = container.querySelector<HTMLButtonElement>('[data-notice-reasons-toggle]')!;
    // No strategy on the wire: the label stays the generic compaction line.
    // "summary generated" is selected only by strategy `summarize`, covered below.
    expect(toggle.textContent).toBe('Context compacted · 3 successful compactions');
    expect(toggle.textContent).not.toContain('×');
    await act(async () => { click(toggle); });
    const entries = container.querySelectorAll('[data-compaction-history] li');
    expect(entries).toHaveLength(3);
    expect(entries[0]?.textContent).toContain('summary 1');
    expect(entries[1]?.textContent).toContain('summary 2');
    expect(entries[0]?.textContent).not.toContain('The agent has no working notes');
    expect(entries[1]?.textContent).not.toContain('Recent tool failures need to remain in context.');
  });

  it('labels folded compactions as successful commits and expands every time and summary without internal reason codes', async () => {
    const snapshot = replayAgentWire('main', [1000, 2000, 3000].map((time, index) => ({
      type: 'context.apply_compaction', strategy: 'summarize', summary: `summary ${index + 1}`, time, reasonCodes: [index === 0 ? 'notes_missing' : 'tool_error'],
    })));
    const state = projectAgentTranscriptView(createViewState('session_test'), 'main', snapshot);
    const container = await renderTranscript([...state.blocks]);
    const toggle = container.querySelector<HTMLButtonElement>('[data-notice-reasons-toggle]')!;
    expect(toggle.textContent).toBe('Context compacted · summary generated · 3 successful compactions');
    expect(toggle.textContent).not.toContain('×');
    await act(async () => { click(toggle); });
    const entries = container.querySelectorAll('[data-compaction-history] li');
    expect(entries).toHaveLength(3);
    expect(entries[0]?.textContent).toContain('summary 1');
    expect(entries[1]?.textContent).toContain('summary 2');
    expect(entries[0]?.textContent).not.toContain('The agent has no working notes');
  });

  it('renders relay, summary, unknown and failed compaction labels from the committed mode', async () => {
    const snapshot = replayAgentWire('main', [
      { type: 'full_compaction.begin', source: 'manual', time: 1000 },
      { type: 'context.apply_compaction', strategy: 'relay', summary: 'handoff', time: 1100 },
      { type: 'full_compaction.complete', time: 1101 },
      { type: 'full_compaction.begin', source: 'auto', time: 2000 },
      { type: 'context.apply_compaction', strategy: 'summarize', summary: 'summary', time: 2100 },
      { type: 'full_compaction.complete', time: 2101 },
      { type: 'context.apply_compaction', summary: 'mode unknown', time: 3000 },
      { type: 'full_compaction.begin', source: 'manual', time: 4000 },
      { type: 'full_compaction.cancel', reason: 'compaction.failed', time: 4100 },
    ]);
    const state = projectAgentTranscriptView(createViewState('session_test'), 'main', snapshot);
    const container = await renderTranscript([...state.blocks]);
    const labels = [...container.querySelectorAll('[data-timeline-divider]')].map(node => node.textContent);
    expect(labels).toEqual([
      translate('en', 'transcript.marker.compactionFresh'),
      translate('en', 'transcript.marker.compactionSummarize'),
      translate('en', 'transcript.marker.compaction'),
    ]);
    const failedCallout = container.querySelector('[data-timeline-error-callout][data-notice-key="transcript.marker.compactionFailed"]');
    expect(failedCallout).not.toBeNull();
    expect(failedCallout?.textContent).toContain(translate('en', 'transcript.marker.compactionFailed'));
  });

  it('keeps fallback compaction labels clean and expands the summary instead of internal reason codes', async () => {
    const container = await renderTranscript([
      {
        kind: 'notice',
        id: 'marker-c1',
        markerId: 'c1',
        text: 'compaction',
        tone: 'neutral',
        i18n: { key: 'transcript.marker.compactionFallback' },
        summary: '## Carryover\n- Preserved key decisions',
        reasonCodes: ['notes_missing', 'tool_error', 'future_code'],
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ]);
    const toggle = container.querySelector<HTMLButtonElement>('[data-notice-reasons-toggle]')!;
    expect(toggle.textContent).toBe('Context compacted · summary generated');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('[data-notice-reason-list]')).toBeNull();
    await act(async () => { click(toggle); });
    expect(container.querySelector('[data-compaction-summary]')?.textContent).toContain('Preserved key decisions');
    expect(container.textContent).not.toContain('future_code');
    expect(container.querySelector('[data-notice-reason-list]')).toBeNull();
  });

  it.each(['transcript.marker.compactionSummarize', 'transcript.marker.compactionFresh'] as const)('omits internal notes_directives_budget boundary text beside %s', async (key) => {
    const container = await renderTranscript([{ kind: 'notice', id: 'notes-budget', text: 'compaction', tone: 'neutral',
      i18n: { key }, reasonCodes: ['notes_directives_budget'], createdAt: '2026-01-01T00:00:00.000Z' }]);
    expect(container.querySelector('[data-timeline-divider]')?.textContent).toBe(translate('en', key));
    expect(container.querySelector('[data-compaction-notes-budget]')).toBeNull();
    expect(container.querySelector('[data-notice-reason-list]')).toBeNull();
  });

  it('renders a projected image compression caption as a separate folded reminder, not user text', async () => {
    const caption = 'Image compressed to fit model limits: original 4500x2800 -> sent 2000x1244. Fine detail may be lost. The original is at "/example/original.png".';
    const source = { agent_id: 'main', items: [
      {
        kind: 'marker', markerId: 'caption', marker: 'message.delivery', at: '2026-01-01T00:00:00.000Z',
        payload: { messageId: 'caption', text: `<system-reminder>${caption}</system-reminder>`,
          origin: { kind: 'injection', variant: 'image_compression', ownerPromptId: 'image-message' } },
      },
      {
        kind: 'turn', turnId: 't-image', ordinal: 0, state: 'completed', promptId: 'image-message',
        origin: { kind: 'user', payload: { userMessageId: 'image-message' } }, prompt: 'Look at this.',
        startedAt: '2026-01-01T00:00:01.000Z', steps: [],
      },
    ] } satisfies Parameters<typeof agentTranscriptToBlocks>[0];
    const blocks = agentTranscriptToBlocks(source);
    expect(blocks.map((block) => block.id)).toEqual(['user-image-message', 'reminder-caption-0']);
    const container = await renderTranscript(blocks);
    const bubble = container.querySelector('.steer-bubble');
    expect(bubble?.textContent).toBe('Look at this.');
    const reminder = container.querySelector('[data-activity-row]');
    expect(reminder?.textContent).toContain('Image compression');
    expect(reminder?.textContent).toContain('Image compressed');
    expect(reminder?.closest('.steer-bubble')).toBeNull();
    expect(bubble!.compareDocumentPosition(reminder!) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    expect(reminder?.textContent).not.toContain('<system>');
    expect(reminder?.querySelector('[aria-expanded]')?.getAttribute('aria-expanded')).toBe('false');
    await act(async () => { click(reminder!.querySelector<HTMLElement>('[aria-expanded]')!); });
    expect(container.textContent).toContain(caption);
    expect(container.textContent).toContain('/example/original.png');
    expect(bubble?.textContent).toBe('Look at this.');
  });

  it('names an injected reminder by its first readable line and keeps the body folded', async () => {
    const container = await renderTranscript([
      {
        kind: 'system-reminder',
        id: 'reminder-1',
        text: '<tools_added>\nEnterPlanMode\n</tools_added>\nUse SelectTools before calling them.',
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ]);
    const fold = container.querySelector('[data-history-fold] [data-activity-toggle]');
    if (fold !== null) await act(async () => { click(fold); });
    const row = container.querySelector('[data-block-id="reminder-1"]');
    expect(row?.textContent).toContain('System reminder');
    expect(row?.textContent).toContain('EnterPlanMode');
    expect(row?.textContent).not.toContain('<tools_added>');
    expect(row?.textContent).not.toContain('Use SelectTools');
  });

  it('heads a categorized reminder by its kind and keeps trigger facts for the open body', async () => {
    const container = await renderTranscript([
      {
        kind: 'system-reminder',
        id: 'reminder-renew',
        text: 'The context window will be renewed soon.',
        createdAt: '2026-01-01T00:00:00.000Z',
        variant: 'todo_list_reminder',
        category: { kind: 'renew', triggers: ['T2', 'E1'], epoch: 2, userTurn: 't7' },
      },
      {
        kind: 'system-reminder',
        id: 'reminder-progress',
        text: 'Update TodoList notes when convenient.',
        createdAt: '2026-01-01T00:00:00.000Z',
        category: { kind: 'progress', triggers: [] },
      },
    ]);
    const fold = container.querySelector('[data-history-fold] [data-activity-toggle]');
    if (fold !== null) await act(async () => { click(fold); });
    const renew = container.querySelector<HTMLElement>('[data-reminder-kind="renew"]')!;
    expect(renew.textContent).toContain('Reminder · context renewal ahead');
    expect(renew.textContent).not.toContain('System reminder');
    expect(renew.querySelector('[data-reminder-facts]')).toBeNull();
    await act(async () => { click(renew.querySelector<HTMLElement>('[aria-expanded]')!); });
    expect(renew.querySelector('[data-reminder-facts]')?.textContent).toBe('Triggers T2 · E1  ·  Window 2  ·  For t7  ·  Source todo_list_reminder');
    const progress = container.querySelector<HTMLElement>('[data-reminder-kind="progress"]')!;
    expect(progress.textContent).toContain('Reminder · update notes');
    await act(async () => { click(progress.querySelector<HTMLElement>('[aria-expanded]')!); });
    expect(progress.querySelector('[data-reminder-facts]')).toBeNull();
  });

  it('keeps loaded skills compact until their details are explicitly expanded', async () => {
    const container = await renderTranscript([
      {
        kind: 'skill',
        id: 'skill-1',
        source: 'skill',
        name: 'browser-audit',
        args: '--deep',
        text: 'Long implementation notes that should not occupy the transcript by default.',
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ]);
    const skill = container.querySelector('[data-skill]');
    const trigger = skill?.querySelector('button');

    expect(skill).not.toBeNull();
    expect(trigger?.getAttribute('aria-expanded')).toBe('false');
    expect(container.textContent).not.toContain('Long implementation notes');

    await act(async () => {
      flushSync(() => { click(trigger!); });
    });
    expect(trigger?.getAttribute('aria-expanded')).toBe('true');
    expect(container.textContent).toContain('Long implementation notes');
  });

  it.each([{ names: ['review'] }, { names: ['review', 'check'] }])(
    'renders delivered skills at their in-turn position, not as empty trailing dividers: $names',
    async ({ names }) => {
      const blocks = agentTranscriptToBlocks({ agent_id: 'example-agent', items: [
        {
          kind: 'turn', turnId: 't0', ordinal: 0, state: 'completed', origin: { kind: 'user' },
          steps: [{ kind: 'step', turnId: 't0', stepId: 'step', ordinal: 1, state: 'completed', frames: [
            { kind: 'text', frameId: 'before', role: 'assistant', text: 'Before activation' },
            ...names.map(name => ({
              kind: 'text' as const, frameId: `skill-${name}`, role: 'user' as const,
              text: `<skill-loaded name="${name}">Instructions for ${name}</skill-loaded>`,
              origin: { kind: 'skill_activation', activationId: `activation-${name}`, skillName: name, trigger: 'model-tool' },
            })),
            { kind: 'text', frameId: 'after', role: 'assistant', text: 'After activation' },
          ] }],
        },
        ...names.map(name => ({
          kind: 'marker' as const, markerId: `live-${name}`, marker: 'skill',
          payload: { activationId: `activation-${name}`, skillName: name, trigger: 'model-tool' },
        })),
      ] });
      const container = await renderTranscript(blocks);
      expect(container.querySelector('[data-block-id^="agent-marker-"]')).toBeNull();
      const fold = container.querySelector('[data-history-fold]');
      if (fold !== null) await act(async () => { click(fold.querySelector('button')!); });
      const skills = [...container.querySelectorAll('[data-skill]')];
      expect(skills).toHaveLength(names.length);
      const before = container.querySelector('[data-block-id="agent-frame-before"]')!;
      const after = container.querySelector('[data-block-id="agent-frame-after"]')!;
      for (const [index, skill] of skills.entries()) {
        expect(skill.textContent).toContain(names[index]);
        expect(before.compareDocumentPosition(skill) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        expect(skill.compareDocumentPosition(after) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        await act(async () => { click(skill.querySelector('button')!); });
        expect(skill.textContent).toContain(`Instructions for ${names[index]}`);
      }
    },
  );

  it('keeps completed empty terminals inside worked folds and exposes an honest empty state', async () => {
    const container = await renderTranscript([
      { kind: 'assistant', id: 'before-shell', turnId: 't0', text: 'Before.', streaming: false, createdAt: undefined },
      { kind: 'shell', id: 'empty-shell', commandId: 'bash-empty', turnId: 't0', command: 'true', output: '', done: true, isError: false },
      { kind: 'assistant', id: 'after-shell', turnId: 't0', text: 'After.', streaming: false, createdAt: undefined },
    ]);
    expect(container.querySelector('[data-shell]')).toBeNull();
    const fold = container.querySelector('[data-history-fold]')!;
    expect(fold).not.toBeNull();
    await act(async () => { click(fold.querySelector('button')!); });
    const shell = container.querySelector('[data-fold-member] [data-shell]')!;
    expect(shell.textContent).toContain('$ true');
    await act(async () => { click(shell.querySelector('button')!); });
    expect(shell.querySelector('pre')).toBeNull();
    expect(shell.querySelector('[data-shell-output-empty]')?.textContent).toBe('No output recorded.');
    expect(container.textContent).not.toContain('…');
    expect(container.querySelector('[data-block-id="before-shell"]')!.compareDocumentPosition(fold) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(fold.compareDocumentPosition(container.querySelector('[data-block-id="after-shell"]')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('shows one thinking row and thought count for one response while retaining every fragment', async () => {
    const thoughts: Block[] = ['First reasoning', 'Second reasoning', 'Response summary'].map((text, index) => ({ kind: 'thinking', id: `fragment-${index}`, frameId: `frame-${index}`, stepId: 'step-fixture', turnId: 't0', responseInstanceId: 'attempt-fixture', text, streaming: false, createdAt: undefined }));
    const container = await renderTranscript([
      ...mergeResponseThinking(thoughts),
      { kind: 'shell', id: 'shell-fixture', commandId: 'shell-fixture', turnId: 't0', command: 'true', output: '', done: true, isError: false },
      { kind: 'assistant', id: 'final-fixture', turnId: 't0', text: 'Final body', streaming: false, createdAt: undefined },
    ]);
    const fold = container.querySelector('[data-history-fold]')!;
    expect(fold.textContent).toContain('1 thought');
    await act(async () => { click(fold.querySelector('button')!); });
    expect(container.querySelectorAll('.thinking-row')).toHaveLength(1);
    const row = container.querySelector('.thinking-row')!;
    await act(async () => { click(row.querySelector('button')!); });
    expect(row.querySelector('[data-block-id="fragment-0"]')?.textContent).toBe('First reasoning');
    expect(row.querySelector('[data-block-id="fragment-1"]')?.textContent).toBe('Second reasoning');
    expect(row.querySelector('[data-block-id="fragment-2"]')?.textContent).toBe('Response summary');
    expect(row.textContent!.indexOf('Second reasoning')).toBeLessThan(row.textContent!.indexOf('Response summary'));
    expect(container.querySelector('[data-block-id="final-fixture"]')!.textContent).toContain('Final body');
  });

  it('keeps shell cards collapsed by default and expands them on click', async () => {
    const container = await renderTranscript([
      {
        kind: 'shell',
        id: 'shell-1',
        commandId: 'bash-1',
        command: 'pnpm test',
        output: 'first line\nSuite is green — 42 passed.',
        done: true,
        isError: undefined,
      },
    ]);
    const shell = container.querySelector('[data-shell]');
    const trigger = shell?.querySelector('button');

    expect(shell).not.toBeNull();
    expect(trigger?.getAttribute('aria-expanded')).toBe('false');
    // Collapsed: no log body, but the header keeps the command and output tail.
    expect(shell?.querySelector('pre')).toBeNull();
    expect(shell?.textContent).toContain('$ pnpm test');
    expect(shell?.textContent).toContain('Suite is green — 42 passed.');
    expect(shell?.textContent).not.toContain('first line');

    await act(async () => {
      flushSync(() => { click(trigger!); });
    });
    expect(trigger?.getAttribute('aria-expanded')).toBe('true');
    expect(shell?.textContent).toContain('$ pnpm test');
    expect(shell?.querySelector('pre')?.textContent).toContain('first line');
  });

  it('shows the full long command only after expanding while keeping output separate', async () => {
    const command = 'node -e ' + 'x'.repeat(180);
    const container = await renderTranscript([
      {
        kind: 'shell',
        id: 'shell-long',
        commandId: 'bash-long',
        command,
        output: 'done',
        done: true,
        isError: undefined,
      },
    ]);
    const shell = container.querySelector('[data-shell]')!;
    const trigger = shell.querySelector('button')!;
    const commandPreview = shell.querySelector('[data-shell-command-preview]');
    expect(commandPreview?.className).toContain('truncate');
    expect(commandPreview?.textContent).toContain('$ ' + command);
    await act(async () => {
      flushSync(() => { click(trigger); });
    });
    expect(shell.querySelector('[data-shell-command-full]')?.textContent).toContain(command);
    expect(shell.querySelector('pre')?.textContent).toBe('done');
  });
});

describe('explicit unknown timing', () => {
  it('leaves the duration empty instead of 0ms or a dash when a subagent start or end is unknown', async () => {
    const container = await renderTranscript([
      subagentBlock({ subagentId: 'agent-no-times' }),
      { kind: 'notice', id: 'break', text: 'boundary', tone: 'danger' },
      subagentBlock({ subagentId: 'agent-no-end', startedAt: '2026-01-01T00:00:00.000Z' }),
    ]);
    for (const id of ['agent-no-times', 'agent-no-end']) {
      const card = container.querySelector(`[data-subagent-id="${id}"]`);
      expect(card, id).not.toBeNull();
      expect(card?.textContent, id).not.toContain('—');
      expect(card?.textContent, id).not.toContain('0ms');
    }
  });

  it('shows the real duration when a subagent has both true endpoints', async () => {
    const container = await renderTranscript([
      subagentBlock({ subagentId: 'agent-timed', startedAt: '2026-01-01T00:00:00.000Z', endedAt: '2026-01-01T00:01:30.000Z' }),
    ]);
    const card = container.querySelector('[data-subagent-id="agent-timed"]');
    expect(card?.textContent).toContain('1m 30s');
    expect(card?.textContent).not.toContain('—');
  });

  it('ticks a live duration for a running subagent with a real start', async () => {
    const container = await renderTranscript([
      subagentBlock({ subagentId: 'agent-live', status: 'running', startedAt: new Date(Date.now() - 5_000).toISOString() }),
    ]);
    const card = container.querySelector('[data-subagent-id="agent-live"]');
    expect(card?.textContent).toMatch(/\d\.\ds/);
    expect(card?.textContent).not.toContain('—');
  });

  it('keeps useSyncExternalStore snapshots stable for settled and live subagents when Date.now advances across commit', async () => {
    let clockMs = 1_795_235_712_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => {
      clockMs += 1;
      return clockMs;
    });
    try {
      const container = await renderTranscript([
        subagentBlock({
          subagentId: 'agent-settled-1',
          status: 'completed',
          startedAt: '2026-11-21T04:00:00.000Z',
          endedAt: '2026-11-21T04:00:04.200Z',
        }),
        subagentBlock({
          subagentId: 'agent-settled-2',
          status: 'failed',
          startedAt: '2026-11-21T04:00:00.000Z',
          endedAt: '2026-11-21T04:00:02.500Z',
        }),
        ...Array.from({ length: 12 }, (_, idx) =>
          subagentBlock({
            subagentId: `agent-live-${idx + 1}`,
            status: 'running',
            startedAt: new Date(clockMs - 3_000).toISOString(),
          }),
        ),
      ]);
      expect(container.querySelector('[data-subagent-id="agent-settled-1"]')?.textContent).toContain('4.2s');
      expect(container.querySelector('[data-subagent-id="agent-settled-2"]')?.textContent).toContain('2.5s');
      expect(container.querySelector('[data-subagent-id="agent-live-12"]')?.textContent).toMatch(/\d\.\ds/);
    } finally {
      nowSpy.mockRestore();
    }
  });

  async function renderToolCard(block: Block): Promise<HTMLDivElement> {
    const { root, container } = makeRoot();
    await renderSettled(root, <ToolCard block={block as Extract<Block, { kind: 'tool' }>} />);
    return container;
  }

  it.each(['Bash', 'TodoList', 'WebSearch', 'FetchURL', 'MemoryWrite', 'CallTool'])('keeps external %s as a human label, not native semantics or guessed icons', async (name) => {
    const block = toolBlock({ toolCallId: `external:session:${name}`, name, args: { command: 'do not guess', name: 'Read', arguments: { path: 'a.ts' } }, display: { kind: 'generic', summary: 'External label' } });
    expect(toolIcon(block)).toBe('tool');
    expect(resolvedToolName(block)).toBe(name);
    const container = await renderToolCard(block);
    expect(container.querySelector('[data-tool-semantic]')).toBeNull();
    expect(container.textContent).toContain(name);
    expect(container.textContent).toContain('External label');
  });

  it('renders ACP text, images and every raw diff without treating the package as native output', async () => {
    const output = { kind: 'external_tool_output', protocol: 'acp-v1', text: 'partial stdout',
      rawOutput: { kind: 'command_output', stdout: 'not a native receipt', exit_code: 9 },
      content: [{ type: 'diff', path: 'first.ts', oldText: 'a', newText: 'b' }, { type: 'diff', path: 'second.ts', oldText: 'c', newText: 'd' }],
      media: [{ type: 'image', source: { kind: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } }],
      locations: [{ path: 'first.ts', line: 4 }], remoteToolCallId: 'remote-call', remoteSessionId: 'remote-session' };
    const container = await renderToolCard(toolBlock({ toolCallId: 'external:session:call', name: 'Bash', display: { kind: 'command', command: 'npm test' }, output }));
    await act(async () => { flushSync(() => { click(container.querySelector('button')!); }); });
    expect(container.textContent).toContain('partial stdout');
    expect(container.textContent).not.toContain('Load full file');
    expect(container.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,iVBORw0KGgo=');
    const preserved = container.querySelector('details');
    expect(preserved?.textContent).toContain('first.ts');
    expect(preserved?.textContent).toContain('second.ts');
    expect(preserved?.textContent).toContain('remote-call');
    expect(preserved?.textContent).toContain('not a native receipt');
    expect(container.textContent).not.toContain('Exit code: 9');
  });

  it('does not build an external edit from raw arguments when its display declined the semantics', async () => {
    const container = await renderToolCard(toolBlock({ toolCallId: 'external:session:edit', name: 'Write', display: { kind: 'generic', summary: 'Unknown edit' }, args: { path: 'a.ts', content: 'do not invent a hunk' }, output: {} }));
    await act(async () => { flushSync(() => { click(container.querySelector('button')!); }); });
    expect(container.textContent).toContain('"content"');
    expect(container.textContent).toContain('do not invent a hunk');
  });

  it('names a streaming CallTool bridge by the tool it calls, never by the bridge', async () => {
    const pending = await renderToolCard(toolBlock({ toolCallId: 't-bridge-early', name: 'CallTool', status: 'running', args: undefined, argsText: '{"na' }));
    expect(pending.textContent).not.toContain('CallTool');
    expect(pending.textContent).toContain('Calling a tool');
    const streamed = await renderToolCard(toolBlock({ toolCallId: 't-bridge', name: 'CallTool', status: 'running', args: undefined, argsText: '{"name":"plugin__kiki-office__office_view","arguments":{"file":"deck.pptx"' }));
    expect(streamed.textContent).not.toContain('CallTool');
    expect(streamed.textContent).toContain('office_view');
    expect(streamed.textContent).not.toContain('plugin__');
    expect(streamed.querySelector('[title="plugin__kiki-office__office_view"]')).not.toBeNull();
    expect(streamed.textContent).toContain('deck.pptx');
    const parsed = await renderToolCard(toolBlock({ toolCallId: 't-bridge-done', name: 'CallTool', status: 'done', args: { name: 'mcp__fs__read_file', arguments: { path: 'README.md' } }, argsText: '' }));
    expect(parsed.textContent).toContain('read_file');
    expect(parsed.textContent).not.toContain('mcp__fs__');
    expect(parsed.textContent).toContain('README.md');
    expect(parsed.textContent).not.toContain('CallTool');
  });

  it('keeps a failed Bash command summary instead of replacing it with the error', async () => {
    const container = await renderToolCard(toolBlock({
      toolCallId: 'bash-failed', id: 'tool-bash-failed', name: 'Bash', argsText: '{"command":"pnpm test"}',
      args: { command: 'pnpm test' }, status: 'error', output: 'permission denied', isError: true,
    }));
    const trigger = container.querySelector('button')!;
    expect(trigger.textContent).toContain('pnpm test');
    expect(trigger.textContent).not.toContain('permission denied');
    await act(async () => { flushSync(() => { click(trigger); }); });
    expect(container.textContent).toContain('pnpm test');
    expect(container.textContent).toContain('permission denied');
  });

  it.each<{
    label: string;
    patch: Partial<Extract<Block, { kind: 'tool' }>> & { toolCallId: string };
    contains?: string[];
    notContains?: string[];
    failedOutcome?: boolean;
    noUnknownTitle?: boolean;
  }>([
    { label: 'successful tool with unknown timing stays silent', patch: { toolCallId: 't-unknown', durationMs: 5_000 }, notContains: ['—', '5.0s'], noUnknownTitle: true },
    { label: 'failed tool with unknown timing omits duration', patch: { toolCallId: 't-unknown-fail', status: 'error', isError: true, output: 'boom', durationMs: 5_000 }, contains: ['boom'], notContains: ['—', '5.0s'], failedOutcome: true },
    { label: 'legacy 0-start sentinel never shows runtime', patch: { toolCallId: 't-zero', startedAt: 0, durationMs: 5_000 }, notContains: ['—', '5.0s'] },
    { label: 'per-tool duration shows when both frame endpoints are real', patch: { toolCallId: 't-timed', startedAt: 1_767_225_600_000, durationMs: 2_300, durationSource: 'frame' }, contains: ['2.3s'], notContains: ['—'] },
    { label: 'turn-level fallback hidden when only frame start exists', patch: { toolCallId: 't-half', startedAt: 1_767_225_600_000, durationMs: 9_000, durationSource: 'turn' }, notContains: ['9.0s', '—'] },
    { label: 'still-running tool shows no duration marker', patch: { toolCallId: 't-running', status: 'running', output: undefined }, notContains: ['—'] },
  ])('$label', async ({ patch, contains, notContains, failedOutcome, noUnknownTitle }) => {
    const container = await renderToolCard(toolBlock(patch));
    for (const s of contains ?? []) expect(container.textContent).toContain(s);
    for (const s of notContains ?? []) expect(container.textContent).not.toContain(s);
    if (failedOutcome) expect(container.querySelector('[data-outcome="failed"]')).not.toBeNull();
    if (noUnknownTitle) expect(container.querySelector('[title="duration unknown"]')).toBeNull();
  });

  it('reads a coded Codex MCP refusal in product words and keeps the engine text in the tooltip', async () => {
    const engineText = 'MCP tool call requires approval, but approval policy is never';
    const coded = await renderToolCard(toolBlock({ toolCallId: 't-coded', name: 'kiki-harness/kiki_list', status: 'error', isError: true, output: engineText, errorCode: 'codex_mcp_approval_denied' }));
    expect(coded.textContent).toContain('Codex did not run it');
    const titled = [...coded.querySelectorAll('[title]')].map((element) => element.getAttribute('title') ?? '');
    expect(titled.some((title) => title.startsWith('Codex did not run it') && title.endsWith(engineText))).toBe(true);
    const unknown = await renderToolCard(toolBlock({ toolCallId: 't-uncoded', status: 'error', isError: true, output: 'boom', errorCode: 'some_future_code' }));
    expect(unknown.textContent).toContain('boom');
  });
});

describe('message row actions', () => {
  beforeAll(editFixture.start, 30_000);
  it('shows edit/fork on settled user rows and fork/regenerate on all settled final replies', async () => {
    const container = await renderTranscript(
      [
        userBlock({ id: 'user-m1', text: 'first question', userMessageId: 'm1' }),
        assistantBlock('assistant-m2-0', 'first answer'),
        userBlock({ id: 'user-m3', text: 'second question', userMessageId: 'm3' }),
        { ...assistantBlock('assistant-live-1-final-end@9', 'second answer'), messageId: 'm4' },
      ],
      defaultRowActions(),
    );
    const rows = [...container.querySelectorAll('[data-block-id]')];
    expect(rows).toHaveLength(4);
    expect(rowActionButtons(rows[0]!)).toEqual(['copy', 'edit', 'fork', 'link']);
    expect(rowActionButtons(rows[1]!)).toEqual(['copy', 'regenerate', 'fork', 'link']);
    expect(rowActionButtons(rows[2]!)).toEqual(['copy', 'edit', 'fork', 'link']);
    expect(rowActionButtons(rows[3]!)).toEqual(['copy', 'regenerate', 'fork', 'link']);
  });

  it.each([true, false])('withholds fork and regenerate on a tool-calling preamble when busy=%s', async (busy) => {
    const preamble = { ...assistantBlock('assistant-preamble-0', 'I will inspect the file.'), turnId: 't2', stepId: 's2' };
    const blocks: Block[] = [
      userBlock({ id: 'user-opening', text: 'inspect', turnId: 't2' }),
      preamble,
      toolBlock({ id: 'tool-inspect', toolCallId: 'inspect', name: 'Read', turnId: 't2', stepId: 's2', status: 'stopped', args: {}, output: '' }),
    ];
    const container = await renderTranscript(blocks, defaultRowActions(), { busy, abortableTurnId: busy ? 2 : undefined });
    const row = container.querySelector('[data-block-id="assistant-preamble-0"]');
    expect(row).not.toBeNull();
    expect(rowActionButtons(row!)).not.toContain('fork');
    expect(rowActionButtons(row!)).not.toContain('regenerate');
  });

  it('hides edit/fork on a user row without a wire identity', async () => {
    const container = await renderTranscript([userBlock({ id: 'turn-1-prompt', text: 'placeholder without id' })], defaultRowActions());
    const rows = [...container.querySelectorAll('[data-block-id]')];
    expect(rowActionButtons(rows[0]!)).toEqual(['copy', 'link']);
  });

  it('offers only copy and link for system input and assistant text without a message ID', async () => {
    const blocks = [
      userBlock({ id: 'auto-input', text: 'Synthetic input', userMessageId: 'auto', sourceOrigin: { kind: 'system_trigger', name: 'subagent' } }),
      assistantBlock('assistant-live-synthetic', 'Synthetic reply'),
    ];
    const container = await renderTranscript(blocks, defaultRowActions());
    for (const row of container.querySelectorAll('[data-block-id]')) expect(rowActionButtons(row)).toEqual(['copy', 'link']);
  });

  it('omits queued prompts until they start while keeping blocked prompts visible', async () => {
    const anchor = assistantBlock('assistant-anchor', 'existing reply');
    const queued = userBlock({
      id: 'user-queued',
      text: 'queued duplicate',
      userMessageId: 'm-queued',
      promptId: 'p-queued',
      promptStatus: 'queued',
    });
    const queuedContainer = await renderTranscript([anchor, queued]);
    expect(queuedContainer.querySelector('[data-block-id="user-queued"]')).toBeNull();
    expect(queuedContainer.textContent).not.toContain('queued duplicate');

    const startedContainer = await renderTranscript([
      anchor,
      { ...queued, promptStatus: 'running' },
    ]);
    expect(startedContainer.querySelector('[data-block-id="user-queued"]')).not.toBeNull();
    expect(startedContainer.textContent).toContain('queued duplicate');

    const blockedContainer = await renderTranscript([
      anchor,
      { ...queued, id: 'user-blocked', text: 'blocked prompt', promptStatus: 'blocked' },
    ]);
    expect(blockedContainer.querySelector('[data-block-id="user-blocked"]')).not.toBeNull();
    expect(blockedContainer.textContent).toContain('blocked prompt');
    expect(blockedContainer.textContent).toContain('Blocked');
  });

  it('does not paint an acknowledged but undelivered steer as a bottom-of-timeline bubble', async () => {
    const opening = userTurnSnapshot({ streaming: true });
    const prompt = {
      promptId: 'queued-steer', status: 'queued' as const, userMessageId: 'queued-message',
      content: [{ type: 'text' as const, text: 'deliver me later' }],
      createdAt: '2026-01-01T00:00:03.000Z',
    };
    const pending = projectAgentTranscriptView(createViewState('session_test'), 'main', {
      ...opening, prompts: [...opening.prompts, prompt],
    });
    const acknowledged = projectAgentTranscriptView(pending, 'main', {
      ...opening, prompts: [...opening.prompts, {
        ...prompt, status: 'completed', steeredAt: '2026-01-01T00:00:04.000Z',
      }],
    });
    expect(acknowledged.queuedPromptIds).toEqual([]);
    const container = await renderTranscript([...acknowledged.blocks]);
    expect(container.textContent).not.toContain('deliver me later');
    expect(container.querySelector('[data-block-id="user-queued-message"]')).toBeNull();
  });

  it.each(['sending', 'waiting'] as const)('paints a %s send-now as an awaiting-insertion bubble without row mutations', async (phase) => {
    const rowActions = defaultRowActions();
    const container = await renderTranscript([
      assistantBlock('assistant-anchor', 'working on it'),
      userBlock({ id: 'user-p-now', text: 'also check the docs', userMessageId: 'p-now', promptId: 'p-now', steerStatus: phase }),
    ], rowActions);
    const row = container.querySelector('[data-block-id="user-p-now"]')!;
    expect(row).not.toBeNull();
    const pendingBubble = row.querySelector(`[data-steer-status="${phase}"]`);
    expect(pendingBubble?.className).toContain('steer-bubble-pending');
    expect(pendingBubble?.className).toContain('border-dashed');
    expect(pendingBubble?.className).not.toContain('!border-transparent');
    expect(pendingBubble?.className).not.toContain('bg-bubble-user');
    expect(row.querySelector('[data-steer-line]')?.getAttribute('data-steer-line')).toBe(phase);
    const statusLine = row.querySelector('[data-steer-line]')?.textContent;
    expect(statusLine).toContain(phase === 'waiting' ? 'Accepted' : 'Accepting');
    if (phase === 'waiting') expect(statusLine).toContain('Waiting for the next step');
    // It is not in the conversation yet: nothing to edit or fork.
    expect(rowActionButtons(row)).toEqual(['copy', 'link']);

    const delivered = await renderTranscript([
      assistantBlock('assistant-anchor', 'working on it'),
      userBlock({ id: 'user-p-now', text: 'also check the docs', userMessageId: 'p-now', promptId: 'p-now', turnId: 't1' }),
    ], rowActions);
    const settledRow = delivered.querySelector('[data-block-id="user-p-now"]')!;
    expect(settledRow.querySelector('[data-steer-line]')).toBeNull();
    expect(settledRow.querySelector('.steer-bubble')?.className).toContain('bg-bubble-user');
    expect(rowActionButtons(settledRow)).toEqual(['copy', 'edit', 'fork', 'link']);
  });

  it('keeps fork on a settled journal user even if a later regenerate prompt is still running', async () => {
    const container = await renderTranscript(
      [
        userBlock({
          id: 'user-um-anchor',
          text: 'First fixture question — edited resend.',
          userMessageId: 'um-anchor',
          promptId: 'p-regen',
        }),
        assistantBlock('agent-frame-asst-t1', 'REGENERATED-REPLY replaced the old tail.'),
      ],
      defaultRowActions(),
    );
    const rows = [...container.querySelectorAll('[data-block-id]')];
    expect(rowActionButtons(rows[0]!)).toEqual(['copy', 'edit', 'fork', 'link']);
  });

  it('guards message fork against duplicate concurrent clicks while keeping fork enabled when busy', async () => {
    let resolveFork!: () => void;
    const onFork = vi.fn<NonNullable<TranscriptRowActions['onFork']>>(
      () =>
        new Promise<void>((resolve) => {
          resolveFork = resolve;
        }),
    );
    const rowActions = defaultRowActions({ disabled: true, onFork });
    const container = await renderTranscript(
      [userBlock({ id: 'user-m1', text: 'question', userMessageId: 'm1' })],
      rowActions,
    );
    const row = container.querySelector('[data-block-id="user-m1"]')!;
    const forkTile = row.querySelector<HTMLButtonElement>('[data-row-action="fork"]')!;
    const editTile = row.querySelector<HTMLButtonElement>('[data-row-action="edit"]')!;
    expect(editTile.disabled).toBe(true);
    expect(forkTile.disabled).toBe(false);

    await drainDeferredFrames();
    await act(async () => {
      forkTile.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    });
    const freshSeedBtn = row.querySelector<HTMLButtonElement>('[data-row-fork-seed="fresh"]')!;
    expect(freshSeedBtn).not.toBeNull();

    await act(async () => {
      click(freshSeedBtn);
      click(forkTile);
    });
    expect(onFork).toHaveBeenCalledTimes(1);
    expect(onFork).toHaveBeenCalledWith(expect.objectContaining({ id: 'user-m1' }), 'fresh');
    expect(forkTile.disabled).toBe(true);

    await act(async () => {
      click(forkTile);
    });
    expect(onFork).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveFork();
    });
    expect(forkTile.disabled).toBe(false);
  });

  it('hides all mutating actions when rowActions is absent (read-only surface)', async () => {
    const container = await renderTranscript([
      userBlock({ id: 'user-m1', text: 'question', userMessageId: 'm1' }),
      assistantBlock('assistant-m2-0', 'answer'),
    ]);
    const rows = [...container.querySelectorAll('[data-block-id]')];
    expect(rowActionButtons(rows[0]!)).toEqual(['copy', 'link']);
    // Copy and link are not mutations: they survive without row actions.
    expect(rowActionButtons(rows[1]!)).toEqual(['copy', 'link']);
  });

  it('copies a ?block= deep link to the message, in the shape the session route reads', async () => {
    const writeText = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    const container = await renderTranscript([
      userBlock({ id: 'user-m1', text: 'question', userMessageId: 'm1' }),
      assistantBlock('assistant-m2-0', 'answer'),
    ]);
    const link = container.querySelector<HTMLButtonElement>('[data-block-id="assistant-m2-0"] [data-row-action="link"]')!;
    await act(async () => { click(link); });
    expect(writeText).toHaveBeenCalledWith('/s/session_test?block=assistant-m2-0');
    expect(messageLinkHref('session_x', 'agent/1', 'user-m1', 'remote:lab')).toBe('/p/lab/s/session_x/agent/agent%2F1?block=user-m1');
  });

  it('renders TimelineOffshootRail inline under diverged blocks and exposes onBranchHead on the latest reply only', async () => {
    const onBranchHead = vi.fn();
    const onOpenForkSession = vi.fn();
    const onOpenBranchAgent = vi.fn();
    const rowActions = defaultRowActions({ onBranchHead });
    const offshootsByBlockId = new Map([
      [
        'assistant-m2-0',
        [
          { key: 'fork:sess-child-1', kind: 'fork' as const, id: 'sess-child-1', title: 'Paper-ink timeline', createdAtMs: 10 },
          { key: 'branch:agent-b1', kind: 'branch' as const, id: 'agent-b1', title: 'Compare Redis lock', branchState: 'running' as const, createdAtMs: 20 },
        ],
      ],
    ]);
    const container = await renderTranscript(
      [
        userBlock({ id: 'user-m1', text: 'first turn', userMessageId: 'm1' }),
        assistantBlock('assistant-m2-0', 'first reply'),
      ],
      rowActions,
      undefined,
      { offshootsByBlockId, onOpenForkSession, onOpenBranchAgent },
    );

    const rail = container.querySelector('[data-timeline-offshoot-rail]');
    expect(rail).not.toBeNull();
    await act(async () => {
      click(container.querySelector<HTMLButtonElement>('[data-offshoot-id="sess-child-1"]')!);
      click(container.querySelector<HTMLButtonElement>('[data-offshoot-id="agent-b1"]')!);
    });
    expect(onOpenForkSession).toHaveBeenCalledWith('sess-child-1');
    expect(onOpenBranchAgent).toHaveBeenCalledWith('agent-b1');

    const userRow = container.querySelector('[data-block-id="user-m1"]')!;
    const assistantRow = container.querySelector('[data-block-id="assistant-m2-0"]')!;
    await act(async () => {
      click(userRow.querySelector<HTMLButtonElement>('[data-row-fork-options]')!);
    });
    expect(userRow.querySelector('[data-row-branch-here]')).toBeNull();

    await act(async () => {
      click(assistantRow.querySelector<HTMLButtonElement>('[data-row-fork-options]')!);
    });
    const branchBtn = assistantRow.querySelector<HTMLButtonElement>('[data-row-branch-here]');
    expect(branchBtn).not.toBeNull();
    await act(async () => {
      click(branchBtn!);
    });
    expect(onBranchHead).toHaveBeenCalledTimes(1);
  });

  it('offers faithful failed-turn retry for a branch with a rewrite target but not a worker with the same media', async () => {
    const original = userBlock({ id: 'user-photo', text: 'Check this', userMessageId: 'photo', turnId: 'turn-photo',
      media: [{ kind: 'image', url: 'data:image/png;base64,iVBORw0KGgo=' }] });
    const onRetryFailedTurn = vi.fn();
    const turnTail = {
      state: 'failed' as const, turnId: 'turn-photo', error: 'Upstream timeout', endedAt: '2026-01-01T00:00:03.000Z',
      durationMs: undefined, ttftMs: undefined, usage: undefined, tokensPerSecond: undefined,
    };
    const props = { agentId: 'child', onRetryFailedTurn };
    const worker = await renderTranscript([original], undefined, { turnTail }, props);
    expect(worker.querySelector('[data-turn-tail-retry-now]')).toBeNull();
    const branch = await renderTranscript([original], {
      disabled: false, canRewrite: block => block.id === original.id, onEditMessage: vi.fn(), onRegenerate: vi.fn(),
    }, { turnTail }, props);
    expect(branch.querySelector('[data-row-action="fork"]')).toBeNull();
    expect(branch.querySelector('[data-row-action="edit"]')).not.toBeNull();
    await act(async () => { click(branch.querySelector('[data-turn-tail-retry-now]')!); });
    expect(onRetryFailedTurn).toHaveBeenCalledExactlyOnceWith(original);
  });

  it('edits inline: prefilled editor submits through onEditMessage', async () => {
    const onEditMessage = vi.fn();
    const container = await renderTranscript(
      [userBlock({ id: 'user-m1', text: 'original text', userMessageId: 'm1' })],
      defaultRowActions({ onEditMessage }),
      undefined,
      undefined,
      true,
    );
    const row = container.querySelector('[data-block-id="user-m1"]')!;
    await act(async () => {
      flushSync(() => {
        click(row.querySelector('[data-row-action="edit"]')!);
      });
    });
    const input = composerInput(container.querySelector('[data-edit-editor]')!);
    expect(input.value).toBe('original text');
    // This message has no attachments. The composer is the attachment surface,
    // so the editor does not add a second sentence under the prefilled text.
    expect(container.querySelector('[data-edit-editor]')?.textContent).not.toContain('Keep or change attachments');
    expect(container.querySelector('[data-edit-editor] [data-composer-card]')).not.toBeNull();
    await act(async () => {
      flushSync(() => {
        setComposerInputValue(input, 'edited text');
      });
    });
    await act(async () => {
      flushSync(() => {
        click(container.querySelector('[data-edit-submit]')!);
      });
    });
    expect(onEditMessage).toHaveBeenCalledOnce();
    const [block, text] = onEditMessage.mock.calls[0] as [{ text: string }, string];
    expect(block.text).toBe('original text');
    expect(text).toBe('edited text');
    // The editor closed on submit.
    expect(container.querySelector('[data-edit-editor]')).toBeNull();
  });

  it('opens the editor with no second card and its cancel beside send, not below', async () => {
    const container = await renderTranscript(
      [userBlock({ id: 'user-m1', text: 'original text', userMessageId: 'm1' })],
      defaultRowActions(),
    );
    const row = container.querySelector('[data-block-id="user-m1"]')!;
    await act(async () => {
      flushSync(() => { click(row.querySelector('[data-row-action="edit"]')!); });
    });
    const shell = container.querySelector<HTMLElement>('[data-edit-editor]')!;
    expect(shell.querySelectorAll('[data-composer-card]')).toHaveLength(1);
    expect(shell.children).toHaveLength(1);
    expect(shell.textContent).not.toContain('Cancel');
    const cancel = shell.querySelector<HTMLButtonElement>('[data-edit-cancel]')!;
    const send = shell.querySelector<HTMLButtonElement>('[data-edit-submit]')!;
    expect(cancel.textContent).toBe('');
    expect(cancel.getAttribute('aria-label')).toBe('Cancel');
    expect(cancel.getAttribute('title')).toBe('Cancel');
    expect(cancel.parentElement).toBe(send.parentElement?.parentElement);
    expect(cancel.compareDocumentPosition(send) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('does not block typing or cancel while edit attachments are pending, and gates send until settled', async () => {
    let resolveAttachments!: (attachments: readonly ComposerAttachment[]) => void;
    const pendingLoad = new Promise<readonly ComposerAttachment[]>((resolve) => {
      resolveAttachments = resolve;
    });
    const onEditMessage = vi.fn();
    const rowActions = defaultRowActions({
      onEditMessage,
      loadEditAttachments: vi.fn(() => pendingLoad),
    });
    const container = await renderTranscript(
      [userBlock({ id: 'user-m1', text: 'original text', userMessageId: 'm1', media: [{ kind: 'image', fileId: 'img-1', name: 'photo.png' }] })],
      rowActions,
      undefined,
      undefined,
      true,
    );
    const row = container.querySelector('[data-block-id="user-m1"]')!;
    await act(async () => {
      flushSync(() => { click(row.querySelector('[data-row-action="edit"]')!); });
    });
    const input = composerInput(container.querySelector('[data-edit-editor]')!);
    expect(input).not.toBeNull();
    expect(input.disabled).toBe(false);

    // Typing is immediately available while attachments load
    await act(async () => {
      flushSync(() => { setComposerInputValue(input, 'typed while loading'); });
    });
    expect(input.value).toBe('typed while loading');

    // Cancel is immediately clickable
    const cancel = container.querySelector<HTMLButtonElement>('[data-edit-cancel]')!;
    expect(cancel).not.toBeNull();
    expect(cancel.disabled).toBe(false);

    // Send is gated while attachments are still pending
    const send = container.querySelector<HTMLButtonElement>('[data-edit-submit]')!;
    expect(send.disabled).toBe(true);

    // Initial retained attachment chip is already visible with original name
    expect(container.querySelector('[data-attachment-chips]')?.textContent).toContain('photo.png');

    // Attachments resolve with thumbnail preview
    await act(async () => {
      resolveAttachments([
        {
          kind: 'retained',
          name: 'photo.png',
          content: { type: 'image', source: { kind: 'session_media', file_id: 'img-1' } },
          previewUrl: 'data:image/png;base64,thumb',
        },
      ]);
    });

    // Send button is now enabled
    expect(send.disabled).toBe(false);

    // Submit carries original identity and new text
    await act(async () => {
      flushSync(() => { click(send); });
    });
    expect(onEditMessage).toHaveBeenCalledOnce();
    const [_block, text, attachments] = onEditMessage.mock.calls[0] as [{ text: string }, string, readonly ComposerAttachment[]];
    expect(text).toBe('typed while loading');
    expect(attachments).toHaveLength(1);
    expect(attachments[0]).toMatchObject({
      kind: 'retained',
      content: { type: 'image', source: { kind: 'session_media', file_id: 'img-1' } },
    });
    expect(container.querySelector('[data-edit-editor]')).toBeNull();
  });

  it('preserves initial attachments on load error and allows retry without wiping items', async () => {
    let rejectAttachments!: (err: Error) => void;
    let resolveAttachments!: (attachments: readonly ComposerAttachment[]) => void;
    const signals: AbortSignal[] = [];
    const rowActions = defaultRowActions({
      onEditMessage: vi.fn(),
      loadEditAttachments: vi.fn()
        .mockImplementationOnce((_block, signal: AbortSignal) => { signals.push(signal); return new Promise((_, reject) => { rejectAttachments = reject; }); })
        .mockImplementationOnce((_block, signal: AbortSignal) => { signals.push(signal); return new Promise((resolve) => { resolveAttachments = resolve; }); }),
    });
    const container = await renderTranscript(
      [userBlock({ id: 'user-m2', text: 'error case text', userMessageId: 'm2', media: [{ kind: 'image', fileId: 'img-fail', name: 'failed.png' }] })],
      rowActions,
      undefined,
      undefined,
      true,
    );
    const row = container.querySelector('[data-block-id="user-m2"]')!;
    await act(async () => {
      flushSync(() => { click(row.querySelector('[data-row-action="edit"]')!); });
    });
    expect(container.querySelector('[data-edit-retry]')).toBeNull();

    // Reject the load
    await act(async () => {
      rejectAttachments(new Error('Network error'));
    });

    // Original attachment chip is still preserved, send is disabled, retry button appears
    expect(container.querySelector('[data-attachment-chips]')?.textContent).toContain('failed.png');
    const send = container.querySelector<HTMLButtonElement>('[data-edit-submit]')!;
    expect(send.disabled).toBe(true);
    const retry = container.querySelector<HTMLButtonElement>('[data-edit-retry]');
    expect(retry).not.toBeNull();

    // Click retry
    await act(async () => {
      flushSync(() => { click(retry!); });
    });
    expect(rowActions.loadEditAttachments).toHaveBeenCalledTimes(2);
    expect(signals[0]!.aborted).toBe(true);
    expect(signals[1]!.aborted).toBe(false);

    // Resolve second attempt
    await act(async () => {
      resolveAttachments([
        {
          kind: 'retained',
          name: 'failed.png',
          content: { type: 'image', source: { kind: 'session_media', file_id: 'img-fail' } },
          previewUrl: 'data:image/png;base64,recovered',
        },
      ]);
    });
    expect(container.querySelector('[data-edit-retry]')).toBeNull();
    expect(send.disabled).toBe(false);
  });

  it('enforces a single active editor, preserves uncommitted draft on switch, and shows inline submit error without a second X (E12, E18, E19)', async () => {
    const { clearAllMessageEditDraftsForTests } = await import('./message/editDraftStore');
    clearAllMessageEditDraftsForTests();
    const onEditMessage = vi.fn().mockRejectedValueOnce(new Error('session cursor mismatch'));
    const container = await renderTranscript(
      [
        userBlock({ id: 'user-a', text: 'first prompt', userMessageId: 'm-a' }),
        userBlock({ id: 'user-b', text: 'second prompt', userMessageId: 'm-b' }),
      ],
      defaultRowActions({ onEditMessage }),
    );
    try {
      // Open editor on row A and type uncommitted changes.
      await act(async () => {
        flushSync(() => { click(container.querySelector('[data-block-id="user-a"] [data-row-action="edit"]')!); });
      });
      expect(container.querySelectorAll('[data-edit-editor]')).toHaveLength(1);
      await act(async () => {
        flushSync(() => { setComposerInputValue(composerInput(container.querySelector('[data-edit-editor]')!), 'draft for A'); });
      });

      // Clicking Edit on row B closes row A so only one editor & one cancel X exist.
      await act(async () => {
        flushSync(() => { click(container.querySelector('[data-block-id="user-b"] [data-row-action="edit"]')!); });
      });
      expect(container.querySelectorAll('[data-edit-editor]')).toHaveLength(1);
      expect(container.querySelectorAll('[data-edit-cancel]')).toHaveLength(1);
      expect(composerInput(container.querySelector('[data-edit-editor]')!).value).toBe('second prompt');

      // Switching back to row A restores its uncommitted draft from memory.
      await act(async () => {
        flushSync(() => { click(container.querySelector('[data-block-id="user-a"] [data-row-action="edit"]')!); });
      });
      expect(composerInput(container.querySelector('[data-edit-editor]')!).value).toBe('draft for A');

      // Submit fails: renders inline [data-edit-error] with text Dismiss, NO [data-attachment-error] duplicate X.
      await act(async () => {
        flushSync(() => { click(container.querySelector('[data-edit-submit]')!); });
      });
      expect(container.querySelector('[data-edit-editor]')).not.toBeNull();
      expect(container.querySelector('[data-edit-error]')?.textContent).toContain('session cursor mismatch');
      expect(container.querySelector('[data-attachment-error]')).toBeNull();
      expect(container.querySelectorAll('[data-edit-cancel]')).toHaveLength(1);
      const dismissBtn = container.querySelector<HTMLButtonElement>('[data-edit-error-dismiss]')!;
      expect(dismissBtn.querySelector('svg')).toBeNull();
      await act(async () => {
        flushSync(() => { click(dismissBtn); });
      });
      expect(container.querySelector('[data-edit-error]')).toBeNull();

      // Explicit cancel discards the draft so reopening starts clean.
      await act(async () => {
        flushSync(() => { click(container.querySelector('[data-edit-cancel]')!); });
      });
      await act(async () => {
        flushSync(() => { click(container.querySelector('[data-block-id="user-a"] [data-row-action="edit"]')!); });
      });
      expect(composerInput(container.querySelector('[data-edit-editor]')!).value).toBe('first prompt');
    } finally {
      clearAllMessageEditDraftsForTests();
    }
  });

  it('preserves original_file_id, renders detail-only pending chips, unlocks on failed attachment removal, and gates open editor on live busy/resync (E04, E08, E09, E16)', async () => {
    const { clearAllMessageEditDraftsForTests } = await import('./message/editDraftStore');
    clearAllMessageEditDraftsForTests();
    const onEditMessage = vi.fn();
    let rejectLoad!: (error: Error) => void;
    const rowActions = defaultRowActions({
      onEditMessage,
      loadEditAttachments: vi.fn(() => new Promise<readonly ComposerAttachment[]>((_, reject) => { rejectLoad = reject; })),
    });
    const container = await renderTranscript(
      [
        userBlock({
          id: 'user-media',
          text: 'check attachments',
          userMessageId: 'm-media',
          media: [
            { kind: 'image', fileId: 'img-comp', originalFileId: 'img-orig', name: 'compressed.png', mime: 'image/png' },
            { kind: 'file', name: 'spec.pdf', detail: { agentId: 'main', attachmentId: 'att-spec' } },
          ],
        }),
      ],
      rowActions,
    );
    try {
      await act(async () => {
        flushSync(() => { click(container.querySelector('[data-row-action="edit"]')!); });
      });
      // Unresolved detail-only attachment renders as visible pending chip and blocks submit.
      expect(container.querySelector('[data-edit-pending-attachment="main:att-spec"]')).not.toBeNull();
      const send = container.querySelector<HTMLButtonElement>('[data-edit-submit]')!;
      expect(send.disabled).toBe(true);

      // Detail load rejects -> removing the unresolved detail chip clears loadError and unlocks submit!
      await act(async () => { rejectLoad(new Error('detail unavailable')); });
      expect(container.querySelector('[data-edit-retry]')).not.toBeNull();
      await act(async () => {
        flushSync(() => { click(container.querySelector('[data-edit-pending-remove="main:att-spec"]')!); });
      });
      expect(container.querySelector('[data-edit-pending-attachment]')).toBeNull();
      expect(container.querySelector('[data-edit-retry]')).toBeNull();
      expect(send.disabled).toBe(false);

      // Submitting preserves original_file_id on the retained image.
      await act(async () => {
        flushSync(() => { click(send); });
      });
      expect(onEditMessage).toHaveBeenCalledOnce();
      const submittedAttachments = onEditMessage.mock.calls[0]?.[2] as readonly ComposerAttachment[];
      expect(submittedAttachments).toEqual([
        expect.objectContaining({
          kind: 'retained',
          name: 'compressed.png',
          content: expect.objectContaining({
            type: 'image',
            original_file_id: 'img-orig',
            source: { kind: 'session_media', file_id: 'img-comp' },
          }),
        }),
      ]);
    } finally {
      clearAllMessageEditDraftsForTests();
    }
  });

  it('allows direct submit even when tail messages arrive while editing, and preserves draft on server cursor mismatch', async () => {
    const { clearAllMessageEditDraftsForTests } = await import('./message/editDraftStore');
    const { API_CODES } = await import('@kiki/session-core/transport');
    clearAllMessageEditDraftsForTests();
    const onEditMessage = vi.fn<TranscriptRowActions['onEditMessage']>().mockResolvedValue(undefined);
    const rowActions = defaultRowActions({ onEditMessage });
    const blockA = userBlock({ id: 'user-a', text: 'turn A', userMessageId: 'm-a' });
    const blockB = userBlock({ id: 'user-b', text: 'turn B', userMessageId: 'm-b' });
    const blockC = userBlock({ id: 'user-c', text: 'turn C', userMessageId: 'm-c' });
    const { root, container } = makeRoot();
    const show = async (blocks: Block[], seq: number) =>
      renderSettled(
        root,
        transcriptEl(transcriptState(blocks, { cursor: { seq, epoch: 'epoch-1' } }), { rowActions }),
        true,
      );
    try {
      await show([blockA], 5);
      await act(async () => {
        flushSync(() => { click(container.querySelector('[data-block-id="user-a"] [data-row-action="edit"]')!); });
      });
      const input = () => composerInput(container.querySelector('[data-edit-editor]')!);
      const submit = () => container.querySelector<HTMLButtonElement>('[data-edit-submit]')!;
      await act(async () => {
        setComposerInputValue(input(), 'edited A');
        input().dispatchEvent(new Event('input', { bubbles: true }));
      });
      expect(container.querySelector('[data-edit-conflict]')).toBeNull();
      expect(submit().disabled).toBe(false);

      // Tail messages B and C arrive while editing -> client does NOT lock submit.
      await show([blockA, blockB], 8);
      expect(container.querySelector('[data-edit-conflict]')).toBeNull();
      expect(submit().disabled).toBe(false);

      await show([blockA, blockB, blockC], 11);
      expect(container.querySelector('[data-edit-conflict]')).toBeNull();
      expect(submit().disabled).toBe(false);

      // Simulate a server-side cursor mismatch race on first submit -> draft stays open & conflict recovery appears.
      onEditMessage.mockRejectedValueOnce(Object.assign(new Error('cursor mismatch'), { code: API_CODES.SESSION_CURSOR_MISMATCH }));
      await act(async () => {
        flushSync(() => { click(submit()); });
      });
      expect(onEditMessage).toHaveBeenCalledTimes(1);
      expect(container.querySelector('[data-edit-editor]')).not.toBeNull();
      expect(container.querySelector('[data-edit-conflict]')).not.toBeNull();
      expect(submit().disabled).toBe(true);
      expect(input().value).toBe('edited A');

      // Server state catches up to seq 12, user confirms recovery and submits with seq 12.
      await show([blockA, blockB, blockC], 12);
      await act(async () => {
        flushSync(() => { click(container.querySelector('[data-edit-conflict-confirm]')!); });
      });
      expect(submit().disabled).toBe(false);
      await act(async () => {
        flushSync(() => { click(submit()); });
      });
      expect(onEditMessage).toHaveBeenCalledTimes(2);
      expect(onEditMessage.mock.calls[1]?.[4]).toEqual({ seq: 12, epoch: 'epoch-1' });
      expect(container.querySelector('[data-edit-editor]')).toBeNull();
    } finally {
      clearAllMessageEditDraftsForTests();
    }
  });

  it('persists deletion of resolved detail-only attachments across row switches while preserving sibling original_file_id (M1)', async () => {
    const { clearAllMessageEditDraftsForTests } = await import('./message/editDraftStore');
    clearAllMessageEditDraftsForTests();
    const onEditMessage = vi.fn<TranscriptRowActions['onEditMessage']>().mockResolvedValue(undefined);
    const resolvedPdf: ComposerAttachment = {
      kind: 'retained',
      name: 'example.pdf',
      detailId: 'main:att-example',
      content: {
        type: 'file',
        file_id: 'file-example-pdf',
        name: 'example.pdf',
        media_type: 'application/pdf',
        size: 1024,
      },
    };
    const resolvedSiblingImg: ComposerAttachment = {
      kind: 'retained',
      name: 'keep.png',
      previewUrl: 'data:image/png;base64,thumb',
      content: {
        type: 'image',
        name: 'keep.png',
        original_file_id: 'img-orig',
        source: { kind: 'session_media', file_id: 'img-comp' },
      },
    };
    const loadEditAttachments = vi.fn(async (block: Extract<Block, { kind: 'user' }>): Promise<readonly ComposerAttachment[]> => {
      if (block.id === 'user-a') return [resolvedSiblingImg, resolvedPdf];
      return [];
    });
    const rowActions = defaultRowActions({ onEditMessage, loadEditAttachments });
    const container = await renderTranscript(
      [
        userBlock({
          id: 'user-a',
          text: 'message A',
          userMessageId: 'm-a',
          media: [
            { kind: 'image', fileId: 'img-comp', originalFileId: 'img-orig', name: 'keep.png', mime: 'image/png' },
            { kind: 'file', name: 'example.pdf', detail: { agentId: 'main', attachmentId: 'att-example' } },
          ],
        }),
        userBlock({ id: 'user-b', text: 'message B', userMessageId: 'm-b' }),
      ],
      rowActions,
    );
    try {
      // Open A and wait for detail-only example.pdf to resolve into a normal composer chip.
      await act(async () => {
        flushSync(() => { click(container.querySelector('[data-block-id="user-a"] [data-row-action="edit"]')!); });
      });
      await vi.waitFor(() => {
        expect(container.querySelector('[data-edit-pending-attachment]')).toBeNull();
        expect(container.querySelector('[aria-label="Remove example.pdf"]')).not.toBeNull();
      });

      // Edit text and remove resolved example.pdf chip.
      const inputA = composerInput(container.querySelector('[data-edit-editor]')!);
      await act(async () => {
        setComposerInputValue(inputA, 'changed');
        inputA.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => {
        flushSync(() => { click(container.querySelector('[aria-label="Remove example.pdf"]')!); });
      });
      expect(container.querySelector('[aria-label="Remove example.pdf"]')).toBeNull();
      expect(container.querySelector('[aria-label="Remove keep.png"]')).not.toBeNull();

      // Switch to B, then switch back to A -> loadEditAttachments runs again, but example.pdf must NOT resurrect.
      await act(async () => {
        flushSync(() => { click(container.querySelector('[data-block-id="user-b"] [data-row-action="edit"]')!); });
      });
      await act(async () => {
        flushSync(() => { click(container.querySelector('[data-block-id="user-a"] [data-row-action="edit"]')!); });
      });
      await vi.waitFor(() => {
        expect(loadEditAttachments).toHaveBeenCalledTimes(3);
      });
      expect(container.querySelector('[data-edit-pending-attachment]')).toBeNull();
      expect(container.querySelector('[aria-label="Remove example.pdf"]')).toBeNull();
      expect(container.querySelector('[aria-label="Remove keep.png"]')).not.toBeNull();
      expect(composerInput(container.querySelector('[data-edit-editor]')!).value).toBe('changed');

      // Submit A -> body has no example.pdf and preserves untouched sibling image + original_file_id.
      await act(async () => {
        flushSync(() => { click(container.querySelector<HTMLButtonElement>('[data-edit-submit]')!); });
      });
      expect(onEditMessage).toHaveBeenCalledOnce();
      expect(onEditMessage.mock.calls[0]?.[1]).toBe('changed');
      const submittedAttachments = onEditMessage.mock.calls[0]?.[2] as readonly ComposerAttachment[];
      expect(submittedAttachments.map((item) => item.name)).toEqual(['keep.png']);
      expect(submittedAttachments).toEqual([
        expect.objectContaining({
          kind: 'retained',
          name: 'keep.png',
          content: expect.objectContaining({
            type: 'image',
            original_file_id: 'img-orig',
            source: { kind: 'session_media', file_id: 'img-comp' },
          }),
        }),
      ]);
    } finally {
      clearAllMessageEditDraftsForTests();
    }
  });

  it('cancels immediately during load and prevents late arrivals from resurrecting or overwriting edits', async () => {
    let resolveAttachments!: (attachments: readonly ComposerAttachment[]) => void;
    const pendingLoad = new Promise<readonly ComposerAttachment[]>((resolve) => {
      resolveAttachments = resolve;
    });
    let loadSignal!: AbortSignal;
    const rowActions: TranscriptRowActions = {
      disabled: false,
      onEditMessage: vi.fn(),
      loadEditAttachments: vi.fn((_block, signal: AbortSignal) => { loadSignal = signal; return pendingLoad; }),
      onRegenerate: () => undefined,
      onFork: () => undefined,
    };
    const container = await renderTranscript(
      [userBlock({ id: 'user-m3', text: 'cancel test', userMessageId: 'm3', media: [{ kind: 'image', fileId: 'img-cancel', name: 'cancel.png' }] })],
      rowActions,
      undefined,
      undefined,
      true,
    );
    const row = container.querySelector('[data-block-id="user-m3"]')!;
    await act(async () => {
      flushSync(() => { click(row.querySelector('[data-row-action="edit"]')!); });
    });
    expect(container.querySelector('[data-edit-editor]')).not.toBeNull();

    // Click cancel while load is still pending
    const cancel = container.querySelector<HTMLButtonElement>('[data-edit-cancel]')!;
    await act(async () => {
      flushSync(() => { click(cancel); });
    });
    expect(container.querySelector('[data-edit-editor]')).toBeNull();
    expect(loadSignal.aborted).toBe(true);

    // Late arrival after unmount does not throw or remount editor
    await act(async () => {
      resolveAttachments([
        {
          kind: 'retained',
          name: 'cancel.png',
          content: { type: 'image', source: { kind: 'session_media', file_id: 'img-cancel' } },
        },
      ]);
    });
    expect(container.querySelector('[data-edit-editor]')).toBeNull();
  });

  it('merges late-loaded attachments without overwriting new attachments or restoring deleted attachments', () => {
    const initialImg: ComposerAttachment = {
      kind: 'retained',
      name: 'initial.png',
      content: { type: 'image', name: 'original-name.png', source: { kind: 'session_media', file_id: 'img-1' } },
    };
    const loadedImgWithPreview: ComposerAttachment = {
      ...initialImg,
      content: { ...initialImg.content, name: 'different-detail-name.png' },
      previewUrl: 'data:image/png;base64,loadedThumb',
    };
    const userAddedFile: ComposerAttachment = {
      kind: 'file',
      name: 'notes.txt',
      path: '/path/to/notes.txt',
      isDir: false,
    };
    const initial = [initialImg];

    // Case 1: User added a new attachment while loading -> both preserved, loaded gets preview
    const mergedWithNew = mergeLoadedAttachments([initialImg, userAddedFile], [loadedImgWithPreview], initial);
    expect(mergedWithNew).toEqual([{ ...initialImg, previewUrl: loadedImgWithPreview.previewUrl }, userAddedFile]);
    expect(mergedWithNew[0]!.kind === 'retained' && mergedWithNew[0]!.content).toBe(initialImg.content);

    // Case 2: User explicitly removed the initial attachment -> not resurrected by late load
    const mergedAfterRemoval = mergeLoadedAttachments([userAddedFile], [loadedImgWithPreview], initial);
    expect(mergedAfterRemoval).toEqual([userAddedFile]);

    // Case 3: Initial was empty, user added a file, then loaded arrives -> neither is lost
    const mergedEmptyInitial = mergeLoadedAttachments([userAddedFile], [loadedImgWithPreview], []);
    expect(mergedEmptyInitial).toEqual([loadedImgWithPreview, userAddedFile]);
  });

  it.each(['image', 'retained'] as const)('keeps same-name %s images with identical base64 prefixes distinct during late loading', (kind) => {
    const prefix = 'A'.repeat(32);
    const image = (tail: string): ComposerAttachment => kind === 'image'
      ? { kind: 'image', name: 'same.png', mediaType: 'image/png', data: prefix + tail, size: 30, previewUrl: '' }
      : { kind: 'retained', name: 'same.png', content: { type: 'image', source: { kind: 'base64', media_type: 'image/png', data: prefix + tail } } };
    const first = image('AAAA');
    const second = image('BBBB');
    const loadedFirst = { ...first, previewUrl: 'first-preview' };
    const loadedSecond = { ...second, previewUrl: 'second-preview' };
    const initial = [first, second];
    expect(mergeLoadedAttachments([first, second], [loadedFirst, loadedSecond], initial)).toEqual([loadedFirst, loadedSecond]);
    expect(mergeLoadedAttachments([second], [loadedFirst, loadedSecond], initial)).toEqual([loadedSecond]);
  });

  it.each(['unchanged', 'prose', 'delete', 'retarget'] as const)('round-trips serialized selections and original thread payload through historical editing: %s', async (change) => {
    const fixture = serializedEditFixture();
    const sent = fixture.content.find((part) => part.type === 'text')!;
    if (sent.type !== 'text') throw new Error('missing sent text');
    const onEditMessage = vi.fn();
    const container = await renderTranscript(
      [userBlock({ id: 'user-round-trip', text: sent.text, presentation: sent.presentation, userMessageId: 'round-trip-message' })],
      { disabled: false, onEditMessage, onRegenerate: () => undefined, onFork: () => undefined },
    );
    await act(async () => { click(container.querySelector('[data-row-action="edit"]')!); });
    const editor = container.querySelector('[data-edit-editor]')!;
    const input = composerInput(editor);
    expect(input.value).toBe(fixture.body);
    expect(editor.textContent).not.toMatch(/thread_refs|original-host|original-workspace|kiki-source/);
    const editedBody = change === 'unchanged' ? fixture.body : change === 'prose' ? `edited prose: ${fixture.body}`
      : change === 'delete' ? 'compare /s/session_second' : 'compare /s/session_new and /s/session_second';
    if (change !== 'unchanged') await act(async () => { setComposerInputValue(input, editedBody); });
    await act(async () => { click(container.querySelector('[data-edit-submit]')!); });
    expect(onEditMessage).toHaveBeenCalledOnce();
    const result = JSON.parse(JSON.stringify({ text: onEditMessage.mock.calls[0]?.[1], presentation: onEditMessage.mock.calls[0]?.[3] }));
    expect(parseSelectionCarryovers(result.text, result.presentation)).toMatchObject({ selections: fixture.selections, body: editedBody });
    expect(result.text).toContain(fixture.second);
    expect(result.text).toContain('Original tool guidance');
    if (change === 'unchanged' || change === 'prose') expect(result.text).toBe(fixture.carry.prefix + editedBody + fixture.context);
    else expect(result.text).not.toContain(fixture.first);
    if (change === 'delete') expect(result.text).toBe(fixture.carry.prefix + editedBody + fixture.context.replace(`${fixture.first}\n`, ''));
    if (change === 'retarget') expect(result.text).toContain('<thread_ref id="session_new"');
    const contextSpan = result.presentation.spans.find((span: { kind: string }) => span.kind === 'context');
    expect(contextSpan.start).toBe(fixture.carry.prefix.length + editedBody.length);
    expect(contextSpan.end).toBe(result.text.length);
    expect(container.querySelector('[data-edit-editor]')).toBeNull();
  });

  it('round-trips valid null sources from legacy historical JSON without exposing raw anchors', async () => {
    const fixture = legacyNullSourceEditFixture();
    const sent = fixture.content.find((part) => part.type === 'text')!;
    if (sent.type !== 'text') throw new Error('missing legacy text');
    const onEditMessage = vi.fn();
    const container = await renderTranscript(
      [userBlock({ id: 'user-legacy-null-round-trip', text: sent.text, userMessageId: 'legacy-null-message' })],
      { disabled: false, onEditMessage, onRegenerate: () => undefined, onFork: () => undefined },
    );
    expect(container.querySelector('[data-block-id="user-legacy-null-round-trip"]')?.textContent).not.toContain('kiki-source');
    await act(async () => { click(container.querySelector('[data-row-action="edit"]')!); });
    const editor = container.querySelector('[data-edit-editor]')!;
    const input = composerInput(editor);
    expect(input.value).toBe(fixture.body);
    expect(editor.textContent).not.toContain('kiki-source');
    const editedBody = 'edited legacy body';
    await act(async () => { setComposerInputValue(input, editedBody); });
    await act(async () => { click(container.querySelector('[data-edit-submit]')!); });
    expect(onEditMessage).toHaveBeenCalledOnce();
    const result = JSON.parse(JSON.stringify({ text: onEditMessage.mock.calls[0]?.[1], presentation: onEditMessage.mock.calls[0]?.[3] }));
    expect(parseSelectionCarryovers(result.text, result.presentation)).toMatchObject({ selections: fixture.selections, body: editedBody });
    expect(result.text).toBe(fixture.carry.prefix + editedBody);
    expect(projectPresentedText(result.text, result.presentation)).toBe(editedBody);
    expect(container.querySelector('[data-edit-editor]')).toBeNull();
  });

  it('copies the typed body and preserves selected carry annotations in the edit metadata', async () => {
    const quote = 'selected fragment';
    const comment = 'keep this selection';
    const carry = selectionCarryoverPresentation([{ quote, comment }], null);
    const originalText = `${carry.prefix}original body`;
    const expectedTypedText = `${buildQuotePrefix(quote)}${comment}\n\noriginal body`;
    const writeText = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    const onEditMessage = vi.fn();
    const rowActions: TranscriptRowActions = {
      disabled: false,
      onEditMessage,
      onRegenerate: () => undefined,
      onFork: () => undefined,
    };
    const container = await renderTranscript(
      [userBlock({ id: 'user-annotation-edit', text: originalText, presentation: carry.presentation, userMessageId: 'm-annotation-edit' })],
      rowActions,
      undefined,
      undefined,
    );
    const row = container.querySelector('[data-block-id="user-annotation-edit"]')!;
    await act(async () => { click(row.querySelector('[data-row-action="copy"]')!); });
    expect(writeText).toHaveBeenCalledWith(expectedTypedText);

    await act(async () => {
      flushSync(() => { click(row.querySelector('[data-row-action="edit"]')!); });
    });
    const input = composerInput(container.querySelector('[data-edit-editor]')!);
    expect(input.value).toBe('original body');
    await act(async () => { setComposerInputValue(input, 'edited body /s/session_example'); });
    await act(async () => { click(container.querySelector('[data-edit-submit]')!); });
    expect(onEditMessage).toHaveBeenCalledOnce();
    expect(onEditMessage.mock.calls[0]?.[0]).toMatchObject({ text: originalText });
    const submittedText = onEditMessage.mock.calls[0]?.[1] as string;
    const submittedPresentation = onEditMessage.mock.calls[0]?.[3] as import('@kiki/transcript').TextPresentation;
    expect(submittedText.startsWith(`${carry.prefix}edited body /s/session_example`)).toBe(true);
    expect(submittedText.match(/<thread_refs>/g)).toHaveLength(1);
    expect(submittedPresentation.spans[0]).toEqual(carry.presentation.spans[0]);
    expect(projectPresentedText(submittedText, submittedPresentation)).toBe('edited body /s/session_example');
  });

  it('disables mutating actions while the session is busy', async () => {
    const rowActions: TranscriptRowActions = {
      disabled: true,
      onEditMessage: () => undefined,
      onRegenerate: () => undefined,
      onFork: () => undefined,
    };
    const container = await renderTranscript(
      [
        userBlock({ id: 'user-m1', text: 'question', userMessageId: 'm1' }),
        assistantBlock('assistant-m2-0', 'answer'),
      ],
      rowActions,
    );
    const edit = container.querySelector<HTMLButtonElement>('[data-row-action="edit"]');
    const regenerate = container.querySelector<HTMLButtonElement>('[data-row-action="regenerate"]');
    const copy = container.querySelector<HTMLButtonElement>('[data-row-action="copy"]');
    expect(edit?.disabled).toBe(true);
    expect(regenerate?.disabled).toBe(true);
    expect(copy?.disabled).toBe(false);
  });

  it('does not show a regenerate action on an unanchored final system or notification assistant reply', async () => {
    const rowActions: TranscriptRowActions = {
      disabled: false,
      onEditMessage: () => undefined,
      onRegenerate: () => undefined,
      onFork: () => undefined,
    };
    const container = await renderTranscript(
      [
        assistantBlock('assistant-orphan-0', 'system notification reply without user anchor'),
      ],
      rowActions,
    );
    expect(container.querySelector('[data-row-action="regenerate"]')).toBeNull();
  });

  it('toggles the row actions ⋯ menu on click and closes on escape', async () => {
    const container = await renderTranscript([
      assistantBlock('assistant-m2-0', 'assistant message text'),
    ]);
    await drainDeferredFrames();
    const trigger = () => container.querySelector<HTMLButtonElement>('[data-row-more]');
    const menu = () => container.querySelector<HTMLElement>('[role="menu"]')!;
    expect(trigger()).not.toBeNull();
    expect(trigger()?.getAttribute('aria-expanded')).toBe('false');
    expect(menu().className).toContain('hidden');

    await act(async () => {
      flushSync(() => { click(trigger()!); });
    });
    expect(trigger()?.getAttribute('aria-expanded')).toBe('true');
    expect(menu().className).toContain('flex');

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(trigger()?.getAttribute('aria-expanded')).toBe('false');
    expect(menu().className).toContain('hidden');
  });

  it('flips the ⋯ menu upward when the row sits near the bottom of the window', async () => {
    const original = HTMLElement.prototype.getBoundingClientRect;
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      // The trigger hugs the bottom edge (jsdom's window is 768px tall) and has
      // more room above than below, which is the flip condition.
      if (this.hasAttribute('data-row-more')) {
        return { x: 0, y: 720, top: 720, bottom: 748, left: 0, right: 28, width: 28, height: 28, toJSON: () => undefined } as DOMRect;
      }
      return original.call(this);
    });
    try {
      const container = await renderTranscript([
        assistantBlock('assistant-m2-0', 'assistant message text'),
      ]);
      await act(async () => {
        flushSync(() => { click(container.querySelector('[data-row-more]')!); });
      });
      const menu = container.querySelector<HTMLElement>('[role="menu"]')!;
      expect(menu.className).toContain('bottom-full');
      expect(menu.className).not.toContain('top-full');
    } finally {
      rect.mockRestore();
    }
  });

  it('hangs the strip under the message it belongs to, on the message’s own side', async () => {
    const rowActions: TranscriptRowActions = {
      disabled: false,
      onEditMessage: () => undefined,
      onRegenerate: () => undefined,
      onFork: () => undefined,
    };
    const container = await renderTranscript(
      [
        userBlock({ id: 'user-m1', text: 'question', userMessageId: 'm1' }),
        assistantBlock('assistant-m2-0', 'answer'),
      ],
      rowActions,
    );
    const userRow = container.querySelector('[data-block-id="user-m1"]')!;
    const assistantRow = container.querySelector('[data-block-id="assistant-m2-0"]')!;
    const userStrip = userRow.querySelector('[data-row-actions]')!;
    const assistantStrip = assistantRow.querySelector('[data-row-actions]')!;
    // The strip follows the bubble / the prose as a sibling — it is not floating
    // in the row's top-right corner, over whatever the text happens to paint.
    expect(userStrip.previousElementSibling?.querySelector('[data-source-block-id="user-m1"]')).not.toBeNull();
    expect(assistantStrip.previousElementSibling?.hasAttribute('data-assistant-prose')).toBe(true);
    expect(userStrip?.getAttribute('data-row-actions-align')).toBe('right');
    expect(assistantStrip?.getAttribute('data-row-actions-align')).toBe('left');
    for (const strip of [userStrip, assistantStrip]) {
      // An overlay off the row's bottom edge: no reserved height, so an idle
      // row carries no placeholder and a revealed strip never moves the text…
      expect(strip.className).toContain('absolute');
      expect(strip.className).toContain('top-full');
      expect(strip.className).not.toContain('min-h-7');
      // …and it only takes the pointer while revealed, so whatever it hangs
      // over keeps its clicks and its text selection.
      expect(strip.className).toContain('pointer-events-none');
      expect(strip.className).toContain('group-hover/msg:pointer-events-auto');
      expect(strip.className).toContain('group-data-[actions-open]/msg:pointer-events-auto');
      // The open `⋯` must sit above the row's other chrome (a rotated chevron on
      // a collapsed message paints like a positioned box).
      expect(strip.className).toContain('z-20');
      expect(strip.className).toContain('opacity-0');
      expect(strip.className).toContain('group-hover/msg:opacity-100');
      expect(strip.className).toContain('group-focus-within/msg:opacity-100');
      expect(strip.className).toContain('group-data-[actions-open]/msg:opacity-100');
    }
  });

  it('summons the strip with a tap on quiet message text when hover is unavailable', async () => {
    // A coarse pointer has no hover: the row publishes `data-actions-open`
    // after a tap on its quiet surface, and the strip's
    // `group-data-[actions-open]/msg:` classes reveal the icons. The stub
    // restores matchMedia by hand — `unstubAllGlobals` would also drop the
    // file-wide ResizeObserver stand-in the scrolling tests still need.
    const media = window as unknown as { matchMedia?: unknown };
    const hadMatchMedia = 'matchMedia' in window;
    const originalMatchMedia = media.matchMedia;
    media.matchMedia = (query: string) => ({
      matches: query === '(hover: none)',
      media: query,
      onchange: null,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
      dispatchEvent: () => false,
    });
    try {
      const rowActions: TranscriptRowActions = {
        disabled: false,
        onEditMessage: () => undefined,
        onRegenerate: () => undefined,
        onFork: () => undefined,
      };
      const container = await renderTranscript(
        [userBlock({ id: 'user-m1', text: 'question', userMessageId: 'm1' })],
        rowActions,
        undefined,
        undefined,
        true,
      );
      const row = () => container.querySelector('[data-block-id="user-m1"]')!;
      expect(row().querySelector('[data-actions-open]')).toBeNull();

      // A tap on the bubble text opens the strip; a second tap closes it.
      await act(async () => { click(row().querySelector('[data-source-block-id="user-m1"]')!); });
      expect(row().querySelector('[data-actions-open]')).not.toBeNull();
      await act(async () => { click(row().querySelector('[data-source-block-id="user-m1"]')!); });
      expect(row().querySelector('[data-actions-open]')).toBeNull();

      // A tap on a tile acts on the tile — the toggle never swallows it, and
      // the summon survives the edit round-trip.
      await act(async () => { click(row().querySelector('[data-source-block-id="user-m1"]')!); });
      expect(row().querySelector('[data-actions-open]')).not.toBeNull();
      await act(async () => { click(row().querySelector('[data-row-action="edit"]')!); });
      expect(row().querySelector('[data-edit-editor]')).not.toBeNull();
      await act(async () => { click(row().querySelector('[data-edit-cancel]')!); });
      expect(row().querySelector('[data-actions-open]')).not.toBeNull();

      // A pointerdown outside the row closes an open strip.
      await act(async () => {
        document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true }));
      });
      expect(row().querySelector('[data-actions-open]')).toBeNull();
    } finally {
      if (hadMatchMedia) media.matchMedia = originalMatchMedia;
      else delete media.matchMedia;
    }
  });

  it('ignores quiet-surface taps when hover is available (desktop pointer)', async () => {
    // jsdom has no matchMedia, which the hook treats as a fine pointer: the
    // row's clicks keep their plain meaning and no `data-actions-open` appears.
    const rowActions: TranscriptRowActions = {
      disabled: false,
      onEditMessage: () => undefined,
      onRegenerate: () => undefined,
      onFork: () => undefined,
    };
    const container = await renderTranscript(
      [userBlock({ id: 'user-m1', text: 'question', userMessageId: 'm1' })],
      rowActions,
    );
    const row = container.querySelector('[data-block-id="user-m1"]')!;
    await act(async () => { click(row.querySelector('[data-source-block-id="user-m1"]')!); });
    expect(row.querySelector('[data-actions-open]')).toBeNull();
  });

  it('folds the tiled icons into the ⋯ menu below sm', async () => {
    const rowActions: TranscriptRowActions = {
      disabled: false,
      onEditMessage: () => undefined,
      onRegenerate: () => undefined,
      onFork: () => undefined,
    };
    const container = await renderTranscript(
      [userBlock({ id: 'user-m1', text: 'question', userMessageId: 'm1' })],
      rowActions,
    );
    const row = container.querySelector('[data-block-id="user-m1"]')!;
    const tiles = row.querySelector('[data-row-action-tiles]')!;
    expect(tiles.className).toContain('hidden');
    expect(tiles.className).toContain('sm:flex');
    // Every action is one control on the flat surface…
    expect(rowActionButtons(row)).toEqual(['copy', 'edit', 'fork', 'link']);
    // …and a narrow lane gets its own copies of the tiled four inside the menu.
    expect(rowMenuItems(row)).toEqual(['copy', 'edit', 'fork']);
    for (const item of row.querySelectorAll('[data-row-action-menu]')) {
      expect(item.className).toContain('sm:hidden');
    }
    const more = row.querySelector('[data-row-more]')!;
    expect(more.getAttribute('aria-haspopup')).toBe('menu');
    expect(more.className).toContain('h-7');
    // The trigger itself stays at every width while the menu-only actions exist.
    expect(more.className).not.toContain('sm:hidden');
  });

  it('keeps fork enabled while busy and exposes the three seed modes on hover', async () => {
    const onFork = vi.fn();
    const rowActions = defaultRowActions({ disabled: true, onFork });
    const container = await renderTranscript(
      [
        userBlock({ id: 'user-m1', text: 'question', userMessageId: 'm1' }),
        { ...assistantBlock('assistant-live-1-final-end@9', 'answer'), messageId: 'm2' },
      ],
      rowActions,
    );
    const userRow = container.querySelector('[data-block-id="user-m1"]')!;
    const assistantRow = container.querySelector('[data-block-id="assistant-live-1-final-end@9"]')!;
    expect(userRow.querySelector<HTMLButtonElement>('[data-row-action="edit"]')!.disabled).toBe(true);
    expect(assistantRow.querySelector<HTMLButtonElement>('[data-row-action="regenerate"]')!.disabled).toBe(true);
    const forkTile = userRow.querySelector<HTMLButtonElement>('[data-row-action="fork"]')!;
    const forkMenuBtn = userRow.querySelector<HTMLButtonElement>('[data-row-action-menu="fork"]')!;
    expect(forkTile.disabled).toBe(false);
    expect(forkMenuBtn.disabled).toBe(false);

    await drainDeferredFrames();
    await act(async () => {
      forkTile.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    });
    const seedMenu = userRow.querySelector('[data-row-fork-menu]');
    expect(seedMenu).not.toBeNull();
    const seedButtons = [...seedMenu!.querySelectorAll<HTMLButtonElement>('[data-row-fork-seed]')];
    expect(seedButtons.map((btn) => btn?.getAttribute('data-row-fork-seed'))).toEqual(['verbatim', 'fresh', 'compact']);
    await act(async () => { click(seedButtons[1]!); });
    expect(onFork).toHaveBeenCalledWith(expect.objectContaining({ id: 'user-m1' }), 'fresh');
  });

  it('keeps Esc and the arrow keys working inside a user row’s ⋯ menu', async () => {
    const onFork = vi.fn();
    const rowActions: TranscriptRowActions = {
      disabled: false,
      onEditMessage: () => undefined,
      onRegenerate: () => undefined,
      onFork,
    };
    const container = await renderTranscript(
      [userBlock({ id: 'user-m1', text: 'question', userMessageId: 'm1' })],
      rowActions,
    );
    // Re-query on every step: a virtualized row can be re-rendered between reads,
    // and a captured node would then be a detached copy of the control.
    const trigger = () => container.querySelector<HTMLButtonElement>('[data-block-id="user-m1"] [data-row-more]')!;
    const menu = () => container.querySelector<HTMLElement>('[data-block-id="user-m1"] [role="menu"]')!;
    const items = () => [...menu().querySelectorAll<HTMLButtonElement>('button:not([disabled])')];

    await drainDeferredFrames();
    await act(async () => { flushSync(() => { click(trigger()); }); });
    expect(trigger().getAttribute('aria-expanded')).toBe('true');
    expect(menu().className).toContain('flex');

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    });
    expect(document.activeElement).toBe(items()[0]);
    const forkItem = () => menu().querySelector<HTMLButtonElement>('[data-row-action-menu="fork"]')!;
    // ArrowUp wraps to the last item (`link`), and one more ArrowUp reaches `fork`.
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
    });
    expect(document.activeElement).toBe(items()[items().length - 1]);
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
    });
    expect(document.activeElement).toBe(forkItem());
    await act(async () => { click(document.activeElement as Element); });
    expect(onFork).toHaveBeenCalledTimes(1);
    expect(menu().className).toContain('hidden');

    // Escape closes and hands focus back to the trigger.
    await act(async () => { flushSync(() => { click(trigger()); }); });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(menu().className).toContain('hidden');
    expect(document.activeElement).toBe(trigger());
  });
});

describe('user message body sizing', () => {
  it('does not render a collapse toggle or ellipsis when content fits without overflow or server continuation', async () => {
    const container = await renderTranscript([userBlock({ id: 'user-m1', text: 'short message' })]);
    expect(container.querySelector('[data-collapsible-toggle]')).toBeNull();
    expect(container.querySelector('[data-user-ellipsis]')).toBeNull();
    const content = container.querySelector<HTMLElement>('[data-source-block-id="user-m1"]')!;
    expect(content.className).not.toContain('max-h-60');
    expect(content.className).not.toContain('collapsed-content-fade');
  });

  it('clamps an overflowing user message with grey ellipsis and expands on click', async () => {
    const text = 'x'.repeat(600);
    const container = await renderTranscript([userBlock({ id: 'user-m1', text })]);
    const content = container.querySelector<HTMLElement>('[data-source-block-id="user-m1"]')!;
    expect(content.textContent).toBe(text);
    expect(container.querySelector('[data-user-ellipsis]')).toBeNull();

    Object.defineProperty(content, 'scrollHeight', { value: 600, configurable: true });
    Object.defineProperty(content, 'clientHeight', { value: 100, configurable: true });
    await act(async () => {
      resizeElement(content, 100);
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    });

    expect(content.className).toContain('max-h-60');
    expect(content.className).toContain('collapsed-content-fade');
    const ellipsis = container.querySelector<HTMLButtonElement>('[data-user-ellipsis]')!;
    expect(ellipsis).not.toBeNull();
    expect(ellipsis.textContent).toBe('……');
    expect(ellipsis.hasAttribute('data-collapsible-toggle')).toBe(true);

    await act(async () => {
      ellipsis.click();
    });
    expect(content.className).not.toContain('max-h-60');
    expect(content.className).not.toContain('collapsed-content-fade');

    const showLess = container.querySelector<HTMLButtonElement>('[data-collapsible-toggle]')!;
    expect(showLess).not.toBeNull();
    expect(showLess.textContent).toContain('Show less');

    await act(async () => {
      showLess.click();
    });
    expect(content.className).toContain('max-h-60');
    expect(content.className).toContain('collapsed-content-fade');
  });

  it.each(['turn', 'prompt', 'presentation', 'attachments'] as const)('reads a bounded %s message even when its projected body is empty', async (kind) => {
    const { TranscriptDetailProvider } = await import('./transcriptDetail');
    const { applyContentSegment } = await import('@kiki/transcript');
    const selected = selectionCarryoverPresentation([{ quote: 'Selected passage.', comment: 'Keep the entire annotation.' }], []);
    const text = selected.prefix + 'Review the complete message.';
    const source: import('@kiki/transcript').ContentSource = { kind: kind === 'prompt' ? 'prompt' : 'turn', id: kind === 'prompt' ? 'p-bounded' : 't-bounded' };
    const ref: import('@kiki/transcript').ContentRef = {
      source, revision: 'bounded-v1',
      path: kind === 'prompt' ? ['content'] : kind === 'presentation' ? ['presentation', 'spans'] : kind === 'attachments' ? ['attachmentIds'] : ['prompt'],
      kind: kind === 'turn' ? 'text' : 'array', offset: 0,
      total: kind === 'turn' ? text.length : 1,
    };
    let entity: import('@kiki/transcript').TranscriptPrompt | import('@kiki/transcript').TranscriptTurn = kind === 'prompt'
      ? { promptId: 'p-bounded', userMessageId: 'um-bounded', status: 'running' as const, createdAt: '2026-01-01T00:00:00.000Z', content: [], contentRefs: [ref] }
      : { kind: 'turn' as const, turnId: 't-bounded', ordinal: 1, state: 'completed' as const,
          origin: { kind: 'user', payload: { promptId: 'p-bounded', userMessageId: 'um-bounded' } },
          prompt: kind === 'turn' || kind === 'attachments' ? '' : text,
          presentation: kind === 'presentation' ? { spans: [] } : selected.presentation,
          attachmentIds: [], steps: [], contentRefs: [ref] };
    const snapshot = (): AgentTranscriptSnapshot => ({
      items: 'turnId' in entity ? [entity] : [], prompts: 'promptId' in entity && !('turnId' in entity) ? [entity] : [],
      tasks: [], attachments: [{ attachmentId: 'att-bounded', source: { kind: 'url', url: 'https://example.test/photo.png' }, name: 'photo.png', mediaType: 'image/png' }],
      todos: [], interactions: [], meta: {},
    });
    const { root, container } = makeRoot();
    const loadContent = vi.fn(async () => {
      const value = kind === 'turn' ? text : kind === 'prompt' ? [{ type: 'text', text, presentation: selected.presentation }]
        : kind === 'presentation' ? selected.presentation.spans : ['att-bounded'];
      entity = applyContentSegment(entity, { ref, value, contentRefs: [] });
      await draw();
      return true;
    });
    const draw = () => renderSettled(root,
      <TranscriptDetailProvider load={async () => false} loads={{}} contentRefs={entity.contentRefs} loadContent={loadContent}>
        <Transcript state={projectAgentTranscriptView(createViewState('session_test'), 'main', snapshot())}
          onLoadOlder={() => Promise.resolve(false)} onResolveApproval={() => noopActions()}
          onAnswerQuestion={() => noopActions()} onDismissQuestion={() => noopActions()} />
      </TranscriptDetailProvider>);
    await draw();
    const row = container.querySelector('[data-block-id="user-um-bounded"]');
    expect(row).not.toBeNull();
    const more = row!.querySelector<HTMLButtonElement>('[data-content-continuation-action]');
    expect(more).not.toBeNull();
    await act(async () => { more!.click(); });
    expect(loadContent).toHaveBeenCalledOnce();
    expect(container.querySelectorAll('[data-block-id="user-um-bounded"]')).toHaveLength(1);
    expect(container.querySelector('[data-content-continuation-action]')).toBeNull();
    if (kind === 'attachments') {
      const gate = container.querySelector<HTMLButtonElement>('[data-user-media] [data-markdown-remote-image]');
      if (gate !== null) await act(async () => { gate.click(); });
      expect(container.querySelector('[data-user-media] img')?.getAttribute('src')).toBe('https://example.test/photo.png');
    } else {
      expect(container.querySelector('[data-source-block-id="user-um-bounded"]')?.textContent).toBe('Review the complete message.');
      const note = container.querySelector<HTMLButtonElement>('[data-annotation-bubble]');
      expect(note).not.toBeNull();
      await act(async () => { note!.click(); });
      expect(document.querySelector('[data-annotation-bubble-comment]')?.textContent).toBe('Keep the entire annotation.');
    }
  });

  it('one user-message retry resumes its automatic reader through the final page without another click', async () => {
    const { TranscriptDetailProvider, contentSegmentKey } = await import('./transcriptDetail');
    const { useSyncExternalStore } = await import('react');
    const source = { kind: 'turn' as const, id: 'retry-user' };
    const ref: import('@kiki/transcript').ContentRef = { source, path: ['prompt'], revision: 'retry', kind: 'text', offset: 3, total: 9 };
    const next = { ...ref, offset: 6 };
    const read = vi.fn().mockRejectedValueOnce(new Error('Fixture failure'))
      .mockResolvedValueOnce({ ref, value: 'def', next, contentRefs: [] })
      .mockResolvedValueOnce({ ref: next, value: 'ghi', contentRefs: [] });
    const view = { snapshot: async () => ({ session: { id: 'test', title: 'Reading' }, as_of_seq: 1, epoch: 'e', in_flight_turn: null }), transcript: { content: read }, subscribe: () => ({ updateSessionCursor() {}, setTranscriptGrades() {}, updateTranscriptCursor() {}, restart() {}, nudge() {}, close() {} }) } as unknown as import('@kiki/klient/session-view').SessionViewFacade;
    const controller = new SessionController({} as import('@kiki/session-core/transport').SessionTransport, view, 'test', { scheduler: { schedule: callback => { callback(); return 0; }, cancel() {} } });
    await controller.open();
    controller.handleTranscript({ type: 'transcript.reset', session_id: 'test', agent_id: 'main', grade: 'delta', cursor: { seq: 1, epoch: 'e' }, coverage: { kind: 'full', hasMoreOlder: false }, snapshot: { items: [{ kind: 'turn', turnId: source.id, ordinal: 0, state: 'completed', origin: { kind: 'user' }, prompt: 'abc', steps: [], contentRefs: [ref] }], tasks: [], attachments: [], prompts: [], interactions: [], todos: [], meta: {} } });
    function Reading() {
      const state = useSyncExternalStore(controller.subscribe, controller.getState);
      return <TranscriptDetailProvider controller={controller} load={async () => false} loads={state.detailLoads} contentRefs={state.contentRefs} loadContent={ref => controller.loadContentSegment('main', ref)} sessionId="test" agentId="main"><Transcript state={state} onLoadOlder={async () => false} onResolveApproval={noopActions} onAnswerQuestion={noopActions} onDismissQuestion={noopActions} /></TranscriptDetailProvider>;
    }
    const { root, container } = makeRoot();
    try {
      await renderSettled(root, <Reading />);
      await act(async () => { await vi.waitFor(() => expect(controller.getState().detailLoads[contentSegmentKey(ref)]?.status).toBe('error')); });
      expect(container.querySelector('[data-content-continuation="error"]')).not.toBeNull();
      expect(read).toHaveBeenCalledTimes(1);
      await act(async () => { container.querySelector<HTMLButtonElement>('[data-user-ellipsis]')!.click(); });
      await act(async () => { await vi.waitFor(() => expect(controller.contentRefsFor('main', source)).toEqual([])); });
      expect(read).toHaveBeenCalledTimes(3);
      expect(container.querySelector('[data-collapsible-content]')?.textContent).toBe('abcdefghi');
      expect(container.querySelector('[data-user-ellipsis]')).toBeNull();
    } finally { controller.close(); }
  });

  it('keeps range-backed user text in the canonical range reader rather than an inert ellipsis', async () => {
    const { TranscriptDetailProvider } = await import('./transcriptDetail');
    const source: import('@kiki/transcript').ContentSource = { kind: 'turn', id: 't-range' };
    const ref: import('@kiki/transcript').ContentRef = { source, path: ['prompt'], revision: 'range-v1', kind: 'text', offset: 6, total: 100_000 };
    const beginContentRead = vi.fn(() => ({ release() {}, retry() {} }));
    const controller = { contentRefsFor: () => [ref], isContentRange: () => true, beginContentRead,
      readContentRange: async () => 'Complete range-backed message.', retainHistoryPreview: () => () => {} };
    const { root, container } = makeRoot();
    await renderSettled(root, <TranscriptDetailProvider controller={controller as unknown as SessionController}
      load={async () => false} loads={{}} contentRefs={[ref]} sessionId="session_test" agentId="main">
      <Transcript state={transcriptState([userBlock({ id: 'user-range', text: 'prefix', contentSource: source })])}
        onLoadOlder={async () => false} onResolveApproval={noopActions} onAnswerQuestion={noopActions} onDismissQuestion={noopActions} />
    </TranscriptDetailProvider>);
    expect(container.querySelector('[data-content-range-text]')).not.toBeNull();
    expect(container.querySelector('[data-user-ellipsis]')).toBeNull();
    expect(container.querySelector('[data-collapsible-content]')).toBeNull();
    expect(beginContentRead).toHaveBeenCalledWith('main', source, ['text', 'prompt']);
  });

  it('renders grey ellipsis for server continuation and loads the next segment on click', async () => {
    const { TranscriptDetailProvider } = await import('./transcriptDetail');
    const source: import('@kiki/transcript').ContentSource = { kind: 'turn', id: 't0' };
    const ref: import('@kiki/transcript').ContentRef = {
      source,
      path: ['prompt'],
      revision: 't0',
      kind: 'text',
      offset: 10,
      total: 20,
    };
    const loadContent = vi.fn(async (_ref: import('@kiki/transcript').ContentRef) => true);
    const { root, container } = makeRoot();
    await renderSettled(
      root,
      <TranscriptDetailProvider load={async () => false} loads={{}} contentRefs={[ref]} loadContent={loadContent}>
        <Transcript
          state={transcriptState([userBlock({ id: 'user-m1', text: 'prefix text', contentSource: source })])}
          onLoadOlder={() => Promise.resolve(false)}
          onResolveApproval={() => noopActions()}
          onAnswerQuestion={() => noopActions()}
          onDismissQuestion={() => noopActions()}
        />
      </TranscriptDetailProvider>,
    );
    const ellipsis = container.querySelector<HTMLButtonElement>('[data-user-ellipsis]')!;
    expect(ellipsis).not.toBeNull();
    expect(ellipsis.textContent).toBe('……');
    expect(ellipsis.hasAttribute('data-content-continuation-action')).toBe(true);

    await act(async () => {
      ellipsis.click();
    });
    expect(loadContent).toHaveBeenCalledWith(ref);
  });

  it('renders a retryable grey ellipsis for an error detail load and reloads that segment', async () => {
    const { TranscriptDetailProvider, contentSegmentKey } = await import('./transcriptDetail');
    const source: import('@kiki/transcript').ContentSource = { kind: 'turn', id: 't0' };
    const ref: import('@kiki/transcript').ContentRef = {
      source,
      path: ['prompt'],
      revision: 't0',
      kind: 'text',
      offset: 10,
      total: 20,
    };
    const loadContent = vi.fn(async (_ref: import('@kiki/transcript').ContentRef) => true);
    const { root, container } = makeRoot();
    await renderSettled(
      root,
      <TranscriptDetailProvider
        load={async () => false}
        loads={{ [contentSegmentKey(ref)]: { status: 'error', message: 'segment read failed' } }}
        contentRefs={[ref]}
        loadContent={loadContent}
      >
        <Transcript
          state={transcriptState([userBlock({ id: 'user-m1', text: 'prefix text', contentSource: source })])}
          onLoadOlder={() => Promise.resolve(false)}
          onResolveApproval={() => noopActions()}
          onAnswerQuestion={() => noopActions()}
          onDismissQuestion={() => noopActions()}
        />
      </TranscriptDetailProvider>,
    );
    const ellipsis = container.querySelector<HTMLButtonElement>('[data-user-ellipsis]')!;
    expect(ellipsis).not.toBeNull();
    expect(ellipsis.parentElement?.getAttribute('data-content-continuation')).toBe('error');
    expect(ellipsis.textContent).toBe('… ↺');
    expect(ellipsis.getAttribute('aria-label')).toBe('Try again');
    expect(ellipsis.disabled).toBe(false);

    await act(async () => {
      ellipsis.click();
    });
    expect(loadContent).toHaveBeenCalledOnce();
    expect(loadContent).toHaveBeenCalledWith(ref);
  });
});

function snapshotResponse() {
  return {
    as_of_seq: 0,
    epoch: 'epoch-canonical',
    session: {
      id: 'session_test',
      workspace_id: 'wd_test',
      title: 'Canonical',
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-01T00:00:00.000Z',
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
    },
    messages: { items: [], has_more: false },
    in_flight_turn: null,
    pending_approvals: [],
    pending_questions: [],
  };
}

function emptyTranscriptPage(): AgentTranscriptResponse {
  return {
    agent_id: 'main',
    items: [],
    has_more: false,
    tasks: [],
    interactions: [],
    attachments: [],
    todos: [],
    prompts: [],
    meta: {},
  };
}

async function openLiveTranscript() {
  const client = {
    snapshot: vi.fn(async () => snapshotResponse()),
    listPrompts: vi.fn(async () => ({ active: null, queued: [] })),
    listTasks: vi.fn(async () => ({ items: [] })),
    getSessionGoal: vi.fn(async () => null),
    getAgentTranscript: vi.fn(async () => emptyTranscriptPage()),
    submitPrompt: vi.fn(),
  };
  const socket = {
    subscribe: vi.fn(),
    unsubscribe: vi.fn(),
    updateCursor: vi.fn(),
    abort: vi.fn(),
    setTranscriptGrades: vi.fn(),
    restartGeneration: vi.fn(),
    updateTranscriptSince: vi.fn(),
    clearTranscriptSince: vi.fn(),
  };
  const pending: (() => void)[] = [];
  const controller = new SessionController(
    client as unknown as KikiClient,
    {
      snapshot: client.snapshot,
      transcript: {
        page: client.getAgentTranscript as unknown as import('@kiki/klient/session-view').SessionViewFacade['transcript']['page'],
        catchUp: vi.fn(),
      },
      subscribe: () => ({
        updateSessionCursor: socket.updateCursor,
        setTranscriptGrades: socket.setTranscriptGrades,
        updateTranscriptCursor: socket.updateTranscriptSince,
        restart: socket.restartGeneration,
        nudge: vi.fn(),
        close: socket.unsubscribe,
      }),
    },
    'session_test',
    {
      scheduler: {
        schedule(callback: () => void) {
          pending.push(callback);
          return pending.length;
        },
        cancel: () => {
          pending.length = 0;
        },
      },
    },
  );
  await controller.open();
  return {
    controller,
    client,
    flush() {
      while (pending.length > 0) pending.shift()?.();
    },
  };
}

async function openBoundedController(
  sessionId: string,
  snapshot: AgentTranscriptSnapshot,
  content: (input: { agentId: string; ref: ContentRef; range?: boolean }) => Promise<unknown>,
) {
  const view = {
    snapshot: async () => ({ session: { id: sessionId, title: sessionId }, as_of_seq: 1, epoch: 'e', in_flight_turn: null }),
    transcript: { content },
    subscribe: () => ({ updateSessionCursor() {}, setTranscriptGrades() {}, updateTranscriptCursor() {}, restart() {}, nudge() {}, close() {} }),
  } as unknown as import('@kiki/klient/session-view').SessionViewFacade;
  const controller = new SessionController(
    {} as import('@kiki/session-core/transport').SessionTransport,
    view,
    sessionId,
  );
  await controller.open();
  controller.handleTranscript({
    type: 'transcript.reset',
    session_id: sessionId,
    agent_id: 'main',
    grade: 'delta',
    cursor: { seq: 1, epoch: 'e' },
    coverage: { kind: 'full', hasMoreOlder: false },
    snapshot,
  });
  controller.flushFrames();
  return controller;
}

function transcriptTree(
  controller: SessionController,
  extras?: { forest?: ReturnType<SessionController['getForest']>; composer?: boolean },
): ReactNode {
  const composer = extras?.composer === true
    ? <textarea data-composer defaultValue="keep focus" />
    : null;
  return (
    <>
      {transcriptEl(controller.getState(), { forest: extras?.forest ?? controller.getForest(), rowActions: defaultRowActions() })}
      {composer}
    </>
  );
}

async function renderController(
  controller: SessionController,
  extras?: { forest?: ReturnType<SessionController['getForest']>; composer?: boolean },
): Promise<{ root: Root; container: HTMLDivElement }> {
  const { root, container } = makeRoot();
  await renderSettled(root, transcriptTree(controller, extras));
  return { root, container };
}

function virtualBlocks(count: number, prefix = 'block'): Block[] {
  return Array.from({ length: count }, (_, index) => assistantBlock(`${prefix}-${index}`, `message ${index}`));
}

function virtualTranscript(
  state: SessionViewState,
  onLoadOlder: (signal?: AbortSignal) => Promise<boolean> = () => Promise.resolve(false),
  agentId = 'main',
): ReactNode {
  return transcriptEl(state, { agentId, onLoadOlder });
}

function interactiveVirtualTranscript(
  state: SessionViewState,
  options: {
    rowActions?: TranscriptRowActions;
    onResolveApproval?: (approvalId: string, decision: ApprovalDecision, scope?: 'session', selectedOptionId?: string) => Promise<void>;
    onAnswerQuestion?: (questionId: string, answers: Record<string, QuestionAnswer>) => Promise<void>;
  } = {},
): ReactNode {
  return transcriptEl(state, options);
}

function pendingVoid(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function virtualApprovalBlock(id = 'approval-a1'): Block {
  return {
    kind: 'approval',
    id,
    request: {
      approval_id: id,
      session_id: 'session_test',
      tool_call_id: `call-${id}`,
      tool_name: 'Bash',
      action: 'Run command',
      tool_input_display: { command: 'pnpm test' },
      created_at: '2026-01-01T00:00:00.000Z',
      expires_at: '2026-01-02T00:00:00.000Z',
    },
    resolution: undefined,
  };
}

function virtualQuestionBlock(id = 'question-q1'): Block {
  return {
    kind: 'question',
    id,
    request: {
      question_id: id,
      session_id: 'session_test',
      questions: [{
        id: 'choice',
        question: 'Pick one',
        options: [
          { id: 'alpha', label: 'Alpha' },
          { id: 'beta', label: 'Beta' },
        ],
      }],
      created_at: '2026-01-01T00:00:00.000Z',
    },
    outcome: undefined,
  };
}

function parseTranslateY(transform: string): number {
  const match = /translate(?:3d\(\s*[^,]+,\s*|Y\()(-?[\d.]+)px/.exec(transform);
  return match?.[1] !== undefined ? Number.parseFloat(match[1]) : 0;
}

function virtualItemStart(item: Element): number {
  const html = item as HTMLElement;
  if (html.style.transform) {
    return parseTranslateY(html.style.transform);
  }
  const windowEl = html.closest<HTMLElement>('[data-transcript-virtual-window]');
  if (windowEl !== null) {
    let y = Number.parseFloat(windowEl.style.top) || 0;
    let firstChild = true;
    for (const child of Array.from(windowEl.children) as HTMLElement[]) {
      if (child === html) {
        if (!firstChild) y += child.hasAttribute('data-transcript-tail-slot') ? 12 : 16;
        return y;
      }
      if (!firstChild) y += 16;
      firstChild = false;
      if (child.hasAttribute('data-transcript-virtual-gap')) {
        y += Number.parseFloat(child.style.height || '0');
      } else {
        y += child.offsetHeight;
      }
    }
  }
  return Number.parseFloat(html.style.top || '0');
}

function currentVirtualAnchor(container: HTMLDivElement): { blockId: string; offset: number } {
  const scroll = container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
  const items = [...container.querySelectorAll<HTMLElement>('[data-transcript-virtual-item]')];
  const item = items
    .filter((candidate) => virtualItemStart(candidate) <= scroll.scrollTop)
    .toSorted((left, right) => virtualItemStart(right) - virtualItemStart(left))[0] ?? items[0]!;
  return {
    blockId: item.querySelector<HTMLElement>('[data-block-id]')!.dataset['blockId']!,
    offset: virtualItemStart(item) - scroll.scrollTop,
  };
}

async function setTranscriptScroll(scroll: HTMLElement, top: number): Promise<void> {
  await act(async () => {
    scroll.scrollTop = top;
    scroll.dispatchEvent(new Event('scroll'));
  });
}

async function settleVirtualizer(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 35));
  });
}

async function settleJumpPillHysteresis(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 175));
  });
}

async function settleReadingFrames(): Promise<void> {
  // Flush React between measured frames, as the browser does. One long act
  // batches all virtual-row positioning commits until after restore finishes.
  for (let frame = 0; frame < 20; frame += 1) {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 16)); });
  }
}

function transcriptDistanceFromEnd(scroll: HTMLElement): number {
  const max = scroll.scrollHeight - scroll.clientHeight;
  return max - scroll.scrollTop;
}

describe('virtualized transcript scrolling', () => {
  it('keeps unverified coverage quiet while older pages remain to load', async () => {
    const container = await renderTranscript([userBlock({ id: 'known-turn', text: 'known message' })], undefined, {
      historyCoverageKind: 'unknown', hasMoreHistory: true, oldestMessageId: 'known-turn', fetchedOlder: false,
    });
    expect(container.querySelector('[data-top-edge="unverified"]')).toBeNull();
    expect(container.textContent).toContain('Load earlier messages');
  });

  it('marks unverified history with readable status once the pages run out', async () => {
    const container = await renderTranscript([userBlock({ id: 'known-turn', text: 'known message' })], undefined, {
      historyCoverageKind: 'unknown', hasMoreHistory: false, oldestMessageId: 'known-turn', fetchedOlder: true,
    });
    const line = container.querySelector('[data-top-edge="unverified"]');
    expect(line?.getAttribute('role')).toBe('status');
    expect(line?.textContent).toContain('Earlier history unverified');
    expect(line?.querySelector('[data-icon="partial"]')).not.toBeNull();
    expect(line?.querySelector('button, [data-top-edge-detail]')).toBeNull();
    expect(container.querySelector('[data-timeline-divider][data-top-edge="beginning"]')).toBeNull();
    expect(container.textContent).not.toContain('beginning of history');
  });

  it('hangs a failed prompt on its bubble as an unwrapped copyable error callout with raw details', async () => {
    const container = await renderTranscript([
      userBlock({
        id: 'user-failed', text: 'please retry me', userMessageId: 'um-failed', turnId: 't1',
        promptOutcome: {
          status: 'failed',
          delivered: true,
          error: 'Anthropic error: antigravity_missing_terminal: Upstream completed without a usable answer.',
          errorDetails: [
            'Anthropic error: antigravity_missing_terminal: Upstream completed without a usable answer.',
            'code=provider.api_error · upstreamErrorCode=antigravity_missing_terminal · upstreamErrorType=api_error · errorSource=provider_event · request_delivery=executed · request_output=observed · upstream_retryable=false',
          ].join('\n'),
          at: '2026-01-01T00:00:02.000Z',
        },
      }),
    ]);
    const line = container.querySelector('[data-prompt-outcome="failed"]');
    expect(line?.textContent).toContain('Reply failed');
    expect(line?.querySelector('[data-error-message]')?.textContent).toContain(
      'Upstream completed without a usable answer.',
    );
    expect(line?.querySelector('[data-copy-state]')).not.toBeNull();
    const details = line!.querySelector<HTMLButtonElement>('[data-error-raw-toggle]')!;
    expect(details.getAttribute('aria-expanded')).toBe('false');
    await act(async () => { details.click(); });
    expect(line?.querySelector('[data-error-raw-details]')?.textContent).toContain(
      'upstreamErrorCode=antigravity_missing_terminal',
    );
  });

  it('merges earlier settled prompts into one expandable neutral row', async () => {
    const container = await renderTranscript([
      {
        kind: 'notice', id: 'notice-prompt-outcomes-earlier', text: '3 earlier', tone: 'neutral',
        i18n: { key: 'notice.earlierPromptOutcomes', params: { count: 3 } },
        earlierPromptOutcomes: [
          { promptId: 'p1', userMessageId: 'p1', status: 'failed', text: 'first' },
          { promptId: 'p2', userMessageId: 'p2', status: 'failed', text: 'second' },
          { promptId: 'p3', userMessageId: 'p3', status: 'aborted', text: 'third' },
        ],
      },
      userBlock({ id: 'u-now', text: 'current' }),
    ]);
    const row = container.querySelector('[data-prompt-failed-run]')!;
    expect(row.textContent).toContain('3 earlier messages did not complete');
    expect(container.querySelectorAll('[data-prompt-failed-entry]')).toHaveLength(0);
    const toggle = row.querySelector('button[aria-expanded]') as HTMLButtonElement;
    await act(async () => { toggle.click(); });
    expect([...container.querySelectorAll('[data-prompt-failed-entry]')].map((el) => el?.getAttribute('data-prompt-failed-entry')))
      .toEqual(['failed', 'failed', 'aborted']);
  });

  it('hangs a blocked prompt on its bubble as a neutral outcome line with block details and manual retry', async () => {
    const container = await renderTranscript(
      [
        userBlock({
          id: 'user-blocked',
          text: 'check the deployment status',
          userMessageId: 'um-blocked',
          promptOutcome: {
            status: 'blocked',
            delivered: false,
            error: 'Blocked by UserPromptSubmit hook (timed out)',
            at: '2026-01-01T00:00:05.000Z',
          },
        }),
      ],
      undefined,
      { sessionId: 'session_blocked_test' },
    );
    const line = container.querySelector('[data-prompt-outcome="blocked"]');
    expect(line).not.toBeNull();
    expect(line?.textContent).toContain('Blocked');
    expect(line?.querySelector('[data-error-message]')?.textContent).toContain(
      'Blocked by UserPromptSubmit hook (timed out)',
    );
    expect(line?.querySelector('[data-copy-state]')).not.toBeNull();
    const retry = line!.querySelector<HTMLButtonElement>('[data-prompt-outcome-retry]')!;
    await act(async () => { retry.click(); });
    expect(readDraft('session_blocked_test')).toBe('check the deployment status');
  });

  it('waits for bounded blocked prompt hydration before copy, edit, or send-again consumes the full body, and never writes a truncated draft on error or missing reader', { timeout: 30_000 }, async () => {
    const { TranscriptDetailProvider, contentSegmentKey } = await import('./transcriptDetail');
    const { applyContentSegment } = await import('@kiki/transcript');
    const fullText = 'HEAD_MARKER:' + 'long-blocked-payload-'.repeat(160) + ':TAIL_MARKER';
    const previewOffset = 1004;
    const promptRef: import('@kiki/transcript').ContentRef = {
      source: { kind: 'prompt', id: 'p-pending-blocked' },
      path: ['content', 0, 'text'],
      revision: 'rev-pending-blocked',
      kind: 'text',
      offset: previewOffset,
      total: fullText.length,
    };
    const deliveryRef: import('@kiki/transcript').ContentRef = {
      source: { kind: 'marker', id: 'message-delivery:um-pending-blocked' },
      path: ['payload', 'text'],
      revision: 'rev-delivery-blocked',
      kind: 'text',
      offset: previewOffset,
      total: fullText.length,
    };
    const deliveryItem: import('@kiki/transcript').TranscriptItem = {
      kind: 'marker',
      markerId: 'message-delivery:um-pending-blocked',
      marker: 'message.delivery',
      at: '2026-01-01T00:00:01.000Z',
      payload: { messageId: 'um-pending-blocked', text: fullText.slice(0, previewOffset), origin: { kind: 'user' } },
      contentRefs: [deliveryRef],
    };
    let promptEntity: import('@kiki/transcript').TranscriptPrompt = {
      promptId: 'p-pending-blocked',
      userMessageId: 'um-pending-blocked',
      status: 'blocked',
      createdAt: '2026-01-01T00:00:01.000Z',
      finishedAt: '2026-01-01T00:00:02.000Z',
      error: 'Blocked by UserPromptSubmit hook (timed out)',
      content: [{ type: 'text', text: fullText.slice(0, previewOffset) }],
      contentRefs: [promptRef],
    };
    const actions: TranscriptRowActions = { disabled: false, onEditMessage: vi.fn(), onRegenerate: vi.fn(), onFork: vi.fn() };
    const snapshot = (): AgentTranscriptSnapshot => ({
      items: [deliveryItem],
      prompts: [promptEntity],
      tasks: [],
      attachments: [],
      todos: [],
      interactions: [],
      meta: {},
    });

    const noReaderRoot = makeRoot();
    const coldProjected = projectAgentTranscriptView(createViewState('session_blocked_no_reader'), 'main', snapshot(), { cold: true });
    await renderSettled(
      noReaderRoot.root,
      <Transcript
        state={coldProjected}
        onLoadOlder={() => Promise.resolve(false)}
        onResolveApproval={() => noopActions()}
        onAnswerQuestion={() => noopActions()}
        onDismissQuestion={() => noopActions()}
        rowActions={actions}
      />,
    );
    const noReaderRow = noReaderRoot.container.querySelector('[data-block-id="user-um-pending-blocked"]')!;
    expect(noReaderRow.querySelector('[data-row-action="copy"]')).toBeNull();
    expect(noReaderRow.querySelector('[data-row-action="edit"]')).toBeNull();
    const noReaderRetry = noReaderRow.querySelector<HTMLButtonElement>('[data-prompt-outcome-retry]')!;
    expect(noReaderRetry.disabled).toBe(true);
    await act(async () => { noReaderRetry.click(); });
    expect(readDraft('session_blocked_no_reader')).toBe('');

    const sessionId = 'session_blocked_hydration';
    let failAttempt = 0;
    let pendingGate: ReturnType<typeof pendingVoid> | undefined;
    let loadCalls = 0;
    let setHarnessState!: (next: {
      loads: Record<string, import('@kiki/session-core/session').TranscriptDetailStatus>;
      viewState: SessionViewState;
      contentRefs: readonly import('@kiki/transcript').ContentRef[] | undefined;
    }) => void;
    function HydrationHarness() {
      const [harness, setHarness] = useState(() => ({
        loads: {} as Record<string, import('@kiki/session-core/session').TranscriptDetailStatus>,
        viewState: projectAgentTranscriptView(createViewState(sessionId), 'main', snapshot(), { cold: true }),
        contentRefs: promptEntity.contentRefs,
      }));
      setHarnessState = setHarness;
      const loadContent = async (ref: import('@kiki/transcript').ContentRef) => {
        loadCalls += 1;
        const key = contentSegmentKey(ref);
        setHarness((prev) => ({ ...prev, loads: { ...prev.loads, [key]: { status: 'loading' } } }));
        if (failAttempt < 2) {
          failAttempt += 1;
          setHarness((prev) => ({
            ...prev,
            loads: { ...prev.loads, [key]: { status: 'error', message: `Offline ${failAttempt}` } },
          }));
          return false;
        }
        pendingGate = pendingVoid();
        await pendingGate.promise;
        promptEntity = applyContentSegment(promptEntity, {
          ref: promptRef,
          value: fullText.slice(previewOffset),
          contentRefs: [],
        });
        setHarness((prev) => ({
          loads: {},
          viewState: projectAgentTranscriptView(prev.viewState, 'main', snapshot()),
          contentRefs: promptEntity.contentRefs,
        }));
        return true;
      };
      return (
        <TranscriptDetailProvider
          load={async () => false}
          loads={harness.loads}
          contentRefs={harness.contentRefs}
          loadContent={loadContent}
        >
          <Transcript
            state={{ ...harness.viewState, contentRefs: harness.contentRefs }}
            onLoadOlder={() => Promise.resolve(false)}
            onResolveApproval={() => noopActions()}
            onAnswerQuestion={() => noopActions()}
            onDismissQuestion={() => noopActions()}
            rowActions={actions}
          />
        </TranscriptDetailProvider>
      );
    }
    const { root, container } = makeRoot();
    await renderSettled(root, <HydrationHarness />);
    expect(setHarnessState).toBeDefined();
    const row = () => container.querySelector('[data-block-id="user-um-pending-blocked"]')!;
    expect(row().querySelector('[data-row-action="copy"]')).toBeNull();
    expect(row().querySelector('[data-row-action="edit"]')).toBeNull();

    await act(async () => {
      row().querySelector<HTMLButtonElement>('[data-prompt-outcome-retry]')!.click();
    });
    expect(loadCalls).toBe(1);
    expect(readDraft(sessionId)).toBe('');
    expect(row().querySelector('[data-content-continuation="error"]')).not.toBeNull();
    expect(row().querySelector<HTMLButtonElement>('[data-prompt-outcome-retry]')!.getAttribute('aria-busy')).toBeNull();
    expect(row().querySelector<HTMLButtonElement>('[data-prompt-outcome-retry]')!.disabled).toBe(false);

    await act(async () => {
      row().querySelector<HTMLButtonElement>('[data-prompt-outcome-retry]')!.click();
    });
    expect(loadCalls).toBe(2);
    expect(readDraft(sessionId)).toBe('');
    expect(row().querySelector<HTMLButtonElement>('[data-prompt-outcome-retry]')!.getAttribute('aria-busy')).toBeNull();
    expect(row().querySelector<HTMLButtonElement>('[data-prompt-outcome-retry]')!.disabled).toBe(false);

    await act(async () => {
      row().querySelector<HTMLButtonElement>('[data-prompt-outcome-retry]')!.click();
    });
    expect(loadCalls).toBe(3);
    expect(readDraft(sessionId)).toBe('');
    expect(row().querySelector<HTMLButtonElement>('[data-prompt-outcome-retry]')!.getAttribute('aria-busy')).toBe('true');
    expect(row().querySelector<HTMLButtonElement>('[data-prompt-outcome-retry]')!.disabled).toBe(true);

    await act(async () => {
      pendingGate!.resolve();
      await pendingGate!.promise;
    });
    expect(readDraft(sessionId)).toBe(fullText);
    expect(row().querySelector<HTMLButtonElement>('[data-prompt-outcome-retry]')!.getAttribute('aria-busy')).toBeNull();
    expect(row().querySelector('[data-row-action="copy"]')).not.toBeNull();
    expect(row().querySelector('[data-row-action="edit"]')).not.toBeNull();
    expect(row().querySelector('[data-row-action="fork"]')).not.toBeNull();

    const controllerSessionId = 'session_blocked_controller_hydration';
    const { useSyncExternalStore } = await import('react');
    const controllerRef: import('@kiki/transcript').ContentRef = {
      source: { kind: 'prompt', id: 'p-ctrl-blocked' },
      path: ['content', 0, 'text'],
      revision: 'rev-ctrl-blocked',
      kind: 'text',
      offset: previewOffset,
      total: fullText.length,
    };
    let readGate: ReturnType<typeof pendingVoid> | undefined;
    const read = vi.fn()
      .mockRejectedValueOnce(new Error('Offline on initial automatic read'))
      .mockImplementationOnce(async () => {
        readGate = pendingVoid();
        await readGate.promise;
        return { ref: controllerRef, value: fullText.slice(previewOffset), contentRefs: [] };
      });
    const controller = await openBoundedController(controllerSessionId, {
      items: [{
        kind: 'marker',
        markerId: 'message-delivery:um-ctrl-blocked',
        marker: 'message.delivery',
        at: '2026-01-01T00:00:01.000Z',
        payload: { messageId: 'um-ctrl-blocked', text: fullText.slice(0, previewOffset), origin: { kind: 'user' } },
        contentRefs: [{ ...deliveryRef, source: { kind: 'marker', id: 'message-delivery:um-ctrl-blocked' } }],
      }],
      prompts: [{
        promptId: 'p-ctrl-blocked',
        userMessageId: 'um-ctrl-blocked',
        status: 'blocked',
        createdAt: '2026-01-01T00:00:01.000Z',
        finishedAt: '2026-01-01T00:00:02.000Z',
        error: 'Blocked by UserPromptSubmit hook (timed out)',
        content: [{ type: 'text', text: fullText.slice(0, previewOffset) }],
        contentRefs: [controllerRef],
      }],
      tasks: [], attachments: [], interactions: [], todos: [], meta: {},
    }, read);
    function ControllerSurface() {
      const state = useSyncExternalStore(controller.subscribe, controller.getState);
      return (
        <TranscriptDetailProvider
          controller={controller} load={async () => false} loads={state.detailLoads} contentRefs={state.contentRefs}
          loadContent={(ref) => controller.loadContentSegment('main', ref)} sessionId={controllerSessionId} agentId="main"
        >
          {transcriptEl(state, { rowActions: actions })}
        </TranscriptDetailProvider>
      );
    }
    const ctrlRoot = makeRoot();
    try {
      await renderSettled(ctrlRoot.root, <ControllerSurface />);
      await act(async () => {
        await vi.waitFor(() => expect(controller.getState().detailLoads[contentSegmentKey(controllerRef)]?.status).toBe('error'));
      });
      const ctrlRow = () => ctrlRoot.container.querySelector('[data-block-id="user-um-ctrl-blocked"]')!;
      expect(readDraft(controllerSessionId)).toBe('');
      expect(ctrlRow().querySelector('[data-row-action="copy"]')).toBeNull();
      expect(ctrlRow().querySelector('[data-row-action="edit"]')).toBeNull();

      await act(async () => {
        ctrlRow().querySelector<HTMLButtonElement>('[data-prompt-outcome-retry]')!.click();
      });
      await act(async () => {
        await vi.waitFor(() => expect(readGate).toBeDefined());
      });
      expect(readDraft(controllerSessionId)).toBe('');
      expect(ctrlRow().querySelector<HTMLButtonElement>('[data-prompt-outcome-retry]')!.getAttribute('aria-busy')).toBe('true');

      await act(async () => {
        readGate!.resolve();
        await vi.waitFor(() => expect(controller.contentRefsFor('main', { kind: 'prompt', id: 'p-ctrl-blocked' })).toEqual([]));
      });
      expect(readDraft(controllerSessionId)).toBe(fullText);
      expect(ctrlRow().querySelector('[data-row-action="copy"]')).not.toBeNull();
      expect(ctrlRow().querySelector('[data-row-action="edit"]')).not.toBeNull();
      expect(ctrlRow().querySelector('[data-row-action="fork"]')).not.toBeNull();
    } finally {
      controller.close();
    }
  });

  it('restores copy/send-again (without dead edit/fork) for an undelivered terminal prompt, hydrates standalone delivery markers, and preserves middle-part text past 1022 chars when a trailing part carries hidden presentation spans', { timeout: 30_000 }, async () => {
    const { TranscriptDetailProvider } = await import('./transcriptDetail');
    const { boundedTranscriptSnapshot, boundedEntity, readContentSegment } = await import('../test/boundedTranscriptFixture');
    const { patchTranscriptContent } = await import('@kiki/session-core/session');
    const actions: TranscriptRowActions = { disabled: false, onEditMessage: vi.fn(), onRegenerate: vi.fn(), onFork: vi.fn() };

    const steerFullText = 'STEER_START:' + 'blocked-send-now-'.repeat(180) + ':STEER_END';
    const canonicalSteerSnapshot: AgentTranscriptSnapshot = {
      items: [],
      prompts: [{
        promptId: 'p-no-delivery',
        userMessageId: 'um-no-delivery',
        status: 'blocked',
        createdAt: '2026-01-01T00:00:01.000Z',
        finishedAt: '2026-01-01T00:00:02.000Z',
        error: 'Blocked by UserPromptSubmit hook',
        content: [{ type: 'text', text: steerFullText }],
      }],
      tasks: [],
      attachments: [],
      todos: [],
      interactions: [],
      meta: {},
    };
    const steerSessionId = 'session_r1_no_delivery';
    let steerGate: ReturnType<typeof pendingVoid> | undefined;
    function SteerHarness() {
      const [snap, setSnap] = useState(() => boundedTranscriptSnapshot(canonicalSteerSnapshot, 'main'));
      const [view, setView] = useState(() =>
        projectAgentTranscriptView(createViewState(steerSessionId), 'main', boundedTranscriptSnapshot(canonicalSteerSnapshot, 'main'), { cold: true }),
      );
      const refs = snap.prompts[0]?.contentRefs;
      const loadContent = async (ref: import('@kiki/transcript').ContentRef) => {
        steerGate = pendingVoid();
        await steerGate.promise;
        let currentSnap = snap;
        let currentRef: import('@kiki/transcript').ContentRef | undefined = ref;
        while (currentRef !== undefined) {
          const segment = readContentSegment(canonicalSteerSnapshot.prompts[0]!, currentRef, false, 'main');
          currentSnap = patchTranscriptContent(currentSnap, segment);
          currentRef = segment.next;
        }
        setSnap(currentSnap);
        setView((prev) => projectAgentTranscriptView(prev, 'main', currentSnap));
        return true;
      };
      return (
        <TranscriptDetailProvider load={async () => false} loads={{}} contentRefs={refs} loadContent={loadContent}>
          <Transcript
            state={{ ...view, contentRefs: refs }}
            onLoadOlder={async () => false}
            onResolveApproval={noopActions}
            onAnswerQuestion={noopActions}
            onDismissQuestion={noopActions}
            rowActions={actions}
          />
        </TranscriptDetailProvider>
      );
    }
    const r1 = makeRoot();
    await renderSettled(r1.root, <SteerHarness />);
    const r1Row = () => r1.container.querySelector('[data-block-id="user-um-no-delivery"]')!;
    expect(r1Row().querySelector('[data-row-action="copy"]')).toBeNull();
    expect(r1Row().querySelector('[data-row-action="edit"]')).toBeNull();
    expect(r1Row().querySelector('[data-row-action="fork"]')).toBeNull();
    await act(async () => {
      r1Row().querySelector<HTMLButtonElement>('[data-prompt-outcome-retry]')!.click();
    });
    expect(readDraft(steerSessionId)).toBe('');
    expect(r1Row().querySelector<HTMLButtonElement>('[data-prompt-outcome-retry]')!.getAttribute('aria-busy')).toBe('true');
    await act(async () => {
      steerGate!.resolve();
      await steerGate!.promise;
    });
    expect(readDraft(steerSessionId)).toBe(steerFullText);
    expect(r1Row().querySelector('[data-row-action="copy"]')).not.toBeNull();
    expect(r1Row().querySelector('[data-row-action="edit"]')).toBeNull();
    expect(r1Row().querySelector('[data-row-action="fork"]')).toBeNull();

    const deliveredFailedRoot = makeRoot();
    const deliveredFailedState = projectAgentTranscriptView(
      createViewState('session_r1_delivered_failed'),
      'main',
      {
        items: [{
          kind: 'turn',
          turnId: 't-delivered-failed',
          ordinal: 1,
          state: 'failed',
          origin: { kind: 'user', payload: { promptId: 'p-delivered-failed', userMessageId: 'um-delivered-failed' } },
          prompt: 'delivered before provider error',
          promptId: 'p-delivered-failed',
          startedAt: '2026-01-01T00:00:01.000Z',
          endedAt: '2026-01-01T00:00:02.000Z',
          error: 'Upstream provider timeout',
          steps: [],
        }],
        prompts: [{
          promptId: 'p-delivered-failed',
          userMessageId: 'um-delivered-failed',
          status: 'failed',
          createdAt: '2026-01-01T00:00:01.000Z',
          finishedAt: '2026-01-01T00:00:02.000Z',
          error: 'Upstream provider timeout',
          content: [{ type: 'text', text: 'delivered before provider error' }],
        }],
        tasks: [],
        attachments: [],
        todos: [],
        interactions: [],
        meta: {},
      },
      { cold: true },
    );
    await renderSettled(
      deliveredFailedRoot.root,
      <Transcript
        state={deliveredFailedState}
        onLoadOlder={async () => false}
        onResolveApproval={noopActions}
        onAnswerQuestion={noopActions}
        onDismissQuestion={noopActions}
        rowActions={actions}
      />,
    );
    const deliveredFailedRow = deliveredFailedRoot.container.querySelector('[data-block-id="user-um-delivered-failed"]')!;
    expect(deliveredFailedRow.querySelector('[data-row-action="copy"]')).not.toBeNull();
    expect(deliveredFailedRow.querySelector('[data-row-action="edit"]')).not.toBeNull();
    expect(deliveredFailedRow.querySelector('[data-row-action="fork"]')).not.toBeNull();

    const { TranscriptWireAdapter, TranscriptFactReducer, AgentTranscript } = await import('@kiki/transcript');
    const legacyStore = new AgentTranscript('main');
    const legacyWireAdapter = new TranscriptWireAdapter('main');
    const legacyReducer = new TranscriptFactReducer(legacyStore);
    const legacyRecords = [
      {
        type: 'turn.started',
        time: 1_767_225_600_000,
        turnId: 0,
      },
      {
        type: 'turn.prompt',
        time: 1_767_225_600_050,
        turnId: 0,
        promptId: 'p-prior-turn',
        userMessageId: 'um-prior-turn',
        content: [{ type: 'text', text: 'initial completed turn' }],
        origin: { kind: 'user' },
      },
      {
        type: 'context.append_message',
        time: 1_767_225_600_100,
        delivery: { deliveryId: 'd-prior', turnId: 0, deliveredAt: '2026-01-01T00:00:00.100Z' },
        message: {
          id: 'um-prior-turn',
          role: 'user',
          content: [{ type: 'text', text: 'initial completed turn' }],
          toolCalls: [],
          origin: { kind: 'user' },
        },
      },
      {
        type: 'turn.ended',
        time: 1_767_225_600_500,
        turnId: 0,
        reason: 'completed',
      },
      {
        type: 'prompt.enqueued',
        time: 1_767_225_601_000,
        promptId: 'p-legacy-blocked-delivery',
        userMessageId: 'um-legacy-blocked-delivery',
        content: [{ type: 'text', text: 'legacy hook-blocked message written to context before fix' }],
        origin: { kind: 'user' },
      },
      {
        type: 'prompt.submitted',
        time: 1_767_225_601_100,
        promptId: 'p-legacy-blocked-delivery',
        userMessageId: 'um-legacy-blocked-delivery',
        content: [{ type: 'text', text: 'legacy hook-blocked message written to context before fix' }],
        origin: { kind: 'user' },
      },
      {
        type: 'context.append_message',
        time: 1_767_225_601_200,
        message: {
          id: 'um-legacy-blocked-delivery',
          role: 'user',
          content: [{ type: 'text', text: 'legacy hook-blocked message written to context before fix' }],
          toolCalls: [],
          origin: { kind: 'user' },
        },
      },
      {
        type: 'prompt.completed',
        time: 1_767_225_601_300,
        promptId: 'p-legacy-blocked-delivery',
        userMessageId: 'um-legacy-blocked-delivery',
        reason: 'blocked',
      },
      {
        type: 'context.append_message',
        time: 1_767_225_601_400,
        message: {
          id: 'hook-msg-legacy',
          role: 'assistant',
          content: [{ type: 'text', text: '<hook_result hook_event="UserPromptSubmit">\nBlocked by UserPromptSubmit hook (legacy)\n</hook_result>' }],
          toolCalls: [],
          origin: { kind: 'hook_result', event: 'UserPromptSubmit', blocked: true },
        },
      },
    ];
    for (const record of legacyRecords) {
      legacyReducer.apply(legacyWireAdapter.add(record));
    }
    legacyReducer.apply(legacyWireAdapter.finish());
    const legacySnapshot = legacyStore.snapshot();
    expect(legacySnapshot.items.some((item) => item.kind === 'marker' && item.marker === 'message.delivery' && item.markerId === 'message-delivery:um-legacy-blocked-delivery')).toBe(true);
    const legacyState = projectAgentTranscriptView(
      createViewState('session_r1_legacy_blocked_delivery'),
      'main',
      legacySnapshot,
      { cold: true },
    );
    const legacyUser = legacyState.blocks.find(
      (block) => block.kind === 'user' && block.userMessageId === 'um-legacy-blocked-delivery',
    );
    expect(legacyUser).toMatchObject({
      kind: 'user',
      userMessageId: 'um-legacy-blocked-delivery',
      turnId: undefined,
      promptOutcome: {
        status: 'blocked',
        delivered: false,
        inHistory: true,
        error: 'Blocked by UserPromptSubmit hook (legacy)',
      },
    });
    const legacyRoot = makeRoot();
    await renderSettled(
      legacyRoot.root,
      <Transcript
        state={legacyState}
        onLoadOlder={async () => false}
        onResolveApproval={noopActions}
        onAnswerQuestion={noopActions}
        onDismissQuestion={noopActions}
        rowActions={actions}
      />,
    );
    const legacyRow = legacyRoot.container.querySelector('[data-block-id="user-um-legacy-blocked-delivery"]')!;
    expect(legacyRow.querySelector('[data-row-action="copy"]')).not.toBeNull();
    expect(legacyRow.querySelector('[data-row-action="edit"]')).not.toBeNull();
    expect(legacyRow.querySelector('[data-row-action="fork"]')).not.toBeNull();
    expect(legacyRow.querySelector('[data-prompt-outcome-retry]')).not.toBeNull();

    const deliveryFullText = 'MAILBOX_START:' + 'standalone-delivery-'.repeat(160) + ':MAILBOX_END';
    const canonicalDeliverySnapshot: AgentTranscriptSnapshot = {
      items: [{
        kind: 'marker',
        markerId: 'message-delivery:um-standalone-delivery',
        marker: 'message.delivery',
        at: '2026-01-01T00:00:05.000Z',
        payload: {
          messageId: 'um-standalone-delivery',
          text: deliveryFullText,
          origin: { kind: 'user' },
        },
      }],
      prompts: [],
      tasks: [],
      attachments: [],
      todos: [],
      interactions: [],
      meta: {},
    };
    const { useSyncExternalStore } = await import('react');
    const boundedDelivery = boundedTranscriptSnapshot(canonicalDeliverySnapshot, 'main');
    const deliveryController = await openBoundedController(
      'session_r2_delivery',
      boundedDelivery,
      async ({ ref }) => readContentSegment(canonicalDeliverySnapshot.items[0]!, ref, false, 'main'),
    );
    function DeliverySurface() {
      const state = useSyncExternalStore(deliveryController.subscribe, deliveryController.getState);
      return (
        <TranscriptDetailProvider
          controller={deliveryController} load={async () => false} loads={state.detailLoads} contentRefs={state.contentRefs}
          loadContent={(ref) => deliveryController.loadContentSegment('main', ref)} sessionId="session_r2_delivery" agentId="main"
        >
          {transcriptEl(state, { rowActions: actions })}
        </TranscriptDetailProvider>
      );
    }
    const r2 = makeRoot();
    try {
      await renderSettled(r2.root, <DeliverySurface />);
      await act(async () => {
        await vi.waitFor(() =>
          expect(deliveryController.contentRefsFor('main', { kind: 'marker', id: 'message-delivery:um-standalone-delivery' })).toEqual([]),
        );
      });
      const r2Row = r2.container.querySelector('[data-block-id="user-um-standalone-delivery"]')!;
      expect(r2Row.textContent).toContain('MAILBOX_START:');
      expect(r2Row.textContent).toContain(':MAILBOX_END');
      expect(r2Row.querySelector('[data-row-action="copy"]')).not.toBeNull();
      expect(r2Row.querySelector('[data-row-action="edit"]')).not.toBeNull();
      expect(r2Row.querySelector('[data-row-action="fork"]')).not.toBeNull();
    } finally {
      deliveryController.close();
    }

    const middleBefore1022 = 'M'.repeat(1022);
    const middleProtectedWindow = 'VISIBLE_AFTER_1022_MUST_NOT_BE_EATEN';
    const hugeMiddle = middleBefore1022 + middleProtectedWindow + '_TAIL_'.repeat(90_000);
    const nonRangeMiddle = middleBefore1022 + middleProtectedWindow + '_TAIL_'.repeat(500);
    const hiddenTrailingContext = '<context_hidden_block>' + 'X'.repeat(60) + '</context_hidden_block>';
    const canonicalHydrateSnapshot: AgentTranscriptSnapshot = {
      items: [],
      prompts: [{
        promptId: 'p-multipart-hydrate',
        userMessageId: 'um-multipart-hydrate',
        status: 'blocked',
        createdAt: '2026-01-01T00:00:08.000Z',
        finishedAt: '2026-01-01T00:00:09.000Z',
        error: 'Blocked by UserPromptSubmit hook',
        content: [
          { type: 'text', text: 'SHORT_PREFIX_HYDRATE' },
          { type: 'text', text: nonRangeMiddle },
          {
            type: 'text',
            text: `${hiddenTrailingContext}SHORT_SUFFIX_HYDRATE`,
            presentation: {
              spans: [{ start: 0, end: hiddenTrailingContext.length, kind: 'context' }],
            },
          },
        ],
      }],
      tasks: [],
      attachments: [],
      todos: [],
      interactions: [],
      meta: {},
    };
    const canonicalHydratePrompt = canonicalHydrateSnapshot.prompts[0]!;
    const boundedHydratePrompt = boundedEntity(
      canonicalHydratePrompt,
      { kind: 'prompt', id: canonicalHydratePrompt.promptId },
      undefined,
      'main',
    );
    expect(boundedHydratePrompt.contentRefs?.[0]?.offset).toBe(1022);
    const hydrateController = await openBoundedController(
      'session_r3_hydrate',
      { ...canonicalHydrateSnapshot, prompts: [boundedHydratePrompt] },
      async ({ ref, range }) => readContentSegment(canonicalHydratePrompt, ref, range, 'main'),
    );
    function HydrateMultiPartSurface() {
      const state = useSyncExternalStore(hydrateController.subscribe, hydrateController.getState);
      return (
        <TranscriptDetailProvider
          controller={hydrateController} load={async () => false} loads={state.detailLoads} contentRefs={state.contentRefs}
          loadContent={(ref) => hydrateController.loadContentSegment('main', ref)} sessionId="session_r3_hydrate" agentId="main"
        >
          {transcriptEl(state, { rowActions: actions })}
        </TranscriptDetailProvider>
      );
    }
    const r3Hydrate = makeRoot();
    try {
      await renderSettled(r3Hydrate.root, <HydrateMultiPartSurface />);
      await act(async () => {
        await vi.waitFor(() =>
          expect(hydrateController.contentRefsFor('main', { kind: 'prompt', id: canonicalHydratePrompt.promptId })).toEqual([]),
        );
      });
      await vi.waitFor(() => {
        const hydrateText = r3Hydrate.container.querySelector('[data-block-id="user-um-multipart-hydrate"]')?.textContent;
        expect(hydrateText).toContain('SHORT_PREFIX_HYDRATE');
        expect(hydrateText).toContain(middleProtectedWindow);
        expect(hydrateText).toContain('SHORT_SUFFIX_HYDRATE');
        expect(hydrateText).not.toContain('<context_hidden_block>');
      });
    } finally {
      hydrateController.close();
    }

    const canonicalMultiPartSnapshot: AgentTranscriptSnapshot = {
      items: [],
      prompts: [{
        promptId: 'p-multipart-range',
        userMessageId: 'um-multipart-range',
        status: 'blocked',
        createdAt: '2026-01-01T00:00:10.000Z',
        finishedAt: '2026-01-01T00:00:11.000Z',
        error: 'Blocked by UserPromptSubmit hook',
        content: [
          { type: 'text', text: 'SHORT_PREFIX_SEGMENT' },
          {
            type: 'text',
            text: hugeMiddle,
            presentation: {
              spans: [{ start: hugeMiddle.length + 10, end: hugeMiddle.length + 50, kind: 'context' }],
            },
          },
          {
            type: 'text',
            text: `${hiddenTrailingContext}SHORT_SUFFIX_SEGMENT`,
            presentation: {
              spans: [{ start: 0, end: hiddenTrailingContext.length, kind: 'context' }],
            },
          },
        ],
      }],
      tasks: [],
      attachments: [],
      todos: [],
      interactions: [],
      meta: {},
    };
    const canonicalMultiPartPrompt = canonicalMultiPartSnapshot.prompts[0]!;
    const boundedMultiPartPrompt = boundedEntity(
      canonicalMultiPartPrompt,
      { kind: 'prompt', id: canonicalMultiPartPrompt.promptId },
      undefined,
      'main',
    );
    const boundedMultiPartSnapshot: AgentTranscriptSnapshot = {
      ...canonicalMultiPartSnapshot,
      prompts: [boundedMultiPartPrompt],
    };
    const multiPartState = projectAgentTranscriptView(
      createViewState('session_r3_multipart'),
      'main',
      boundedMultiPartSnapshot,
      { cold: true },
    );
    const rangeRef = boundedMultiPartSnapshot.prompts[0]!.contentRefs!.find(
      (candidate) => candidate.path[0] === 'content' && candidate.path[1] === 1 && candidate.path[2] === 'text',
    )!;
    expect(rangeRef).toBeDefined();
    expect(rangeRef.offset).toBe(1022);
    const rangeController = await openBoundedController(
      'session_r3_multipart',
      boundedMultiPartSnapshot,
      async ({ ref, range }) => readContentSegment(canonicalMultiPartSnapshot.prompts[0]!, ref, range, 'main'),
    );
    const r3 = makeRoot();
    try {
      await renderSettled(
        r3.root,
        <TranscriptDetailProvider controller={rangeController} load={async () => false} loads={{}} contentRefs={[rangeRef]} sessionId="session_r3_multipart" agentId="main">
          {transcriptEl({ ...multiPartState, contentRefs: [rangeRef] }, { rowActions: actions })}
        </TranscriptDetailProvider>,
      );
      await act(async () => {
        await vi.waitFor(() => {
          expect(r3.container.querySelector('[data-content-range-text]')?.textContent).toContain(middleProtectedWindow);
        });
      });
      const r3Row = r3.container.querySelector('[data-block-id="user-um-multipart-range"]')!;
      const textContent = r3Row.textContent ?? '';
      const prefixIdx = textContent.indexOf('SHORT_PREFIX_SEGMENT');
      const middleIdx = textContent.indexOf(middleProtectedWindow);
      const suffixIdx = textContent.indexOf('SHORT_SUFFIX_SEGMENT');
      expect(prefixIdx).toBeGreaterThanOrEqual(0);
      expect(middleIdx).toBeGreaterThan(prefixIdx);
      expect(suffixIdx).toBeGreaterThan(middleIdx);
      expect(textContent).not.toContain('<context_hidden_block>');
      expect(r3Row.querySelectorAll('[data-content-range-text]')).toHaveLength(1);
    } finally {
      rangeController.close();
    }
  });

  it('positions the next row in the same resize delivery instead of a later animation frame', async () => {
    const { root, container } = makeRoot();
    await renderSettled(root, virtualTranscript(transcriptState([
      userBlock({ id: 'growing-user', text: 'long message' }),
      assistantBlock('next-reply', 'must stay below the user message'),
    ])));
    await settleVirtualizer();
    const first = container.querySelector<HTMLElement>('[data-transcript-virtual-item][data-index="0"]')!;
    const second = container.querySelector<HTMLElement>('[data-transcript-virtual-item][data-index="1"]')!;
    act(() => {
      resizeElement(first, 900);
      expect(virtualItemStart(second)).toBe(virtualItemStart(first) + 900 + 16);
      resizeElement(first, 120);
      expect(virtualItemStart(second)).toBe(virtualItemStart(first) + 120 + 16);
    });
  });

  it('keeps an end-anchored viewport pinned when the streaming last row grows past the estimate', async () => {
    // The regression behind the user-bubble overlap: during a streaming turn
    // the last row grows from the 120px estimate to its real height. The
    // fork's re-measure rule skips the compensation for a row that spans the
    // fold, and its virtual wasAtEnd gate reads the stale estimate — so the
    // end anchor was lost the first time the viewport rested below a growing
    // block, and every later append (the next user bubble included) drew
    // below the fold. The DOM-distance predicate re-asserts the anchor.
    const { root, container } = makeRoot();
    await renderSettled(root, virtualTranscript(transcriptState([
      userBlock({ id: 'stream-user', text: 'the prompt' }),
      assistantBlock('stream-reply', 'the growing answer'),
    ])));
    await settleVirtualizer();
    const scroll = container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
    // Anchor at the end, as the initial scrollToEnd leaves it.
    await setTranscriptScroll(scroll, scroll.scrollHeight - scroll.clientHeight);
    await settleVirtualizer();
    expect(transcriptDistanceFromEnd(scroll)).toBeLessThanOrEqual(80);

    // The streaming row grows past the estimate (120 → 515) while the turn
    // runs; the viewport must stay pinned at the end.
    const replyItem = container.querySelector<HTMLElement>(
      '[data-block-id="stream-reply"]',
    )!.closest<HTMLElement>('[data-transcript-virtual-item]')!;
    act(() => {
      resizeElement(replyItem, 515);
    });
    await settleVirtualizer();
    expect(transcriptDistanceFromEnd(scroll)).toBeLessThanOrEqual(80);

    // A later append (the turn's next user bubble) follows the growth.
    const appended = userBlock({ id: 'stream-user-2', text: 'the steer' });
    await renderSettled(root, virtualTranscript(transcriptState([
      userBlock({ id: 'stream-user', text: 'the prompt' }),
      assistantBlock('stream-reply', 'the growing answer'),
      appended,
    ])));
    await settleVirtualizer();
    expect(transcriptDistanceFromEnd(scroll)).toBeLessThanOrEqual(80);
    expect(container.querySelector('[data-block-id="stream-user-2"]')).not.toBeNull();
  });

  it('remeasures a returning row before positioning its successor', async () => {
    const first = assistantBlock('returning-first', 'first');
    const second = assistantBlock('returning-second', 'second');
    const { root, container } = makeRoot();
    await renderSettled(root, virtualTranscript(transcriptState([first, second])));
    await renderSettled(root, virtualTranscript(transcriptState([second])));
    blockHeights.set('returning-first', 180);
    try {
      await renderSettled(root, virtualTranscript(transcriptState([first, second])));
      const firstItem = container.querySelector<HTMLElement>('[data-block-id="returning-first"]')!
        .closest<HTMLElement>('[data-transcript-virtual-item]')!;
      const secondItem = container.querySelector<HTMLElement>('[data-block-id="returning-second"]')!
        .closest<HTMLElement>('[data-transcript-virtual-item]')!;
      expect(virtualItemStart(secondItem)).toBe(virtualItemStart(firstItem) + 180 + 16);
    } finally {
      blockHeights.delete('returning-first');
    }
  });

  it('falls back to offsetHeight when a resize entry lacks borderBoxSize', async () => {
    const { root, container } = makeRoot();
    await renderSettled(root, virtualTranscript(transcriptState([
      assistantBlock('legacy-first', 'first'),
      assistantBlock('legacy-second', 'second'),
    ])));
    await settleVirtualizer();
    const firstItem = container.querySelector<HTMLElement>('[data-block-id="legacy-first"]')!
      .closest<HTMLElement>('[data-transcript-virtual-item]')!;
    const secondItem = container.querySelector<HTMLElement>('[data-block-id="legacy-second"]')!
      .closest<HTMLElement>('[data-transcript-virtual-item]')!;
    act(() => {
      elementHeights.set(firstItem, 150);
      for (const observer of resizeObservers) observer.triggerWithoutBorderBoxSize(firstItem);
    });
    expect(virtualItemStart(secondItem)).toBe(virtualItemStart(firstItem) + 150 + 16);
  });

  it('keeps the mounted block DOM bounded for a large transcript', async () => {
    const blocks = virtualBlocks(1000);
    const { root, container } = makeRoot();
    await renderSettled(root, virtualTranscript(transcriptState(blocks)));

    const rows = container.querySelectorAll('[data-block-id]');
    expect(rows.length).toBeLessThan(24);
    expect(container.querySelector('[data-block-id="block-0"]')).toBeNull();
    expect(container.querySelector('[data-block-id="block-999"]')).not.toBeNull();
  });

  it('keeps an inline edit draft mounted while scrolling away and back', { timeout: 30_000 }, async () => {
    const rowActions: TranscriptRowActions = {
      disabled: false,
      onEditMessage: () => undefined,
      onRegenerate: () => undefined,
      onFork: () => undefined,
    };
    const edited = userBlock({
      id: 'user-edit-pinned',
      text: 'original draft',
      userMessageId: 'edit-pinned',
    });
    const state = transcriptState([...virtualBlocks(100, 'edit-history'), edited]);
    const { root, container } = makeRoot();
    await renderSettled(root, interactiveVirtualTranscript(state, { rowActions }), true);
    const scroll = container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
    const row = container.querySelector<HTMLElement>('[data-block-id="user-edit-pinned"]')!;

    await act(async () => { click(row.querySelector('[data-row-action="edit"]')!); });
    await settleVirtualizer();
    const input = composerInput(row.querySelector('[data-edit-editor]')!);
    expect(input.value).toBe('original draft');
    await act(async () => { setComposerInputValue(input, 'draft survives virtualization'); });

    await setTranscriptScroll(scroll, 0);
    await settleVirtualizer();
    expect(container.querySelector('[data-block-id="user-edit-pinned"]')).toBe(row);
    await setTranscriptScroll(scroll, scroll.scrollHeight - scroll.clientHeight);
    await settleVirtualizer();
    expect(composerInput(row.querySelector('[data-edit-editor]')!)).toBe(input);
    expect(input.value).toBe('draft survives virtualization');
  });

  it('keeps question selections mounted while scrolling away and back', async () => {
    const question = virtualQuestionBlock();
    const state = transcriptState([...virtualBlocks(100, 'question-history'), question]);
    const { root, container } = makeRoot();
    await renderSettled(root, interactiveVirtualTranscript(state));
    const scroll = container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
    const row = container.querySelector<HTMLElement>('[data-block-id="question-q1"]')!;
    const option = row.querySelector<HTMLButtonElement>('button[aria-pressed]')!;

    await act(async () => { click(option); });
    expect(option.getAttribute('aria-pressed')).toBe('true');
    await setTranscriptScroll(scroll, 0);
    await settleVirtualizer();
    expect(container.querySelector('[data-block-id="question-q1"]')).toBe(row);
    await setTranscriptScroll(scroll, scroll.scrollHeight - scroll.clientHeight);
    await settleVirtualizer();
    expect(row.querySelector('button[aria-pressed="true"]')).toBe(option);
  });

  it('keeps submitting approvals and questions mounted without reopening submission', async () => {
    const approvalPending = pendingVoid();
    const questionPending = pendingVoid();
    const onResolveApproval = vi.fn(() => approvalPending.promise);
    const onAnswerQuestion = vi.fn(() => questionPending.promise);
    const state = transcriptState([
      ...virtualBlocks(100, 'submit-history'),
      virtualApprovalBlock(),
      virtualQuestionBlock(),
    ]);
    const { root, container } = makeRoot();
    await renderSettled(root, interactiveVirtualTranscript(state, {
      onResolveApproval,
      onAnswerQuestion,
    }));
    const scroll = container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
    const approvalRow = container.querySelector<HTMLElement>('[data-block-id="approval-a1"]')!;
    const questionRow = container.querySelector<HTMLElement>('[data-block-id="question-q1"]')!;
    const approvalSubmit = [...approvalRow.querySelectorAll<HTMLButtonElement>('button')]
      .find((button) => button.textContent?.includes('Approve') === true)!;
    const remember = approvalRow.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    const questionOption = questionRow.querySelector<HTMLButtonElement>('button[aria-pressed]')!;
    await act(async () => {
      remember.click();
      click(questionOption);
    });
    const questionSubmit = [...questionRow.querySelectorAll<HTMLButtonElement>('button')]
      .find((button) => button.textContent?.includes('Submit') === true)!;

    await act(async () => {
      click(approvalSubmit);
      click(questionSubmit);
    });
    expect(onResolveApproval).toHaveBeenCalledTimes(1);
    expect(onResolveApproval).toHaveBeenCalledWith('approval-a1', 'approved', 'session', undefined);
    expect(onAnswerQuestion).toHaveBeenCalledTimes(1);
    expect(approvalSubmit.disabled).toBe(true);
    expect(questionSubmit.disabled).toBe(true);

    await setTranscriptScroll(scroll, 0);
    await settleVirtualizer();
    expect(container.querySelector('[data-block-id="approval-a1"]')).toBe(approvalRow);
    expect(container.querySelector('[data-block-id="question-q1"]')).toBe(questionRow);
    expect(remember.checked).toBe(true);
    await setTranscriptScroll(scroll, scroll.scrollHeight - scroll.clientHeight);
    await settleVirtualizer();
    approvalSubmit.click();
    questionSubmit.click();
    expect(onResolveApproval).toHaveBeenCalledTimes(1);
    expect(onAnswerQuestion).toHaveBeenCalledTimes(1);

    await act(async () => {
      approvalPending.resolve();
      questionPending.resolve();
      await Promise.all([approvalPending.promise, questionPending.promise]);
    });
  });

  describe.each(['main', 'child-agent'] as const)('paging, anchor and reset (%s)', (agentId) => {
  it('follows append only while the viewport was already at the end', async () => {
    const initial = virtualBlocks(120);
    const { root, container } = makeRoot();
    await renderSettled(root, virtualTranscript(transcriptState(initial), undefined, agentId));
    const scroll = container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
    await setTranscriptScroll(scroll, scroll.scrollHeight - scroll.clientHeight);

    await renderSettled(root, virtualTranscript(transcriptState([...initial, assistantBlock('append-1', 'latest')]), undefined, agentId));
    await settleVirtualizer();
    expect(transcriptDistanceFromEnd(scroll)).toBe(0);

    await setTranscriptScroll(scroll, scroll.scrollTop - 500);
    const readingTop = scroll.scrollTop;
    await renderSettled(
      root,
      virtualTranscript(transcriptState([...initial, assistantBlock('append-1', 'latest'), assistantBlock('append-2', 'newer')]), undefined, agentId),
    );
    await settleVirtualizer();
    expect(scroll.scrollTop).toBe(readingTop);
  });

  it('marks the jump pill when a row arrives after the reader left the end, without moving them, until they are back', async () => {
    const initial = virtualBlocks(120);
    const { root, container } = makeRoot();
    await renderSettled(root, virtualTranscript(transcriptState(initial), undefined, agentId));
    const scroll = container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
    const pill = () => container.querySelector<HTMLButtonElement>('[data-jump-to-latest]');
    await setTranscriptScroll(scroll, scroll.scrollHeight - scroll.clientHeight);
    await settleVirtualizer();
    expect(pill()).toBeNull();

    await setTranscriptScroll(scroll, scroll.scrollTop - 500);
    await settleJumpPillHysteresis();
    expect(pill()).not.toBeNull();
    expect(pill()!.dataset['jumpHasNew']).toBeUndefined();
    expect(pill()!.getAttribute('aria-label')).toBeNull();

    const readingTop = scroll.scrollTop;
    await renderSettled(root, virtualTranscript(transcriptState([...initial, assistantBlock('arrived', 'newer')]), undefined, agentId));
    await settleVirtualizer();
    expect(scroll.scrollTop).toBe(readingTop);
    expect(pill()!.dataset['jumpHasNew']).toBe('true');
    expect(pill()!.getAttribute('aria-label')).toBe('Jump to latest — new content below');

    await setTranscriptScroll(scroll, scroll.scrollHeight - scroll.clientHeight);
    expect(pill()).toBeNull();
    await setTranscriptScroll(scroll, scroll.scrollTop - 500);
    await settleJumpPillHysteresis();
    expect(pill()).not.toBeNull();
    expect(pill()!.dataset['jumpHasNew']).toBeUndefined();
  });

  it('keeps the same reading anchor when older blocks prepend', async () => {
    const current = virtualBlocks(160, 'current');
    const { root, container } = makeRoot();
    await renderSettled(root, virtualTranscript(transcriptState(current), undefined, agentId));
    const scroll = container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
    await settleVirtualizer();
    await setTranscriptScroll(scroll, 6000);
    const before = currentVirtualAnchor(container);

    await renderSettled(
      root,
      virtualTranscript(transcriptState([...virtualBlocks(20, 'older'), ...current]), undefined, agentId),
    );
    await settleVirtualizer();
    const after = currentVirtualAnchor(container);
    expect(after.blockId).toBe(before.blockId);
    expect(after.offset).toBe(before.offset);
  });

  it('keeps the visible block inset when the older-page top edge moves to a prepended row', async () => {
    let topEdgeInset = 62.59375;
    let postPrependInset = 0;
    let lateLayout: ReturnType<typeof setTimeout> | undefined;
    const original = HTMLElement.prototype.getBoundingClientRect;
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const scroll = this.closest<HTMLElement>('[data-transcript-scroll]');
      const row = this.closest<HTMLElement>('[data-transcript-virtual-item]');
      if (scroll === null) return original.call(this);
      const inset = this.hasAttribute('data-block-id') ? row?.dataset['index'] === '0' ? topEdgeInset : postPrependInset : 0;
      const top = row === null ? 0 : virtualItemStart(row) - scroll.scrollTop + inset;
      const height = row === null ? scroll.clientHeight : row.offsetHeight;
      return { x: 0, y: top, top, bottom: top + height, left: 0, right: 760, width: 760, height, toJSON: () => ({}) };
    });
    try {
      const current = virtualBlocks(100, 'reading');
      const state = { ...transcriptState(current), hasMoreHistory: true };
      const pending = pendingVoid();
      const onLoadOlder = vi.fn(async () => { await pending.promise; return true; });
      const { root, container } = makeRoot();
      await renderSettled(root, virtualTranscript(state, onLoadOlder, agentId));
      const scroll = container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
      await settleVirtualizer();
      await setTranscriptScroll(scroll, 32);
      await settleVirtualizer();
      await act(async () => { scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true })); });
      await setTranscriptScroll(scroll, 0);
      topEdgeInset += 25.59375;
      await settleVirtualizer();
      const block = container.querySelector<HTMLElement>('[data-block-id="reading-0"]')!;
      const before = block.getBoundingClientRect().top;
      await renderSettled(root, virtualTranscript({ ...state, blocks: [...virtualBlocks(20, 'older'), ...current] }, onLoadOlder, agentId));
      await act(async () => {
        pending.resolve();
        lateLayout = setTimeout(() => { postPrependInset = -28; }, 32);
      });
      await settleReadingFrames();
      expect(onLoadOlder).toHaveBeenCalledTimes(1);
      expect(container.querySelector<HTMLElement>('[data-block-id="reading-0"]')!.getBoundingClientRect().top).toBeCloseTo(before, 0);
    } finally {
      clearTimeout(lateLayout);
      rect.mockRestore();
    }
  });

  it('freezes the measured anchor when a page changes content without replacing the first row key', async () => {
    let inset = 62.59375;
    const original = HTMLElement.prototype.getBoundingClientRect;
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const scroll = this.closest<HTMLElement>('[data-transcript-scroll]');
      const row = this.closest<HTMLElement>('[data-transcript-virtual-item]');
      if (scroll === null) return original.call(this);
      const top = row === null ? 0 : virtualItemStart(row) - scroll.scrollTop + (this.hasAttribute('data-block-id') ? inset : 0);
      const height = row === null ? scroll.clientHeight : row.offsetHeight;
      return { x: 0, y: top, top, bottom: top + height, left: 0, right: 760, width: 760, height, toJSON: () => ({}) };
    });
    try {
      const current = virtualBlocks(100, 'same-first');
      const state = { ...transcriptState(current), hasMoreHistory: true };
      const pending = pendingVoid();
      const onLoadOlder = vi.fn(async () => { await pending.promise; return true; });
      const { root, container } = makeRoot();
      await renderSettled(root, virtualTranscript(state, onLoadOlder, agentId));
      const scroll = container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
      await settleVirtualizer();
      await setTranscriptScroll(scroll, 120);
      await settleVirtualizer();
      const top = scroll.getBoundingClientRect().top;
      const rows = [...container.querySelectorAll<HTMLElement>('[data-transcript-virtual-item]')];
      const row = rows.find(row => row.getBoundingClientRect().top <= top && row.getBoundingClientRect().bottom > top)
        ?? rows.filter(row => row.getBoundingClientRect().top >= top).toSorted((left, right) => left.getBoundingClientRect().top - right.getBoundingClientRect().top)[0]!;
      const key = row.querySelector<HTMLElement>('[data-block-id]')!.dataset['blockId'];
      const selected = () => [...container.querySelectorAll<HTMLElement>('[data-block-id]')].find(block => block.dataset['blockId'] === key)!;
      const before = selected().getBoundingClientRect().top;
      await act(async () => { scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true })); });
      inset = 18;
      await renderSettled(root, virtualTranscript({ ...state, blocks: [current[0]!, ...virtualBlocks(20, 'within-turn'), ...current.slice(1)] }, onLoadOlder, agentId));
      await settleVirtualizer();
      await act(async () => { pending.resolve(); });
      await settleReadingFrames();
      expect(selected().getBoundingClientRect().top).toBeCloseTo(before, 0);
    } finally { rect.mockRestore(); }
  });

  it('starts one bounded prefetch run before the reader reaches the loaded edge; the next run needs a new gesture', async () => {
    const onLoadOlder = vi.fn(async () => true);
    const { root, container } = makeRoot();
    await renderSettled(root, virtualTranscript({ ...transcriptState(virtualBlocks(100)), hasMoreHistory: true }, onLoadOlder, agentId));
    const scroll = container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
    await settleVirtualizer();
    await setTranscriptScroll(scroll, scroll.clientHeight);
    expect(onLoadOlder).not.toHaveBeenCalled();
    // These pages bring nothing to read, so the reader stays near the top and
    // the run goes on by itself: the gesture's page plus four, then it stops.
    await act(async () => { scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true })); });
    await settleReadingFrames();
    expect(onLoadOlder).toHaveBeenCalledTimes(5);
    await settleReadingFrames();
    expect(onLoadOlder).toHaveBeenCalledTimes(5);
    await act(async () => { scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true })); });
    await settleReadingFrames();
    expect(onLoadOlder).toHaveBeenCalledTimes(10);
  });

  it('keeps loading undersized pages after one gesture until the reader has enough above them', async () => {
    let state = { ...transcriptState(virtualBlocks(100, 'small-page')), hasMoreHistory: true };
    const { root, container } = makeRoot();
    // Two one-row pages leave the reader within the prefetch distance of the
    // top; the third page puts enough above them.
    const sizes = [1, 1, 10];
    let pages = 0;
    const onLoadOlder = vi.fn(async () => {
      const size = sizes[pages] ?? 10;
      pages += 1;
      state = { ...state, blocks: [...virtualBlocks(size, `page-${pages}`), ...state.blocks] };
      await renderSettled(root, virtualTranscript(state, onLoadOlder, agentId));
      return true;
    });
    await renderSettled(root, virtualTranscript(state, onLoadOlder, agentId));
    const scroll = container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
    await settleVirtualizer();
    await setTranscriptScroll(scroll, 0);
    await act(async () => { scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true })); });
    for (let tick = 0; tick < 4; tick += 1) await settleReadingFrames();
    expect(onLoadOlder).toHaveBeenCalledTimes(3);
    expect(scroll.scrollTop).toBeGreaterThanOrEqual(scroll.clientHeight * 1.5);
    await settleReadingFrames();
    expect(onLoadOlder).toHaveBeenCalledTimes(3);
  });

  it('continues loading older pages across one large upward wheel gesture without teleporting to byte zero and cancels on downward wheel', async () => {
    let loadedPages = 0;
    let state = { ...transcriptState(virtualBlocks(10, 'tail-10')), hasMoreHistory: true };
    const { root, container } = makeRoot();
    const onLoadOlder = vi.fn(async (signal?: AbortSignal) => {
      if (signal?.aborted) return false;
      loadedPages += 1;
      state = loadedPages === 1
        ? {
            ...state,
            blocks: [userBlock({ id: 'tail-opening', text: 'recovered opening' }), ...state.blocks],
            hasMoreHistory: true,
          }
        : {
            ...state,
            blocks: [...virtualBlocks(4, `older-${11 - loadedPages}`), ...state.blocks],
            hasMoreHistory: loadedPages < 10,
          };
      await renderSettled(root, virtualTranscript(state, onLoadOlder, agentId));
      return true;
    });
    await renderSettled(root, virtualTranscript(state, onLoadOlder, agentId));
    const scroll = container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
    await settleVirtualizer();
    await setTranscriptScroll(scroll, 200);
    await settleVirtualizer();
    await act(async () => {
      scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: -50_000, bubbles: true }));
      scroll.scrollTop = 0;
      scroll.dispatchEvent(new Event('scroll'));
    });
    for (let tick = 0; tick < 24 && loadedPages < 5; tick += 1) {
      await settleReadingFrames();
    }
    await settleReadingFrames();
    expect(loadedPages).toBeGreaterThanOrEqual(5);
    expect(loadedPages).toBeLessThan(10);
    expect(container.querySelector('[data-block-id="older-6-0"]')).not.toBeNull();
    expect(container.querySelector('[data-block-id="older-1-0"]')).toBeNull();

    let resolveSecond!: (value: boolean) => void;
    let secondSignal: AbortSignal | undefined;
    const cancelableState = { ...transcriptState(virtualBlocks(10, 'cancel-tail')), hasMoreHistory: true, transcriptResetVersion: 1 };
    let cancelableLoaded = 0;
    const onLoadCancelable = vi.fn((signal?: AbortSignal) => {
      cancelableLoaded += 1;
      secondSignal = signal;
      if (cancelableLoaded === 1) {
        return renderSettled(
          root,
          virtualTranscript(
            { ...cancelableState, blocks: [...virtualBlocks(5, 'cancel-older-1'), ...cancelableState.blocks] },
            onLoadCancelable,
            agentId,
          ),
        ).then(() => true);
      }
      return new Promise<boolean>((resolve) => { resolveSecond = resolve; });
    });
    await renderSettled(root, virtualTranscript({ ...cancelableState, transcriptResetVersion: 1 }, onLoadCancelable, agentId));
    await settleVirtualizer();
    await setTranscriptScroll(scroll, 200);
    await settleVirtualizer();
    await act(async () => {
      scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: -50_000, bubbles: true }));
      scroll.scrollTop = 0;
      scroll.dispatchEvent(new Event('scroll'));
    });
    for (let tick = 0; tick < 8 && cancelableLoaded < 2; tick += 1) {
      await settleReadingFrames();
    }
    expect(cancelableLoaded).toBe(2);
    await act(async () => {
      scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: 200, bubbles: true }));
    });
    expect(secondSignal?.aborted).toBe(true);
    await act(async () => { resolveSecond(true); });
    await settleReadingFrames();
    expect(cancelableLoaded).toBe(2);
  }, 15_000);

  it('automatically fills a measured underfilled viewport with older pages and stops once scrollable', async () => {
    const { root, container } = makeRoot();
    let state = { ...transcriptState(virtualBlocks(1, 'short-tail')), hasMoreHistory: true };
    const onLoadOlder = vi.fn(async () => {
      state = { ...state, blocks: [...virtualBlocks(1, `fill-${onLoadOlder.mock.calls.length}`), ...state.blocks] };
      await renderSettled(root, virtualTranscript(state, onLoadOlder, agentId));
      return true;
    });
    await renderSettled(root, virtualTranscript(state, onLoadOlder, agentId));
    await settleReadingFrames();
    const scroll = container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
    expect(onLoadOlder.mock.calls.length).toBeGreaterThan(0);
    expect(onLoadOlder.mock.calls.length).toBeLessThanOrEqual(4);
    expect(scroll.scrollHeight).toBeGreaterThan(scroll.clientHeight);
    const pages = onLoadOlder.mock.calls.length;
    await settleReadingFrames();
    expect(onLoadOlder).toHaveBeenCalledTimes(pages);
  });

  it('checks underfill again when virtualized content measurement shrinks after the initial layout', async () => {
    const { root, container } = makeRoot();
    const onLoadOlder = vi.fn(async () => false);
    const state = { ...transcriptState(virtualBlocks(1, 'measured-tail')), hasMoreHistory: true };
    await renderSettled(root, virtualTranscript(state, onLoadOlder, agentId));
    const scroll = container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
    let height = 1200;
    Object.defineProperty(scroll, 'scrollHeight', { configurable: true, get: () => height });
    await settleReadingFrames();
    expect(onLoadOlder).not.toHaveBeenCalled();
    height = scroll.clientHeight;
    await act(async () => { resizeElement(scroll.querySelector('[data-transcript-virtual-content]')!, height); });
    await settleReadingFrames();
    expect(onLoadOlder).toHaveBeenCalledTimes(1);
  });

  it('bounds underfill pages when older content remains folded into the same short row', async () => {
    const { root } = makeRoot();
    const state = { ...transcriptState(virtualBlocks(1, 'folded-tail')), hasMoreHistory: true };
    const onLoadOlder = vi.fn(async () => true);
    await renderSettled(root, virtualTranscript(state, onLoadOlder, agentId));
    await settleReadingFrames();
    expect(onLoadOlder).toHaveBeenCalledTimes(4);
    await renderSettled(root, virtualTranscript({ ...state, version: state.version + 1 }, onLoadOlder, agentId));
    await settleReadingFrames();
    expect(onLoadOlder).toHaveBeenCalledTimes(4);
  });

  it('does not auto-load an unmeasured viewport and cancels an underfill pass on downward input', async () => {
    const { root, container } = makeRoot();
    let finish!: (changed: boolean) => void;
    let signal: AbortSignal | undefined;
    const onLoadOlder = vi.fn((nextSignal?: AbortSignal) => {
      signal = nextSignal;
      return new Promise<boolean>((resolve) => { finish = resolve; });
    });
    const state = { ...transcriptState(virtualBlocks(1, 'underfill-cancel')), hasMoreHistory: true };
    await renderSettled(root, virtualTranscript(state, onLoadOlder, agentId));
    const scroll = container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
    Object.defineProperty(scroll, 'clientHeight', { configurable: true, value: 0 });
    await settleReadingFrames();
    expect(onLoadOlder).not.toHaveBeenCalled();
    Object.defineProperty(scroll, 'clientHeight', { configurable: true, value: 320 });
    await renderSettled(root, virtualTranscript({ ...state, blocks: [...state.blocks] }, onLoadOlder, agentId));
    await settleReadingFrames();
    expect(onLoadOlder).toHaveBeenCalledTimes(1);
    await act(async () => { scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: 120, bubbles: true })); });
    expect(signal?.aborted).toBe(true);
    await act(async () => { finish(true); });
    await settleReadingFrames();
    expect(onLoadOlder).toHaveBeenCalledTimes(1);
  });

  it('loads one older page only after an upward browsing gesture at the top edge', async () => {
    const onLoadOlder = vi.fn(async () => true);
    const current = virtualBlocks(100, 'history');
    const state = { ...transcriptState(current), hasMoreHistory: true };
    const { root, container } = makeRoot();
    await renderSettled(root, virtualTranscript(state, onLoadOlder, agentId));
    const scroll = container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
    await settleVirtualizer();
    expect(onLoadOlder).not.toHaveBeenCalled();

    await setTranscriptScroll(scroll, 0);
    await settleVirtualizer();
    expect(onLoadOlder).not.toHaveBeenCalled();
    await act(async () => { scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true })); });
    expect(onLoadOlder).toHaveBeenCalledTimes(1);
    await renderSettled(root, virtualTranscript({ ...state, blocks: [...virtualBlocks(20, 'older'), ...current] }, onLoadOlder, agentId));
    await settleVirtualizer();
    expect(onLoadOlder).toHaveBeenCalledTimes(1);
    await act(async () => { scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: 120, bubbles: true })); });
    expect(onLoadOlder).toHaveBeenCalledTimes(1);
    await setTranscriptScroll(scroll, 0);
    expect(onLoadOlder).toHaveBeenCalledTimes(1);
    await act(async () => { scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true })); });
    expect(onLoadOlder).toHaveBeenCalledTimes(2);
  });

  it('retries older-page load after initial failure on a new upward gesture and can request subsequent pages', async () => {
    const onLoadOlder = vi.fn();
    onLoadOlder.mockImplementationOnce(async () => false);
    onLoadOlder.mockImplementationOnce(async () => true);
    onLoadOlder.mockImplementationOnce(async () => true);
    onLoadOlder.mockImplementationOnce(async () => true);
    const current = virtualBlocks(100, 'history');
    const state = { ...transcriptState(current), hasMoreHistory: true };
    const { root, container } = makeRoot();
    await renderSettled(root, virtualTranscript(state, onLoadOlder, agentId));
    const scroll = container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
    await settleVirtualizer();
    await setTranscriptScroll(scroll, 0);
    await settleVirtualizer();

    await act(async () => { scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true })); });
    expect(onLoadOlder).toHaveBeenCalledTimes(1);
    await renderSettled(root, virtualTranscript({ ...state, olderError: 'Failed to fetch segment' }, onLoadOlder, agentId));
    await settleVirtualizer();
    expect(container.textContent).toContain('Failed to fetch segment');

    await setTranscriptScroll(scroll, 0);
    await settleVirtualizer();
    expect(onLoadOlder).toHaveBeenCalledTimes(1);

    await act(async () => { scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true })); });
    expect(onLoadOlder).toHaveBeenCalledTimes(2);
    const page1 = [...virtualBlocks(20, 'older-page-1'), ...current];
    await renderSettled(root, virtualTranscript({ ...state, blocks: page1, olderError: undefined }, onLoadOlder, agentId));
    await settleReadingFrames();
    expect(container.textContent).not.toContain('Failed to fetch segment');
    expect(onLoadOlder).toHaveBeenCalledTimes(2);

    await setTranscriptScroll(scroll, 0);
    await settleVirtualizer();
    await act(async () => { scroll.dispatchEvent(new KeyboardEvent('keydown', { key: 'PageUp', bubbles: true })); });
    expect(onLoadOlder).toHaveBeenCalledTimes(3);
    const page2 = [...virtualBlocks(20, 'older-page-2'), ...page1];
    await renderSettled(root, virtualTranscript({ ...state, blocks: page2 }, onLoadOlder, agentId));
    await settleReadingFrames();
    expect(onLoadOlder).toHaveBeenCalledTimes(3);

    await setTranscriptScroll(scroll, 0);
    await settleVirtualizer();
    await act(async () => {
      scroll.dispatchEvent(new TouchEvent('touchstart', { touches: [{ clientY: 100 } as Touch], bubbles: true }));
      scroll.dispatchEvent(new TouchEvent('touchmove', { touches: [{ clientY: 160 } as Touch], bubbles: true }));
    });
    expect(onLoadOlder).toHaveBeenCalledTimes(4);
    const page3 = [...virtualBlocks(20, 'older-page-3'), ...page2];
    await renderSettled(root, virtualTranscript({ ...state, blocks: page3 }, onLoadOlder, agentId));
    await settleReadingFrames();
    expect(onLoadOlder).toHaveBeenCalledTimes(4);
  });

  it('merges upward gestures during an in-flight request without cancelling anchor restoration or auto-paging', async () => {
    let resolveFlight!: (loaded: boolean) => void;
    const onLoadOlder = vi.fn(async () => new Promise<boolean>((resolve) => { resolveFlight = resolve; }));
    const current = virtualBlocks(100, 'anchor-keep');
    const state = { ...transcriptState(current), hasMoreHistory: true };
    const { root, container } = makeRoot();
    await renderSettled(root, virtualTranscript(state, onLoadOlder, agentId));
    const scroll = container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
    await settleVirtualizer();
    await setTranscriptScroll(scroll, 32);
    await settleVirtualizer();

    await act(async () => { scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true })); });
    expect(onLoadOlder).toHaveBeenCalledTimes(1);

    await act(async () => {
      scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true }));
      scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true }));
      scroll.dispatchEvent(new KeyboardEvent('keydown', { key: 'PageUp', bubbles: true }));
    });
    expect(onLoadOlder).toHaveBeenCalledTimes(1);

    const page1 = [...virtualBlocks(20, 'prepended'), ...current];
    const beforeBlock = container.querySelector<HTMLElement>('[data-block-id="anchor-keep-0"]')!;
    const beforeTop = beforeBlock.getBoundingClientRect().top;
    await act(async () => {
      resolveFlight(true);
    });
    await renderSettled(root, virtualTranscript({ ...state, blocks: page1 }, onLoadOlder, agentId));
    await settleReadingFrames();
    const afterBlock = container.querySelector<HTMLElement>('[data-block-id="anchor-keep-0"]')!;
    expect(afterBlock.getBoundingClientRect().top).toBeCloseTo(beforeTop, 0);
    expect(onLoadOlder).toHaveBeenCalledTimes(1);

    await setTranscriptScroll(scroll, 0);
    await settleVirtualizer();
    await act(async () => { scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true })); });
    expect(onLoadOlder).toHaveBeenCalledTimes(2);
  });

  it('does not write back or jump reading anchor when a cancelled older load resolves late', async () => {
    let resolveLate!: (loaded: boolean) => void;
    let flightSignal: AbortSignal | undefined;
    const onLoadOlder = vi.fn((signal?: AbortSignal) => {
      flightSignal = signal;
      return new Promise<boolean>((resolve) => { resolveLate = resolve; });
    });
    const current = virtualBlocks(100, 'reading-late');
    const state = { ...transcriptState(current), hasMoreHistory: true };
    const { root, container } = makeRoot();
    await renderSettled(root, virtualTranscript(state, onLoadOlder, agentId));
    const scroll = container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
    await settleVirtualizer();
    await setTranscriptScroll(scroll, 0);
    await settleVirtualizer();

    await act(async () => { scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true })); });
    expect(onLoadOlder).toHaveBeenCalledTimes(1);

    await act(async () => {
      scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: 200, bubbles: true }));
    });
    expect(flightSignal?.aborted).toBe(true);
    await setTranscriptScroll(scroll, 1000);
    await settleVirtualizer();
    const userScrollTop = scroll.scrollTop;

    await act(async () => {
      resolveLate(true);
    });
    await settleReadingFrames();
    expect(scroll.scrollTop).toBe(userScrollTop);
  });

  it('keeps an older-history read in flight through a wheel that does not move vertically', async () => {
    let resolveFlight!: (loaded: boolean) => void;
    let flightSignal: AbortSignal | undefined;
    const onLoadOlder = vi.fn((signal?: AbortSignal) => {
      flightSignal = signal;
      return new Promise<boolean>((resolve) => { resolveFlight = resolve; });
    });
    const { root, container } = makeRoot();
    await renderSettled(root, virtualTranscript({ ...transcriptState(virtualBlocks(100, 'sideways')), hasMoreHistory: true }, onLoadOlder, agentId));
    const scroll = container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
    await settleVirtualizer();
    await setTranscriptScroll(scroll, 0);
    await settleVirtualizer();
    await act(async () => { scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true })); });
    expect(onLoadOlder).toHaveBeenCalledTimes(1);

    await act(async () => { scroll.dispatchEvent(new WheelEvent('wheel', { deltaX: 120, deltaY: 0, bubbles: true })); });
    expect(flightSignal?.aborted).toBe(false);
    expect(container.querySelector('[data-history-feedback] [data-top-edge="loading"]')).not.toBeNull();
    await act(async () => { scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: 120, bubbles: true })); });
    expect(flightSignal?.aborted).toBe(true);
    await act(async () => { resolveFlight(false); });
  });

  it('keeps the older-history wait and asks again, without new input, while the page is still being prepared', async () => {
    const { TranscriptDetailProvider } = await import('./transcriptDetail');
    const { controller } = await openLiveTranscript();
    let finish!: (result: Awaited<ReturnType<SessionController['loadOlderHistory']>>) => void;
    const older = vi.spyOn(controller, 'loadOlderHistory')
      .mockResolvedValueOnce({ kind: 'preparing', changed: false })
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const onLoadOlder = vi.fn(async () => false);
    const { root, container } = makeRoot();
    try {
      await renderSettled(root,
        <TranscriptDetailProvider controller={controller} load={async () => false} loads={{}} sessionId="session_test" agentId={agentId}>
          {virtualTranscript({ ...transcriptState(virtualBlocks(100, 'preparing')), hasMoreHistory: true }, onLoadOlder, agentId)}
        </TranscriptDetailProvider>);
      const scroll = container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
      await settleVirtualizer();
      await setTranscriptScroll(scroll, 0);
      await settleVirtualizer();
      await act(async () => { scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true })); });
      await settleReadingFrames();
      expect(older).toHaveBeenCalledTimes(2);
      expect(older).toHaveBeenLastCalledWith(agentId, expect.any(AbortSignal));
      expect(container.querySelector('[data-history-feedback] [data-top-edge="loading"]')).not.toBeNull();
      expect(onLoadOlder).not.toHaveBeenCalled();

      await act(async () => { finish({ kind: 'exhausted', changed: false }); });
      await settleReadingFrames();
      expect(older).toHaveBeenCalledTimes(2);
      expect(container.querySelector('[data-history-feedback]')).toBeNull();
    } finally {
      older.mockRestore();
      await act(async () => { root.render(null); });
      controller.close();
    }
  });

  it('loads an older page from the top button without a wheel gesture', async () => {
    const onLoadOlder = vi.fn(async () => true);
    const { root, container } = makeRoot();
    await renderSettled(root, virtualTranscript({ ...transcriptState(virtualBlocks(100)), hasMoreHistory: true }, onLoadOlder, agentId));
    const scroll = container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
    await settleVirtualizer();
    await setTranscriptScroll(scroll, 0);
    await settleVirtualizer();
    const loadButton = scroll.querySelector<HTMLButtonElement>('button.mx-auto.block.rounded-full');
    expect(loadButton).not.toBeNull();
    await act(async () => { loadButton!.click(); });
    expect(onLoadOlder).toHaveBeenCalledTimes(1);
  });

  it('loads one page when an upward gesture reaches the top from further away', async () => {
    const onLoadOlder = vi.fn(async () => true);
    const { root, container } = makeRoot();
    await renderSettled(root, virtualTranscript({ ...transcriptState(virtualBlocks(100)), hasMoreHistory: true }, onLoadOlder, agentId));
    const scroll = container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
    await settleVirtualizer();
    await setTranscriptScroll(scroll, 5000);
    await act(async () => { scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true })); });
    expect(onLoadOlder).not.toHaveBeenCalled();
    await setTranscriptScroll(scroll, 0);
    expect(onLoadOlder).toHaveBeenCalledTimes(1);
  });

  it.each([
    { label: 'a transcript reset', resetVersion: 1, nextBlocks: virtualBlocks(6, 'replacement') },
    { label: 'content shortening', resetVersion: 0, nextBlocks: virtualBlocks(6, 'replacement') },
  ])('discards an old upward intent after $label while the viewport remains scrollable', async ({ resetVersion, nextBlocks }) => {
    const onLoadOlder = vi.fn(async () => true);
    const initial = { ...transcriptState(virtualBlocks(100, 'history')), hasMoreHistory: true };
    const { root, container } = makeRoot();
    await renderSettled(root, virtualTranscript(initial, onLoadOlder, agentId));
    const scroll = container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
    await setTranscriptScroll(scroll, 5000);
    await act(async () => { scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true })); });
    expect(onLoadOlder).not.toHaveBeenCalled();

    await renderSettled(root, virtualTranscript({ ...initial, blocks: nextBlocks, transcriptResetVersion: resetVersion }, onLoadOlder, agentId));
    expect(scroll.scrollHeight).toBeGreaterThan(scroll.clientHeight);
    expect(onLoadOlder).not.toHaveBeenCalled();
    await setTranscriptScroll(scroll, 0);
    await settleVirtualizer();
    expect(onLoadOlder).not.toHaveBeenCalled();
    // A new gesture starts a run; how far it goes on by itself is pinned by
    // the prefetch-run cases above.
    await act(async () => { scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true })); });
    expect(onLoadOlder).toHaveBeenCalled();
  });

  it('does not treat a delayed programmatic scroll as the old upward gesture', async () => {
    const onLoadOlder = vi.fn(async () => true);
    const { root, container } = makeRoot();
    await renderSettled(root, virtualTranscript({ ...transcriptState(virtualBlocks(100)), hasMoreHistory: true }, onLoadOlder, agentId));
    const scroll = container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
    await setTranscriptScroll(scroll, 5000);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
    try {
      await act(async () => { scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true })); });
      expect(onLoadOlder).not.toHaveBeenCalled();
      clock.mockReturnValue(2001);
      await setTranscriptScroll(scroll, 0);
      expect(onLoadOlder).not.toHaveBeenCalled();
      await act(async () => { scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true })); });
      expect(onLoadOlder).toHaveBeenCalledTimes(1);
    } finally {
      clock.mockRestore();
    }
  });

  it('cancels a pending reset anchor restoration when the user scrolls afterward', async () => {
    const onLoadOlder = vi.fn(async () => true);
    const state = { ...transcriptState(virtualBlocks(100, 'anchor-reset')), hasMoreHistory: true };
    const { root, container } = makeRoot();
    await renderSettled(root, virtualTranscript(state, onLoadOlder, agentId));
    const scroll = container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
    await settleVirtualizer();
    await setTranscriptScroll(scroll, 0);
    await settleVirtualizer();

    let nextFrame = 1;
    const frames = new Map<number, FrameRequestCallback>();
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      const id = nextFrame;
      nextFrame += 1;
      frames.set(id, callback);
      return id;
    });
    const cancel = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => { frames.delete(id); });
    try {
      await renderSettled(root, virtualTranscript({ ...state, transcriptResetVersion: 1 }, onLoadOlder, agentId));
      expect(frames.size).toBeGreaterThan(0);
      await setTranscriptScroll(scroll, 5000);
      await act(async () => { scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true })); });
      expect(onLoadOlder).not.toHaveBeenCalled();
      await act(async () => {
        for (let iteration = 0; iteration < 10 && frames.size > 0; iteration += 1) {
          const batch = [...frames.entries()];
          frames.clear();
          for (const [, callback] of batch) callback(performance.now());
        }
      });
      // User's newer scroll intent (5000px) must win over the superseded reset restoration to 0px.
      expect(scroll.scrollTop).toBeGreaterThanOrEqual(4900);
      expect(onLoadOlder).not.toHaveBeenCalled();
      await setTranscriptScroll(scroll, 0);
      expect(onLoadOlder).toHaveBeenCalledTimes(1);
    } finally {
      raf.mockRestore();
      cancel.mockRestore();
    }
  });

  it('restores the end or reading anchor after a full measurement reset', async () => {
    const blocks = virtualBlocks(160, 'reset');
    const { root, container } = makeRoot();
    await renderSettled(root, virtualTranscript(transcriptState(blocks), undefined, agentId));
    const scroll = container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
    await setTranscriptScroll(scroll, scroll.scrollHeight - scroll.clientHeight);

    await renderSettled(
      root,
      virtualTranscript({ ...transcriptState(blocks), transcriptResetVersion: 1 }, undefined, agentId),
    );
    await settleVirtualizer();
    expect(transcriptDistanceFromEnd(scroll)).toBe(0);

    await setTranscriptScroll(scroll, 7000);
    const before = currentVirtualAnchor(container);
    const resetBlocks = blocks.map((block) => block.kind === 'assistant' ? { ...block } : block);
    await renderSettled(
      root,
      virtualTranscript({ ...transcriptState(resetBlocks), transcriptResetVersion: 2 }, undefined, agentId),
    );
    await settleVirtualizer();
    const row = container.querySelector<HTMLElement>(`[data-block-id="${before.blockId}"]`)!;
    const item = row.closest<HTMLElement>('[data-transcript-virtual-item]')!;
    expect(virtualItemStart(item) - scroll.scrollTop).toBe(before.offset);
  });

  it('never drags a scrolled-up reader to the bottom on streaming appends or a tail-first reset that drops the anchor', async () => {
    const blocks = virtualBlocks(160, 'anti-drag');
    const { root, container } = makeRoot();
    await renderSettled(root, virtualTranscript(transcriptState(blocks), undefined, agentId));
    const scroll = container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
    await settleVirtualizer();

    // User scrolls up to read earlier history well away from the bottom.
    await setTranscriptScroll(scroll, 2400);
    const readingTop = scroll.scrollTop;
    expect(transcriptDistanceFromEnd(scroll)).toBeGreaterThan(500);

    // 1. Streaming continuously appends new blocks at the tail.
    const streamedBlocks = [
      ...blocks,
      ...virtualBlocks(6, 'anti-drag-stream'),
    ];
    await renderSettled(
      root,
      virtualTranscript({ ...transcriptState(streamedBlocks), busy: true }, undefined, agentId),
    );
    await settleVirtualizer();
    expect(scroll.scrollTop).toBe(readingTop);
    expect(transcriptDistanceFromEnd(scroll)).toBeGreaterThan(500);

    // 2. A tail-first transcript reset drops the user's old anchor completely.
    const tailWindowBlocks = streamedBlocks.slice(110);
    await renderSettled(
      root,
      virtualTranscript(
        { ...transcriptState(tailWindowBlocks), transcriptResetVersion: 1, hasMoreHistory: true },
        undefined,
        agentId,
      ),
    );
    await settleVirtualizer();
    // Must land near the top of the surviving window (NOT dragged to the bottom).
    expect(scroll.scrollTop).toBeLessThanOrEqual(80);
    expect(transcriptDistanceFromEnd(scroll)).toBeGreaterThan(500);
  });

  it('renders 1-click Continue/Retry on failed turns and compaction recovery buttons on compaction.failed notices', async () => {
    const onContinueFailedTurn = vi.fn();
    const onRetryFailedTurn = vi.fn();
    const onRetryCompaction = vi.fn();
    const { root, container } = makeRoot();
    const blocks: Block[] = [
      userBlock({ id: 'u-fail', text: 'Run checks', userMessageId: 'um-fail', turnId: 't-fail' }),
      liveToolRow('tool-fail', 't-fail'),
      {
        kind: 'notice',
        id: 'compaction-failed-notice',
        turnId: 't-fail',
        text: 'Compaction failed',
        tone: 'danger',
        compactionPhase: 'failed',
        i18n: { key: 'transcript.marker.compactionFailed' },
        createdAt: '2026-01-01T00:00:02.000Z',
      },
    ];
    const state = {
      ...transcriptState(blocks),
      turnTail: {
        turnId: 't-fail',
        state: 'failed' as const,
        endedAt: '2026-01-01T00:00:03.000Z',
        durationMs: undefined,
        ttftMs: undefined,
        usage: undefined,
        tokensPerSecond: undefined,
        error: 'Upstream timeout',
      },
    };
    await act(async () => {
      root.render(
        <I18nProvider>
          <MemoryRouter>
            <Transcript
              state={state}
              agentId={agentId}
              onLoadOlder={async () => false}
              onResolveApproval={async () => undefined}
              onAnswerQuestion={async () => undefined}
              onDismissQuestion={async () => undefined}
              onContinueFailedTurn={onContinueFailedTurn}
              onRetryFailedTurn={onRetryFailedTurn}
              onRetryCompaction={onRetryCompaction}
            />
          </MemoryRouter>
        </I18nProvider>,
      );
    });
    const continueBtn = container.querySelector<HTMLButtonElement>('[data-turn-tail-continue]');
    const retryBtn = container.querySelector<HTMLButtonElement>('[data-turn-tail-retry-now]');
    const retrySummarizeBtn = container.querySelector<HTMLButtonElement>('[data-compaction-retry-summarize]');
    const retryFreshBtn = container.querySelector<HTMLButtonElement>('[data-compaction-retry-fresh]');
    expect(continueBtn).not.toBeNull();
    expect(retryBtn).not.toBeNull();
    expect(retrySummarizeBtn).not.toBeNull();
    expect(retryFreshBtn).not.toBeNull();
    await act(async () => {
      continueBtn!.click();
      retryBtn!.click();
      retrySummarizeBtn!.click();
      retryFreshBtn!.click();
    });
    const confirmFreshBtn = container.querySelector<HTMLButtonElement>('[data-error-confirm-accept="relay-compaction"]');
    expect(confirmFreshBtn).not.toBeNull();
    await act(async () => {
      confirmFreshBtn!.click();
    });
    expect(onContinueFailedTurn).toHaveBeenCalledTimes(1);
    expect(onRetryFailedTurn).toHaveBeenCalledTimes(1);
    expect(onRetryCompaction).toHaveBeenNthCalledWith(1, 'summarize');
    expect(onRetryCompaction).toHaveBeenNthCalledWith(2, 'relay');
  });

  it('finishes reset restoration when a same-version delta lands before its frame', async () => {
    const blocks = virtualBlocks(160, 'reset-race');
    const { root, container } = makeRoot();
    await renderSettled(root, virtualTranscript(transcriptState(blocks), undefined, agentId));
    const scroll = container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
    await settleVirtualizer();
    await setTranscriptScroll(scroll, 7000);
    const before = currentVirtualAnchor(container);

    let nextFrame = 1;
    const frames = new Map<number, FrameRequestCallback>();
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      const id = nextFrame;
      nextFrame += 1;
      frames.set(id, callback);
      return id;
    });
    const cancel = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
      frames.delete(id);
    });
    try {
      const resetBlocks = blocks.map((block) => block.kind === 'assistant' ? { ...block } : block);
      await renderSettled(
        root,
        virtualTranscript({ ...transcriptState(resetBlocks), transcriptResetVersion: 1 }, undefined, agentId),
      );
      expect(frames.size).toBeGreaterThan(0);
      const deltaBlocks = resetBlocks.slice();
      const tail = deltaBlocks.at(-1)! as Extract<Block, { kind: 'assistant' }>;
      deltaBlocks[deltaBlocks.length - 1] = { ...tail, text: `${tail.text} delta` };
      await renderSettled(
        root,
        virtualTranscript({ ...transcriptState(deltaBlocks), transcriptResetVersion: 1 }, undefined, agentId),
      );
      expect(frames.size).toBeGreaterThan(0);

      await act(async () => {
        for (let iteration = 0; iteration < 10 && frames.size > 0; iteration += 1) {
          const batch = [...frames.entries()];
          frames.clear();
          for (const [, callback] of batch) callback(performance.now());
        }
      });
      const after = currentVirtualAnchor(container);
      expect(after.blockId).toBe(before.blockId);
      expect(after.offset).toBe(before.offset);
    } finally {
      raf.mockRestore();
      cancel.mockRestore();
    }
  });

  it('inherits the original anchor across consecutive full resets before restoration', async () => {
    const blocks = virtualBlocks(160, 'double-reset');
    const { root, container } = makeRoot();
    await renderSettled(root, virtualTranscript(transcriptState(blocks), undefined, agentId));
    const scroll = container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
    await settleVirtualizer();
    await setTranscriptScroll(scroll, 7000);
    const before = currentVirtualAnchor(container);
    const mounted = [...container.querySelectorAll<HTMLElement>('[data-transcript-virtual-item]')];
    mounted.forEach((item, index) => {
      const isAnchor = item.querySelector(`[data-block-id="${before.blockId}"]`) !== null;
      elementHeights.set(item, isAnchor || index % 2 === 1 ? 280 : 40);
    });

    let nextFrame = 1;
    const frames = new Map<number, FrameRequestCallback>();
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      const id = nextFrame;
      nextFrame += 1;
      frames.set(id, callback);
      return id;
    });
    const cancel = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
      frames.delete(id);
    });
    try {
      const firstReset = blocks.map((block) => block.kind === 'assistant' ? { ...block } : block);
      await renderSettled(
        root,
        virtualTranscript({ ...transcriptState(firstReset), transcriptResetVersion: 1 }, undefined, agentId),
      );
      expect(frames.size).toBeGreaterThan(0);
      const secondReset = firstReset.map((block) => block.kind === 'assistant' ? { ...block } : block);
      await renderSettled(
        root,
        virtualTranscript({ ...transcriptState(secondReset), transcriptResetVersion: 2 }, undefined, agentId),
      );
      expect(frames.size).toBeGreaterThan(0);

      await act(async () => {
        for (let iteration = 0; iteration < 10 && frames.size > 0; iteration += 1) {
          const batch = [...frames.entries()];
          frames.clear();
          for (const [, callback] of batch) callback(performance.now());
        }
      });
      const after = currentVirtualAnchor(container);
      expect(after.blockId).toBe(before.blockId);
      expect(after.offset).toBe(before.offset);
    } finally {
      raf.mockRestore();
      cancel.mockRestore();
    }
  });

  it('remeasures only the streaming row and keeps end pinning', async () => {
    const blocks = virtualBlocks(80, 'stream');
    const live = { ...blocks.at(-1)!, streaming: true } as Extract<Block, { kind: 'assistant' }>;
    const initial = [...blocks.slice(0, -1), live];
    const { root, container } = makeRoot();
    await renderSettled(root, virtualTranscript(transcriptState(initial), undefined, agentId));
    const scroll = container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
    await setTranscriptScroll(scroll, scroll.scrollHeight - scroll.clientHeight);
    const content = container.querySelector<HTMLElement>('[data-transcript-virtual-content]')!;
    const liveRow = container.querySelector<HTMLElement>('[data-block-id="stream-79"]')!;
    const liveItem = liveRow.closest<HTMLElement>('[data-transcript-virtual-item]')!;
    const sibling = [...container.querySelectorAll<HTMLElement>('[data-transcript-virtual-item]')].at(-2)!;
    const siblingStart = virtualItemStart(sibling);
    const beforeSize = Number.parseFloat(content.style.height);

    await renderSettled(
      root,
      virtualTranscript(transcriptState([...initial.slice(0, -1), { ...live, text: `${live.text} delta` }]), undefined, agentId),
    );
    expect(container.querySelector('[data-block-id="stream-79"]')?.closest('[data-transcript-virtual-item]')).toBe(liveItem);

    await act(async () => {
      resizeElement(liveItem, 180);
      await new Promise((resolve) => setTimeout(resolve, 35));
    });
    expect(Number.parseFloat(content.style.height)).toBe(beforeSize + 84);
    expect(virtualItemStart(sibling)).toBe(siblingStart);
    expect(transcriptDistanceFromEnd(scroll)).toBe(0);
  });

  it('jumps to an unmounted floor through the virtual index', async () => {
    const blocks = Array.from({ length: 100 }, (_, index) => userBlock({
      id: `floor-${index}`,
      text: `floor ${index}`,
    }));
    const { root, container } = makeRoot();
    await renderSettled(root, virtualTranscript(transcriptState(blocks), undefined, agentId));
    const ticks = container.querySelectorAll<HTMLButtonElement>('[data-floor-tick]');
    expect(ticks.length).toBe(64);
    expect(ticks[0]?.getAttribute('aria-label')).toContain('1');
    expect(ticks[63]?.getAttribute('aria-label')).toContain('100');
    expect(container.querySelector('[data-block-id="floor-0"]')).toBeNull();

    await act(async () => {
      click(container.querySelector('[data-floor-tick]')!);
      await new Promise((resolve) => setTimeout(resolve, 35));
    });
    expect(container.querySelector('[data-block-id="floor-0"]')).not.toBeNull();
    // An indexed floor jump from the bottom must release follow mode so the
    // jump pill appears after 150ms hysteresis and a later append does not yank back to the tail.
    const scroll = container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
    const jumpedTop = scroll.scrollTop;
    await settleJumpPillHysteresis();
    expect(container.querySelector('[data-jump-to-latest]')).not.toBeNull();
    await renderSettled(
      root,
      virtualTranscript(
        transcriptState([...blocks, assistantBlock('floor-append-after-jump', 'new tail')]),
        undefined,
        agentId,
      ),
    );
    await settleVirtualizer();
    expect(scroll.scrollTop).toBe(jumpedTop);
    expect(container.querySelector('[data-block-id="floor-0"]')).not.toBeNull();
  });

  it('updates active floor across folded or unmeasured entries on scroll and locates folded ticks on click', async () => {
    const entries = [
      { blockId: 'user-0', preview: 'first' },
      { blockId: 'user-steer-folded', preview: 'folded steer' },
      { blockId: 'user-unmeasured', preview: 'pending measure' },
      { blockId: 'user-last', preview: 'latest' },
    ];
    const nodeIndexes = new Map<string, number>([
      ['user-0', 0],
      ['user-last', 3],
    ]);
    const foldedLocations = new Map<string, { index: number; foldId?: string }>([
      ['user-0', { index: 0 }],
      ['user-steer-folded', { index: 1, foldId: 'fold-1' }],
      ['user-unmeasured', { index: 2 }],
      ['user-last', { index: 3 }],
    ]);
    const mockVirtualizer = {
      measurementsCache: [
        { start: 0 },
        { start: 240 },
        undefined,
        { start: 900 },
      ] as unknown as import('@tanstack/react-virtual').VirtualItem[],
    };
    expect(resolveVirtualFloorId(entries, nodeIndexes, mockVirtualizer, 860, (id) => foldedLocations.get(id))).toBe('user-last');
    expect(resolveVirtualFloorId(entries, nodeIndexes, mockVirtualizer, 200, (id) => foldedLocations.get(id))).toBe('user-steer-folded');
    expect(resolveVirtualFloorId(entries, nodeIndexes, mockVirtualizer, 0, (id) => foldedLocations.get(id))).toBe('user-0');
    expect(resolveVirtualFloorId(entries, new Map(), { measurementsCache: [] }, 0)).toBe('user-0');

    const located: string[] = [];
    const scrollEl = document.createElement('div');
    scrollEl.scrollTop = 900;
    const scrollToIndex = vi.fn();
    const railVirtualizer = {
      measurementsCache: mockVirtualizer.measurementsCache,
      getTotalSize: () => 1200,
      scrollToIndex,
    } as unknown as import('@tanstack/react-virtual').Virtualizer<HTMLDivElement, HTMLDivElement>;
    const railBlocks: Block[] = [
      userBlock({ id: 'user-0', text: 'first', turnId: 't0' }),
      userBlock({ id: 'user-steer-folded', text: 'folded steer', turnId: 't0' }),
      userBlock({ id: 'user-last', text: 'latest', turnId: 't1' }),
    ];
    const { root, container } = makeRoot();
    await renderSettled(
      root,
      <I18nProvider>
        <FloorNavRail
          blocks={railBlocks}
          nodeIndexes={nodeIndexes}
          resolveBlockLocation={(id) => foldedLocations.get(id)}
          scrollRef={{ current: scrollEl }}
          virtualizer={railVirtualizer}
          onLocateBlock={(id) => { located.push(id); }}
        />
      </I18nProvider>,
    );
    const ticks = container.querySelectorAll<HTMLButtonElement>('[data-floor-tick]');
    expect(ticks).toHaveLength(3);
    expect(ticks[2]?.hasAttribute('data-floor-active')).toBe(true);

    await act(async () => {
      scrollEl.scrollTop = 200;
      scrollEl.dispatchEvent(new Event('scroll'));
    });
    expect(ticks[1]?.hasAttribute('data-floor-active')).toBe(true);
    expect(ticks[2]?.hasAttribute('data-floor-active')).toBe(false);

    await act(async () => {
      scrollEl.scrollTop = 0;
      scrollEl.dispatchEvent(new Event('scroll'));
    });
    expect(ticks[0]?.hasAttribute('data-floor-active')).toBe(true);

    await act(async () => {
      click(ticks[1]!);
    });
    expect(located).toEqual(['user-steer-folded']);
    expect(scrollToIndex).not.toHaveBeenCalled();

    await act(async () => {
      click(ticks[0]!);
    });
    expect(scrollToIndex).toHaveBeenCalledWith(0, { align: 'start' });
  });
  });
});

function liveToolRow(id: string, turnId: string): Block {
  return {
    kind: 'tool', id: `tool-${id}`, toolCallId: id, name: 'Read', argsText: '', args: { path: 'a.ts' },
    display: undefined, description: undefined, status: 'done', output: 'ok', isError: undefined,
    startedAt: undefined, durationMs: undefined, progressText: undefined, turnId,
  };
}

function liveThoughtRow(id: string, text: string, turnId: string): Block {
  return { kind: 'thinking', id, text, streaming: true, turnId, createdAt: undefined };
}

/**
 * A live turn's process rows are exactly the rows a reader can expand while the
 * turn keeps producing content: a long in-progress reasoning line, a tool body,
 * a continuation block. The reader who clicked one must keep both their place
 * and the expansion they asked for, however the turn keeps growing underneath.
 */
describe('a live process row the reader expanded', () => {
  function liveTurn(extra: Block[] = []): Block[] {
    return [
      ...virtualBlocks(40, 'hist'),
      userBlock({ id: 'live-user', text: 'go', turnId: 't9' }),
      liveThoughtRow('thought-a', 'first thought', 't9'),
      liveToolRow('tool-a', 't9'),
      liveThoughtRow('thought-b', `${'long in-progress thought\n'.repeat(60)}`, 't9'),
      ...extra,
    ];
  }

  it('keeps the place the reader clicked while the turn keeps growing', async () => {
    const { root, container } = makeRoot();
    await renderSettled(root, virtualTranscript(transcriptState(liveTurn())));
    await settleVirtualizer();
    const scroll = container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
    const toggle = () => container.querySelector<HTMLElement>('[data-block-id="thought-b"] [data-activity-toggle]');
    // Following the end, as the live turn leaves it.
    await setTranscriptScroll(scroll, scroll.scrollHeight - scroll.clientHeight);
    await settleVirtualizer();
    const item = toggle()!.closest<HTMLElement>('[data-transcript-virtual-item]')!;
    const clickedInset = virtualItemStart(item) - scroll.scrollTop;
    await act(async () => { click(toggle()!); });
    await settleVirtualizer();
    const opened = toggle()!;
    expect(opened.getAttribute('aria-expanded')).toBe('true');

    // Opening the row lays its body out: the row grows past the estimate. The
    // click was a reading gesture, so the row's own header must not be carried
    // out of view — unlike an append, which keeps the end pinned.
    await act(async () => { resizeElement(item, 900); await new Promise((resolve) => setTimeout(resolve, 35)); });
    await settleVirtualizer();
    expect(virtualItemStart(item) - scroll.scrollTop).toBeCloseTo(clickedInset, 0);
    expect(toggle()).toBe(opened);
    expect(toggle()!.getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelector('[data-block-id="thought-b"]')!.closest('[data-history-fold]')).toBeNull();

    // The turn keeps producing rows after it; none of them may drag the reader.
    await renderSettled(root, virtualTranscript(transcriptState(liveTurn([liveToolRow('tool-b', 't9')]))));
    await settleVirtualizer();
    expect(virtualItemStart(item) - scroll.scrollTop).toBeCloseTo(clickedInset, 0);
    expect(toggle()).toBe(opened);
    expect(toggle()!.getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelector('[data-block-id="thought-b"]')!.closest('[data-history-fold]')).toBeNull();
  });
});

describe('canonical mount and key stability', () => {
  it('keeps the same DOM node across consecutive deltas', async () => {
    const { controller, flush } = await openLiveTranscript();
    controller.handleTranscript(resetEvent('main', userTurnSnapshot({ streaming: true, assistantText: 'He' }), 1));
    expect(controller.getState().transcriptResetVersion).toBe(1);
    const { root, container } = await renderController(controller);
    const before = container.querySelector(`[data-block-id="agent-frame-${ASSISTANT_FRAME_ID}"]`);
    expect(before).not.toBeNull();
    controller.handleTranscript(opsEvent('main', appendOps(2, 'llo'), 2));
    flush();
    await renderSettled(root, transcriptEl(controller.getState()));
    const after = container.querySelector(`[data-block-id="agent-frame-${ASSISTANT_FRAME_ID}"]`);
    expect(after).toBe(before);
    expect(after?.textContent).toContain('Hello');
    controller.close();
  });

  it('keeps the same DOM node from running to completed', async () => {
    const { controller, flush } = await openLiveTranscript();
    controller.handleTranscript(resetEvent('main', userTurnSnapshot({ streaming: true, assistantText: 'Hello' }), 1));
    const { root, container } = await renderController(controller);
    const before = container.querySelector(`[data-block-id="agent-frame-${ASSISTANT_FRAME_ID}"]`);
    controller.handleTranscript(opsEvent('main', completeTurnOps(), 2));
    flush();
    await renderSettled(root, transcriptTree(controller));
    const after = container.querySelector(`[data-block-id="agent-frame-${ASSISTANT_FRAME_ID}"]`);
    expect(after).not.toBeNull();
    expect(after?.getAttribute('data-block-id')).toBe(before?.getAttribute('data-block-id'));
    controller.close();
  });

  it('keeps unchanged keys across reset/reconcile and prepend older', async () => {
    const { controller, client } = await openLiveTranscript();
    controller.handleTranscript(resetEvent('main', { ...userTurnSnapshot(), hasMoreOlder: true }, 1, true));
    const { root, container } = await renderController(controller);
    const live = container.querySelector(`[data-block-id="user-${USER_MESSAGE_ID}"]`);
    expect(live).not.toBeNull();
    controller.handleTranscript(resetEvent('main', { ...userTurnSnapshot(), hasMoreOlder: true }, 2, true));
    await renderSettled(root, transcriptTree(controller));
    expect(container.querySelector(`[data-block-id="user-${USER_MESSAGE_ID}"]`)).toBe(live);
    client.getAgentTranscript.mockResolvedValueOnce({
      agent_id: 'main',
      has_more: false,
      items: olderTurnSnapshot().items,
      attachments: [],
    });
    await controller.loadOlderMessages('main');
    await renderSettled(root, transcriptTree(controller));
    expect(container.querySelector(`[data-block-id="user-${USER_MESSAGE_ID}"]`)).toBe(live);
    expect(container.querySelector('[data-block-id="user-um-old"]')).not.toBeNull();
    controller.close();
  });

  it('does not remount parent rows when only a child agent appends', async () => {
    const { controller, flush } = await openLiveTranscript();
    controller.handleTranscript(resetEvent('main', userTurnSnapshot({ streaming: true, assistantText: 'delegating' }), 1));
    controller.handleTranscript(opsEvent('main', spawnChildOps(), 2));
    controller.handleTranscript(resetEvent(CHILD_AGENT_ID, childResetSnapshot(), 1));
    flush();
    const { root, container } = await renderController(controller);
    const parent = container.querySelector(`[data-block-id="agent-frame-${ASSISTANT_FRAME_ID}"]`);
    const forests = controller.forestPublishCount;
    controller.handleTranscript(opsEvent(CHILD_AGENT_ID, childAppendOps(), 2));
    flush();
    await renderSettled(root, transcriptEl(controller.getState(), { forest: controller.getForest() }));
    expect(container.querySelector(`[data-block-id="agent-frame-${ASSISTANT_FRAME_ID}"]`)).toBe(parent);
    expect(controller.forestPublishCount).toBe(forests);
    controller.close();
  });

  it('does not steal composer focus on a pure stream update', async () => {
    const { controller, flush } = await openLiveTranscript();
    controller.handleTranscript(resetEvent('main', userTurnSnapshot({ streaming: true, assistantText: 'He' }), 1));
    const { root, container } = await renderController(controller, { composer: true });
    const textarea = container.querySelector<HTMLTextAreaElement>('[data-composer]')!;
    textarea.focus();
    expect(document.activeElement).toBe(textarea);
    controller.handleTranscript(opsEvent('main', appendOps(2, 'llo'), 2));
    flush();
    await renderSettled(
      root,
      <>
        {transcriptEl(controller.getState())}
        <textarea data-composer defaultValue="keep focus" />
      </>,
    );
    expect(container.querySelector<HTMLTextAreaElement>('[data-composer]') === document.activeElement
      || document.activeElement?.getAttribute('data-composer') === '').toBe(true);
    controller.close();
  });

  it('exposes user identity for edit/fork and refuses assistant regenerate via parsed live ids', async () => {
    const { controller } = await openLiveTranscript();
    controller.handleTranscript(resetEvent('main', userTurnSnapshot(), 1));
    const { container } = await renderController(controller);
    const userRow = container.querySelector('[data-block-id="user-agent-turn-t1-prompt"]');
    expect(userRow?.querySelector('[data-row-action="edit"]')).not.toBeNull();
    expect(userRow?.querySelector('[data-row-action="fork"]')).not.toBeNull();
    const user = controller.getState().blocks.find((block) => block.kind === 'user');
    expect(user).toMatchObject({ userMessageId: USER_MESSAGE_ID, promptId: PROMPT_ID });
    const assistant = controller.getState().blocks.find((block) => block.kind === 'assistant');
    expect(assistant?.id).toBe(`agent-frame-${ASSISTANT_FRAME_ID}`);
    expect(assistantMessageIdFromBlockId(assistant!.id)).toBeUndefined();
    controller.close();
  });
});

describe('external executor badge', () => {
  const execution = {
    executorId: 'grok',
    protocol: 'acp-v1',
    resumeMode: 'resume' as const,
    fidelity: 'degraded' as const,
    losses: ['acp_no_step_boundaries', 'tool_output_summary_only'],
  };

  async function renderWithExecutions(
    blocks: Block[],
    turnExecutions: SessionViewState['turnExecutions'],
  ): Promise<HTMLDivElement> {
    const { root, container } = makeRoot();
    await renderSettled(root, transcriptEl({ ...transcriptState(blocks), turnExecutions }));
    return container;
  }

  it('marks the first row of an external turn with executor, protocol and loss codes', async () => {
    const container = await renderWithExecutions(
      [
        userBlock({ id: 'user-t1', text: 'run it', turnId: 't1' }),
        {
          kind: 'assistant',
          id: 'assistant-t1-0',
          text: 'done',
          streaming: false,
          createdAt: '2026-01-01T00:00:01.000Z',
          turnId: 't1',
        },
        userBlock({ id: 'user-t2', text: 'native turn', turnId: 't2' }),
      ],
      { t1: execution },
    );

    const badges = [...container.querySelectorAll('[data-turn-execution]')];
    expect(badges).toHaveLength(1);
    const badge = badges[0]!;
    expect(badge.parentElement?.getAttribute('data-block-id')).toBe('user-t1');
    expect(badge.textContent).toContain('Grok · ACP');
    // A quiet "Partial record" note: loss codes stay machine data, the
    // tooltip reads each loss in words.
    const degraded = badge.querySelector('[data-turn-degraded]');
    expect(degraded?.textContent).toContain('Partial record');
    expect(degraded?.getAttribute('data-loss-codes')).toBe('acp_no_step_boundaries tool_output_summary_only');
    expect(badge.textContent).not.toContain('acp_no_step_boundaries');
    expect(degraded?.getAttribute('title')).toContain('step boundaries');
  });

  it('names how the profile instructions reached the engine', async () => {
    const container = await renderWithExecutions(
      [userBlock({ id: 'user-t1', text: 'run it', turnId: 't1' })],
      { t1: { ...execution, executorId: 'claude-acp', profileDelivery: 'first_prompt_preamble', fidelity: 'full', losses: [] } },
    );
    const badge = container.querySelector('[data-turn-execution]');
    expect(badge?.textContent).toContain('Claude Code · ACP');
    expect(badge?.querySelector('[data-turn-delivery]')?.textContent).toContain('instructions sent with the first message');
  });

  it('leaves turns without execution metadata unmarked', async () => {
    const container = await renderWithExecutions(
      [userBlock({ id: 'user-t1', text: 'run it', turnId: 't1' })],
      {},
    );
    expect(container.querySelector('[data-turn-execution]')).toBeNull();
  });

  it('omits the degraded marker for full-fidelity external turns', async () => {
    const container = await renderWithExecutions(
      [userBlock({ id: 'user-t1', text: 'run it', turnId: 't1' })],
      { t1: { ...execution, fidelity: 'full', losses: [] } },
    );
    const badge = container.querySelector('[data-turn-execution]');
    expect(badge?.textContent).toContain('Grok · ACP');
    expect(badge?.querySelector('[data-turn-degraded]')).toBeNull();
  });

  it('renders engine notes in the turn: delivery states, compaction divider, turn diff', async () => {
    const note = (id: string, executor: NonNullable<Extract<Block, { kind: 'notice' }>['executor']>): Block =>
      ({ kind: 'notice', id, text: 'executor', tone: 'neutral', turnId: 't1', executor });
    const container = await renderWithExecutions(
      [
        userBlock({ id: 'user-t1', text: 'run it', turnId: 't1' }),
        note('n-steer', { kind: 'hint', method: 'native_steer', status: 'delivered' }),
        note('n-queued', { kind: 'hint', method: 'next_turn_preamble', status: 'queued' }),
        note('n-dropped', { kind: 'hint', method: 'undelivered', status: 'undelivered' }),
        note('n-compact', { kind: 'compaction' }),
        note('n-diff', { kind: 'diff', diff: 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,1 +1,2 @@\n one\n+two' }),
      ],
      {},
    );
    // Settled engine notes fold with the turn's other process; open the fold.
    const fold = container.querySelector('[data-history-fold] [data-activity-toggle]');
    expect(fold).not.toBeNull();
    await act(async () => { click(fold!); });
    expect(container.querySelector('[data-executor-note="hint-delivered"]')?.textContent).toContain('reached the engine during the turn');
    // Queued is waiting, never delivered.
    const queued = container.querySelector('[data-executor-note="hint-queued"]')?.textContent ?? '';
    expect(queued).toContain('waiting');
    expect(queued).not.toContain('reached');
    expect(container.querySelector('[data-executor-note="hint-undelivered"]')?.textContent).toContain('not delivered');
    expect(container.querySelector('[data-executor-note="compaction"]')?.hasAttribute('data-timeline-divider')).toBe(true);
    const diff = container.querySelector('[data-executor-note="diff"]');
    expect(diff?.textContent).toContain('Changes this turn');
    expect(diff?.textContent).toContain('a.ts');
    expect(diff?.textContent).toContain('+1');
  });

  it('names the engine’s own context reading and a dropped image instead of the marker', async () => {
    const note = (id: string, executor: NonNullable<Extract<Block, { kind: 'notice' }>['executor']>): Block =>
      ({ kind: 'notice', id, text: 'executor', tone: 'neutral', turnId: 't1', executor });
    const container = await renderWithExecutions(
      [
        userBlock({ id: 'user-t1', text: 'read this image and fix the limit', turnId: 't1' }),
        note('n-usage', { kind: 'usage', used: 61_700, size: 200_000 }),
        note('n-image', { kind: 'session', droppedImage: { reason: 'image exceeds the engine limit', notes: ['Dropped before upload'] } }),
        note('n-model', { kind: 'session', observed: { source: 'claude-acp', model: 'claude-sonnet-4.5', version: '0.84.0' } }),
        note('n-hint', { kind: 'hint', method: 'native_steer', status: 'delivered' }),
      ],
      {},
    );
    const fold = container.querySelector('[data-history-fold] [data-activity-toggle]');
    expect(fold).not.toBeNull();
    await act(async () => { click(fold!); });

    // The engine's context reading is the ContextMeter, not a second timeline line.
    expect(container.querySelector('[data-executor-note="usage"]')).toBeNull();

    const dropped = container.querySelector('[data-executor-note="session"]');
    expect(dropped?.textContent).toContain('dropped an image you sent: image exceeds the engine limit');
    expect(dropped?.getAttribute('title')).toBe('Dropped before upload');

    // The engine's own identity: the observed model is stated as the engine's,
    // never as the session's Kiki model, with source and version as support.
    const observed = container.querySelector('[data-executor-note="session-model"]');
    expect(observed?.textContent).toContain('The engine is running claude-sonnet-4.5');
    expect(observed?.getAttribute('title')).toBe('claude-acp · 0.84.0');
  });
});


describe('subagent timeline dual form (G-4)', () => {
  const toolDefaults = { display: undefined, description: undefined, isError: undefined, durationMs: undefined, progressText: undefined };
  function lifecycleSubagentBlock(
    subagentId: string,
    overrides: Partial<Extract<Block, { kind: 'subagent' }>> = {},
  ): Block {
    return subagentBlock({
      subagentId,
      parentAgentId: 'main',
      parentToolCallId: `call-${subagentId}`,
      startedAt: '2026-01-01T00:00:00.000Z',
      endedAt: '2026-01-01T00:01:30.000Z',
      toolCallCount: 3,
      ...overrides,
    });
  }

  function eventBlock(
    subagentId: string,
    event: Extract<Block, { kind: 'subagent-event' }>['event'],
  ): Block {
    return {
      kind: 'subagent-event',
      id: `subagent-event-${subagentId}-${event}`,
      subagentId,
      parentAgentId: 'main',
      name: subagentId,
      event,
      status: 'completed',
      at: '2026-01-01T00:00:05.000Z',
    };
  }

  function born(forest: AgentForest, births: Readonly<Record<string, string>>): AgentForest {
    const byId: Record<string, AgentTreeNode> = { ...forest.byId };
    for (const [agentId, createdAt] of Object.entries(births)) {
      const node = byId[agentId];
      if (node !== undefined) byId[agentId] = { ...node, createdAt } as AgentTreeNode;
    }
    return { roots: forest.roots.map((root) => byId[root.agentId] ?? root), byId };
  }

  async function renderWithAgents(
    blocks: Block[],
    opened: string[],
    forest?: AgentForest,
    state?: SessionViewState,
  ): Promise<HTMLDivElement> {
    const { root, container } = makeRoot();
    await renderSettled(root, transcriptEl(state ?? transcriptState(blocks), { forest, onOpenAgent: (agentId) => { opened.push(agentId); } }));
    return container;
  }

  it('keeps consecutive lifecycle rows inline and individually clickable', async () => {
    const opened: string[] = [];
    const container = await renderWithAgents(
      [eventBlock('agent-1', 'sent'), eventBlock('agent-1', 'completed')],
      opened,
    );
    // Settled events are NOT folded behind a counter: both stay on screen in
    // order, so the reader never has to open a summary to learn what happened.
    expect(container.querySelector('[data-history-run]')).toBeNull();
    const rows = [...container.querySelectorAll('[data-subagent-event]')];
    expect(rows).toHaveLength(2);
    expect(rows[0]?.textContent).toContain('Input sent');
    expect(rows[1]?.textContent).toContain('Completed');
    await act(async () => {
      flushSync(() => { click(rows[0]!.querySelector('button')!); });
    });
    expect(opened).toEqual(['agent-1']);
  });

  it('keeps the subagent turn failure on its card after switching away and reopening cold state', async () => {
    const { root, container } = makeRoot();
    const block = lifecycleSubagentBlock(CHILD_AGENT_ID, { status: 'running', name: 'Researcher' });
    for (const cold of [false, true]) {
      const child = replayAgentWire(CHILD_AGENT_ID, childFailureWireRecords, cold);
      const forest = sessionAgentForestFromAgentSnapshots(new Map([[CHILD_AGENT_ID, child]]));
      await renderSettled(root, <Transcript key={cold ? 'reopened' : 'live'} state={transcriptState([block])} forest={forest}
        onLoadOlder={() => Promise.resolve(false)} onResolveApproval={noopActions} onAnswerQuestion={noopActions} onDismissQuestion={noopActions} />);
      const card = container.querySelector(`[data-subagent-id="${CHILD_AGENT_ID}"]`);
      expect(card?.querySelector('[data-agent-turn-outcome="failed"]')?.textContent)
        .toContain('Last turn failed · Connection closed');
      await renderSettled(root, <Transcript key="other-session" state={transcriptState([])}
        onLoadOlder={() => Promise.resolve(false)} onResolveApproval={noopActions} onAnswerQuestion={noopActions} onDismissQuestion={noopActions} />);
      expect(container.querySelector('[data-agent-turn-outcome]')).toBeNull();
    }
  });

  it('expands and copies subagent turn errorDetails in-place at narrow viewport without triggering outer card open', async () => {
    const opened: string[] = [];
    const { root, container } = makeRoot();
    container.style.width = '360px';
    const turnOrderingMessage =
      'Please ensure that function call turn comes immediately after a user turn or after a function response turn.';
    const richFailureRecords = [
      {
        type: 'turn.prompt',
        turnId: 0,
        input: [{ type: 'text', text: 'check worker' }],
        origin: { kind: 'user' },
        time: 1000,
      },
      {
        type: 'turn.ended',
        turnId: 0,
        reason: 'failed',
        error: {
          code: 'provider.api_error',
          message: `400 Bad Request — INVALID_ARGUMENT: ${turnOrderingMessage}`,
          name: 'APIStatusError',
          details: {
            statusCode: 400,
            errorSource: 'provider_http',
            upstreamErrorType: 'INVALID_ARGUMENT',
            upstreamErrorCode: 'unlisted_upstream_turn_order_error',
            requestId: '00000000-0000-4000-8000-000000000001',
          },
          retryable: false,
        },
        durationMs: 1319,
        time: 2319,
      },
    ];
    const child = replayAgentWire(CHILD_AGENT_ID, richFailureRecords, true);
    const forest = sessionAgentForestFromAgentSnapshots(new Map([[CHILD_AGENT_ID, child]]));
    const block = lifecycleSubagentBlock(CHILD_AGENT_ID, { status: 'running', name: 'Researcher' });
    await renderSettled(
      root,
      transcriptEl(transcriptState([block]), { forest, onOpenAgent: (agentId) => { opened.push(agentId); } }),
    );
    const outcomeLine = container.querySelector('[data-agent-turn-outcome="failed"]');
    expect(outcomeLine?.textContent).toContain('Last turn failed');
    expect(outcomeLine?.textContent).toContain(turnOrderingMessage);
    expect(outcomeLine?.closest('button')).toBeNull();
    const toggle = outcomeLine?.querySelector<HTMLButtonElement>('[data-agent-turn-outcome-toggle]');
    expect(toggle).not.toBeNull();
    expect(toggle?.tagName).toBe('BUTTON');
    expect(toggle?.parentElement?.closest('button')).toBeNull();
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    await act(async () => {
      flushSync(() => {
        toggle!.focus();
        toggle!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        click(toggle!);
      });
    });
    expect(opened).toEqual([]);
    expect(toggle?.getAttribute('aria-expanded')).toBe('true');
    const details = outcomeLine?.querySelector('[data-agent-turn-outcome-details]');
    expect(details?.textContent).toContain('statusCode=400');
    expect(details?.textContent).toContain('upstreamErrorType=INVALID_ARGUMENT');
    expect(details?.textContent).toContain('upstreamErrorCode=unlisted_upstream_turn_order_error');
    expect(details?.textContent).toContain('requestId=00000000-0000-4000-8000-000000000001');
    const copyBtn = outcomeLine?.querySelector<HTMLButtonElement>('[data-copy-state]');
    expect(copyBtn).not.toBeNull();
    expect(copyBtn?.parentElement?.closest('button')).toBeNull();
    await act(async () => {
      flushSync(() => {
        copyBtn!.focus();
        copyBtn!.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
        click(copyBtn!);
      });
    });
    expect(opened).toEqual([]);
  });

  it('renders both the earlier failure and later cancellation from a fresh child transcript', async () => {
    const snapshot = replayAgentWire(CHILD_AGENT_ID, childCancellationWireRecords, true);
    const state = projectAgentTranscriptView(createViewState('session_reopened'), CHILD_AGENT_ID, snapshot);
    const container = await renderWithAgents([...state.blocks], [], undefined, state);
    expect(container.textContent).toContain('Turn failed');
    expect(container.textContent).toContain('Connection closed');
    expect(container.textContent).toContain('Turn cancelled');
    expect(container.querySelector('[data-turn-status]')).toBeNull();
  });

  it('shows only the last failed attempt when an unfinished retry is recovered cold', async () => {
    const snapshot = replayAgentWire(CHILD_AGENT_ID, childRetryWireRecords, true);
    const state = projectAgentTranscriptView(createViewState('session_reopened'), CHILD_AGENT_ID, snapshot);
    const container = await renderWithAgents([...state.blocks], [], undefined, state);
    expect(container.textContent).toContain('Last attempt failed (APIConnectionError, 2/5): Connection closed');
    expect(container.textContent).not.toContain('retry 2/5 in');
    expect(container.querySelector('[data-turn-status]')).toBeNull();
  });

  it('renders one subagent as one line: the card absorbs its lifecycle rows and dispatch call', async () => {
    const dispatch: Block = {
      kind: 'tool',
      id: 'tool-call-agent-1',
      toolCallId: 'call-agent-1',
      name: 'Agent',
      argsText: '',
      args: undefined,
      display: undefined,
      description: undefined,
      status: 'done',
      output: undefined,
      isError: undefined,
      startedAt: undefined,
      durationMs: undefined,
      progressText: undefined,
    };
    const container = await renderWithAgents(
      [
        dispatch,
        lifecycleSubagentBlock('agent-1', { name: 'Researcher', summary: 'Mapped it.' }),
        eventBlock('agent-1', 'spawned'),
        eventBlock('agent-1', 'sent'),
        eventBlock('agent-1', 'completed'),
      ],
      [],
    );
    expect(container.querySelectorAll('[data-subagent-id="agent-1"]')).toHaveLength(1);
    expect(container.querySelector('[data-tool-id="call-agent-1"]')).toBeNull();
    // A delivery carries its own message, so it stays; restated states go.
    const events = [...container.querySelectorAll('[data-subagent-event]')].map((row) => row?.getAttribute('data-agent-event'));
    expect(events).toEqual(['sent']);
    const card = container.querySelector('[data-subagent-id="agent-1"]');
    expect(card?.textContent).toContain('Researcher');
    expect(card?.textContent).toContain('Completed');
    expect(card?.textContent).not.toContain('completed ');
  });

  it('opens original cold-replay invocation details without replacing child navigation', async () => {
    const output = 'task_id: task-example\nagent_id: agent-1\nactual_profile: explore\nbinding_advisories: [{"code":"model_not_preferred","requestedValue":"requested","effectiveValue":"effective","futureField":42},{"code":"effort_not_preferred","effectiveValue":"high"}]\n\nStanding directives in effect: historical raw text';
    const prompt = '  Complete prompt\nwith trailing whitespace  ';
    const call: ToolBlock = {
      ...toolDefaults,
      kind: 'tool', id: 'tool-call-agent-1', toolCallId: 'call-agent-1', name: 'AgentRun', argsText: '',
      args: { profile: 'explore', name: 'research', model_alias: 'requested', effort: 'high', background: false, prompt },
      status: 'done', output,
    };
    const opened: string[] = [];
    const container = await renderWithAgents([call, lifecycleSubagentBlock('agent-1')], opened);
    expect(container.querySelector('[data-tool-id="call-agent-1"]')).toBeNull();
    await act(async () => { click(container.querySelector('[data-invocation-toggle="call-agent-1"]')!); });
    const details = container.querySelector('[data-invocation-tool="call-agent-1"]')!;
    expect(details.textContent).toContain('"background": false');
    expect(details.textContent).toContain('task_id: task-example');
    const advisories = details.querySelector('[data-binding-advisories]')!;
    await act(async () => { click(advisories.querySelector('button')!); });
    expect(advisories.querySelectorAll('div:not(.sr-only) > pre')).toHaveLength(2);
    expect(details.textContent).toContain('"futureField": 42');
    expect(details.querySelector('[data-invocation-output]')?.textContent).toBe(output);
    // The prompt is the input this invocation exists to show, so one expand
    // puts the rendered prose on screen; the advisory list is a separate child object
    // and keeps its own grouping.
    expect(details.querySelector('[data-invocation-text="prompt"] p')?.textContent).toBe('Complete prompt\nwith trailing whitespace');
    expect(details.querySelector('details')).toBeNull();
    expect(details.querySelector('[data-binding-advisories] summary')).toBeNull();
    expect(opened).toEqual([]);
    await act(async () => { click(container.querySelector('[data-agent-open="agent-1"]')!); });
    expect(opened).toEqual(['agent-1']);
  });

  it('reads the invocation input body in one expand, with no second collapse', async () => {
    // The one reading purpose of this region is the input that produced the
    // call. An outer expand that leaves the message behind its own summary
    // made the reader press twice for one thing, so the text itself is the
    // body's first content — the well and the target parameters beside it.
    const message = 'M'.repeat(229);
    const send: ToolBlock = { ...toolDefaults, kind: 'tool', id: 'tool-send', toolCallId: 'send', name: 'AgentSend', argsText: '', args: { target: 'agent-1', message }, status: 'done', output: '{"status":"queued"}' };
    const sent: Block = { ...eventBlock('agent-1', 'sent'), kind: 'subagent-event', anchorToolCallId: 'send' } as Block;
    const container = await renderWithAgents([send, sent], []);
    // Closed: nothing of the body is on screen at all.
    expect(container.querySelector('[data-invocation-tool]')).toBeNull();
    await act(async () => { click(container.querySelector('[data-invocation-toggle="send"]')!); });
    const body = container.querySelector('[data-invocation-tool="send"]')!;
    // No inner disclosure stands between the expand and the text.
    expect(body.querySelector('details')).toBeNull();
    expect(body.querySelector('summary')).toBeNull();
    const wells = [...body.querySelectorAll('pre')].map((well) => well.textContent);
    expect(body.querySelector('[data-invocation-text="message"] p')?.textContent).toBe(message);
    // The other arguments stay readable in the same body, not behind a toggle.
    expect(wells.join('\n')).toContain('"target": "agent-1"');
    // One press, whole body: nothing about the text is left to a second click.
    expect(body.textContent).not.toContain('229');
    expect(body.textContent).not.toMatch(/Show (message|prompt)/);
    // Closing and reopening reads the same way.
    await act(async () => { click(container.querySelector('[data-invocation-toggle="send"]')!); });
    expect(container.querySelector('[data-invocation-tool]')).toBeNull();
    await act(async () => { click(container.querySelector('[data-invocation-toggle="send"]')!); });
    expect(container.querySelector('[data-invocation-tool="send"] [data-invocation-text="message"] p')?.textContent).toBe(message);
  });

  it('labels the input body and keeps each field copyable in one expand', async () => {
    const prompt = '  Complete prompt\nwith trailing whitespace  ';
    const call: ToolBlock = {
      ...toolDefaults, kind: 'tool', id: 'tool-call-agent-1', toolCallId: 'call-agent-1', name: 'AgentRun', argsText: '',
      args: { profile: 'explore', name: 'research', prompt }, status: 'done', output: 'task_id: task-example',
    };
    const container = await renderWithAgents([call, lifecycleSubagentBlock('agent-1')], []);
    await act(async () => { click(container.querySelector('[data-invocation-toggle="call-agent-1"]')!); });
    const body = container.querySelector('[data-invocation-tool="call-agent-1"]')!;
    // The body names the field it is: two text fields in one invocation would
    // otherwise be two anonymous wells.
    const field = body.querySelector('[data-invocation-text="prompt"]')!;
    expect(field.querySelector('p')?.textContent).toBe('Complete prompt\nwith trailing whitespace');
    const writeText = vi.fn().mockResolvedValue(undefined);
    const descriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    try {
      await act(async () => { click(field.querySelector('button[aria-label="Copy Prompt"]')!); });
      await act(async () => { click(body.querySelector('button[aria-label="Copy Input"]')!); });
      expect(writeText.mock.calls.map(([value]) => value)).toEqual([prompt, JSON.stringify(call.args, null, 2)]);
    } finally {
      if (descriptor !== undefined) Object.defineProperty(navigator, 'clipboard', descriptor);
      else Reflect.deleteProperty(navigator, 'clipboard');
    }
  });

  it('matches AgentSend and resume by invocation anchor, not child identity', async () => {
    const send: ToolBlock = { ...toolDefaults, kind: 'tool', id: 'tool-send', toolCallId: 'send', name: 'AgentSend', argsText: '', args: { target: 'agent-1', message: 'Complete message\nsecond line' }, status: 'done', output: '{"message_id":"msg-1","status":"queued","deduplicated":false,"resumed":true,"target":{"task_name":"research","agent_id":"agent-1"}}' };
    const resume: ToolBlock = { ...send, id: 'tool-resume', toolCallId: 'resume', name: 'AgentRun', args: { resume: 'agent-1', prompt: 'Resume prompt', description: 'Continue' }, output: 'task_id: task-resume\nagent_id: agent-1\nactual_profile: explore' };
    const sent: Block = { ...eventBlock('agent-1', 'sent'), kind: 'subagent-event', anchorToolCallId: 'send' } as Block;
    const resumed: Block = { ...eventBlock('agent-1', 'resumed'), kind: 'subagent-event', anchorToolCallId: 'resume' } as Block;
    const container = await renderWithAgents([send, sent, resume, resumed], []);
    for (const id of ['send', 'resume']) await act(async () => { click(container.querySelector(`[data-invocation-toggle="${id}"]`)!); });
    expect(container.querySelector('[data-invocation-tool="send"]')?.textContent).toContain('Complete message\nsecond line');
    expect(container.querySelector('[data-invocation-tool="send"] [data-invocation-output]')?.textContent).toBe(send.output);
    expect(container.querySelector('[data-invocation-tool="resume"]')?.textContent).toContain('task-resume');
    expect(container.querySelector('[data-invocation-tool="resume"]')?.textContent).not.toContain('Complete message');
  });

  it('fetches a missing invocation from older parent pages and does not fabricate input', async () => {
    const { TranscriptDetailProvider } = await import('./transcriptDetail');
    const { controller } = await openLiveTranscript();
    const { root, container } = makeRoot();
    let resolveLookup!: (value: Awaited<ReturnType<SessionController['lookupToolCall']>>) => void;
    const lookup = vi.spyOn(controller, 'lookupToolCall').mockReturnValue(new Promise((resolve) => { resolveLookup = resolve; }));
    const loadOlder = vi.fn(async () => false);
    try {
      await renderSettled(root, <TranscriptDetailProvider controller={controller} load={async () => false} loads={{}} sessionId="session_test" agentId="main"><Transcript state={{ ...transcriptState([lifecycleSubagentBlock('agent-1')]), hasMoreHistory: true }} onLoadOlder={loadOlder} onResolveApproval={noopActions} onAnswerQuestion={noopActions} onDismissQuestion={noopActions} /></TranscriptDetailProvider>);
      await act(async () => { click(container.querySelector('[data-invocation-toggle="call-agent-1"]')!); });
      expect(lookup).toHaveBeenCalledWith('main', 'call-agent-1', expect.any(AbortSignal));
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(loadOlder).not.toHaveBeenCalled();
      expect(container.querySelector('[data-invocation-tool]')).toBeNull();
      await act(async () => { resolveLookup({ status: 'found', turnId: 'older-turn', stepId: 'older-step', frame: { kind: 'tool', frameId: 'older-frame', toolCallId: 'call-agent-1', name: 'AgentRun', input: { prompt: 'Earlier prompt' }, state: 'done', output: 'task_id: old-task' } }); });
      expect(container.querySelector('[data-invocation-tool="call-agent-1"]')?.textContent).toContain('Earlier prompt');
      expect(container.querySelector('[data-invocation-output]')?.textContent).toBe('task_id: old-task');
    } finally {
      lookup.mockRestore();
      controller.close();
    }
  });

  it('keeps a failed dispatch call visible next to its card', () => {
    const failedCall: Block = {
      kind: 'tool', id: 'tool-call-agent-1', toolCallId: 'call-agent-1', name: 'Agent', argsText: '',
      args: undefined, display: undefined, description: undefined, status: 'error', output: 'quota',
      isError: true, startedAt: undefined, durationMs: undefined, progressText: undefined,
    };
    const card = lifecycleSubagentBlock('agent-1');
    expect(mergeSubagentRows([failedCall, card])).toEqual([failedCall, card]);
    const plain = [eventBlock('agent-2', 'completed')];
    expect(mergeSubagentRows(plain)).toBe(plain);
  });

  it('keeps failed and cancelled lifecycle events out of the fold', async () => {
    const container = await renderWithAgents(
      [eventBlock('agent-1', 'sent'), eventBlock('agent-1', 'failed')],
      [],
    );
    // The failed event must stay individually visible; nothing folds.
    expect(container.querySelector('[data-history-run]')).toBeNull();
    const rows = [...container.querySelectorAll('[data-subagent-event]')];
    expect(rows).toHaveLength(2);
    expect(rows[1]?.textContent).toContain('Failed');
  });

  it('collapses a terminal card to compact with summary, duration, and tools', async () => {
    const opened: string[] = [];
    const container = await renderWithAgents(
      [
        lifecycleSubagentBlock('agent-done', {
          name: 'Researcher',
          summary: 'Mapped the whole protocol surface.',
        }),
      ],
      opened,
    );
    const card = container.querySelector('[data-subagent-id="agent-done"]');
    expect(card?.getAttribute('data-card-form')).toBe('compact');
    expect(card?.textContent).toContain('Mapped the whole protocol surface.');
    expect(card?.textContent).toContain('1m 30s');
    expect(card?.textContent).toContain('3 tool');
    expect(card?.querySelector('[data-activity-toggle]')).toBeNull();
    const openBtn = card?.querySelector('[data-activity-open]');
    const label = card?.querySelector('[data-activity-label]');
    expect(openBtn?.className).toContain('flex-1');
    expect(label?.className).toContain('min-w-0');
    expect(label?.className).toContain('shrink');
    expect(label?.className).toContain('truncate');
    // The compact row jumps; the full body (description line) stays folded.
    await act(async () => {
      flushSync(() => { click(card!.querySelector('[data-agent-open]')!); });
    });
    expect(opened).toEqual(['agent-done']);
  });

  it('keeps an active run full and lets the user collapse it by hand', async () => {
    const container = await renderWithAgents(
      [
        lifecycleSubagentBlock('agent-live', {
          status: 'running',
          endedAt: undefined,
          summary: undefined,
        }),
      ],
      [],
    );
    const card = () => container.querySelector('[data-subagent-id="agent-live"]');
    expect(card()?.getAttribute('data-card-form')).toBe('full');
    // The card-form control leads the card (its own diagonal-arrows mark);
    // the invocation-details chevron trails — never two chevrons side by side.
    const collapseButton = card()!.querySelector('[data-card-collapse]')!;
    const openButton = card()!.querySelector('[data-agent-open]')!;
    const detailsButton = card()!.querySelector('[data-invocation-toggle]')!;
    expect(collapseButton.querySelector('[data-icon="collapse"]')).not.toBeNull();
    expect(detailsButton.querySelector('[data-icon="chevron"]')).not.toBeNull();
    const headerOrder = [...card()!.querySelectorAll('[data-card-collapse], [data-agent-open], [data-invocation-toggle]')];
    expect(headerOrder).toEqual([collapseButton, openButton, detailsButton]);
    await act(async () => {
      flushSync(() => { click(collapseButton); });
    });
    expect(card()?.getAttribute('data-card-form')).toBe('compact');
    // Manual override wins over the auto rule: still compact after republish.
    await act(async () => {
      flushSync(() => { click(card()!.querySelector('[data-card-expand]')!); });
    });
    expect(card()?.getAttribute('data-card-form')).toBe('full');
  });

  it('lets the user expand a terminal card and keeps it expanded', async () => {
    const container = await renderWithAgents(
      [lifecycleSubagentBlock('agent-done', { description: 'the task brief' })],
      [],
    );
    const card = () => container.querySelector('[data-subagent-id="agent-done"]');
    expect(card()?.getAttribute('data-card-form')).toBe('compact');
    // Same reading order as the full card: the form control (expand mark)
    // comes before the invocation-details toggle.
    const expandButton = card()!.querySelector('[data-card-expand]')!;
    const detailsButton = card()!.querySelector('[data-invocation-toggle]')!;
    expect(expandButton.querySelector('[data-icon="expand"]')).not.toBeNull();
    expect(detailsButton.querySelector('[data-icon="chevron"]')).not.toBeNull();
    const asideOrder = [...card()!.querySelectorAll('[data-card-expand], [data-invocation-toggle]')];
    expect(asideOrder).toEqual([expandButton, detailsButton]);
    await act(async () => {
      flushSync(() => { click(expandButton); });
    });
    expect(card()?.getAttribute('data-card-form')).toBe('full');
    expect(card()?.textContent).toContain('the task brief');
  });

  it('carries invocation details as an icon alone, with the name in its tooltip', async () => {
    const container = await renderWithAgents(
      [lifecycleSubagentBlock('agent-done', { description: 'the task brief' })],
      [],
    );
    const card = () => container.querySelector('[data-subagent-id="agent-done"]');
    const details = () => card()!.querySelector('[data-invocation-toggle]')!;
    // No word beside the glyph: the compact card's right edge is a row of
    // controls, and a pill reading "Invocation Details" read as a second label.
    expect(details().textContent).toBe('');
    expect(details().getAttribute('title')).toBe('Expand invocation details');
    expect(details().getAttribute('aria-label')).toBe('Expand invocation details');
    expect(details().getAttribute('aria-expanded')).toBe('false');
    // The name still reaches assistive tech and the expanded region.
    expect(card()!.textContent).not.toContain('Invocation Details');
    await act(async () => {
      flushSync(() => { click(details()); });
    });
    expect(details().getAttribute('aria-expanded')).toBe('true');
    expect(details().getAttribute('title')).toBe('Collapse invocation details');
    expect(details().getAttribute('aria-label')).toBe('Collapse invocation details');
    expect(details().querySelector('[data-icon="chevron"]')?.getAttribute('class')).toContain('rotate-90');
    // The region it opens is named for screen readers, so the visible text can
    // go without the name going with it.
    const region = card()!.querySelector('[role="region"]');
    expect(region?.getAttribute('aria-label')).toBe('Invocation Details');
    await act(async () => {
      flushSync(() => { click(details()); });
    });
    expect(details().getAttribute('aria-expanded')).toBe('false');
    expect(card()!.querySelector('[role="region"]')).toBeNull();
  });

  it('auto form: only running/background go full; suspended, completed and unknown stay compact', () => {
    expect(subagentAutoForm('running')).toBe('full');
    expect(subagentAutoForm('background')).toBe('full');
    expect(subagentAutoForm('suspended')).toBe('compact');
    expect(subagentAutoForm('completed')).toBe('compact');
    expect(subagentAutoForm('failed')).toBe('compact');
    expect(subagentAutoForm('cancelled')).toBe('compact');
    expect(subagentAutoForm('unknown')).toBe('compact');
  });

  describe('nested subagents that finished before the view opened', () => {
    // Every agent is born just after the one that dispatched it, so all of
    // them lay out and these cases stay about the settled-vs-live fold rule.
    const tree = (grandStatus: Record<string, 'completed' | 'running' | 'suspended' | 'failed'>) => born(
      buildAgentForest(
        [],
        [
          { agentId: 'main', name: 'Main' },
          { agentId: 'lead', parentAgentId: 'main', name: 'Lead', status: 'running', toolCallCount: 1 },
          ...Object.entries(grandStatus).map(([agentId, status], index) => ({
            agentId, parentAgentId: 'lead', name: agentId, status, toolCallCount: 2, summary: `${agentId} result. More detail.`,
            startedAt: '2026-01-01T00:00:00.000Z', endedAt: status === 'completed' || status === 'failed' ? '2026-01-01T00:02:00.000Z' : undefined,
          })),
        ],
      ),
      {
        'main': '2026-01-01T00:00:00.000Z',
        'lead': '2026-01-01T00:00:01.000Z',
        ...Object.fromEntries(Object.keys(grandStatus).map((agentId, index) => [agentId, `2026-01-01T00:00:0${index + 2}.000Z`])),
      },
    );
    const leadBlock = lifecycleSubagentBlock('lead', { status: 'running', name: 'Lead' });
    const card = (container: Element, id: string) => container.querySelector(`[data-subagent-id="${id}"]`);

    it('folds a nested agent that had already finished to one summary line', async () => {
      const container = await renderWithAgents([leadBlock], [], tree({ done: 'completed' }));
      const row = card(container, 'done')!;
      expect(row?.getAttribute('data-card-form')).toBe('compact');
      expect(row?.getAttribute('data-nested-folded')).toBe('true');
      expect(row.textContent).toContain('done result.');
      expect(row.textContent).not.toContain('More detail');
      expect(card(container, 'lead')?.getAttribute('data-card-form')).toBe('full');
    });

    it('never folds a nested agent that is running, waiting on you or failed', async () => {
      const container = await renderWithAgents([leadBlock], [], tree({ live: 'running', asks: 'suspended', broke: 'failed' }));
      for (const id of ['live', 'asks', 'broke']) {
        expect(card(container, id)?.getAttribute('data-card-form')).toBe('full');
        expect(card(container, id)?.hasAttribute('data-nested-folded')).toBe(false);
      }
    });

    it('keeps a nested agent that finishes while the view is open expanded', async () => {
      const { root, container } = makeRoot();
      const render = (status: 'running' | 'completed') => renderSettled(
        root,
        transcriptEl(transcriptState([leadBlock]), { forest: tree({ worker: status }), onOpenAgent: () => {} }),
      );
      await render('running');
      expect(card(container, 'worker')?.getAttribute('data-card-form')).toBe('full');
      await render('completed');
      expect(card(container, 'worker')?.getAttribute('data-card-form')).toBe('full');
    });

    it('tracks running agents even before their collapsed parent mounts them', async () => {
      const { root, container } = makeRoot();
      const render = (status: 'running' | 'completed') => renderSettled(root, <Transcript state={transcriptState([lifecycleSubagentBlock('lead', { name: 'Lead' })])} forest={born(buildAgentForest([], [{ agentId: 'main' }, { agentId: 'lead', parentAgentId: 'main', status: 'completed' }, { agentId: 'worker', parentAgentId: 'lead', status }]), { main: '2026-01-01T00:00:00.000Z', lead: '2026-01-01T00:00:01.000Z', worker: '2026-01-01T00:00:02.000Z' })} onLoadOlder={() => Promise.resolve(false)} onResolveApproval={noopActions} onAnswerQuestion={noopActions} onDismissQuestion={noopActions} />);
      await render('running');
      expect(card(container, 'worker')).toBeNull();
      await render('completed');
      await act(async () => { click(container.querySelector('[data-card-expand="lead"]')!); });
      await act(async () => { click([...container.querySelectorAll('button')].find((button) => button?.getAttribute('data-subagent-children') === 'lead')!); });
      expect(card(container, 'worker')?.getAttribute('data-card-form')).toBe('full');
    });

    it('folds direct children in a child timeline only after leaving and returning', async () => {
      const { root, container } = makeRoot();
      const render = (status: 'running' | 'completed', visible = true) => renderSettled(root, <Transcript agentId="lead" visible={visible} state={transcriptState([lifecycleSubagentBlock('worker', { parentAgentId: 'lead', status, summary: 'Result.' })])} onLoadOlder={() => Promise.resolve(false)} onResolveApproval={noopActions} onAnswerQuestion={noopActions} onDismissQuestion={noopActions} />);
      await render('running');
      await render('completed');
      expect(card(container, 'worker')?.getAttribute('data-card-form')).toBe('full');
      await render('completed', false);
      await render('completed');
      expect(card(container, 'worker')?.getAttribute('data-nested-folded')).toBe('true');
      await act(async () => { click(container.querySelector('[data-card-expand="worker"]')!); });
      expect(card(container, 'worker')?.getAttribute('data-card-form')).toBe('full');
    });

    it('opens a folded nested agent on click and keeps it open', async () => {
      const container = await renderWithAgents([leadBlock], [], tree({ done: 'completed' }));
      const toggle = container.querySelector<HTMLButtonElement>('[data-subagent-children="lead"]')!;
      expect(toggle.textContent).toBe('1 child');
      await act(async () => { container.querySelector<HTMLButtonElement>('[data-card-expand="done"]')!.click(); });
      const expandedChild = card(container, 'done')!;
      expect(expandedChild?.getAttribute('data-card-form')).toBe('full');
      expect(expandedChild?.getAttribute('data-agent-depth')).toBe('1');
      expect(expandedChild.querySelector('.bg-panel')).toBeNull();
      expect(card(container, 'lead')?.querySelector('.bg-panel')).not.toBeNull();
    });
  });

describe('a dispatch card lays out only the descendants it provably created', () => {
    const card = (container: Element, id: string) => container.querySelector(`[data-subagent-id="${id}"]`);
    const group = (container: Element) => container.querySelector('[data-other-descendants]');
    const page_groups = (container: Element): Element[] => [...container.querySelectorAll('[data-other-descendants]')];
    const groupToggle = (container: Element) => container.querySelector<HTMLButtonElement>('[data-other-descendants] [data-activity-toggle]')!;
    const BORN = (minute: number) => `2026-01-01T00:${String(minute).padStart(2, '0')}:00.000Z`;

    // The counterexample, in the shape the page actually shows. `lead`
    // (agent-2) was BORN at 00:10 and already owned agent-1, born 00:20; the
    // dispatch this card represents is a LATER run of lead, from 00:40. Only
    // agent-3, born 00:50, belongs to that dispatch. Comparing descendants
    // against lead's own birth would wrongly expand agent-1.
    const tree = (extra: readonly { agentId: string; parentAgentId: string; status: string }[] = []) => born(
      buildAgentForest(
        [],
        [
          { agentId: 'main', name: 'Main' },
          { agentId: 'agent-2', parentAgentId: 'main', name: 'Lead', status: 'running', toolCallCount: 1 },
          { agentId: 'agent-1', parentAgentId: 'agent-2', name: 'Old', status: 'completed', toolCallCount: 2, summary: 'Old result.' },
          { agentId: 'agent-3', parentAgentId: 'agent-2', name: 'New', status: 'running', toolCallCount: 1 },
          ...extra,
        ],
      ),
      { 'agent-2': BORN(10), 'agent-1': BORN(20), 'agent-3': BORN(50), 'agent-4': BORN(25), 'agent-5': BORN(51) },
    );
    const leadBlock = lifecycleSubagentBlock('agent-2', {
      status: 'running', name: 'Lead', startedAt: BORN(40), endedAt: undefined,
    });

    it('shows this dispatch’s descendant and folds the rest behind one line', async () => {
      const container = await renderWithAgents([leadBlock], [], tree());
      expect(card(container, 'agent-3')).not.toBeNull();
      expect(card(container, 'agent-1')).toBeNull();
      const folded = group(container)!;
      expect(folded?.getAttribute('data-other-descendants')).toBe('1');
      expect(folded.textContent).toContain('Other subagents');
      expect(groupToggle(container).getAttribute('aria-expanded')).toBe('false');
    });

    it('folds an old descendant that is only being resumed, and opens a new birth', async () => {
      // The contrast that matters: `agent-1` is running again right now, and
      // that is not why it folds — it was BORN at 00:20, before this dispatch
      // at 00:40, and a resume never moves a birth. `agent-3` was born at
      // 00:50, inside the dispatch, and opens even while still queued.
      const container = await renderWithAgents(
        [leadBlock],
        [],
        born(
          buildAgentForest(
            [],
            [
              { agentId: 'main', name: 'Main' },
              { agentId: 'agent-2', parentAgentId: 'main', name: 'Lead', status: 'running' },
              { agentId: 'agent-1', parentAgentId: 'agent-2', name: 'Old', status: 'running' },
              { agentId: 'agent-3', parentAgentId: 'agent-2', name: 'New', status: 'idle' },
            ],
          ),
          { 'agent-2': BORN(10), 'agent-1': BORN(20), 'agent-3': BORN(50) },
        ),
      );
      expect(card(container, 'agent-1')).toBeNull();
      expect(card(container, 'agent-3')).not.toBeNull();
      expect(group(container)?.textContent).toContain('1 running');
    });

    it('opens a descendant born this dispatch that has not started running yet', async () => {
      // A queued birth is still a birth: membership never waits on a run.
      const container = await renderWithAgents(
        [leadBlock],
        [],
        born(
          buildAgentForest(
            [],
            [
              { agentId: 'main', name: 'Main' },
              { agentId: 'agent-2', parentAgentId: 'main', name: 'Lead', status: 'running' },
              { agentId: 'agent-3', parentAgentId: 'agent-2', name: 'Queued', status: 'idle' },
            ],
          ),
          { 'agent-2': BORN(10), 'agent-3': BORN(50) },
        ),
      );
      expect(card(container, 'agent-3')).not.toBeNull();
      expect(group(container)).toBeNull();
    });

    it('folds every descendant when the records carry no birth time', async () => {
      // Nothing is proven, so nothing is expanded — and nothing is lost.
      const container = await renderWithAgents([leadBlock], [], buildAgentForest(
        [],
        [
          { agentId: 'main', name: 'Main' },
          { agentId: 'agent-2', parentAgentId: 'main', name: 'Lead', status: 'running' },
          { agentId: 'agent-1', parentAgentId: 'agent-2', name: 'Old', status: 'running' },
          { agentId: 'agent-3', parentAgentId: 'agent-2', name: 'New', status: 'running' },
        ],
      ));
      expect(card(container, 'agent-1')).toBeNull();
      expect(card(container, 'agent-3')).toBeNull();
      expect(group(container)?.getAttribute('data-other-descendants')).toBe('2');
      await act(async () => { groupToggle(container).click(); });
      expect(card(container, 'agent-1')).not.toBeNull();
      expect(card(container, 'agent-3')).not.toBeNull();
    });

    it('folds every descendant when the card has no window, even with a later run on the node', async () => {
      // The live node here reports a run that started at 00:55, well after
      // any birth in this tree, so borrowing it would let agent-3 through. It
      // is not a confirmed record of THIS dispatch — it is the agent's newest
      // run — so the card's missing window stays missing and everything folds.
      const container = await renderWithAgents(
        [lifecycleSubagentBlock('agent-2', { status: 'running', name: 'Lead', startedAt: undefined, endedAt: undefined })],
        [],
        born(
          buildAgentForest(
            [],
            [
              { agentId: 'main', name: 'Main' },
              { agentId: 'agent-2', parentAgentId: 'main', name: 'Lead', status: 'running', startedAt: BORN(55) },
              { agentId: 'agent-1', parentAgentId: 'agent-2', name: 'Old', status: 'completed' },
              { agentId: 'agent-3', parentAgentId: 'agent-2', name: 'New', status: 'running' },
            ],
          ),
          { 'agent-2': BORN(10), 'agent-1': BORN(20), 'agent-3': BORN(50) },
        ),
      );
      expect(card(container, 'agent-1')).toBeNull();
      expect(card(container, 'agent-3')).toBeNull();
      expect(group(container)?.getAttribute('data-other-descendants')).toBe('2');
    });

    it('keeps two dispatch cards for one agent independent, so opening one group opens only that one', async () => {
      // One agent, dispatched twice: the OLDER card and the NEWER card each
      // fold their own descendants. They must not share one open/closed
      // choice, or opening the older card's group would open the newer one's
      // as well. The two blocks differ only in the call that dispatched them.
      const OLD_START = BORN(30);
      const NEW_START = BORN(45);
      const cardFor = (id: string, call: string, startedAt: string): Block => {
        const base = lifecycleSubagentBlock('agent-2', { status: 'running', name: 'Lead', startedAt, endedAt: undefined });
        if (base.kind !== 'subagent') throw new Error('the fixture block is not a subagent card');
        return { ...base, id, parentToolCallId: call };
      };
      const older = cardFor('subagent-agent-2-old', 'call-lead-older', OLD_START);
      const newer = cardFor('subagent-agent-2-new', 'call-lead-newer', NEW_START);
      // A notice between the cards keeps both of them individually in view.
      const container = await renderWithAgents(
        [older, { kind: 'notice', id: 'between', text: 'boundary', tone: 'danger' }, newer],
        [],
        born(
          buildAgentForest(
            [],
            [
              { agentId: 'main', name: 'Main' },
              { agentId: 'agent-2', parentAgentId: 'main', name: 'Lead', status: 'running' },
              { agentId: 'agent-1', parentAgentId: 'agent-2', name: 'Old', status: 'completed' },
            ],
          ),
          { 'agent-2': BORN(10), 'agent-1': BORN(20) },
        ),
      );
      // Both cards fold the same historical descendant, so both groups exist.
      const groups = page_groups(container);
      expect(groups.length).toBe(2);
      expect(groups.every((row) => row?.getAttribute('data-other-descendants') === '1')).toBe(true);

      // Opening the first group's group must not open the second's.
      await act(async () => {
        const first = groups[0]!.querySelector<HTMLButtonElement>('[data-activity-toggle]')!;
        first.click();
      });
      const after = page_groups(container);
      expect(after[0]?.hasAttribute('data-other-descendants-open')).toBe(true);
      expect(after[1]?.hasAttribute('data-other-descendants-open')).toBe(false);
    });

    it('keeps a grandchild of a folded descendant folded, and lays out this run’s own', async () => {
      // Membership is per direct child. `agent-1` is the folded one, and its
      // child `agent-4` is reached only through it, so it is folded too.
      // `agent-3` is this dispatch's and lays out; its own child `agent-5` is
      // inside that card and is governed by that card's own children row.
      const container = await renderWithAgents(
        [leadBlock],
        [],
        tree([
          { agentId: 'agent-4', parentAgentId: 'agent-1', status: 'completed' },
          { agentId: 'agent-5', parentAgentId: 'agent-3', status: 'completed' },
        ]),
      );
      expect(group(container)?.getAttribute('data-other-descendants')).toBe('1');
      expect(card(container, 'agent-1')).toBeNull();
      expect(card(container, 'agent-4')).toBeNull();
      expect(card(container, 'agent-3')).not.toBeNull();
    });

    it('renders no fold group when every descendant belongs to this dispatch', async () => {
      const container = await renderWithAgents(
        [leadBlock],
        [],
        born(
          buildAgentForest(
            [],
            [
              { agentId: 'main', name: 'Main' },
              { agentId: 'agent-2', parentAgentId: 'main', name: 'Lead', status: 'running' },
              { agentId: 'agent-3', parentAgentId: 'agent-2', name: 'New', status: 'running' },
            ],
          ),
          { 'agent-2': BORN(10), 'agent-3': BORN(50) },
        ),
      );
      expect(card(container, 'agent-3')).not.toBeNull();
      expect(group(container)).toBeNull();
    });

    it('opens the folded descendants on click, and keeps the reader’s close', async () => {
      const { root, container } = makeRoot();
      const render = () => renderSettled(root, transcriptEl(transcriptState([leadBlock]), { forest: tree(), onOpenAgent: () => {} }));
      await render();
      await act(async () => { groupToggle(container).click(); });
      expect(group(container)?.getAttribute('data-other-descendants-open')).toBe('true');
      expect(card(container, 'agent-1')).not.toBeNull();

      // A status update must not reopen what the reader closed.
      await act(async () => { groupToggle(container).click(); });
      expect(group(container)?.hasAttribute('data-other-descendants-open')).toBe(false);
      expect(card(container, 'agent-1')).toBeNull();
      await render();
      expect(group(container)?.hasAttribute('data-other-descendants-open')).toBe(false);
    });
  });
  it('renders a suspended card compact and a completed parent does not inflate for a running child', async () => {
    const forest = buildAgentForest(
      [],
      [
        { agentId: 'main', name: 'Main' },
        { agentId: 'agent-parent', parentAgentId: 'main', name: 'Parent', status: 'completed', toolCallCount: 1 },
        { agentId: 'agent-grand', parentAgentId: 'agent-parent', name: 'Grand', status: 'running', toolCallCount: 0 },
      ],
    );
    const container = await renderWithAgents(
      [
        lifecycleSubagentBlock('agent-suspended', { status: 'suspended', name: 'Sleeper' }),
        // A non-compact entry between the cards keeps both individually visible.
        { kind: 'notice', id: 'break', text: 'boundary', tone: 'danger' },
        lifecycleSubagentBlock('agent-parent', { name: 'Parent' }),
      ],
      [],
      forest,
    );
    // Neither suspension nor an active grandchild inflates a card.
    const cards = [...container.querySelectorAll('[data-card-form]')];
    const byId = new Map(cards.map((card) => [card?.getAttribute('data-subagent-id'), card]));
    expect(byId.get('agent-suspended')?.getAttribute('data-card-form')).toBe('compact');
    expect(byId.get('agent-parent')?.getAttribute('data-card-form')).toBe('compact');
  });

  it('keeps every settled card visible in order and marks the failed one', async () => {
    const container = await renderWithAgents(
      [
        lifecycleSubagentBlock('agent-a', { name: 'Alpha' }),
        lifecycleSubagentBlock('agent-b', { name: 'Beta' }),
        lifecycleSubagentBlock('agent-c', {
          name: 'Gamma',
          status: 'failed',
          error: 'model request failed',
        }),
      ],
      [],
    );
    // All three stay on the timeline in time order — no counter swallows the
    // two that happened to succeed.
    const visible = [...container.querySelectorAll('[data-card-form]')];
    expect(visible.map((card) => card?.getAttribute('data-subagent-id'))).toEqual([
      'agent-a',
      'agent-b',
      'agent-c',
    ]);
    // The failure carries its reason and a danger wash the others do not.
    expect(visible[2]?.textContent).toContain('model request failed');
    expect(visible[2]?.querySelector('button')?.className).toContain('bg-danger');
    expect(visible[0]?.querySelector('button')?.className).not.toContain('bg-danger');
  });

  it('leaves the tool count empty when neither task nor roster ever reported one', async () => {
    const container = await renderWithAgents(
      [
        lifecycleSubagentBlock('agent-live', {
          status: 'running',
          endedAt: undefined,
          toolCallCount: 0,
          toolCallCountKnown: false,
        }),
      ],
      [],
    );
    const card = container.querySelector('[data-subagent-id="agent-live"]');
    expect(card?.getAttribute('data-card-form')).toBe('full');
    expect(card?.textContent).not.toContain('Not reported');
    expect(card?.textContent).not.toContain('0 tool');
  });

  it('shows the authoritative node count instead of a stale larger block snapshot', async () => {
    // The forest node is re-projected on every child update and may revise the
    // tally DOWN; the parent-timeline block keeps its stale snapshot. The node
    // declaration must win.
    const forest = buildAgentForest(
      [],
      [
        { agentId: 'main', name: 'Main' },
        {
          agentId: 'agent-live',
          parentAgentId: 'main',
          name: 'Live',
          status: 'running',
          toolCallCount: 4,
          toolCallCountKnown: true,
          toolCallCountAuthoritative: true,
        },
      ],
    );
    const container = await renderWithAgents(
      [
        lifecycleSubagentBlock('agent-live', {
          status: 'running',
          endedAt: undefined,
          toolCallCount: 17,
          toolCallCountKnown: true,
        }),
      ],
      [],
      forest,
    );
    const card = container.querySelector('[data-subagent-id="agent-live"]');
    expect(card?.textContent).toContain('4 tool');
    expect(card?.textContent).not.toContain('17 tool');
  });

  it('follows the live forest node when a resume outdates the dispatch block', async () => {
    // The block is the frozen snapshot of the previous (failed) run; the
    // forest node carries the fresh resumed run. Model, effort and the
    // terminal error must follow the node, and the stale endedAt must not
    // pin the resumed run at a fake 0ms.
    const forest = buildAgentForest(
      [],
      [
        { agentId: 'main', name: 'Main' },
        {
          agentId: 'agent-live',
          parentAgentId: 'main',
          name: 'Live',
          status: 'running',
          model: 'new-route/k3-256k',
          thinkingEffort: 'high',
          startedAt: new Date(Date.now() - 5_000).toISOString(),
        },
      ],
    );
    const container = await renderTranscript([
      lifecycleSubagentBlock('agent-live', {
        status: 'failed',
        error: 'stale quota error',
        model: 'old-route/k3',
        thinkingEffort: 'low',
      }),
    ], undefined, undefined, {
      forest,
      modelCatalog: [{ id: 'new-route/k3-256k', remote_id: 'k3-256k', provider_id: 'new-route', display_name: 'K3 Extended' }],
    });
    const card = container.querySelector('[data-subagent-id="agent-live"]');
    expect(card?.getAttribute('data-card-form')).toBe('full');
    expect(card?.querySelector('[data-subagent-model]')?.textContent).toBe('K3 Extended');
    await act(async () => { click(card!.querySelector('[data-subagent-model-toggle]')!); });
    expect(card?.querySelector('[data-subagent-model-raw]')?.textContent).toBe('new-route/k3-256k');
    expect(card?.textContent).not.toContain('old-route/k3');
    expect(card?.textContent).not.toContain('stale quota error');
    expect(card?.textContent).toContain('high');
    expect(card?.textContent).not.toContain('1m 30s');
    expect(card?.textContent).not.toContain('0ms');
  });

  it('leaves the tool count empty when the authoritative node withdraws known-ness', async () => {
    const forest = buildAgentForest(
      [],
      [
        { agentId: 'main', name: 'Main' },
        {
          agentId: 'agent-live',
          parentAgentId: 'main',
          name: 'Live',
          status: 'running',
          toolCallCount: 4,
          toolCallCountKnown: false,
          toolCallCountAuthoritative: true,
        },
      ],
    );
    const container = await renderWithAgents(
      [
        lifecycleSubagentBlock('agent-live', {
          status: 'running',
          endedAt: undefined,
          toolCallCount: 17,
          toolCallCountKnown: true,
        }),
      ],
      [],
      forest,
    );
    const card = container.querySelector('[data-subagent-id="agent-live"]');
    expect(card?.textContent).not.toContain('Not reported');
    expect(card?.textContent).not.toContain('17 tool');
  });

  it('resolves the tally with node declarations winning over stale blocks', () => {
    // Authoritative downward revision: node 4/known beats block 17/known.
    expect(
      resolveSubagentToolCalls(
        { toolCallCount: 17, toolCallCountKnown: true },
        { toolCallCount: 4, toolCallCountKnown: true },
      ),
    ).toEqual({ count: 4, known: true });
    // The node may also withdraw known-ness entirely.
    expect(
      resolveSubagentToolCalls(
        { toolCallCount: 17, toolCallCountKnown: true },
        { toolCallCount: 4, toolCallCountKnown: false },
      ),
    ).toEqual({ count: 4, known: false });
    // Without a node declaration the block's own declaration stands.
    expect(
      resolveSubagentToolCalls({ toolCallCount: 7, toolCallCountKnown: true }, undefined),
    ).toEqual({ count: 7, known: true });
    expect(
      resolveSubagentToolCalls(
        { toolCallCount: 7, toolCallCountKnown: true },
        { toolCallCount: 2 },
      ),
    ).toEqual({ count: 7, known: true });
    // Only when nothing declares does the legacy max of raw counts show,
    // treated as trustworthy (legacy blocks predate the known-ness flag).
    expect(
      resolveSubagentToolCalls({ toolCallCount: 17 }, { toolCallCount: 4 }),
    ).toEqual({ count: 17, known: true });
    expect(resolveSubagentToolCalls(undefined, undefined)).toEqual({ count: 0, known: true });
  });

  it('jump-to-spawn finds a settled card directly, with no fold to open first', async () => {
    const scrollIntoView = vi.fn();
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrollIntoView;
    try {
      const container = await renderWithAgents(
        [
          lifecycleSubagentBlock('agent-jump-a', { name: 'JumpAlpha' }),
          lifecycleSubagentBlock('agent-jump-b', { name: 'JumpBeta' }),
        ],
        [],
      );
      // Both cards are mounted in place, so the jump succeeds on the FIRST
      // pass — the old two-phase expand-then-find round trip is gone.
      expect(container.querySelector('[data-subagent-id="agent-jump-b"]')).not.toBeNull();
      let found = false;
      await act(async () => {
        flushSync(() => {
          found = revealSubagentCard('agent-jump-b');
        });
      });
      expect(found).toBe(true);
      expect(scrollIntoView).toHaveBeenCalledWith({ behavior: 'smooth', block: 'center' });
    } finally {
      Element.prototype.scrollIntoView = original;
    }
  });

  it('dissolves a 5-subagent batch into its historical turn fold when forest settles as completed/idle/lost, and keeps running older batches anchored in their dispatch turn', async () => {
    const batch = [
      { agentId: 'agent-1430', name: 'dsh_microkernel_eval_carbon', taskState: 'completed' as const, forestStatus: 'completed' as const },
      { agentId: 'agent-1431', name: 'dsh_microkernel_eval_opus', taskState: 'running' as const, forestStatus: 'idle' as const, error: 'AGY terminal status ERROR' },
      { agentId: 'agent-1432', name: 'timeline_expand_summary_clean', taskState: 'running' as const, forestStatus: 'completed' as const },
      { agentId: 'agent-1433', name: 'hooks_v2_rich_context', taskState: 'running' as const, forestStatus: 'idle' as const },
      { agentId: 'agent-1434', name: 'blocked_prompt_f1_reviewer', taskState: 'running' as const, forestStatus: 'running' as const },
    ];
    const snapshot: AgentTranscriptSnapshot = {
      attachments: [],
      todos: [],
      prompts: [],
      interactions: [],
      meta: {},
      hasMoreOlder: false,
      items: [
        {
          kind: 'turn',
          turnId: 't2328',
          ordinal: 2328,
          state: 'completed',
          origin: { kind: 'user' },
          prompt: 'Dispatch 5 background evaluations',
          startedAt: '2026-11-11T01:00:00.000Z',
          endedAt: '2026-11-11T01:02:00.000Z',
          stepsPartial: true,
          steps: [
            {
              kind: 'step',
              stepId: 't2328.2',
              turnId: 't2328',
              ordinal: 2,
              state: 'completed',
              frames: [{ kind: 'text', frameId: 'f-t2328-reply', role: 'assistant', text: 'Dispatched all 5 evaluations.' }],
            },
          ],
        },
        ...batch.map((entry, index) => ({
          kind: 'taskref' as const,
          refId: `ref-${entry.agentId}`,
          taskId: `task-${entry.agentId}`,
          at: `2026-11-11T01:00:1${index}.000Z`,
        })),
        {
          kind: 'turn',
          turnId: 't2329',
          ordinal: 2329,
          state: 'completed',
          origin: { kind: 'user' },
          prompt: 'Continue on next topic',
          startedAt: '2026-11-11T01:05:00.000Z',
          endedAt: '2026-11-11T01:06:00.000Z',
          steps: [
            {
              kind: 'step',
              stepId: 't2329.1',
              turnId: 't2329',
              ordinal: 1,
              state: 'completed',
              frames: [{ kind: 'text', frameId: 'f-t2329-reply', role: 'assistant', text: 'Next topic done.' }],
            },
          ],
        },
      ],
      tasks: batch.map((entry, index) => ({
        taskId: `task-${entry.agentId}`,
        kind: 'subagent' as const,
        state: entry.taskState,
        detached: true,
        agentId: entry.agentId,
        name: entry.name,
        ownerTurnId: undefined,
        parentToolCallId: `compacted-call-${index}`,
        startedAt: `2026-11-11T01:00:1${index}.000Z`,
        outputTail: '',
        error: entry.error,
      })),
    };
    const state = projectAgentTranscriptView(createViewState('session_batch_fold'), 'main', snapshot);
    const { root, container } = makeRoot();
    const makeForest = (lastStatus: 'running' | 'lost') =>
      buildAgentForest(
        [],
        [
          { agentId: 'main', name: 'Main' },
          ...batch.map((entry, index) => ({
            agentId: entry.agentId,
            parentAgentId: 'main',
            name: entry.name,
            status: index === batch.length - 1 ? lastStatus : entry.forestStatus,
            error: entry.error,
            toolCallCount: 2,
          })),
        ],
      );

    await renderSettled(root, transcriptEl(state, { forest: makeForest('running') }));
    const liveGroup = container.querySelector('[data-subagent-group="5"]')!;
    expect(liveGroup).not.toBeNull();
    expect(liveGroup?.getAttribute('data-subagent-group-done')).toBe('4');
    const allRowsWhileRunning = [...container.querySelectorAll('[data-transcript-virtual-item]')];
    const groupRowIndex = allRowsWhileRunning.findIndex((row) => row.contains(liveGroup));
    const turn2329RowIndex = allRowsWhileRunning.findIndex((row) => row.textContent?.includes('Continue on next topic'));
    expect(groupRowIndex).toBeGreaterThanOrEqual(0);
    expect(groupRowIndex).toBeLessThan(turn2329RowIndex);

    await renderSettled(root, transcriptEl(state, { forest: makeForest('lost') }));
    const settledGroup = container.querySelector('[data-subagent-group="5"]')!;
    expect(settledGroup).not.toBeNull();
    expect(settledGroup?.getAttribute('data-subagent-group-done')).toBe('5');
    expect(settledGroup.hasAttribute('data-subagent-group-settled')).toBe(true);
    expect(settledGroup.querySelector('[data-subagent-group-status] [role="img"]')).toBeNull();
    expect(settledGroup.textContent).toContain('5/5 done');
    expect(settledGroup.textContent).toContain('2 failed');
    // Settled subagents stay in their own calm milestone group rather than being swallowed into Worked.
    expect(container.querySelector('[data-history-fold]')?.textContent ?? '').not.toContain('5 subagents');
  });
});

describe('background question tool history', () => {
  it.each(['pending', 'answered', 'dismissed', 'unknown'] as const)('absorbs the AskUserQuestion tool row into the %s interaction row while preserving the tool receipt when unknown', async (status) => {
    const questions = [{ id: 'q1', question: 'Which checks?', options: [{ id: 'a', label: 'Typecheck' }] }];
    const receipt = 'task_id: question-example\ndescription: Which checks?\nstatus: running\nautomatic_notification: true\nnext_step: Continue your current work; the answer will arrive automatically when the user responds.';
    const snapshot: AgentTranscriptSnapshot = {
      tasks: [], attachments: [], todos: [], prompts: [], meta: {}, hasMoreOlder: false,
      interactions: status === 'unknown' ? [] : [{
        interactionId: 'question-bg', interactionKind: 'question', toolCallId: 'ask-bg', state: status,
        anchor: { kind: 'tool_call', toolCallId: 'ask-bg' }, origin: { agentId: 'main', turnId: 1 },
        request: { questions, created_at: '2026-01-01T00:00:01.000Z' },
        response: status === 'answered' ? { answers: { 'Which checks?': 'Typecheck' } } : undefined,
      }],
      items: [{ kind: 'turn', turnId: 't1', ordinal: 1, state: 'running', origin: { kind: 'user' },
        prompt: 'Run the selected checks.', startedAt: '2026-01-01T00:00:00.000Z', steps: [{
          kind: 'step', stepId: 't1.1', turnId: 't1', ordinal: 1, state: 'running', startedAt: '2026-01-01T00:00:01.000Z', frames: [{
            kind: 'tool', frameId: 'ask-bg-frame', toolCallId: 'ask-bg', name: 'AskUserQuestion', state: 'done',
            startedAt: '2026-01-01T00:00:01.000Z', input: { background: true, questions }, output: receipt,
          }, { kind: 'text', frameId: 'continued-work', role: 'assistant', text: 'Checking the implementation.' }],
        }],
      }],
    };
    const state = projectAgentTranscriptView(createViewState('session_test'), 'main', snapshot);
    const container = await renderTranscript([...state.blocks], undefined, state);
    const fold = container.querySelector('[data-history-fold]:not([data-history-fold-open])');
    if (fold !== null) await act(async () => { click(fold.querySelector('button')!); });
    const tool = container.querySelector('[data-tool-id="ask-bg"]');
    expect(state.blocks.find((block) => block.kind === 'tool')).toMatchObject({ output: receipt });
    if (status === 'unknown') {
      expect(tool).not.toBeNull();
      expect(tool!.textContent).toContain('Which checks?');
      expect(tool!.querySelector('[data-tool-state]')).toBeNull();
      expect(container.querySelector('[data-question-card], [data-question-history]')).toBeNull();
    } else if (status === 'pending') {
      expect(tool).toBeNull();
      expect(container.querySelector('[data-question-card]')).not.toBeNull();
      expect(container.querySelector('[data-question-history]')).toBeNull();
    } else {
      expect(tool).toBeNull();
      expect(container.querySelector(`[data-question-history="${status}"]`)).not.toBeNull();
      expect(container.querySelector('[data-question-card]')).toBeNull();
    }
  });
});

describe('background task notification folding (TUI-01)', () => {
  type SnapshotItem = AgentTranscriptSnapshot['items'][number];

  // Real wire shape: a background task's terminal notification arrives as a
  // user-role text frame carrying the task origin (wireAdapter's
  // taskNotificationOp), and projects to a system block with variant 'task'.
  function taskNotificationItem(turnId: string, ordinal: number, text: string): SnapshotItem {
    return {
      kind: 'turn',
      turnId,
      ordinal,
      state: 'completed',
      origin: { kind: 'task', taskId: `task-${turnId}` },
      steps: [
        {
          kind: 'step',
          stepId: `${turnId}.1`,
          turnId,
          ordinal: 1,
          state: 'completed',
          frames: [
            {
              kind: 'text',
              frameId: `f-${turnId}`,
              role: 'user',
              origin: { kind: 'task', taskId: `task-${turnId}` },
              text,
            },
          ],
        },
      ],
    };
  }

  function userPromptItem(turnId: string, ordinal: number, prompt: string): SnapshotItem {
    return {
      kind: 'turn',
      turnId,
      ordinal,
      state: 'completed',
      origin: { kind: 'user' },
      prompt,
      steps: [],
    };
  }

  it('renders question answers once per task and retains different questions with the same title', async () => {
    const item = (id: string, ordinal: number, answer: string, echo: boolean): SnapshotItem => ({
      kind: 'turn', turnId: `t${ordinal}`, ordinal, state: 'completed', origin: { kind: 'task', taskId: id },
      steps: [{
        kind: 'step', stepId: `t${ordinal}.1`, turnId: `t${ordinal}`, ordinal: 1, state: 'completed',
        frames: [
          ...(echo ? [{ kind: 'text', frameId: `task-notified:${id}`, role: 'user', taskId: id, origin: { kind: 'task', taskId: id }, text: 'Background question answered\nThe user answered "Which database?".' } as const] : []),
          { kind: 'text', frameId: `receipt-${id}`, role: 'user', origin: { kind: 'task', taskId: id }, text: `<notification id="task:${id}:completed" category="task" type="task.completed" source_kind="background_task" source_id="${id}">\nTitle: Background question answered\nSeverity: info\nThe user answered "Which database?".\n<answer>\n{"answers":{"Which database?":"${answer}"}}\n</answer>\n</notification>` },
        ],
      }],
    });
    const blocks = agentTranscriptToBlocks({ agent_id: 'main', items: [item('question-1', 1, 'Postgres', true), item('question-2', 2, 'SQLite', false)] });
    expect(blocks.flatMap((block) => block.kind === 'question' ? [block.request.question_id] : [])).toEqual(['question-1', 'question-2']);
    const container = await renderTranscript(blocks);
    const rows = [...container.querySelectorAll('[data-question-history="answered"]')];
    expect(rows).toHaveLength(2);
    expect(rows[0]?.textContent).toContain('Which database? · Postgres');
    expect(rows[1]?.textContent).toContain('Which database? · SQLite');
    for (const row of rows) {
      await act(async () => { click(row.querySelector('[data-activity-toggle]')!); });
    }
    expect(rows[0]?.textContent).toContain('Postgres');
    expect(rows[1]?.textContent).toContain('SQLite');
  });

  it('counts one completion per execution and keeps resumed receipts independent of the latest roster summary', async () => {
    const card: Block = {
      kind: 'subagent', id: 'subagent-inspector', subagentId: 'inspector', taskId: 'second', parentAgentId: 'main', parentToolCallId: undefined,
      parentTurnId: 't1', name: 'Inspector', description: undefined, model: 'example-model', thinkingEffort: 'high',
      status: 'completed', summary: 'Latest roster result must not replace past receipts.', error: undefined,
      startedAt: '2026-01-01T00:00:00.000Z', endedAt: '2026-01-01T00:03:00.000Z', toolCallCount: 0, transcript: [],
    };
    const note = (id: string, taskId: string, body: string): Block => ({
      kind: 'system', id, taskId, variant: 'task', turnId: 't2', createdAt: '2026-01-01T00:03:00.000Z',
      text: `Title: Background agent completed\n${body}`,
    });
    const tasks = ['first', 'second'].map((id, index) => ({
      id, session_id: 'session_test', kind: 'subagent' as const, agent_id: 'inspector', description: 'Inspect', status: 'completed' as const,
      created_at: '2026-01-01T00:00:00.000Z', started_at: '2026-01-01T00:00:00.000Z', completed_at: `2026-01-01T00:0${index + 1}:00.000Z`,
      output_preview: index === 0 ? 'First execution result.' : 'Second execution result.',
    }));
    const openAgent = vi.fn();
    const container = await renderTranscript([
      card, userBlock({ id: 'next-turn', text: 'Continue.', turnId: 't2' }),
      { kind: 'thinking', id: 'thought', text: 'Compare.', streaming: false, turnId: 't2', createdAt: undefined },
      note('system-receipt-first', 'first', 'First execution result.'),
      note('system-agent-frame-task-notified:first', 'first', 'Completed.'),
      note('system-receipt-second', 'second', 'Second execution result.'),
      { ...assistantBlock('reply', 'Reviewed.'), turnId: 't2' },
    ], undefined, { tasks }, { onOpenAgent: openAgent });
    expect(container.querySelector('[data-history-fold]')).toBeNull();
    const endings = [...container.querySelectorAll('[data-subagent-ended]')];
    expect(endings).toHaveLength(2);
    expect(endings[0]?.textContent).toContain('First execution result.');
    expect(endings[1]?.textContent).toContain('Second execution result.');
    expect(endings[0]?.textContent).toContain('1m');
    expect(endings[1]?.textContent).toContain('2m');
    expect(endings.every((row) => !row.textContent?.includes('Latest roster result'))).toBe(true);
    expect(endings[0]?.textContent).not.toContain('Example Display');
    expect(endings[1]?.textContent).toContain('Unknown model');
    expect(endings[1]?.querySelector('[data-subagent-model="example-model"]')).not.toBeNull();
    expect(endings[0]!.querySelector('[data-subagent-ended-dispatch]')).toBeNull();
    expect(container.querySelectorAll('[data-subagent-ended-dispatch="inspector"]')).toHaveLength(1);
    await act(async () => { click(endings[0]!.querySelector('[data-agent-open]')!); });
    expect(openAgent).toHaveBeenCalledWith('inspector');
    await act(async () => { click(endings[1]!.querySelector('[data-subagent-ended-dispatch]')!); });
    expect(container.querySelector('[data-subagent-id="inspector"]')).not.toBeNull();
  });

  it('keeps every background notification inline, including successes', async () => {
    const blocks = agentTranscriptToBlocks({
      agent_id: 'main',
      items: [
        taskNotificationItem('t-n1', 1, 'Background agent completed\nSearch config completed.'),
        taskNotificationItem('t-n2', 2, 'Background agent completed\nIndex rebuild completed.'),
        userPromptItem('t-u1', 3, 'break the run here'),
        taskNotificationItem('t-n3', 4, 'Background agent completed\nWrap-up completed.'),
      ],
    });
    expect(
      blocks.filter((block) => block.kind === 'system' && block.variant === 'task'),
    ).toHaveLength(3);
    const container = await renderTranscript(blocks);
    // All three notifications are on screen at once; none is behind a counter.
    expect(container.querySelector('[data-history-run]')).toBeNull();
    expect(container.querySelectorAll('[data-system="task"]')).toHaveLength(3);
    expect(container.textContent).toContain('break the run here');
  });

  it('renders failed or timed-out task notifications as quiet 1-line ActivityRows (never TimelineErrorCallout) with expandable copyable output', async () => {
    const blocks = agentTranscriptToBlocks({
      agent_id: 'main',
      items: [
        taskNotificationItem('t-f1', 1, 'Background agent failed\nProvider returned 403.'),
        taskNotificationItem('t-f2', 2, 'Title: Background agent timed_out\nSeverity: warning\nDeadline exceeded.'),
        taskNotificationItem('t-f3', 3, 'Background agent completed\nDone.'),
      ],
    });
    const container = await renderTranscript(blocks);
    const rows = [...container.querySelectorAll('[data-system="task"]')];
    expect(rows).toHaveLength(3);
    expect(container.querySelector('[data-timeline-error-callout]')).toBeNull();
    expect(rows[0]?.querySelector('[data-activity-toggle]')?.className).toContain('bg-danger/[0.05]');
    expect(rows[1]?.querySelector('[data-activity-toggle]')?.className).toContain('bg-danger/[0.05]');
    expect(rows[2]?.querySelector('[data-activity-toggle]')?.className).not.toContain('bg-danger/[0.05]');
    await act(async () => { click(rows[0]!.querySelector('[data-activity-toggle]')!); });
    expect(rows[0]?.querySelector('[data-copy-state]')).not.toBeNull();
  });

  it('names each notification by its headline so a settled row is never a bare "Task"', async () => {
    const blocks = agentTranscriptToBlocks({
      agent_id: 'main',
      items: [
        taskNotificationItem('t-h1', 1, 'Title: Background agent timed_out\nSeverity: warning\nDeadline exceeded.'),
        taskNotificationItem('t-h2', 2, 'Background agent completed\nIndex rebuild completed.'),
      ],
    });
    const container = await renderTranscript(blocks);
    const rows = [...container.querySelectorAll('[data-system="task"]')];
    expect(rows[0]?.textContent).toContain('Background agent timed_out');
    expect(rows[0]?.textContent).not.toContain('Title:');
    expect(rows[1]?.textContent).toContain('Background agent completed');
    // The body stays folded until the row is opened.
    expect(rows[1]?.textContent).not.toContain('Index rebuild completed.');
  });

  it('correlates 4x web_shared_remote_spaces activity, same-agent fail-then-succeed runs, and independent questions/bash failures', async () => {
    const subagentTask = (
      taskId: string, agentId: string, name: string, parentToolCallId: string, description: string,
      state: 'completed' | 'failed', startedAt: string, endedAt: string, extra: Record<string, unknown>,
    ) => ({
      taskId, kind: 'subagent' as const, state, detached: true, agentId, name, parentToolCallId, description,
      model: 'axon/gpt-5.6-luna', startedAt, endedAt, outputTail: '', ...extra,
    });
    const askInteraction = (
      interactionId: string, toolCallId: string, turnId: number, state: 'answered' | 'dismissed',
      createdAt: string, id: string, question: string, options: { id: string; label: string }[], answer?: string,
    ) => ({
      interactionId, interactionKind: 'question' as const, toolCallId, state,
      anchor: { kind: 'tool_call' as const, toolCallId }, origin: { agentId: 'main', turnId },
      request: { questions: [{ id, question, options }], created_at: createdAt },
      ...(answer === undefined ? {} : { response: { answers: { [question]: answer } } }),
    });
    const askFrame = (frameId: string, toolCallId: string, taskId: string, id: string, question: string) => ({
      kind: 'tool' as const, frameId, toolCallId, name: 'AskUserQuestion', state: 'done' as const,
      input: { background: true, questions: [{ id, question }] },
      output: `task_id: ${taskId}\ndescription: ${question}\nstatus: running\nautomatic_notification: true`,
    });
    const agentRunFrame = (frameId: string, toolCallId: string, input: Record<string, unknown>, agentId: string, name: string, taskId: string) => ({
      kind: 'tool' as const, frameId, toolCallId, name: 'AgentRun', state: 'done' as const, input,
      output: `status: running\nagent_id: ${agentId}\nname: ${name}\ntask_id: ${taskId}`,
      agentRefs: [{ agentId, role: 'child' as const }],
    });
    const sendFrame = (frameId: string, toolCallId: string, message: string, status: string, message_id: string) => ({
      kind: 'tool' as const, frameId, toolCallId, name: 'AgentSend', state: 'done' as const,
      input: { target: 'web_shared_remote_spaces', message },
      output: JSON.stringify({ status, message_id, target: { agent_id: 'agent_web_shared', name: 'web_shared_remote_spaces' } }),
    });
    const taskFrame = (frameId: string, taskId: string, text: string) => ({
      kind: 'text' as const, frameId, role: 'user' as const, origin: { kind: 'task' as const, taskId }, text,
    });
    const dbOpts = [{ id: 'pg', label: 'Postgres' }, { id: 'sq', label: 'SQLite' }];
    const snapshot: AgentTranscriptSnapshot = {
      attachments: [], todos: [], prompts: [], meta: {}, hasMoreOlder: false,
      tasks: [
        subagentTask('task-web-shared-1', 'agent_web_shared', 'web_shared_remote_spaces', 'call-web-1', 'Audit remote spaces', 'completed', '2026-01-01T00:00:01.000Z', '2026-01-01T00:01:01.000Z', { thinkingEffort: 'high', resultSummary: 'Completed initial remote spaces audit.' }),
        subagentTask('task-worker-fail', 'agent_retry', 'migrator', 'call-retry-1', 'Run migration', 'failed', '2026-01-01T00:00:02.000Z', '2026-01-01T00:00:30.000Z', { error: 'Quota limit reached on initial run.' }),
        subagentTask('task-worker-ok', 'agent_retry', 'migrator', 'call-retry-2', 'Resume migration', 'completed', '2026-01-01T00:02:02.000Z', '2026-01-01T00:02:45.000Z', { resultSummary: 'Migration succeeded on resumed run.' }),
        { taskId: 'task-bash-fail', kind: 'shell', state: 'failed', detached: true, toolCallId: 'call-bash-bg', description: 'Build production bundle', command: 'pnpm build', exitCode: 2, startedAt: '2026-01-01T00:02:10.000Z', endedAt: '2026-01-01T00:02:20.000Z', outputTail: '', error: 'Build failed with exit code 2.' },
      ],
      interactions: [
        askInteraction('question-db-1', 'call-ask-1', 1, 'answered', '2026-01-01T00:00:05.000Z', 'db', 'Which database?', dbOpts, 'Postgres'),
        askInteraction('question-db-2', 'call-ask-2', 2, 'answered', '2026-01-01T00:01:55.000Z', 'db', 'Which database?', dbOpts, 'SQLite'),
        askInteraction('question-skip-3', 'call-ask-3', 2, 'dismissed', '2026-01-01T00:02:00.000Z', 'opt', 'Enable verbose telemetry?', [{ id: 'y', label: 'Yes' }, { id: 'n', label: 'No' }]),
      ],
      items: [
        {
          kind: 'turn', turnId: 't1', ordinal: 1, state: 'completed', origin: { kind: 'user' }, prompt: 'Coordinate remote spaces and migration.',
          steps: [{
            kind: 'step', stepId: 't1.1', turnId: 't1', ordinal: 1, state: 'completed',
            frames: [
              askFrame('f-ask-1', 'call-ask-1', 'question-db-1', 'db', 'Which database?'),
              agentRunFrame('f-call-web-1', 'call-web-1', { name: 'web_shared_remote_spaces', description: 'Audit remote spaces', prompt: 'Inspect spaces' }, 'agent_web_shared', 'web_shared_remote_spaces', 'task-web-shared-1'),
              agentRunFrame('f-call-retry-1', 'call-retry-1', { name: 'migrator', description: 'Run migration', prompt: 'Migrate DB' }, 'agent_retry', 'migrator', 'task-worker-fail'),
              sendFrame('f-send-1', 'call-send-1', 'Check SSH host config first.', 'delivered', 'msg-web-1'),
              sendFrame('f-send-2', 'call-send-2', 'Also verify workspace permissions.', 'delivered', 'msg-web-2'),
              sendFrame('f-send-queued', 'call-send-queued', 'Hold until lock releases.', 'queued', 'msg-web-queued'),
            ],
          }],
        },
        {
          kind: 'turn', turnId: 't2', ordinal: 2, state: 'completed', origin: { kind: 'user' }, prompt: 'Resume failed migration and check outputs.',
          steps: [{
            kind: 'step', stepId: 't2.1', turnId: 't2', ordinal: 1, state: 'completed',
            frames: [
              taskFrame('f-note-web-1', 'task-web-shared-1', '<notification id="task:task-web-shared-1:completed" category="task" type="task.completed" source_kind="subagent_task" source_id="task-web-shared-1" agent_id="agent_web_shared">\nTitle: Background agent completed (web_shared_remote_spaces)\nSeverity: success\nSummary: Completed initial remote spaces audit.\n</notification>'),
              askFrame('f-ask-2', 'call-ask-2', 'question-db-2', 'db', 'Which database?'),
              askFrame('f-ask-3', 'call-ask-3', 'question-skip-3', 'opt', 'Enable verbose telemetry?'),
              agentRunFrame('f-call-retry-2', 'call-retry-2', { resume: 'agent_retry', description: 'Resume migration', prompt: 'Continue migration' }, 'agent_retry', 'migrator', 'task-worker-ok'),
              taskFrame('f-note-retry-ok', 'task-worker-ok', '<notification id="task:task-worker-ok:completed" category="task" type="task.completed" source_kind="subagent_task" source_id="task-worker-ok" agent_id="agent_retry">\nTitle: Background agent completed (migrator)\nSeverity: success\nSummary: Migration succeeded on resumed run.\n</notification>'),
              taskFrame('f-note-bash-fail', 'task-bash-fail', '<notification id="task:task-bash-fail:failed" category="task" type="task.failed" source_kind="background_task" source_id="task-bash-fail">\nTitle: Background command failed\nSeverity: error\nTask ID: task-bash-fail\nDescription: Build production bundle\nCommand: pnpm build\nExit code: 2\n</notification>'),
              taskFrame('f-note-unproven', 'task-unproven', 'Unclassified background payload arrived.'),
              { kind: 'text', frameId: 'f-reply-t2', role: 'assistant', text: 'All checks reconciled.' },
            ],
          }],
        },
      ],
    };
    const state = projectAgentTranscriptView(createViewState('session_test'), 'main', snapshot);
    const { root, container } = makeRoot();
    await renderSettled(root, virtualTranscript(state));
    const scroll = container.querySelector('[data-transcript-scroll]') as HTMLElement;

    // 1) Cross-turn completion for web_shared_remote_spaces stays visible outside any fold at its first result position
    const endings = [...container.querySelectorAll('[data-subagent-ended]')];
    expect(endings).toHaveLength(1);
    expect(endings[0]?.closest('[data-history-fold]')).toBeNull();
    expect(endings[0]?.textContent).toContain('web_shared_remote_spaces');
    expect(endings[0]?.textContent).toContain('Completed initial remote spaces audit.');

    // 2) Settled questions absorb their AskUserQuestion tool row: one collapsible summary per questionId
    expect(state.blocks.filter((block) => block.kind === 'question')).toHaveLength(3);
    expect(container.querySelector('[data-tool-id="call-ask-2"]')).toBeNull();
    expect(container.querySelector('[data-tool-id="call-ask-3"]')).toBeNull();
    expect(container.textContent).toContain('Which database? · SQLite');
    const dismissedRows = [...container.querySelectorAll('[data-question-history="dismissed"]')];
    expect(dismissedRows).toHaveLength(1);
    expect(dismissedRows[0]?.textContent).toContain('Enable verbose telemetry?');

    // 3) Settled routine Bash failure folds into HistoryFold with failed count; opening the fold shows quiet 1-line ActivityRow
    const settledFolds = [...container.querySelectorAll('[data-history-fold]')];
    expect(settledFolds.some((fold) => fold.textContent?.includes('1 failed'))).toBe(true);
    for (const fold of settledFolds) {
      const toggle = fold.querySelector<HTMLElement>('[data-activity-toggle]');
      if (toggle?.getAttribute('aria-expanded') === 'false') {
        await act(async () => { click(toggle); });
      }
    }
    const taskRows = [...container.querySelectorAll('[data-system="task"]')];
    const bashFailRow = taskRows.find((row) => row.textContent?.includes('Background command failed'));
    expect(bashFailRow).toBeDefined();
    expect(bashFailRow?.textContent).toContain('Build production bundle · exit 2');
    expect(bashFailRow?.closest('[data-fold-member]')).not.toBeNull();
    const unprovenRow = taskRows.find((row) => row.textContent?.includes('Task notification'));
    expect(unprovenRow).toBeDefined();

    // 4) Same-agent fail-then-succeed keeps both run cards distinct (resumed run at bottom, failed first run at top)
    expect([...container.querySelectorAll('[data-subagent-id="agent_retry"]')].some(
      (card) => card.textContent?.includes('Migration succeeded on resumed run.'),
    )).toBe(true);

    const turn1State = projectAgentTranscriptView(createViewState('session_test'), 'main', {
      ...snapshot,
      items: [snapshot.items[0]!],
      interactions: [snapshot.interactions[0]!],
    });
    await renderSettled(root, virtualTranscript(turn1State));
    expect(container.querySelector('[data-tool-id="call-ask-1"]')).toBeNull();
    expect(container.textContent).toContain('Which database? · Postgres');

    // 5) Delivered AgentSends fold into the contiguous HistoryFold with "Sent to web_shared_remote_spaces: 2"
    const folds = [...container.querySelectorAll('[data-history-fold]')];
    expect(folds[0]?.textContent).toContain('Sent to web_shared_remote_spaces: 2');
    // Queued AgentSend stays visible outside the fold
    const queuedRow = container.querySelector('[data-agent-message-delivery="queued"]')?.closest('[data-agent-event="sent"]');
    expect(queuedRow).not.toBeNull();
    expect(queuedRow?.closest('[data-history-fold]')).toBeNull();

    // Expanding the fold reveals the 2 delivered messages with individual message_id expandable details
    for (const fold of folds) {
      const toggle = fold.querySelector<HTMLElement>('[data-activity-toggle]') ?? fold.querySelector<HTMLElement>('button');
      if (toggle !== null && toggle.getAttribute('aria-expanded') !== 'true') {
        await act(async () => { click(toggle); });
      }
    }
    const deliveredRows = [...container.querySelectorAll('[data-agent-message-delivery="delivered"]')].map(
      (node) => node.closest('[data-agent-event="sent"]')!,
    );
    expect(deliveredRows).toHaveLength(2);
    expect(deliveredRows[0]?.getAttribute('data-agent-message-id')).toBe('msg-web-1');
    expect(deliveredRows[1]?.getAttribute('data-agent-message-id')).toBe('msg-web-2');
    const toggleBtn = (deliveredRows[0]!.querySelector('[data-invocation-toggle]') ??
      deliveredRows[0]!.querySelector('[data-activity-toggle]')) as HTMLElement;
    await act(async () => { click(toggleBtn); });
    expect(deliveredRows[0]?.textContent).toContain('msg-web-1');
    expect(deliveredRows[0]?.textContent).toContain('Check SSH host config first.');
    expect(container.querySelector('[data-subagent-id="agent_retry"]')?.textContent).toContain('Quota limit reached on initial run.');
  });
});

describe('terminal pile-up folding (timeline tail)', () => {
  function answeredQuestionBlock(id: string, question: string): Block {
    return {
      kind: 'question',
      id,
      request: {
        question_id: id,
        session_id: 'session_test',
        questions: [{ id: 'choice', question, options: [{ id: 'a', label: 'A' }] }],
        created_at: '2026-01-01T00:00:02.000Z',
      },
      outcome: { kind: 'answered', at: '2026-01-01T00:00:03.000Z' },
    };
  }

  function markerNoticeBlock(id: string): Block {
    return {
      kind: 'notice',
      id: `agent-marker-${id}`,
      text: id,
      tone: 'neutral',
      i18n: { key: 'transcript.marker.goal' },
    };
  }

  function abortedNoticeBlock(promptId: string, turnId?: string): Block {
    return {
      kind: 'notice',
      id: `notice-aborted-${promptId}`,
      text: 'Prompt aborted',
      tone: 'neutral',
      i18n: { key: 'notice.promptAborted' },
      turnId,
    };
  }

  function failedNoticeBlock(promptId: string, turnId?: string): Block {
    return {
      kind: 'notice',
      id: `notice-failed-${promptId}`,
      text: 'Prompt failed',
      tone: 'danger',
      i18n: { key: 'notice.promptFailed' },
      turnId,
    };
  }

  function interruptionNoticeBlock(turnId: string): Block {
    return {
      kind: 'notice',
      id: `agent-marker-${turnId}-interruption`,
      text: 'interruption',
      tone: 'neutral',
      i18n: { key: 'transcript.marker.interruption' },
      turnId,
    };
  }

  const stoppedTail = {
    turnId: 't-latest',
    state: 'cancelled',
    endedAt: '2026-01-01T09:00:00.000Z',
    durationMs: 12_000,
    ttftMs: undefined,
    usage: undefined,
    tokensPerSecond: undefined,
  } as const;

  it('keeps the answered-question + aborted-divider pile readable in place', async () => {
    const container = await renderTranscript([
      userBlock({ id: 'u1', text: 'kick off' }),
      assistantBlock('a1', 'done with the first pass'),
      answeredQuestionBlock('question-q1', 'Continue with the plan?'),
      abortedNoticeBlock('prompt-1'),
      answeredQuestionBlock('question-q2', 'Ship the second part?'),
      abortedNoticeBlock('prompt-2'),
    ]);
    // No fold: both answered questions keep their own line, and both aborted
    // dividers are readable without a click.
    expect(container.querySelector('[data-history-run]')).toBeNull();
    expect(container.querySelectorAll('[data-history-line]')).toHaveLength(2);
    expect(container.textContent).toContain('Continue with the plan?');
    expect(container.textContent).toContain('Ship the second part?');
    expect(container.textContent).toContain('Prompt aborted');
  });

  it('names only a subagent origin on a resolved approval line', async () => {
    const resolved = (id: string, originAgentId: string): Block => ({
      ...(virtualApprovalBlock(id) as Extract<Block, { kind: 'approval' }>),
      originAgentId,
      resolution: { decision: 'approved', resolvedAt: '2026-01-01T00:01:00.000Z' },
    });
    const container = await renderTranscript([
      userBlock({ id: 'u1', text: 'kick off' }),
      resolved('approval-main', 'main'),
      resolved('approval-child', 'agent-writer'),
    ]);
    const lines = [...container.querySelectorAll('[data-history-line]')].map((line) => line.textContent ?? '');
    expect(lines).toHaveLength(2);
    expect(lines[0]).not.toContain('main');
    expect(lines[0]).toContain('Bash · Run command');
    expect(lines[1]).toContain('agent-writer · Bash · Run command');
  });

  it('shows every historical failure inline and still renders the latest tail', async () => {
    // Kept inside the virtual window: the point is that the failures are
    // inline, not that they survive being scrolled off screen.
    const before = Array.from({ length: 2 }, (_, index) => markerNoticeBlock(`before-${index}`));
    const after = Array.from({ length: 2 }, (_, index) => markerNoticeBlock(`after-${index}`));
    const container = await renderTranscript(
      [
        userBlock({ id: 'u-pile', text: 'run the old work', turnId: 't-old' }),
        { ...assistantBlock('a-pile', 'old work ended'), turnId: 't-old' },
        ...before,
        failedNoticeBlock('old-1', 't-old-1'),
        failedNoticeBlock('old-2', 't-old-2'),
        failedNoticeBlock('old-3', 't-old-3'),
        abortedNoticeBlock('old-abort', 't-old-4'),
        failedNoticeBlock('old-4', 't-old-5'),
        interruptionNoticeBlock('t-old-6'),
        ...after,
      ],
      undefined,
      { turnTail: stoppedTail },
    );

    // Every one of the four historical failures stays countable inline as a
    // quiet superseded row rather than shouting as 4 stacked danger cards.
    expect(container.querySelector('[data-history-run]')).toBeNull();
    expect(container.querySelectorAll('[data-notice-superseded="true"]')).toHaveLength(4);
    expect(container.querySelector('[data-timeline-error-callout]')).toBeNull();
    expect(container.textContent).toContain('Turn failed');
    expect(container.textContent).toContain('Prompt aborted');
    expect(container.textContent).toContain('You stopped this turn');
    // The stopped tail still owns the latest outcome line.
    expect(container.querySelector('[data-turn-tail-state="cancelled"]')).not.toBeNull();
  });

  it('deduplicates same-turn failure notice beside failed tail while keeping independent same-turn danger notices and interruption markers unfolded', async () => {
    const currentTail = {
      ...stoppedTail,
      state: 'failed',
      error: 'Provider rejected the request',
    } as const;
    const container = await renderTranscript(
      [
        { ...assistantBlock('a-current', 'latest attempt'), turnId: 't-latest' },
        markerNoticeBlock('historical-neighbour'),
        failedNoticeBlock('latest', 't-latest'),
        {
          kind: 'notice',
          id: 'independent-error',
          text: 'Independent downstream warning not in tail',
          tone: 'danger',
          turnId: 't-latest',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
        {
          kind: 'notice',
          id: 'prefix-only-error',
          text: 'Provider rejected the request while writing recovery journal',
          tone: 'danger',
          turnId: 't-latest',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
        abortedNoticeBlock('latest-aborted', 't-latest'),
        interruptionNoticeBlock('t-latest'),
      ],
      undefined,
      { turnTail: currentTail },
    );

    expect(container.querySelector('[data-history-run]')).toBeNull();
    expect(container.querySelectorAll('[data-notice-tone="danger"]')).toHaveLength(2);
    expect(container.textContent).toContain('Independent downstream warning not in tail');
    expect(container.textContent).toContain('Provider rejected the request while writing recovery journal');
    expect(container.textContent).toContain('Provider rejected the request');
    expect(container.textContent).toContain('Prompt aborted');
    expect(container.textContent).toContain('You stopped this turn');
    expect(container.querySelector('[data-turn-tail-state="failed"]')).not.toBeNull();
  });

  it('keeps a lone unresolved tail failure prominent and quiets earlier failures once a subsequent turn or retry follows', async () => {
    const detailedFailNotice: Block = {
      kind: 'notice',
      id: 'notice-failed-old-fail',
      text: 'Upstream 502 Bad Gateway',
      tone: 'danger',
      errorDetails: '{"status":502,"request_id":"req_502_tr"}',
      i18n: { key: 'notice.promptFailed' },
      turnId: 't1',
    };

    const activeTail = await renderTranscript([
      userBlock({ id: 'u1', text: 'turn 1', turnId: 't1' }),
      detailedFailNotice,
    ]);
    expect(activeTail.querySelectorAll('[data-notice-tone="danger"]')).toHaveLength(1);
    expect(activeTail.querySelector('[data-timeline-error-callout]')).not.toBeNull();
    expect(activeTail.querySelector('[data-notice-superseded="true"]')).toBeNull();
    expect(activeTail.querySelector('[data-timeline-divider][data-notice-tone]')).toBeNull();

    const supersededByNextTurn = await renderTranscript([
      userBlock({ id: 'u1', text: 'turn 1', turnId: 't1' }),
      detailedFailNotice,
      userBlock({ id: 'u2', text: '继续', turnId: 't2' }),
    ]);
    expect(supersededByNextTurn.querySelectorAll('[data-notice-tone="danger"]')).toHaveLength(0);
    const quietNotice = supersededByNextTurn.querySelector<HTMLElement>('[data-notice-superseded="true"]');
    expect(quietNotice).not.toBeNull();
    expect(quietNotice?.hasAttribute('data-activity-row')).toBe(true);
    expect(supersededByNextTurn.querySelector('[data-timeline-error-callout]')).toBeNull();
    expect(quietNotice?.querySelector('[data-copy-state]')).not.toBeNull();
  });

  it('keeps a lone aborted divider as a single line', async () => {
    const container = await renderTranscript([
      assistantBlock('a1', 'final answer'),
      abortedNoticeBlock('prompt-1'),
    ]);
    expect(container.querySelector('[data-history-run]')).toBeNull();
    expect(container.textContent).toContain('Prompt aborted');
  });

  it('keeps a pending question in the conversation lane while settled neighbours sit in the activity lane', async () => {
    const container = await renderTranscript([
      assistantBlock('a1', 'working through it'),
      answeredQuestionBlock('question-q1', 'First pick?'),
      abortedNoticeBlock('prompt-1'),
      virtualQuestionBlock('question-pending'),
    ]);
    // The pending question is still the current turn, so it keeps the full
    // card in the conversation lane; the answered one became a settled record.
    const lane = (blockId: string) =>
      container.querySelector(`[data-block-id="${blockId}"]`)?.getAttribute('data-timeline-lane');
    expect(lane('question-pending')).toBe('conversation');
    expect(lane('question-q1')).toBe('activity');
    expect(container.textContent).toContain('Pick one');
    // And the settled record is visible, not folded away.
    expect(container.querySelector('[data-history-line]')).not.toBeNull();
    expect(container.textContent).toContain('First pick?');
  });

  it('projects a cron injection once at its turn anchor without leaking the envelope', async () => {
    const blocks = agentTranscriptToBlocks({
      agent_id: 'main',
      items: [
        {
          kind: 'turn',
          turnId: 't-cron',
          ordinal: 1,
          state: 'completed',
          origin: { kind: 'cron', payload: { kind: 'cron_job', jobId: 'nightly' } },
          prompt: '<cron-fire jobId="nightly">\n<prompt>\nRun the nightly report.\n</prompt>\n</cron-fire>',
          startedAt: '2026-01-01T00:00:05.000Z',
          endedAt: '2026-01-01T00:00:06.000Z',
          steps: [],
        },
        {
          kind: 'marker',
          markerId: 'cron-fired-1',
          marker: 'cron.fired',
          payload: { origin: { kind: 'cron_job', jobId: 'nightly' } },
          at: '2026-01-01T00:00:06.000Z',
        },
      ],
    });
    const cronSystem = blocks.find(
      (block) => block.kind === 'system' && block.variant === 'cron_job',
    );
    expect(cronSystem).toMatchObject({
      kind: 'system',
      text: 'Run the nightly report.',
      createdAt: '2026-01-01T00:00:05.000Z',
      turnId: 't-cron',
    });
    expect(blocks).toHaveLength(1);
    expect(blocks.some((block) => block.kind === 'user')).toBe(false);
    expect(blocks.some((block) => block.id === 'agent-marker-cron-fired-1')).toBe(false);

    const container = await renderTranscript(blocks);
    expect(container.querySelector('[data-history-run]')).toBeNull();
    expect(container.querySelectorAll('[data-system="cron_job"]')).toHaveLength(1);
    expect(container.textContent).toContain('Scheduled job');
    expect(container.textContent).not.toContain('Run the nightly report.');
    expect(container.textContent).not.toContain('cron.fired');
    expect(container.textContent).not.toContain('<cron-fire');
    await act(async () => {
      click(container.querySelector('[data-system="cron_job"] button')!);
    });
    expect(container.textContent).toContain('Run the nightly report.');
    expect(container.textContent).not.toContain('<cron-fire');
  });
});

describe('read-run folding (fold-steps)', () => {
  function stepTool(toolCallId: string, overrides: Partial<Extract<Block, { kind: 'tool' }>> = {}): Block {
    return {
      kind: 'tool',
      id: `tool-${toolCallId}`,
      toolCallId,
      name: 'Read',
      argsText: '',
      args: { file_path: `C:/w/${toolCallId}.ts` },
      display: undefined,
      description: undefined,
      status: 'done',
      output: 'ok',
      isError: undefined,
      startedAt: undefined,
      durationMs: undefined,
      progressText: undefined,
      ...overrides,
    };
  }

  function stepShell(id: string, overrides: Partial<Extract<Block, { kind: 'shell' }>> = {}): Block {
    return {
      kind: 'shell',
      id,
      commandId: id,
      command: 'npm test',
      output: '',
      done: true,
      isError: undefined,
      ...overrides,
    };
  }

  function renderTranscriptInto(root: Root, blocks: Block[]): Promise<void> {
    return renderSettled(root, transcriptEl(transcriptState(blocks)));
  }

  async function withFold<T>(on: boolean, run: () => Promise<T>): Promise<T> {
    writeSettings({ foldSteps: on });
    try {
      return await run();
    } finally {
      writeSettings({ foldSteps: false });
    }
  }

  const reads = () => [
    stepTool('plan', { name: 'Read' }),
    stepTool('notes', { name: 'Read' }),
    stepTool('grep', { name: 'Grep', args: { pattern: 'TODO' } }),
  ];

  it('is off by default: every settled action stays in place in the timeline', async () => {
    const container = await renderTranscript([...reads(), stepShell('shell-1')]);
    expect(container.querySelector('[data-read-run]')).toBeNull();
    expect(container.querySelectorAll('[data-tool-id]')).toHaveLength(3);
    expect(container.querySelectorAll('[data-shell]')).toHaveLength(1);
  });

  it('when on, folds ≥3 pure reads into one line that names every object', async () => {
    await withFold(true, async () => {
      const container = await renderTranscript(reads());
      const run = container.querySelector('[data-read-run]');
      expect(run?.getAttribute('data-read-run')).toBe('3');
      expect(run?.textContent).toContain('read plan.ts, notes.ts');
      expect(run?.textContent).toContain('searched TODO');
      expect(container.querySelectorAll('[data-tool-id]')).toHaveLength(0);
      // Expand: the members hang in original order on the nested spine.
      await act(async () => { click(run!.querySelector('button')!); });
      const order = [...container.querySelectorAll('[data-tool-id]')].map((el) => el?.getAttribute('data-tool-id'));
      expect(order).toEqual(['plan', 'notes', 'grep']);
      const nestedShell = container.querySelector('[data-tool-id="plan"] [data-activity-toggle]')!;
      expect(nestedShell.className).toContain('-ml-[17px]');
      expect(nestedShell.className).not.toContain('-ml-[34px]');
    });
  });

  it('keeps completed memory calls in the old turn while a later read group is working', async () => {
    await withFold(true, async () => {
      const old = [
        stepTool('memory-old', { name: 'MemoryRead', turnId: 't1' }),
        stepTool('search-old', { name: 'MemorySearch', turnId: '1', args: { query: 'saved notes' } }),
      ];
      const current = [stepTool('plan', { turnId: 't2' }), stepTool('notes', { turnId: 't2' }), stepTool('grep', { turnId: 't2', status: 'running' })];
      const container = await renderTranscript([...old, ...current]);
      const fold = container.querySelector('[data-history-fold]')!;
      const run = container.querySelector('[data-read-run]')!;
      expect(fold).not.toBeNull();
      expect(run?.getAttribute('data-read-run')).toBe('3');
      expect(run.querySelector('.spinner')).not.toBeNull();
      expect(fold.querySelector('.spinner')).toBeNull();
      await act(async () => { click(fold.querySelector('button')!); });
      expect(container.querySelector('[data-fold-member] [data-tool-id="memory-old"]')).not.toBeNull();
      expect(container.querySelector('[data-fold-member] [data-tool-id="search-old"]')).not.toBeNull();
      expect(container.querySelector('[data-fold-member] [data-tool-id="plan"]')).toBeNull();
      expect(run.querySelector('[data-tool-id="memory-old"]')).toBeNull();
    });
  });

  it('when on, never folds edits, shells, or runs shorter than three', async () => {
    await withFold(true, async () => {
      const container = await renderTranscript([
        stepTool('a'),
        stepTool('b'),
        stepTool('edit', { name: 'Edit' }),
        stepTool('c'),
        stepShell('shell-1'),
        stepTool('d'),
      ]);
      expect(container.querySelector('[data-read-run]')).toBeNull();
      expect(container.querySelectorAll('[data-tool-id]')).toHaveLength(5);
    });
  });

  it('applies the toggle instantly', async () => {
    const probe = makeRoot();
    await renderTranscriptInto(probe.root, reads());
    expect(probe.container.querySelector('[data-read-run]')).toBeNull();
    await withFold(true, async () => {
      await act(async () => { writeSettings({ foldSteps: true }); });
      expect(probe.container.querySelector('[data-read-run]')).not.toBeNull();
      await act(async () => { writeSettings({ foldSteps: false }); });
      expect(probe.container.querySelector('[data-read-run]')).toBeNull();
    });
  });

  it('spins while a member runs and auto-expands when one fails', async () => {
    await withFold(true, async () => {
      const probe = makeRoot();
      const [plan, notes] = reads();
      await renderTranscriptInto(probe.root, [plan!, notes!, stepTool('last', { status: 'running' })]);
      let run = probe.container.querySelector('[data-read-run]')!;
      expect(run.querySelector('.spinner')).not.toBeNull();
      await renderTranscriptInto(probe.root, [plan!, notes!, stepTool('last', { status: 'error', isError: true, output: 'boom' })]);
      run = probe.container.querySelector('[data-read-run]')!;
      expect(run.querySelector('.spinner')).toBeNull();
      expect(probe.container.querySelector('[data-tool-id="last"]')).not.toBeNull();
      expect(probe.container.textContent).toContain('boom');
    });
  });
});

describe('settled history folds and the unified locate entry', () => {
  const at = '2026-01-01T00:00:00.000Z';
  const doneTool = (id: string, turnId: string, extra: Partial<Extract<Block, { kind: 'tool' }>> = {}): Block => ({
    kind: 'tool', id, toolCallId: id, name: 'Bash', argsText: '', args: { command: `echo ${id}` }, display: undefined,
    description: undefined, status: 'done', output: 'ok', isError: undefined, durationMs: undefined, progressText: undefined,
    turnId, ...extra,
  });
  const think = (id: string, turnId: string): Block => ({ kind: 'thinking', id, text: 'weighing it', streaming: false, createdAt: at, turnId });
  const turnBlocks = (turn: number, userText: string): Block[] => {
    const turnId = `t${turn}`;
    return [
      { ...userBlock({ id: `u${turn}`, text: userText }), turnId },
      think(`th${turn}`, turnId),
      doneTool(`tool${turn}a`, turnId),
      doneTool(`tool${turn}b`, turnId),
      { ...assistantBlock(`a${turn}`, `answer ${turn}`), turnId },
    ];
  };

  it('retains the visible fold by member identity when an older prefix changes its row key', async () => {
    const first = turnBlocks(1, 'saved opening');
    const tail = [...turnBlocks(2, 'newer opening'), ...virtualBlocks(100, 'after-fold')];
    const state = { ...transcriptState([...first, ...tail]), hasMoreHistory: true };
    const pending = pendingVoid();
    const onLoadOlder = vi.fn(async () => { await pending.promise; return true; });
    blockHeights.set('fold-th1', 200);
    blockHeights.set('fold-older-tool', 200);
    const { root, container } = makeRoot();
    await renderSettled(root, virtualTranscript(state, onLoadOlder));
    const scroll = container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
    await settleVirtualizer();
    await setTranscriptScroll(scroll, 0);
    await settleVirtualizer();
    const fold = container.querySelector<HTMLElement>('[data-block-id="fold-th1"]')!;
    await setTranscriptScroll(scroll, virtualItemStart(fold.closest('[data-transcript-virtual-item]')!) + 5);
    await settleVirtualizer();
    const before = fold.getBoundingClientRect().top;
    await act(async () => { scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true })); });
    await renderSettled(root, virtualTranscript({ ...state, hasMoreHistory: false,
      blocks: [first[0]!, doneTool('older-tool', 't1'), ...first.slice(1), ...tail] }, onLoadOlder));
    await act(async () => { pending.resolve(); });
    await settleReadingFrames();
    expect(container.querySelector<HTMLElement>('[data-block-id="fold-older-tool"]')!.getBoundingClientRect().top).toBeCloseTo(before, 0);
  });

  it.each(['expanded member', 'preceding row'] as const)('keeps the visible %s anchored across a canonical fold rekey without an older-page gesture', async (place) => {
    const first = turnBlocks(1, 'saved opening');
    const tail = [...turnBlocks(2, 'newer opening'), ...virtualBlocks(100, 'after-expanded-fold')];
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const scroll = this.closest<HTMLElement>('[data-transcript-scroll]');
      const row = this.closest<HTMLElement>('[data-transcript-virtual-item]');
      const inset = this.dataset['blockId'] === 'th1' ? this.closest('[data-block-id="fold-canonical-tool"]') === null ? 32 : 96 : 0;
      const top = row === null ? 0 : virtualItemStart(row) + inset - (scroll?.scrollTop ?? 0);
      return { x: 0, y: top, top, bottom: top + this.offsetHeight, left: 0, right: 760, width: 760, height: this.offsetHeight, toJSON: () => ({}) };
    });
    blockHeights.set('fold-th1', 200);
    blockHeights.set('fold-canonical-tool', 400);
    const { root, container } = makeRoot();
    const onLoadOlder = vi.fn(async () => false);
    try {
      await renderSettled(root, virtualTranscript(transcriptState([...first, ...tail]), onLoadOlder));
      const scroll = container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
      await settleVirtualizer();
      await setTranscriptScroll(scroll, 0);
      await settleVirtualizer();
      const fold = container.querySelector<HTMLElement>('[data-block-id="fold-th1"]')!;
      await act(async () => { click(fold.querySelector('[data-activity-toggle]')!); });
      const reading = () => container.querySelector<HTMLElement>(place === 'expanded member'
        ? '[data-fold-member][data-block-id="th1"]' : `[data-block-id="${first[0]!.id}"]`)!;
      await setTranscriptScroll(scroll, virtualItemStart(reading().closest('[data-transcript-virtual-item]')!) + 5);
      await settleVirtualizer();
      const before = reading().getBoundingClientRect().top;
      await renderSettled(root, virtualTranscript(transcriptState([first[0]!, doneTool('canonical-tool', 't1'), ...first.slice(1), ...tail]), onLoadOlder));
      await settleReadingFrames();
      expect(container.querySelector('[data-block-id="fold-canonical-tool"] [data-history-fold-open]')).not.toBeNull();
      expect(reading().getBoundingClientRect().top).toBeCloseTo(before, 0);
      expect(onLoadOlder).not.toHaveBeenCalled();
    } finally { rect.mockRestore(); blockHeights.delete('fold-th1'); blockHeights.delete('fold-canonical-tool'); }
  });

  it('N2 consumer measures a short restored row before accepting its estimated landing', async () => {
    act(() => clearNavHistory());
    const location = { key: 'short-row-return', pathname: '/s/session_test', search: '', hash: '' };
    const visit = recordNavigation({ location, scope: { homeId: 'main', scopeId: 'local' }, action: 'PUSH' });
    saveReadingSnapshot(visit.visitId, timelineSnapshotKey('session_test'), { anchor: { key: 'short-35', atEnd: false, offset: 10 }, openFolds: [] });
    const blocks = virtualBlocks(90, 'short');
    for (const block of blocks) blockHeights.set(block.id, 26);
    const probe = makeRoot();
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const scroll = this.closest<HTMLElement>('[data-transcript-scroll]');
      const row = this.closest<HTMLElement>('[data-transcript-virtual-item]');
      const top = row === null ? 0 : virtualItemStart(row) - (scroll?.scrollTop ?? 0);
      return { x: 0, y: top, top, bottom: top + this.offsetHeight, left: 0, right: 760, width: 760, height: this.offsetHeight, toJSON: () => ({}) };
    });
    const router = createMemoryRouter([{ path: '*', element: <I18nProvider>{virtualTranscript(transcriptState(blocks))}</I18nProvider> }], { initialEntries: [location] });
    try {
      await act(async () => { probe.root.render(<RouterProvider router={router} />); });
      await settleReadingFrames();
      const block = probe.container.querySelector<HTMLElement>('[data-block-id="short-35"]')!;
      expect(block).not.toBeNull();
      expect(block.getBoundingClientRect().top).toBeCloseTo(-10, 0);
      expect(probe.container.querySelector('[data-reading-restore-retry]')).toBeNull();
    } finally {
      await act(async () => { probe.root.unmount(); });
      rect.mockRestore();
      for (const block of blocks) blockHeights.delete(block.id);
      act(() => clearNavHistory());
    }
  });

  it.each(['paged', 'unknown'] as const)('N2 consumer retains a failed %s anchor and retries it without landing at end', async (coverage) => {
    act(() => clearNavHistory());
    const location = { key: 'reading-return', pathname: '/s/session_test', search: '', hash: '' };
    const visit = recordNavigation({ location, scope: { homeId: 'main', scopeId: 'local' }, action: 'PUSH' });
    const saved: TimelineReadingSnapshot = { anchor: { key: 'old-1', atEnd: false, offset: 17 }, openFolds: [], cardForms: {} };
    saveReadingSnapshot(visit.visitId, timelineSnapshotKey('session_test'), saved);
    const probe = makeRoot();
    let fails = true;
    let update!: (state: SessionViewState) => void;
    const load = vi.fn(async () => {
      if (fails) throw new Error('offline');
      flushSync(() => update(transcriptState([...virtualBlocks(15, 'old'), ...virtualBlocks(30)], { hasMoreHistory: false })));
      return true;
    });
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const scroll = this.closest<HTMLElement>('[data-transcript-scroll]');
      const row = this.closest<HTMLElement>('[data-transcript-virtual-item]');
      const top = row === null ? 0 : virtualItemStart(row) - (scroll?.scrollTop ?? 0);
      return { x: 0, y: top, top, bottom: top + this.offsetHeight, left: 0, right: 760, width: 760, height: this.offsetHeight, toJSON: () => ({}) };
    });
    function Page() {
      const location = useLocation();
      const action = useNavigationType();
      useLayoutEffect(() => { recordNavigation({ location, scope: { homeId: 'main', scopeId: 'local' }, action }); }, [location, action]);
      const [state, setState] = useState(transcriptState(virtualBlocks(30), { hasMoreHistory: coverage === 'paged', historyCoverageKind: 'unknown' }));
      update = setState;
      return location.pathname === '/away' ? <div>away</div> : virtualTranscript(state, load);
    }
    const router = createMemoryRouter([{ path: '*', element: <I18nProvider><Page /></I18nProvider> }], { initialEntries: [location] });
    await act(async () => { probe.root.render(<RouterProvider router={router} />); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 180)); });
    const scroll = probe.container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
    expect(load).toHaveBeenCalledOnce();
    expect(transcriptDistanceFromEnd(scroll)).toBeGreaterThan(80);
    const retry = probe.container.querySelector<HTMLElement>('[data-reading-restore-retry]');
    expect(retry).not.toBeNull();
    await act(async () => { await router.navigate('/away'); });
    expect(getReadingSnapshot(visit.visitId, timelineSnapshotKey('session_test'))).toEqual(saved);
    await act(async () => { await router.navigate(-1); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 160)); });
    expect(load).toHaveBeenCalledTimes(2);
    fails = false;
    await act(async () => { click(probe.container.querySelector('[data-reading-restore-retry]')!); });
    await settleReadingFrames();
    expect(load).toHaveBeenCalledTimes(3);
    expect(probe.container.querySelector('[data-reading-restore-retry]')).toBeNull();
    expect(probe.container.querySelector<HTMLElement>('[data-block-id="old-1"]')!.getBoundingClientRect().top).toBeCloseTo(-17, 0);
    await act(async () => { probe.root.unmount(); });
    rect.mockRestore();
    act(() => clearNavHistory());
  });

  it('N2 consumer returns a raw process block to its measured place inside a settled fold', async () => {
    act(() => clearNavHistory());
    const probe = makeRoot();
    let settled = false;
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const scroll = this.closest<HTMLElement>('[data-transcript-scroll]');
      const row = this.closest<HTMLElement>('[data-transcript-virtual-item]');
      const memberInset = this.dataset['blockId'] === 'th1' && this.hasAttribute('data-fold-member') ? 0 : 0;
      const top = row === null ? 0 : virtualItemStart(row) + memberInset - (scroll?.scrollTop ?? 0);
      return { x: 0, y: top, top, bottom: top + this.offsetHeight, left: 0, right: 760, width: 760, height: this.offsetHeight, toJSON: () => ({}) };
    });
    function Page() {
      const location = useLocation();
      const action = useNavigationType();
      useLayoutEffect(() => { recordNavigation({ location, scope: { homeId: 'main', scopeId: 'local' }, action }); }, [location, action]);
      if (location.pathname === '/away') return <div>away</div>;
      const work = settled ? turnBlocks(1, 'reading') : [userBlock({ id: 'u1', text: 'reading', turnId: 't1' }), doneTool('tool1a', 't1'), think('th1', 't1')];
      return <I18nProvider>{virtualTranscript(transcriptState([...virtualBlocks(30), ...work], { busy: !settled }))}</I18nProvider>;
    }
    const router = createMemoryRouter([{ path: '*', element: <Page /> }], { initialEntries: ['/s/session_test'] });
    blockHeights.set('th1', 900);
    // The expanded fold contains that same tall block; its outer height must
    // contain the member, rather than allowing jsdom-only scroll overshoot.
    blockHeights.set('fold-th1', 900);
    try {
      await act(async () => { probe.root.render(<RouterProvider router={router} />); });
      await settleVirtualizer();
      const scroll = probe.container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
      const source = probe.container.querySelector<HTMLElement>('[data-block-id="th1"]')!;
      expect(source).not.toBeNull();
      const sourceRow = source.closest<HTMLElement>('[data-transcript-virtual-item]')!;
      await act(async () => { resizeElement(sourceRow, 900); });
      await setTranscriptScroll(scroll, virtualItemStart(sourceRow) + 17);
      await settleVirtualizer();
      expect(transcriptDistanceFromEnd(scroll)).toBeGreaterThan(80);
      const visit = getCurrentVisit()!.visitId;
      await act(async () => { await router.navigate('/away'); });
      expect(getReadingSnapshot<TimelineReadingSnapshot>(visit, timelineSnapshotKey('session_test'))?.anchor).toMatchObject({ key: 'th1', offset: 17, atEnd: false });
      settled = true;
      await act(async () => { await router.navigate(-1); });
      await settleReadingFrames();
      const target = probe.container.querySelector<HTMLElement>('[data-fold-member][data-block-id="th1"]');
      expect(target).not.toBeNull();
      expect(probe.container.querySelector('[data-reading-restore-retry]')).toBeNull();
      expect(target!.getBoundingClientRect().top).toBeCloseTo(-17, 0);
    } finally {
      await act(async () => { probe.root.unmount(); });
      rect.mockRestore(); blockHeights.delete('th1'); blockHeights.delete('fold-th1'); act(() => clearNavHistory());
    }
  });

  it('does not leave a blank continuation lane after a complete answer before the next turn', async () => {
    const container = await renderTranscript([
      userBlock({ id: 'u-complete', text: 'first', turnId: 't1' }),
      assistantBlock('a-complete', 'Answer delivered.', { turnId: 't1' }),
      userBlock({ id: 'u-next', text: 'next', turnId: 't2' }),
    ]);
    const answer = container.querySelector('[data-block-id="a-complete"]')?.closest('[data-transcript-virtual-item]');
    expect(answer?.querySelectorAll('[data-transcript-lane="agent"]')).toHaveLength(1);
    expect(answer?.nextElementSibling?.querySelector('[data-block-id="u-next"]')).not.toBeNull();
  });

  it('keeps the structural continuation lane when a turn really has unread steps', async () => {
    const { TranscriptDetailProvider } = await import('./transcriptDetail');
    const ref: import('@kiki/transcript').ContentRef = {
      source: { kind: 'turn', id: 't1' }, path: ['steps'], revision: 'bounded-v1',
      kind: 'array', offset: 1, total: 2,
    };
    const blocks = [
      userBlock({ id: 'u-steps', text: 'first', turnId: 't1' }),
      assistantBlock('a-steps', 'Answer delivered.', { turnId: 't1' }),
      userBlock({ id: 'u-after-steps', text: 'next', turnId: 't2' }),
    ];
    const { root, container } = makeRoot();
    await renderSettled(root, <TranscriptDetailProvider load={async () => false} loads={{}} contentRefs={[ref]} loadContent={async () => false}>
      {virtualTranscript(transcriptState(blocks, { contentRefs: [ref] }))}
    </TranscriptDetailProvider>);
    const answer = container.querySelector('[data-block-id="a-steps"]')?.closest('[data-transcript-virtual-item]');
    expect(answer?.querySelectorAll('[data-transcript-lane="agent"]')).toHaveLength(2);
    expect(answer?.querySelector('[data-content-continuation-action]')).not.toBeNull();
  });

  it('folds each turn’s work into one line once its answer is in, and expands in place', async () => {
    const container = await renderTranscript([...turnBlocks(1, 'first'), ...turnBlocks(2, 'second')]);
    const folds = container.querySelectorAll('[data-history-fold]');
    // The latest turn folds too: its answer came after the work, so no
    // process row is the newest thing any more.
    expect(folds).toHaveLength(2);
    expect(folds[0]!.textContent).toContain('Worked');
    expect(folds[0]!.textContent).toContain('2 steps');
    expect(folds[0]!.textContent).toContain('1 thought');
    expect(container.querySelector('[data-block-id="tool1a"]')).toBeNull();
    expect(container.querySelector('[data-block-id="tool2a"]')).toBeNull();
    await act(async () => { click(folds[0]!.querySelector('[data-activity-toggle]')!); });
    expect(container.querySelector('[data-fold-member][data-block-id="tool1a"]')).not.toBeNull();
  });

  it.each(['tools', 'read-group'] as const)('inherits an expanded %s fold and its reader across canonical prefixes until explicitly collapsed', async (kind) => {
    writeSettings({ foldSteps: true });
    try {
      const { TranscriptDetailProvider } = await import('./transcriptDetail');
      const { controller } = await openLiveTranscript();
      const { root, container } = makeRoot();
      const release = vi.fn();
      const begin = vi.spyOn(controller, 'beginContentRead').mockImplementation(() => ({ release, retry: vi.fn() }));
      const tool = (id: string) => doneTool(id, 't1', { name: kind === 'read-group' ? 'Read' : 'Bash' });
      const first = [userBlock({ id: 'u1', text: 'saved opening', turnId: 't1' }), tool('tail-one'), tool('tail-two'), tool('tail-three'), doneTool('tail-bash', 't1'), { ...assistantBlock('a1', 'saved answer'), turnId: 't1' }];
      const tail = turnBlocks(2, 'newer opening');
      const render = (prefix: string[]) => renderSettled(root,
        <TranscriptDetailProvider controller={controller} load={async () => false} loads={{}} sessionId="session_test" agentId="main">
          {virtualTranscript(transcriptState([first[0]!, ...prefix.map(tool), ...first.slice(1), ...tail]))}
        </TranscriptDetailProvider>);
      try {
        await render([]);
        const fold = () => container.querySelector<HTMLElement>('[data-history-fold]')!;
        const originalKey = fold().closest<HTMLElement>('[data-block-id]')!.dataset['blockId'];
        await act(async () => { click(fold().querySelector('[data-activity-toggle]')!); });
        expect(fold().hasAttribute('data-history-fold-open')).toBe(true);
        expect(begin).toHaveBeenCalledWith('main', { kind: 'turn', id: 't1' }, ['steps']);
        const readers = begin.mock.calls.length;
        await render(['canonical-prefix']);
        expect(fold().closest<HTMLElement>('[data-block-id]')!.dataset['blockId']).not.toBe(originalKey);
        expect(fold().hasAttribute('data-history-fold-open')).toBe(true);
        const rekeyedFoldId = fold().closest<HTMLElement>('[data-block-id]')!.dataset['blockId'];
        expect(container.querySelectorAll(`[data-fold-member][data-fold-parent="${rekeyedFoldId}"]`).length).toBeGreaterThan(0);
        expect(container.querySelectorAll('[data-history-fold-open]')).toHaveLength(1);
        expect(begin).toHaveBeenCalledTimes(readers);
        expect(release).not.toHaveBeenCalled();
        await render(['earlier-prefix', 'canonical-prefix']);
        expect(fold().hasAttribute('data-history-fold-open')).toBe(true);
        expect(release).not.toHaveBeenCalled();
        await act(async () => { click(fold().querySelector('[data-activity-toggle]')!); });
        expect(fold().hasAttribute('data-history-fold-open')).toBe(false);
        expect(release).toHaveBeenCalledTimes(1);
        await render(['earliest-prefix', 'earlier-prefix', 'canonical-prefix']);
        expect(fold().hasAttribute('data-history-fold-open')).toBe(false);
        expect(begin).toHaveBeenCalledTimes(readers);
      } finally { begin.mockRestore(); controller.close(); }
    } finally { writeSettings({ foldSteps: false }); }
  });

  it('retains one expanded reader across canonical fold splits until every inherited group is collapsed', async () => {
    const { TranscriptDetailProvider } = await import('./transcriptDetail');
    const { controller } = await openLiveTranscript();
    const { root, container } = makeRoot();
    const release = vi.fn();
    const begin = vi.spyOn(controller, 'beginContentRead').mockImplementation(() => ({ release, retry: vi.fn() }));
    const opening = userBlock({ id: 'u-split', text: 'saved opening', turnId: 't1' });
    const answer = { ...assistantBlock('a-split', 'saved answer'), turnId: 't1' };
    const render = (canonical: boolean) => renderSettled(root,
      <TranscriptDetailProvider controller={controller} load={async () => false} loads={{}} sessionId="session_test" agentId="main">
        {virtualTranscript(transcriptState([opening, doneTool(canonical ? 'prefix-a' : 'tail-a', 't1'),
          ...(canonical ? [doneTool('tail-a', 't1'), { ...assistantBlock('middle-split', 'Recovered intervening speech'), turnId: 't1' }, doneTool('prefix-b', 't1')] : []),
          doneTool('tail-b', 't1'), doneTool('tail-c', 't1'), answer, ...turnBlocks(2, 'newer opening')]))}
      </TranscriptDetailProvider>);
    try {
      await render(false);
      await act(async () => { click(container.querySelector('[data-history-fold] [data-activity-toggle]')!); });
      const readers = begin.mock.calls.length;
      await render(true);
      expect(container.querySelectorAll('[data-history-fold-open]')).toHaveLength(2);
      expect(release).not.toHaveBeenCalled();
      expect(begin).toHaveBeenCalledTimes(readers);
      await act(async () => { click(container.querySelector('[data-history-fold-open] [data-activity-toggle]')!); });
      expect(release).not.toHaveBeenCalled();
      await act(async () => { click(container.querySelector('[data-history-fold-open] [data-activity-toggle]')!); });
      expect(release).toHaveBeenCalledTimes(1);
      expect(container.querySelectorAll('[data-history-fold-open]')).toHaveLength(0);
      await render(true);
      expect(container.querySelectorAll('[data-history-fold-open]')).toHaveLength(0);
    } finally { begin.mockRestore(); controller.close(); }
  });

  it('continues expanded step structures and releases their readers when collapsed, hidden or unmounted', async () => {
    const { TranscriptDetailProvider } = await import('./transcriptDetail');
    const { controller } = await openLiveTranscript();
    const { root, container } = makeRoot();
    const releases = new Map<string, ReturnType<typeof vi.fn>>();
    const begin = vi.spyOn(controller, 'beginContentRead').mockImplementation((_agent, source, roots) => {
      const release = vi.fn();
      if (roots?.length === 1 && roots[0] === 'steps') releases.set(source.id, release);
      return { release, retry: () => {} };
    });
    const refs = vi.spyOn(controller, 'contentRefsFor').mockImplementation((_agent, source) => source.kind === 'turn' ? [{ source,
      path: ['steps', 0, 'frames'], kind: 'array', revision: 'partial-window', offset: 8, total: 100 }] : []);
    const state = transcriptState([...turnBlocks(1, 'first'), ...turnBlocks(2, 'second')]);
    const render = (visible = true) => renderSettled(root,
      <TranscriptDetailProvider controller={controller} load={async () => false} loads={{}} sessionId="session_test" agentId="main">
        {transcriptEl(state, { visible })}
      </TranscriptDetailProvider>);
    try {
      await render();
      expect(releases.size).toBe(0);
      const toggle = () => container.querySelector('[data-history-fold] [data-activity-toggle]')!;
      await act(async () => { click(toggle()); });
      expect(begin).toHaveBeenCalledWith('main', { kind: 'turn', id: 't1' }, ['steps']);
      const first = releases.get('t1')!;
      await render();
      expect(releases.get('t1')).toBe(first);
      await act(async () => { click(toggle()); });
      expect(first).toHaveBeenCalledTimes(1);
      await act(async () => { click(toggle()); });
      const second = releases.get('t1')!;
      await render(false);
      expect(second).toHaveBeenCalledTimes(1);
      await render();
      const third = releases.get('t1')!;
      await act(async () => { root.render(null); });
      expect(third).toHaveBeenCalledTimes(1);
    } finally {
      refs.mockRestore();
      begin.mockRestore();
      controller.close();
    }
  });

  it('auto-hydrates cut turn-level steps while history-fold stays closed, and keeps bottom reply and TurnTailLine mounted without manual fold toggle', async () => {
    const { TranscriptDetailProvider } = await import('./transcriptDetail');
    const { controller } = await openLiveTranscript();
    const { root, container } = makeRoot();
    const releases = new Map<string, ReturnType<typeof vi.fn>>();
    const begin = vi.spyOn(controller, 'beginContentRead').mockImplementation((_agent, source, roots, _includeOlder, paths) => {
      const release = vi.fn();
      if (roots?.length === 1 && roots[0] === 'steps' && paths !== undefined) {
        releases.set(source.id, release);
      }
      return { release, retry: () => {} };
    });
    const turnRef: ContentRef = {
      source: { kind: 'turn', id: 't1' },
      path: ['steps'],
      kind: 'array',
      revision: 'cut-steps',
      offset: 9,
      total: 17,
      direction: 'backward',
    };
    const refs = vi.spyOn(controller, 'contentRefsFor').mockImplementation((_agent, source) =>
      source.kind === 'turn' && source.id === 't1' ? [turnRef] : []);
    const initialBlocks = [
      userBlock({ id: 'u1', text: 'Run the 17-step pipeline', turnId: 't1' }),
      doneTool('tool-10', 't1'),
      doneTool('tool-11', 't1'),
      { ...assistantBlock('a1', 'Final pipeline answer after 17 steps.'), turnId: 't1' },
    ];
    const hydratedBlocks = [
      userBlock({ id: 'u1', text: 'Run the 17-step pipeline', turnId: 't1' }),
      doneTool('tool-1', 't1'),
      doneTool('tool-2', 't1'),
      userBlock({ id: 'u-steer', text: 'Also verify the lockfile before wrapping up.', turnId: 't1', promptId: 'msg_steer_1' }),
      doneTool('tool-10', 't1'),
      doneTool('tool-11', 't1'),
      { ...assistantBlock('a1', 'Final pipeline answer after 17 steps.'), turnId: 't1' },
    ];
    const render = (blocks: Block[], hasRef = true, visible = true) => {
      const state = {
        ...transcriptState(blocks),
        busy: false,
        contentRefs: hasRef ? [turnRef] : [],
        turnTail: {
          turnId: 't1',
          state: 'completed' as const,
          endedAt: '2026-01-01T00:00:15.000Z',
          durationMs: 12_400,
          ttftMs: undefined,
          usage: undefined,
          tokensPerSecond: undefined,
        },
      };
      return renderSettled(
        root,
        <TranscriptDetailProvider controller={controller} load={async () => false} loads={{}} contentRefs={state.contentRefs} sessionId="session_test" agentId="main">
          {transcriptEl(state, { visible })}
        </TranscriptDetailProvider>,
      );
    };
    try {
      await render(initialBlocks, true, true);
      // Fold stays closed, yet turn-level `['steps']` auto-hydrates immediately!
      expect(container.querySelectorAll('[data-history-fold-open]')).toHaveLength(0);
      expect(begin).toHaveBeenCalledWith('main', { kind: 'turn', id: 't1' }, ['steps'], true, [['steps']]);
      const lease = releases.get('t1');
      expect(lease).toBeDefined();

      // Simulate the cut steps hydrating into the turn while the user is at the bottom:
      refs.mockImplementation(() => []);
      await render(hydratedBlocks, false, true);
      expect(lease).toHaveBeenCalledTimes(1);
      // Steered user message, closed fold, final assistant reply, and TurnTailLine are all mounted & visible without touching the fold toggle:
      expect(container.querySelector('[data-block-id="u-steer"]')?.textContent).toContain('Also verify the lockfile before wrapping up.');
      expect(container.querySelector('[data-block-id="a1"]')?.textContent).toContain('Final pipeline answer after 17 steps.');
      expect(container.querySelector('[data-turn-tail][data-turn-tail-state="completed"]')).not.toBeNull();
      expect(container.querySelector('[data-steer-line]')).toBeNull();
      const scroll = container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
      expect(transcriptDistanceFromEnd(scroll)).toBeLessThanOrEqual(1);
    } finally {
      refs.mockRestore();
      begin.mockRestore();
      controller.close();
    }
  });

  it('keeps bottom assistant reply and TurnTailLine mounted and pinned at end when a busy multi-step turn finishes and folds without clicking the fold', async () => {
    const history = virtualBlocks(40, 'prior');
    const liveBlocks: Block[] = [
      ...history,
      userBlock({ id: 'u-live', text: 'Run all 12 checks', turnId: 't-live' }),
      ...Array.from({ length: 10 }, (_, idx) => doneTool(`live-tool-${idx}`, 't-live')),
      doneTool('live-tool-last', 't-live', { status: 'running', output: undefined }),
      userBlock({ id: 'u-steered', text: 'Include the summary table at the end.', turnId: 't-live', promptId: 'p-steer' }),
      { ...assistantBlock('a-final', 'All 12 checks passed; summary table included below.'), turnId: 't-live' },
    ];
    const settledBlocks: Block[] = [
      ...history,
      userBlock({ id: 'u-live', text: 'Run all 12 checks', turnId: 't-live' }),
      ...Array.from({ length: 11 }, (_, idx) => doneTool(`live-tool-${idx === 10 ? 'last' : idx}`, 't-live')),
      userBlock({ id: 'u-steered', text: 'Include the summary table at the end.', turnId: 't-live', promptId: 'p-steer' }),
      { ...assistantBlock('a-final', 'All 12 checks passed; summary table included below.'), turnId: 't-live' },
    ];

    blockHeights.set('a-final', 260);
    const { root, container } = makeRoot();
    try {
      await renderSettled(
        root,
        virtualTranscript({
          ...transcriptState(liveBlocks),
          busy: true,
        }),
      );
      await settleVirtualizer();
      const scroll = container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
      await setTranscriptScroll(scroll, scroll.scrollHeight - scroll.clientHeight);
      await settleVirtualizer();
      expect(transcriptDistanceFromEnd(scroll)).toBeLessThanOrEqual(1);

      await renderSettled(
        root,
        virtualTranscript({
          ...transcriptState(settledBlocks),
          busy: false,
          turnTail: {
            turnId: 't-live',
            state: 'completed',
            endedAt: '2026-01-01T00:01:00.000Z',
            durationMs: 9_800,
            ttftMs: undefined,
            usage: undefined,
            tokensPerSecond: undefined,
          },
        }),
      );
      await settleVirtualizer();

      expect(container.querySelectorAll('[data-history-fold-open]')).toHaveLength(0);
      expect(container.querySelector('[data-block-id="u-steered"]')?.textContent).toContain('Include the summary table at the end.');
      expect(container.querySelector('[data-block-id="a-final"]')?.textContent).toContain('All 12 checks passed; summary table included below.');
      expect(container.querySelector('[data-turn-tail][data-turn-tail-state="completed"]')).not.toBeNull();
      expect(transcriptDistanceFromEnd(scroll)).toBeLessThanOrEqual(1);

      const items = [...container.querySelectorAll<HTMLElement>('[data-transcript-virtual-item]')]
        .toSorted((left, right) => Number(left.dataset['index']) - Number(right.dataset['index']));
      for (let i = 1; i < items.length; i += 1) {
        const prevEnd = virtualItemStart(items[i - 1]!) + items[i - 1]!.offsetHeight;
        expect(virtualItemStart(items[i]!)).toBeGreaterThanOrEqual(prevEnd);
      }
    } finally {
      blockHeights.delete('a-final');
    }
  });

  it('auto-hydrates step frames for a visible cold turn missing its user block without clicking Worked', async () => {
    const { TranscriptDetailProvider } = await import('./transcriptDetail');
    const { controller } = await openLiveTranscript();
    const { root, container } = makeRoot();
    const begin = vi.spyOn(controller, 'beginContentRead').mockImplementation(() => ({ release: vi.fn(), retry: () => {} }));
    const stepFramesRef = {
      source: { kind: 'turn' as const, id: 't1' },
      path: ['steps', 0, 'frames'],
      kind: 'array' as const,
      revision: 'rev-frames',
      offset: 4,
      total: 40,
      direction: 'backward' as const,
    };
    const refs = vi.spyOn(controller, 'contentRefsFor').mockImplementation((_agent, source) =>
      source.kind === 'turn' && source.id === 't1' ? [stepFramesRef] : [],
    );
    const coldBlocksWithoutUser: Block[] = [
      doneTool('tool-1', 't1'),
      doneTool('tool-2', 't1'),
      { ...assistantBlock('a1', 'Finished processing the request.'), turnId: 't1' },
    ];
    const state = {
      ...transcriptState(coldBlocksWithoutUser),
      contentRefs: [stepFramesRef],
    };
    try {
      await renderSettled(
        root,
        <TranscriptDetailProvider controller={controller} load={async () => false} loads={{}} contentRefs={state.contentRefs} sessionId="session_test" agentId="main">
          {transcriptEl(state, { visible: true })}
        </TranscriptDetailProvider>,
      );
      expect(container.querySelectorAll('[data-history-fold-open]')).toHaveLength(0);
      expect(begin).toHaveBeenCalledWith('main', { kind: 'turn', id: 't1' }, ['steps'], true);
    } finally {
      refs.mockRestore();
      begin.mockRestore();
      controller.close();
    }
  });

  it.each(['main', 'child'])('reads an incomplete turn’s structure while any of its rows is in view, whatever its folds, and says what is missing (%s)', async (agentId) => {
    const { TranscriptDetailProvider } = await import('./transcriptDetail');
    const { controller } = await openLiveTranscript();
    const { root, container } = makeRoot();
    const leases = new Map<string, ReturnType<typeof vi.fn>[]>();
    const begin = vi.spyOn(controller, 'beginContentRead').mockImplementation((agent, source, roots) => {
      const release = vi.fn();
      if (agent === agentId && roots?.length === 1 && roots[0] === 'steps') leases.set(source.id, [...leases.get(source.id) ?? [], release]);
      return { release, retry: () => {} };
    });
    const retry = vi.spyOn(controller, 'retryTurnStructureRead').mockImplementation(() => {});
    const blocks = [...turnBlocks(1, 'first'), { ...userBlock({ id: 'u3', text: 'latest' }), turnId: 't3' }, doneTool('tool3', 't3', { status: 'running' })];
    const render = (visible = true) => renderSettled(root,
      <TranscriptDetailProvider controller={controller} load={async () => false} loads={{}} sessionId="session_test" agentId={agentId}>
        {transcriptEl(transcriptState(blocks, { incompleteTurnIds: ['t1', 't3'] }), { agentId, visible })}
      </TranscriptDetailProvider>);
    const toggle = () => container.querySelector('[data-history-fold] [data-activity-toggle]')!;
    try {
      await render();
      // Both turns read on their own, the one whose steps sit behind a
      // closed fold too: the missing steps are not inside that fold.
      expect(container.querySelector('[data-history-fold-open]')).toBeNull();
      expect(begin).toHaveBeenCalledWith(agentId, { kind: 'turn', id: 't1' }, ['steps']);
      expect(leases.get('t1')).toHaveLength(1);
      expect(leases.get('t3')).toHaveLength(1);
      // Neither gap is silent: each turn's tail says steps are missing and
      // offers to load them, and the fold says its count is not final.
      expect(container.querySelectorAll('[data-turn-structure]')).toHaveLength(2);
      expect(container.querySelector('[data-history-fold] [data-history-fold-incomplete]')).not.toBeNull();
      await act(async () => { click(container.querySelector('[data-turn-structure] [data-content-continuation-action]')!); });
      expect(retry).toHaveBeenCalledWith(agentId, 't1');
      // Opening and closing the fold never lets the turn's own read go.
      const ownRead = leases.get('t1')![0]!;
      await act(async () => { click(toggle()); });
      await act(async () => { click(toggle()); });
      expect(container.querySelector('[data-history-fold-open]')).toBeNull();
      expect(ownRead).not.toHaveBeenCalled();
      // Hidden, nothing is in view: every read is let go, once.
      await render(false);
      expect([...leases.values()].flat().every(release => release.mock.calls.length === 1)).toBe(true);
    } finally {
      retry.mockRestore();
      begin.mockRestore();
      await act(async () => { root.render(null); });
      controller.close();
    }
  });

  describe.each(['main', 'child-agent'] as const)('locate (%s)', (agentId) => {
  it('locates a block inside a fold and in older, unloaded history; reports what is missing', async () => {
    resetTimelineLocatorsForTests();
    const { root, container } = makeRoot();
    let state = transcriptState([...turnBlocks(5, 'recent'), ...turnBlocks(6, 'latest')], {
      sessionId: 'session_locate', hasMoreHistory: true,
    });
    const onLoadOlder = vi.fn(async () => {
      const older = turnBlocks(1, 'oldest').map((block) => block.kind === 'user' ? { ...block, userMessageId: 'branch-base' } : block);
      state = { ...state, blocks: [...older, ...state.blocks], hasMoreHistory: false };
      await renderSettled(root, virtualTranscript(state, onLoadOlder, agentId));
      return true;
    });
    await renderSettled(root, virtualTranscript(state, onLoadOlder, agentId));
    await settleVirtualizer();

    let outcome: Awaited<ReturnType<typeof locateInTimeline>> | undefined;
    await act(async () => {
      outcome = await locateInTimeline({ kind: 'block', blockId: 'tool5a' }, { sessionId: 'session_locate', agentId, notify: false });
    });
    expect(outcome).toEqual({ status: 'found' });
    expect(container.querySelector('[data-history-fold-open]')).not.toBeNull();
    expect(container.querySelector('[data-fold-member][data-block-id="tool5a"]')).not.toBeNull();
    expect(onLoadOlder).not.toHaveBeenCalled();

    await act(async () => {
      outcome = await locateInTimeline({ kind: 'block', blockId: 'branch-base' }, { sessionId: 'session_locate', agentId, notify: false });
    });
    expect(outcome).toEqual({ status: 'found' });
    await act(async () => {
      outcome = await locateInTimeline({ kind: 'turn', turnId: normalizeTurnId(1) }, { sessionId: 'session_locate', agentId, notify: false });
    });
    expect(onLoadOlder).toHaveBeenCalledTimes(1);
    expect(outcome).toEqual({ status: 'found' });

    await act(async () => {
      outcome = await locateInTimeline({ kind: 'block', blockId: 'gone' }, { sessionId: 'session_locate', agentId, notify: false });
    });
    expect(outcome).toEqual({ status: 'not-found' });
  });

  it('locates an older target beyond forty pages with one intent and stops at the target', async () => {
    resetTimelineLocatorsForTests();
    const { root, container } = makeRoot();
    let pages = 0;
    let state = transcriptState(virtualBlocks(3, 'tail'), { sessionId: 'session_far', hasMoreHistory: true });
    const onLoadOlder = vi.fn(async () => {
      pages += 1;
      state = { ...state, blocks: [assistantBlock(pages === 43 ? 'far-target' : `page-${pages}`, `Older page ${pages}`), ...state.blocks] };
      await renderSettled(root, virtualTranscript(state, onLoadOlder, agentId));
      return true;
    });
    await renderSettled(root, virtualTranscript(state, onLoadOlder, agentId));
    await settleVirtualizer();
    let outcome: Awaited<ReturnType<typeof locateInTimeline>> | undefined;
    await act(async () => {
      void locateInTimeline({ kind: 'block', blockId: 'far-target' }, { sessionId: 'session_far', agentId, notify: false }).then((value) => { outcome = value; });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    for (let frame = 0; frame < 450; frame += 1) {
      if (outcome !== undefined) break;
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 16)); });
    }
    expect(onLoadOlder).toHaveBeenCalledTimes(43);
    expect(outcome).toEqual({ status: 'found' });
    expect(container.querySelector('[data-block-id="far-target"]')).not.toBeNull();
    await settleVirtualizer();
    expect(onLoadOlder).toHaveBeenCalledTimes(43);
  }, 10_000);

  it('cancels an older locate on a user scroll before a late page can move the viewport', async () => {
    resetTimelineLocatorsForTests();
    const { root, container } = makeRoot();
    let resolvePage!: (loaded: boolean) => void;
    let signal: AbortSignal | undefined;
    const onLoadOlder = vi.fn((consumerSignal?: AbortSignal) => {
      signal = consumerSignal;
      return new Promise<boolean>((resolve) => { resolvePage = resolve; });
    });
    await renderSettled(root, virtualTranscript(transcriptState(virtualBlocks(100, 'tail'), {
      sessionId: 'session_cancel_seek', hasMoreHistory: true,
    }), onLoadOlder, agentId));
    await settleVirtualizer();
    let pending!: Promise<Awaited<ReturnType<typeof locateInTimeline>>>;
    await act(async () => {
      pending = locateInTimeline({ kind: 'block', blockId: 'old-target' }, { sessionId: 'session_cancel_seek', agentId, notify: false });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(onLoadOlder).toHaveBeenCalledTimes(1);
    const scroll = container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
    await act(async () => { scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: 120, bubbles: true })); });
    expect(signal?.aborted).toBe(true);
    const top = scroll.scrollTop;
    let outcome: Awaited<ReturnType<typeof locateInTimeline>> | undefined;
    await act(async () => { resolvePage(true); outcome = await pending; });
    expect(outcome).toEqual({ status: 'no-timeline' });
    expect(scroll.scrollTop).toBe(top);
    expect(onLoadOlder).toHaveBeenCalledTimes(1);
  });

  it('lands a deep-link turn locate on its exact row through paged history', async () => {
    resetTimelineLocatorsForTests();
    const { root, container } = makeRoot();
    // The initial window holds only the newest turns; each older page prepends
    // the next batch behind it, as the usage trace's turn drilldown drives.
    const windowTurns = 8;
    const pageTurns = 4;
    const totalTurns = 40;
    const targetTurn = 9;
    let loaded = totalTurns - windowTurns;
    let state = transcriptState(
      Array.from({ length: windowTurns }, (_, i) => turnBlocks(totalTurns - windowTurns + 1 + i, `turn ${totalTurns - windowTurns + 1 + i}`)).flat(),
      { sessionId: 'session_deep_locate', hasMoreHistory: true },
    );
    const onLoadOlder = vi.fn(async () => {
      const next = Math.max(0, loaded - pageTurns);
      const page = Array.from({ length: loaded - next }, (_, i) => turnBlocks(next + 1 + i, `turn ${next + 1 + i}`)).flat();
      loaded = next;
      state = { ...state, blocks: [...page, ...state.blocks], hasMoreHistory: loaded > 0 };
      await renderSettled(root, virtualTranscript(state, onLoadOlder, agentId));
      return true;
    });
    await renderSettled(root, virtualTranscript(state, onLoadOlder, agentId));
    await settleVirtualizer();

    let outcome: Awaited<ReturnType<typeof locateInTimeline>> | undefined;
    await act(async () => {
      void locateInTimeline(
        { kind: 'turn', turnId: normalizeTurnId(targetTurn) },
        { sessionId: 'session_deep_locate', agentId, notify: false },
      ).then((value) => { outcome = value; });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    for (let frame = 0; frame < 450 && outcome === undefined; frame += 1) {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 16)); });
    }

    expect(outcome).toEqual({ status: 'found' });
    expect(container.querySelector(`[data-turn-id="t${targetTurn}"]`)).not.toBeNull();
    expect(onLoadOlder).toHaveBeenCalled();
  });

  it('continues a turn locate across a preparing slice without failing the jump', async () => {
    resetTimelineLocatorsForTests();
    const { TranscriptDetailProvider } = await import('./transcriptDetail');
    const { controller, flush } = await openLiveTranscript();
    const { root, container } = makeRoot();
    const latest: AgentTranscriptSnapshot = {
      ...userTurnSnapshot(),
      items: [1, 2, 3].map((ordinal) => {
        const turnId = `t${ordinal}`;
        const sample = userTurnSnapshot({
          promptId: `p-latest-${ordinal}`,
          userMessageId: `m-latest-${ordinal}`,
        }).items[0]!;
        if (sample.kind !== 'turn') return sample;
        return {
          ...sample,
          turnId,
          ordinal,
          steps: sample.steps.map((step, sIdx) => ({
            ...step,
            stepId: `${turnId}.${sIdx + 1}`,
            turnId,
            frames: step.frames.map((frame, fIdx) => ({ ...frame, frameId: `${turnId}-f${fIdx}` })),
          })),
        };
      }),
    };
    controller.handleTranscript(resetEvent(agentId, latest, 1, true));
    flush();
    const render = () => renderSettled(root, (
      <TranscriptDetailProvider controller={controller} load={async () => false} loads={{}} sessionId="session_test" agentId={agentId}>
        {virtualTranscript(controller.getAgentState(agentId), async () => false, agentId)}
      </TranscriptDetailProvider>
    ));
    const locateTurn = vi.spyOn(controller, 'locateTurn')
      .mockResolvedValueOnce({ kind: 'preparing', changed: false })
      .mockImplementationOnce(async () => {
        controller.handleTranscript(resetEvent(agentId, { ...latest, items: [...olderTurnSnapshot().items, ...latest.items] }, 2));
        flush();
        await render();
        return { kind: 'advanced', changed: true };
      });
    try {
      await render();
      await settleVirtualizer();
      let outcome: Awaited<ReturnType<typeof locateInTimeline>> | undefined;
      await act(async () => {
        void locateInTimeline({ kind: 'turn', turnId: 't0' }, { sessionId: 'session_test', agentId, notify: false }).then((value) => { outcome = value; });
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      for (let frame = 0; frame < 150 && outcome === undefined; frame += 1) {
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 16)); });
      }
      expect(outcome).toEqual({ status: 'found' });
      expect(locateTurn).toHaveBeenCalledTimes(2);
      expect(locateTurn).toHaveBeenLastCalledWith(agentId, 't0', expect.any(AbortSignal));
      expect(container.querySelector('[data-turn-id="t0"]')).not.toBeNull();
    } finally {
      locateTurn.mockRestore();
      await act(async () => { root.render(null); });
      controller.close();
    }
  });
  });

  it.each(['main', 'child-agent'] as const)('places turn gap rows at start, between (top-level and inside a fold), and turn, and ignores released turns (%s)', async (agentId) => {
    const { TranscriptDetailProvider } = await import('./transcriptDetail');
    const { controller } = await openLiveTranscript();
    const { root, container } = makeRoot();
    const retry = vi.spyOn(controller, 'retryTurnStructureRead').mockImplementation(() => {});
    const previewReleases = new Map<string, ReturnType<typeof vi.fn>[]>();
    const retainPreview = vi.spyOn(controller, 'retainHistoryPreview').mockImplementation((agent, turnId) => {
      const release = vi.fn();
      if (agent === agentId) previewReleases.set(turnId, [...(previewReleases.get(turnId) ?? []), release]);
      return release;
    });
    try {
      // 1) at: 'start' — placed right after the turn's user opening row and before its first held step.
      const startBlocks: Block[] = [
        userBlock({ id: 'u-start', text: 'Opening prompt', turnId: 't1' }),
        assistantBlock('a-start', 'Held tail step', { turnId: 't1', stepId: 's5' }),
      ];
      await renderSettled(root, (
        <TranscriptDetailProvider controller={controller} load={async () => false} loads={{}} sessionId="session_gap" agentId={agentId}>
          {virtualTranscript(transcriptState(startBlocks, {
            incompleteTurnIds: ['t1'],
            turnGaps: {
              t0: { at: 'turn', reason: 'partial' }, // released turn: not in timeline, must not render
              t1: { at: 'start', reason: 'partial' },
            },
          }), undefined, agentId)}
        </TranscriptDetailProvider>
      ));
      const startRowIds = [...container.querySelectorAll<HTMLElement>('[data-transcript-virtual-item] > div > [data-transcript-lane] > [data-block-id]')]
        .map((el) => el.dataset['blockId']);
      expect(startRowIds).toEqual(['u-start', 'turn-gap-t1', 'a-start']);
      expect(container.querySelector('[data-turn-gap="start"]')?.getAttribute('data-turn-gap-reason')).toBe('partial');
      expect(container.querySelector('[data-block-id="turn-gap-t0"]')).toBeNull();
      expect(container.querySelector('[data-history-preview]')).toBeNull();
      expect(previewReleases.get('t1')?.length).toBeGreaterThan(0);

      // 2) at: 'between' across top-level rows — placed right after the last row of afterStepId, and falls back to tail when missing.
      const betweenBlocks: Block[] = [
        userBlock({ id: 'u-between', text: 'Question', turnId: 't2' }),
        assistantBlock('a-head', 'Step 0 prose', { turnId: 't2', stepId: 's0' }),
        assistantBlock('a-tail', 'Step 9 prose', { turnId: 't2', stepId: 's9' }),
        userBlock({ id: 'u-fallback', text: 'Fallback', turnId: 't3' }),
        assistantBlock('a-fallback', 'Only tail', { turnId: 't3', stepId: 's8' }),
      ];
      await renderSettled(root, (
        <TranscriptDetailProvider controller={controller} load={async () => false} loads={{}} sessionId="session_gap" agentId={agentId}>
          {virtualTranscript(transcriptState(betweenBlocks, {
            incompleteTurnIds: ['t2', 't3'],
            turnGaps: {
              t2: { at: 'between', afterStepId: 's0', reason: 'partial' },
              t3: { at: 'between', afterStepId: 'missing-step', reason: 'partial' },
            },
            detailLoads: { 'structure:t2': { status: 'error', message: 'Network lost' } },
          }), undefined, agentId)}
        </TranscriptDetailProvider>
      ));
      const betweenRowIds = [...container.querySelectorAll<HTMLElement>('[data-transcript-virtual-item] > div > [data-transcript-lane] > [data-block-id]')]
        .map((el) => el.dataset['blockId']);
      expect(betweenRowIds).toEqual(['u-between', 'a-head', 'turn-gap-t2', 'a-tail', 'u-fallback', 'a-fallback', 'turn-gap-t3']);
      expect(container.querySelector('[data-block-id="turn-gap-t2"] [data-turn-structure="error"]')).not.toBeNull();
      await act(async () => {
        click(container.querySelector('[data-block-id="turn-gap-t2"] [data-content-continuation-action]')!);
      });
      expect(retry).toHaveBeenCalledWith(agentId, 't2');

      // 3) at: 'between' inside a settled history-fold — fold keeps foldIncomplete, and opening reveals the gap in place between members.
      const foldedBetweenBlocks: Block[] = [
        userBlock({ id: 'u-fold', text: 'Folded turn', turnId: 't4' }),
        doneTool('tool-head', 't4', { stepId: 's0' }),
        doneTool('tool-tail', 't4', { stepId: 's9' }),
        assistantBlock('a-fold-end', 'Final answer', { turnId: 't4', stepId: 's10' }),
      ];
      await renderSettled(root, (
        <TranscriptDetailProvider controller={controller} load={async () => false} loads={{}} sessionId="session_gap" agentId={agentId}>
          {virtualTranscript(transcriptState(foldedBetweenBlocks, {
            incompleteTurnIds: ['t4'],
            turnGaps: { t4: { at: 'between', afterStepId: 's0', reason: 'partial' } },
          }), undefined, agentId)}
        </TranscriptDetailProvider>
      ));
      const fold = container.querySelector('[data-history-fold]')!;
      expect(fold.querySelector('[data-history-fold-incomplete]')).not.toBeNull();
      expect(container.querySelector('[data-turn-gap="between"]')).toBeNull();
      await act(async () => { click(fold.querySelector('[data-activity-toggle]')!); });
      const memberIds = [...container.querySelectorAll<HTMLElement>('[data-fold-member]')]
        .map((el) => el.dataset['blockId']);
      expect(memberIds).toEqual(['tool-head', 'turn-gap-t4', 'tool-tail']);
      expect(container.querySelector('[data-fold-member] [data-turn-gap="between"]')).not.toBeNull();
    } finally {
      const releases = [...previewReleases.values()].flat();
      await act(async () => { root.render(null); });
      expect(releases.every((fn) => fn.mock.calls.length === 1)).toBe(true);
      retainPreview.mockRestore();
      retry.mockRestore();
      controller.close();
    }
  });

  it.each(['main', 'child-agent'] as const)('renders stale gap wording once no longer live, removes it on completion, and shows catching-up status while refreshing (%s)', async (agentId) => {
    const { TranscriptDetailProvider } = await import('./transcriptDetail');
    const { controller } = await openLiveTranscript();
    const { root, container } = makeRoot();
    try {
      // Empty window while refreshing keeps the opening state instead of blank.
      await renderSettled(root, (
        <TranscriptDetailProvider controller={controller} load={async () => false} loads={{}} sessionId="session_stale" agentId={agentId}>
          {virtualTranscript(transcriptState([], { refreshing: true }), undefined, agentId)}
        </TranscriptDetailProvider>
      ));
      expect(container.querySelector('[data-transcript-loading]')).not.toBeNull();

      // While t1 is the live running tail, its stale gap is suppressed in favour of the running state
      // and must NOT be re-emitted as a bogus fallback 'partial' continuation button.
      const beginReadSpy = vi.spyOn(controller, 'beginContentRead');
      const blocks: Block[] = [
        userBlock({ id: 'u1', text: 'Work while away', turnId: 't1' }),
        assistantBlock('a1', 'Earlier snapshot', { turnId: 't1', stepId: 's0' }),
      ];
      await renderSettled(root, (
        <TranscriptDetailProvider controller={controller} load={async () => false} loads={{}} sessionId="session_stale" agentId={agentId}>
          {virtualTranscript(transcriptState(blocks, {
            busy: true,
            abortableTurnId: 1,
            incompleteTurnIds: ['t1'],
            turnGaps: { t1: { at: 'turn', reason: 'stale' } },
            refreshing: true,
          }), undefined, agentId)}
        </TranscriptDetailProvider>
      ));
      expect(container.querySelector('[data-turn-gap-reason="stale"]')).toBeNull();
      expect(container.querySelector('[data-turn-gap-reason="partial"]')).toBeNull();
      expect(container.querySelector('[data-turn-gap]')).toBeNull();
      expect(container.querySelector('[data-transcript-refreshing]')?.textContent).toContain('Catching up');

      // A genuinely stepsPartial visible turn acquires its step-structure reader automatically.
      beginReadSpy.mockClear();
      await renderSettled(root, (
        <TranscriptDetailProvider controller={controller} load={async () => false} loads={{}} sessionId="session_stale" agentId={agentId}>
          {virtualTranscript(transcriptState(blocks, {
            busy: false,
            incompleteTurnIds: ['t1'],
            turnGaps: { t1: { at: 'turn', reason: 'partial' } },
            refreshing: false,
          }), undefined, agentId)}
        </TranscriptDetailProvider>
      ));
      expect(container.querySelector('[data-turn-gap-reason="partial"]')).not.toBeNull();
      expect(beginReadSpy).toHaveBeenCalledWith(agentId, { kind: 'turn', id: 't1' }, ['steps']);
      beginReadSpy.mockRestore();

      // Once t1 is no longer the live tail, the stale gap row appears alongside loaded rows while refreshing.
      await renderSettled(root, (
        <TranscriptDetailProvider controller={controller} load={async () => false} loads={{}} sessionId="session_stale" agentId={agentId}>
          {virtualTranscript(transcriptState(blocks, {
            busy: false,
            incompleteTurnIds: ['t1'],
            turnGaps: { t1: { at: 'turn', reason: 'stale' } },
            detailLoads: { 'structure:t1': { status: 'loading' } },
            refreshing: true,
          }), undefined, agentId)}
        </TranscriptDetailProvider>
      ));
      expect(container.querySelector('[data-block-id="a1"]')).not.toBeNull();
      const staleRow = container.querySelector('[data-turn-gap-reason="stale"]');
      expect(staleRow).not.toBeNull();
      expect(staleRow?.getAttribute('data-turn-structure')).toBe('loading');
      expect(staleRow?.textContent).toContain('Updated while you were away');
      expect(container.querySelector('[data-transcript-refreshing]')?.textContent).toContain('Catching up');

      // Reading completes the turn and refreshing turns false: both indicators disappear.
      await renderSettled(root, (
        <TranscriptDetailProvider controller={controller} load={async () => false} loads={{}} sessionId="session_stale" agentId={agentId}>
          {virtualTranscript(transcriptState([
            ...blocks,
            assistantBlock('a2', 'Fresh final reply', { turnId: 't1', stepId: 's1' }),
          ], {
            busy: false,
            incompleteTurnIds: [],
            turnGaps: {},
            refreshing: false,
          }), undefined, agentId)}
        </TranscriptDetailProvider>
      ));
      expect(container.querySelector('[data-turn-gap]')).toBeNull();
      expect(container.querySelector('[data-transcript-refreshing]')).toBeNull();
      expect(container.querySelector('[data-block-id="a2"]')?.textContent).toContain('Fresh final reply');
    } finally {
      await act(async () => { root.render(null); });
      controller.close();
    }
  });

  it('continues an explicit locate past an in-flight older demand that finishes preparing, supports delayed initial load, and aborts on user scroll', async () => {
    resetTimelineLocatorsForTests();
    const { TranscriptDetailProvider } = await import('./transcriptDetail');
    const { controller, client } = await openLiveTranscript();
    const { root, container } = makeRoot();
    try {
      let state = transcriptState([], { sessionId: 'session_concurrent_locate', loaded: false, hasMoreHistory: true });
      const render = () => renderSettled(root, (
        <TranscriptDetailProvider controller={controller} load={async () => false} loads={{}} sessionId="session_concurrent_locate" agentId="main">
          {virtualTranscript(state, (signal) => controller.loadOlderMessages('main', signal))}
        </TranscriptDetailProvider>
      ));
      await render();

      // 1) Reverse order: explicit locate arrives while the cold session is still loading (>120 frames / delayed reset).
      let delayedOutcome: Awaited<ReturnType<typeof locateInTimeline>> | undefined;
      await act(async () => {
        void locateInTimeline({ kind: 'turn', turnId: 't0' }, { sessionId: 'session_concurrent_locate', notify: false }).then((value) => {
          delayedOutcome = value;
        });
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      for (let frame = 0; frame < 130; frame += 1) {
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 1)); });
      }
      expect(delayedOutcome).toBeUndefined();

      // Now initial snapshot arrives; simultaneously an initial top-edge / restore older demand starts first and shares OlderLoadCoordinator.
      controller.handleTranscript(resetEvent('main', {
        ...userTurnSnapshot(),
        hasMoreOlder: true,
      }, 1, true));
      state = { ...controller.getState(), sessionId: 'session_concurrent_locate', loaded: true, hasMoreHistory: true };

      let releaseSharedFlight!: () => void;
      const sharedGate = new Promise<void>((resolve) => { releaseSharedFlight = resolve; });
      const locatePage = (items: AgentTranscriptSnapshot['items'][number][], next_cursor: string, extra: Record<string, unknown> = {}) => ({
        session_id: 'session_concurrent_locate', agent_id: 'main', has_more: true, items,
        tasks: [], interactions: [], attachments: [], todos: [], prompts: [], meta: {}, agents: [], pending_interactions: [],
        coverage: { kind: 'unknown' as const, hasMoreOlder: true as const }, next_cursor, ...extra,
      });
      let pageCalls = 0;
      const pageSpy = vi.spyOn(controller['view'].transcript, 'page').mockImplementation(async () => {
        pageCalls += 1;
        if (pageCalls === 1) {
          await sharedGate;
          return locatePage([], 'cursor-1', { read: { source: 'cold', readiness: 'preparing' } });
        }
        state = {
          ...state,
          blocks: [...turnBlocks(0, 'older target'), ...state.blocks],
          hasMoreHistory: true,
        };
        await render();
        return locatePage([...olderTurnSnapshot().items], 'cursor-2');
      });

      // Start an earlier top-edge / restore demand before locate's first turn check runs.
      const earlierDemand = controller.loadOlderHistory('main');
      await render();
      await settleVirtualizer();

      // Release the shared preparing slice: explicit locate joins the shared flight and continues across preparing until t0 lands.
      await act(async () => { releaseSharedFlight(); await earlierDemand; });
      for (let frame = 0; frame < 150 && delayedOutcome === undefined; frame += 1) {
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 16)); });
      }
      expect(delayedOutcome).toEqual({ status: 'found' });
      expect(pageCalls).toBe(2);
      expect(container.querySelector('[data-turn-id="t0"]')).not.toBeNull();

      // 2) Block locate sharing an in-flight older demand that returns preparing, plus user scroll preemption.
      let releaseBlockFlight!: () => void;
      pageSpy.mockImplementation(async () => {
        await new Promise<void>((resolve) => { releaseBlockFlight = resolve; });
        return locatePage([], 'cursor-block', { read: { source: 'cold', readiness: 'preparing' } });
      });
      let blockOutcome: Awaited<ReturnType<typeof locateInTimeline>> | undefined;
      await act(async () => {
        void locateInTimeline({ kind: 'block', blockId: 'missing-yet' }, { sessionId: 'session_concurrent_locate', notify: false }).then((value) => {
          blockOutcome = value;
        });
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      const scroll = container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
      await act(async () => { scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: 120, bubbles: true })); });
      await act(async () => { releaseBlockFlight?.(); await new Promise((resolve) => setTimeout(resolve, 20)); });
      expect(blockOutcome).toEqual({ status: 'no-timeline' });
    } finally {
      await act(async () => { root.render(null); });
      controller.close();
    }
  });

  it('settles a waiting locate as load-failed when initial load fails after a delay without issuing history requests', async () => {
    resetTimelineLocatorsForTests();
    const { root } = makeRoot();
    const onLoadOlder = vi.fn(async () => false);
    const locateModule = await import('../lib/timelineLocate');
    const originalRegister = locateModule.registerTimelineLocator;
    let capturedLocator: Parameters<typeof registerTimelineLocator>[2] | undefined;
    const regSpy = vi.spyOn(locateModule, 'registerTimelineLocator').mockImplementation((sessionId, agentId, locator) => {
      capturedLocator = locator;
      return originalRegister(sessionId, agentId, locator);
    });
    try {
      let state = transcriptState([], { sessionId: 'session_delayed_load_error', loaded: false, hasMoreHistory: true });
      const render = () => renderSettled(root, virtualTranscript(state, onLoadOlder));
      await render();
      expect(capturedLocator).toBeDefined();

      // 1) Initial load is still in flight (!loaded, !initialScrollDoneRef.current); locate() enters its rAF wait loop.
      let waitingOutcome: Awaited<ReturnType<typeof locateInTimeline>> | undefined;
      const waiting = capturedLocator!.locate({ kind: 'turn', turnId: 't1' }).then((value) => {
        waitingOutcome = value;
        return value;
      });
      await act(async () => {
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      });
      expect(waitingOutcome).toBeUndefined();

      // After a delay, a hard loadError arrives before initial load ever completes: locate() must settle as 'load-failed' on the next frame without hanging or calling onLoadOlder.
      state = { ...state, loadError: 'Session failed to open' };
      await render();
      // The locator's pending frame observes the rerendered load error; wait on
      // the actual locate promise rather than assuming a second frame ordering.
      await act(async () => { await waiting; });
      expect(waitingOutcome).toEqual({ status: 'load-failed' });
      expect(onLoadOlder).not.toHaveBeenCalled();

      // 2) Already loaded timeline with a hard loadError also immediately settles as 'load-failed' without issuing history requests.
      state = transcriptState(turnBlocks(3, 'latest'), { sessionId: 'session_delayed_load_error', loaded: true, loadError: 'Connection lost', hasMoreHistory: true });
      await render();
      await settleVirtualizer();
      let readyErrorOutcome: Awaited<ReturnType<typeof locateInTimeline>> | undefined;
      await act(async () => {
        readyErrorOutcome = await locateInTimeline({ kind: 'turn', turnId: 't1' }, { sessionId: 'session_delayed_load_error', notify: false });
      });
      expect(readyErrorOutcome).toEqual({ status: 'load-failed' });
      expect(onLoadOlder).not.toHaveBeenCalled();
    } finally {
      regSpy.mockRestore();
      await act(async () => { root.render(null); });
    }
  });

  it('does not emit load-failed toasts or readingRestoreFailed pills when already at top with unknown live coverage', async () => {
    resetTimelineLocatorsForTests();
    clearToasts();
    act(() => clearNavHistory());
    const { TranscriptDetailProvider } = await import('./transcriptDetail');
    const { controller } = await openLiveTranscript();
    const t0Reset = resetEvent('main', emptySnapshot({
      items: [{
        kind: 'turn',
        turnId: 't0',
        ordinal: 0,
        state: 'completed',
        origin: { kind: 'user' },
        prompt: 'top prompt',
        steps: [{
          kind: 'step',
          stepId: 't0.0',
          turnId: 't0',
          ordinal: 0,
          state: 'completed',
          frames: [{ kind: 'text', frameId: 'a0', role: 'assistant', text: 'top answer' }],
        }],
      }],
      hasMoreOlder: false,
    }), 1);
    if (t0Reset.type !== 'transcript.reset') throw new Error('Expected transcript reset');
    controller.handleTranscript({
      ...t0Reset,
      coverage: { kind: 'unknown', hasMoreOlder: true },
      read: { source: 'live', readiness: 'partial', reason: 'source_unverified', watermark: { transcript: t0Reset.cursor } },
    });
    const probe = makeRoot();
    const location = { key: 'top-unknown-visit', pathname: '/s/session_top_unknown', search: '', hash: '' };
    const visit = recordNavigation({ location, scope: { homeId: 'main', scopeId: 'local' }, action: 'PUSH' });
    saveReadingSnapshot(visit.visitId, timelineSnapshotKey('session_top_unknown'), {
      anchor: { key: 'rekeyed-fold-key', atEnd: false, offset: 0 },
      openFolds: [],
      cardForms: {},
    });
    const onLoadOlder = vi.fn((signal?: AbortSignal) => controller.loadOlderMessages('main', signal));
    function Page() {
      const loc = useLocation();
      const action = useNavigationType();
      useLayoutEffect(() => { recordNavigation({ location: loc, scope: { homeId: 'main', scopeId: 'local' }, action }); }, [loc, action]);
      return (
        <TranscriptDetailProvider controller={controller} load={async () => false} loads={{}} sessionId="session_top_unknown" agentId="main">
          {virtualTranscript({ ...controller.getState(), sessionId: 'session_top_unknown', loaded: true, transcriptReady: true }, onLoadOlder)}
        </TranscriptDetailProvider>
      );
    }
    const router = createMemoryRouter([{ path: '*', element: <I18nProvider><Page /></I18nProvider> }], { initialEntries: [location] });
    try {
      await act(async () => { probe.root.render(<RouterProvider router={router} />); });
      await settleReadingFrames();
      // 1) Reading restore at top with unknown coverage must settle quietly without error toast or retry pill.
      expect(probe.container.querySelector('[data-reading-restore-retry]')).toBeNull();
      expect(probe.container.querySelector('[data-top-edge="error"]')).toBeNull();
      expect(getToasts().filter((toast) => toast.tone === 'error')).toEqual([]);

      // 2) Upward scroll / Home at top must not trigger older loads or error UI.
      const scroll = probe.container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
      scroll.scrollTop = 0;
      await act(async () => {
        scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: -240, bubbles: true }));
        scroll.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
        await new Promise((resolve) => setTimeout(resolve, 60));
      });
      expect(onLoadOlder).not.toHaveBeenCalled();
      expect(probe.container.querySelector('[data-top-edge="error"]')).toBeNull();

      // 3) Locating a missing target when already at top with unknown coverage must return not-found, never load-failed.
      clearToasts();
      let outcome: Awaited<ReturnType<typeof locateInTimeline>> | undefined;
      await act(async () => {
        outcome = await locateInTimeline({ kind: 'subagent', agentId: 'missing-child' }, { sessionId: 'session_top_unknown' });
      });
      expect(outcome).toEqual({ status: 'not-found' });
      expect(getToasts().filter((toast) => toast.tone === 'error')).toEqual([]);
      expect(getToasts().some((toast) => toast.text.includes('earlier messages'))).toBe(false);
    } finally {
      await act(async () => { probe.root.unmount(); });
      controller.close();
      clearToasts();
      act(() => clearNavHistory());
    }
  });

  it.each(['first turn', 'empty branch', 'marker-only branch'] as const)('handles same-microtask exhaustion (%s) without false load-failed toast or retry pill', async (shape) => {
    resetTimelineLocatorsForTests();
    clearToasts();
    act(() => clearNavHistory());
    const { TranscriptDetailProvider } = await import('./transcriptDetail');
    const { controller, client } = await openLiveTranscript();
    const branchMarker = { kind: 'marker' as const, markerId: 'branch.base', marker: 'branch.base' };
    const t0Reset = resetEvent('main', emptySnapshot({
      items: shape === 'marker-only branch' ? [branchMarker] : shape === 'empty branch' ? [] : [{
        kind: 'turn',
        turnId: 't0',
        ordinal: 0,
        state: 'completed',
        origin: { kind: 'user' },
        prompt: 'top prompt',
        steps: [{
          kind: 'step',
          stepId: 't0.0',
          turnId: 't0',
          ordinal: 0,
          state: 'completed',
          frames: [{ kind: 'text', frameId: 'a0', role: 'assistant', text: 'top answer' }],
        }],
      }],
      hasMoreOlder: true,
    }), 1, true);
    if (t0Reset.type !== 'transcript.reset') throw new Error('Expected transcript reset');
    controller.handleTranscript({
      ...t0Reset,
      coverage: { kind: 'unknown', hasMoreOlder: true },
      read: { source: 'live', readiness: 'partial', reason: 'source_unverified', watermark: { transcript: t0Reset.cursor } },
    });
    expect(controller.getState().hasMoreHistory).toBe(true);
    client.getAgentTranscript.mockResolvedValue({
      agent_id: 'main',
      items: [],
      has_more: false,
      coverage: { kind: 'unknown', hasMoreOlder: true },
      read: { source: 'live', readiness: 'partial', reason: 'source_unverified' },
    });
    const probe = makeRoot();
    const location = { key: 'top-exhaust-race', pathname: '/s/session_top_exhaust_race', search: '', hash: '' };
    const visit = recordNavigation({ location, scope: { homeId: 'main', scopeId: 'local' }, action: 'PUSH' });
    saveReadingSnapshot(visit.visitId, timelineSnapshotKey('session_top_exhaust_race'), {
      anchor: { key: 'rekeyed-fold-key', atEnd: false, offset: 0 },
      openFolds: [],
      cardForms: {},
    });
    // Intentionally keep the rendered state snapshot frozen at the pre-exhaustion
    // hasMoreHistory=true (plus a stale olderError on locate) to verify the
    // synchronous controller read wins before React re-renders.
    const initialRenderState = { ...controller.getState(), sessionId: 'session_top_exhaust_race', loaded: true, transcriptReady: true };
    function Page() {
      const loc = useLocation();
      const action = useNavigationType();
      useLayoutEffect(() => { recordNavigation({ location: loc, scope: { homeId: 'main', scopeId: 'local' }, action }); }, [loc, action]);
      return (
        <TranscriptDetailProvider controller={controller} load={async () => false} loads={{}} sessionId="session_top_exhaust_race" agentId="main">
          {virtualTranscript(initialRenderState, (signal) => controller.loadOlderMessages('main', signal))}
        </TranscriptDetailProvider>
      );
    }
    const router = createMemoryRouter([{ path: '*', element: <I18nProvider><Page /></I18nProvider> }], { initialEntries: [location] });
    try {
      await act(async () => { probe.root.render(<RouterProvider router={router} />); });
      await act(async () => { await vi.waitFor(() => expect(controller.getState().hasMoreHistory).toBe(false), { timeout: 2000 }); });
      await settleReadingFrames();
      expect(probe.container.querySelector('[data-reading-restore-retry]')).toBeNull();
      expect(probe.container.querySelector('[data-top-edge="error"]')).toBeNull();
      expect(getToasts().filter((toast) => toast.tone === 'error')).toEqual([]);

      // A stale React prop must not turn clean exhaustion into locate failure.
      clearToasts();
      controller.handleTranscript({
        ...t0Reset,
        cursor: { ...t0Reset.cursor, seq: 2 },
        coverage: { kind: 'unknown', hasMoreOlder: true },
        read: { source: 'live', readiness: 'partial', reason: 'source_unverified', watermark: { transcript: { ...t0Reset.cursor, seq: 2 } } },
      });
      expect(controller.getState().hasMoreHistory).toBe(true);
      const staleErrorState = { ...controller.getState(), sessionId: 'session_top_exhaust_f2', loaded: true, transcriptReady: true, olderError: 'stale error before exhaust' };
      function PageWithStaleError() {
        const loc = useLocation();
        const action = useNavigationType();
        useLayoutEffect(() => { recordNavigation({ location: loc, scope: { homeId: 'main', scopeId: 'local' }, action }); }, [loc, action]);
        return (
          <TranscriptDetailProvider controller={controller} load={async () => false} loads={{}} sessionId="session_top_exhaust_f2" agentId="main">
            {virtualTranscript(staleErrorState, (signal) => controller.loadOlderMessages('main', signal))}
          </TranscriptDetailProvider>
        );
      }
      const router2 = createMemoryRouter([{ path: '*', element: <I18nProvider><PageWithStaleError /></I18nProvider> }], { initialEntries: [{ key: 'top-exhaust-f2', pathname: '/s/session_top_exhaust_f2', search: '', hash: '' }] });
      await act(async () => { probe.root.render(<RouterProvider router={router2} />); });
      await settleReadingFrames();
      const callsBeforeLocate = client.getAgentTranscript.mock.calls.length;
      let outcome: Awaited<ReturnType<typeof locateInTimeline>> | undefined;
      await act(async () => {
        outcome = await locateInTimeline({ kind: 'subagent', agentId: 'missing-child' }, { sessionId: 'session_top_exhaust_f2' });
      });
      expect(client.getAgentTranscript.mock.calls.length).toBe(callsBeforeLocate + 1);
      expect(outcome).toEqual({ status: 'not-found' });
      expect(getToasts().filter((toast) => toast.tone === 'error')).toEqual([]);
    } finally {
      await act(async () => { probe.root.unmount(); });
      controller.close();
      clearToasts();
      act(() => clearNavHistory());
    }
  });

  it('completes a deep-link locate across a slow initial load (>4s) and slow 15s/30s history pages without error rows, and stops on unmount or hard backend failure', async () => {
    resetTimelineLocatorsForTests();
    const { TranscriptDetailProvider } = await import('./transcriptDetail');
    const { controller } = await openLiveTranscript();
    const { root, container } = makeRoot();
    try {
      let state = transcriptState([], { sessionId: 'session_slow_deep_locate', loaded: false, hasMoreHistory: true });
      const render = () => renderSettled(root, (
        <TranscriptDetailProvider controller={controller} load={async () => false} loads={{}} sessionId="session_slow_deep_locate" agentId="main">
          {virtualTranscript(state, (signal) => controller.loadOlderMessages('main', signal))}
        </TranscriptDetailProvider>
      ));
      await render();
      expect(container.querySelector('[data-transcript-loading]')).not.toBeNull();

      // 1) locateInTimeline is called while the cold session is still on the loading screen; it must attach to the visible loading surface immediately and not fail after 4s.
      let outcome: Awaited<ReturnType<typeof locateInTimeline>> | undefined;
      await act(async () => {
        void locateInTimeline({ kind: 'turn', turnId: 't1' }, { sessionId: 'session_slow_deep_locate', notify: false, waitMs: 50 }).then((value) => {
          outcome = value;
        });
        await new Promise((resolve) => setTimeout(resolve, 60));
      });
      expect(outcome).toBeUndefined();

      // Initial snapshot arrives with newest turn t3; older pages t2 and t1 take 15s and 30s (simulated via controlled promises).
      controller.handleTranscript(resetEvent('main', {
        ...userTurnSnapshot(),
        items: [
          {
            kind: 'turn',
            turnId: 't3',
            ordinal: 3,
            state: 'completed',
            origin: { kind: 'user' },
            prompt: 'Newest turn 3',
            startedAt: '2026-11-10T00:00:03.000Z',
            endedAt: '2026-11-10T00:00:04.000Z',
            steps: [],
          },
        ],
        olderCursor: 'cursor-t3',
        hasMoreOlder: true,
      }, 1, true));
      state = { ...controller.getState(), sessionId: 'session_slow_deep_locate', loaded: true, hasMoreHistory: true };

      let releasePage1!: () => void;
      let releasePage2!: () => void;
      const page1Gate = new Promise<void>((resolve) => { releasePage1 = resolve; });
      const page2Gate = new Promise<void>((resolve) => { releasePage2 = resolve; });
      const slowTurnPage = (turnId: string, ordinal: number, prompt: string, next_cursor: string) => ({
        session_id: 'session_slow_deep_locate', agent_id: 'main', has_more: true,
        items: [{
          kind: 'turn' as const, turnId, ordinal, state: 'completed' as const, origin: { kind: 'user' as const }, prompt,
          startedAt: `2026-11-10T00:00:0${ordinal}.000Z`, endedAt: `2026-11-10T00:00:0${ordinal}.500Z`, steps: [],
        }],
        tasks: [], interactions: [], attachments: [], todos: [], prompts: [], meta: {}, agents: [], pending_interactions: [],
        coverage: { kind: 'tail' as const, hasMoreOlder: true }, next_cursor,
      });
      let pageCalls = 0;
      const pageSpy = vi.spyOn(controller['view'].transcript, 'page').mockImplementation(async () => {
        pageCalls += 1;
        if (pageCalls === 1) {
          await page1Gate;
          return slowTurnPage('t2', 2, 'Middle turn 2', 'cursor-t2');
        }
        await page2Gate;
        return slowTurnPage('t1', 1, 'Target turn 1', 'cursor-t1');
      });

      const unsubscribe = controller.subscribe(() => {
        state = { ...controller.getState(), sessionId: 'session_slow_deep_locate' };
        void render();
      });
      await render();
      await settleVirtualizer();
      for (let frame = 0; frame < 10 && pageCalls === 0; frame += 1) {
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
      }
      expect(pageCalls).toBe(1);
      expect(controller.getState().olderError).toBeUndefined();

      await act(async () => { releasePage1(); await new Promise((resolve) => setTimeout(resolve, 10)); });
      for (let frame = 0; frame < 10 && pageCalls < 2; frame += 1) {
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
      }
      expect(pageCalls).toBe(2);
      expect(controller.getState().olderError).toBeUndefined();

      await act(async () => { releasePage2(); await new Promise((resolve) => setTimeout(resolve, 10)); });
      for (let frame = 0; frame < 150 && outcome === undefined; frame += 1) {
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 16)); });
      }
      expect(outcome).toEqual({ status: 'found' });
      expect(controller.getState().olderError).toBeUndefined();
      expect(container.querySelector('[data-turn-id="t1"]')?.textContent).toContain('Target turn 1');
      const renderedTurns = [...container.querySelectorAll<HTMLElement>('[data-turn-id]')].map((el) => el.dataset['turnId']);
      expect(renderedTurns[0]).toBe('t1');

      // 2) Real backend failure exits promptly as load-failed.
      state = { ...controller.getState(), sessionId: 'session_slow_deep_locate', hasMoreHistory: true };
      await render();
      pageSpy.mockRejectedValueOnce(new Error('Disk I/O failure'));
      let errorOutcome: Awaited<ReturnType<typeof locateInTimeline>> | undefined;
      await act(async () => {
        errorOutcome = await locateInTimeline({ kind: 'turn', turnId: 't0' }, { sessionId: 'session_slow_deep_locate', notify: false });
      });
      expect(errorOutcome).toEqual({ status: 'load-failed' });
      expect(controller.getState().olderError).toContain('Disk I/O failure');

      // 3) Unmount while a slow locate is in flight aborts the request immediately.
      let unmountAborted = false;
      pageSpy.mockImplementationOnce((_input, options) => new Promise((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => {
          unmountAborted = true;
          reject(new DOMException('Cancelled', 'AbortError'));
        }, { once: true });
      }));
      let unmountOutcome: Awaited<ReturnType<typeof locateInTimeline>> | undefined;
      await act(async () => {
        void locateInTimeline({ kind: 'turn', turnId: 't0' }, { sessionId: 'session_slow_deep_locate', notify: false }).then((value) => {
          unmountOutcome = value;
        });
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      unsubscribe();
      await act(async () => { root.render(null); await new Promise((resolve) => setTimeout(resolve, 40)); });
      expect(unmountAborted).toBe(true);
      expect(unmountOutcome).toEqual({ status: 'no-timeline' });
    } finally {
      await act(async () => { root.render(null); });
      controller.close();
    }
  });

  it('re-lands a shown agent tab on its latest message unless the reader scrolled up', async () => {
    resetTimelineLocatorsForTests();
    const { root, container } = makeRoot();
    const many = Array.from({ length: 8 }, (_, index) => turnBlocks(index + 1, `message ${index + 1}`)).flat();
    const state = transcriptState(many, { sessionId: 'session_reveal' });
    const render = (visible: boolean) => renderSettled(root, (
      <Transcript state={state} agentId="agent-x" visible={visible} onLoadOlder={() => Promise.resolve(false)}
        onResolveApproval={() => noopActions()} onAnswerQuestion={() => noopActions()} onDismissQuestion={() => noopActions()} />
    ));
    await render(true);
    await settleVirtualizer();
    const scroll = container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
    let outcome: Awaited<ReturnType<typeof locateInTimeline>> | undefined;

    // A reader who scrolled up keeps their place when the tab is re-opened.
    await setTranscriptScroll(scroll, 0);
    await settleVirtualizer();
    await act(async () => {
      outcome = await locateInTimeline({ kind: 'latest', respectReader: true }, { sessionId: 'session_reveal', agentId: 'agent-x', notify: false });
    });
    expect(outcome).toEqual({ status: 'kept' });
    expect(scroll.scrollTop).toBe(0);

    // A plain reveal (opening at the latest) lands at the end.
    await act(async () => {
      outcome = await locateInTimeline({ kind: 'latest' }, { sessionId: 'session_reveal', agentId: 'agent-x', notify: false });
    });
    expect(outcome).toEqual({ status: 'found' });
    expect(transcriptDistanceFromEnd(scroll)).toBeLessThanOrEqual(80);

    // Hidden then shown: the end anchor survives the hidden box's resets.
    await render(false);
    await setTranscriptScroll(scroll, 0);
    await render(true);
    await settleVirtualizer();
    expect(transcriptDistanceFromEnd(scroll)).toBeLessThanOrEqual(80);
  });

  it('spends the one-time landing only after an agent tab has its own rows', async () => {
    resetTimelineLocatorsForTests();
    const { root, container } = makeRoot();
    const many = Array.from({ length: 8 }, (_, index) => turnBlocks(index + 1, `message ${index + 1}`)).flat();
    const render = (state: SessionViewState) => renderSettled(root, (
      <Transcript state={state} agentId="agent-late" visible onLoadOlder={() => Promise.resolve(false)}
        onResolveApproval={() => noopActions()} onAnswerQuestion={() => noopActions()} onDismissQuestion={() => noopActions()} />
    ));
    await render(transcriptState([], { sessionId: 'session_late', loaded: false }));
    await settleVirtualizer();
    await render(transcriptState(many, { sessionId: 'session_late', loaded: true }));
    await settleVirtualizer();
    const scroll = container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
    expect(scroll.scrollHeight).toBeGreaterThan(scroll.clientHeight + 200);
    expect(transcriptDistanceFromEnd(scroll)).toBeLessThanOrEqual(80);
  });
});

describe('folding the live turn and what the agent looked at (FOLDING.md)', () => {
  const step = (id: string, turnId = 't1'): Block => ({
    kind: 'tool', id, toolCallId: id, name: 'Bash', argsText: '', args: { command: `echo ${id}` }, display: undefined,
    description: undefined, status: 'done', output: 'ok', isError: undefined, durationMs: undefined, progressText: undefined, turnId,
  });
  const look = (id: string, turnId = 't1'): Extract<Block, { kind: 'tool' }> => ({
    kind: 'tool', id, toolCallId: id, name: 'ReadMediaFile', argsText: '', args: { path: `C:/w/${id}.png` }, display: undefined,
    description: undefined, status: 'done', isError: undefined, durationMs: undefined, progressText: undefined, turnId,
    output: [
      { type: 'text', text: `<image path="C:/w/${id}.png">` },
      { type: 'image_url', imageUrl: { url: 'data:image/png;base64,iVBORw0KGgo=' } },
      { type: 'text', text: '</image>' },
    ],
  });
  const user = { ...userBlock({ id: 'u1', text: 'go' }), turnId: 't1' } as Block;

  it('folds the live turn’s settled work behind one line by default and folds all steps on settle', async () => {
    const { root, container } = makeRoot();
    await renderSettled(root, virtualTranscript(transcriptState([user, step('s1'), step('s2'), step('s3')], { busy: true })));
    const liveFold = container.querySelector('[data-history-fold]');
    expect(liveFold?.textContent).toContain('2 steps');
    expect(container.querySelector('[data-block-id="s1"]')).toBeNull();
    expect(container.querySelector('[data-block-id="s3"]')?.closest('[data-history-fold]')).toBeNull();

    // Settled: all 3 steps fold immediately while timelineExpandActiveSteps is off.
    await renderSettled(root, virtualTranscript(transcriptState([user, step('s1'), step('s2'), step('s3'), assistantBlock('a1', 'Done', { turnId: 't1' })], { busy: false })));
    const settledFold = container.querySelector('[data-history-fold]');
    expect(settledFold?.textContent).toContain('3 steps');
    expect(container.querySelector('[data-block-id="s3"]')).toBeNull();
  });

  it('keeps the live round unfolded when timelineExpandActiveSteps is enabled, folds on next turn, and folds immediately when toggled off live', async () => {
    writeSettings({ timelineExpandActiveSteps: true });
    try {
      const { root, container } = makeRoot();
      await renderSettled(root, virtualTranscript(transcriptState([user, step('s1'), step('s2'), step('s3')], { busy: true })));
      // Mid-turn: no musical-chairs folding.
      expect(container.querySelector('[data-history-fold]')).toBeNull();
      expect(container.querySelector('[data-block-id="s1"]')).not.toBeNull();
      expect(container.querySelector('[data-block-id="s2"]')).not.toBeNull();
      expect(container.querySelector('[data-block-id="s3"]')).not.toBeNull();

      // Settled: stays open without snap-collapsing.
      await renderSettled(root, virtualTranscript(transcriptState([user, step('s1'), step('s2'), step('s3'), assistantBlock('a1', 'Done', { turnId: 't1' })], { busy: false })));
      expect(container.querySelector('[data-history-fold]')).toBeNull();
      expect(container.querySelector('[data-block-id="s1"]')).not.toBeNull();

      // Toggling the setting OFF live immediately folds the just-settled round without remounting.
      await act(async () => { writeSettings({ timelineExpandActiveSteps: false }); });
      expect(container.querySelector('[data-history-fold]')?.textContent).toContain('3 steps');
      expect(container.querySelector('[data-block-id="s1"]')).toBeNull();

      // Next turn starts with toggle ON: prior completed round stays folded, new active turn stays open.
      await act(async () => { writeSettings({ timelineExpandActiveSteps: true }); });
      const nextUser = { ...userBlock({ id: 'u2', text: 'next' }), turnId: 't2' } as Block;
      await renderSettled(root, virtualTranscript(transcriptState([user, step('s1'), step('s2'), step('s3'), assistantBlock('a1', 'Done', { turnId: 't1' }), nextUser, step('s4', 't2'), step('s5', 't2'), step('s6', 't2')], { busy: true })));
      const folds = container.querySelectorAll('[data-history-fold]');
      expect(folds).toHaveLength(1);
      expect(folds[0]?.textContent).toContain('3 steps');
      expect(container.querySelector('[data-block-id="s1"]')).toBeNull();
      expect(container.querySelector('[data-block-id="s4"]')).not.toBeNull();
      expect(container.querySelector('[data-block-id="s6"]')).not.toBeNull();
    } finally {
      writeSettings({ timelineExpandActiveSteps: false });
    }
  });

  it('reports a fold holding a failure in the summary text without painting a trailing failed outcome glyph', async () => {
    const failed: Block = { ...step('s2'), status: 'error', isError: true } as Block;
    const bad = await renderTranscript([user, step('s1'), failed, step('s3')], undefined, { busy: false });
    expect(bad.querySelector('[data-history-fold]')?.textContent).toContain('1 failed');
    expect(bad.querySelector('[data-history-fold] [data-outcome]')).toBeNull();
    const clean = await renderTranscript([user, step('s1'), step('s2'), step('s3')], undefined, { busy: false });
    expect(clean.querySelector('[data-history-fold] [data-outcome]')).toBeNull();
  });

  it('never closes a historical fold the reader opened when a later turn moves on', async () => {
    const { root, container } = makeRoot();
    const nextUser = { ...userBlock({ id: 'u2', text: 'next' }), turnId: 't2' } as Block;
    const render = (blocks: Block[]) => renderSettled(root, virtualTranscript(transcriptState(blocks, { busy: true })));
    await render([user, step('s1'), step('s2'), assistantBlock('a1', 'Done', { turnId: 't1' }), nextUser, step('s3', 't2')]);
    const toggle = container.querySelector<HTMLElement>('[data-history-fold] [data-activity-toggle]')!;
    await act(async () => { click(toggle); });
    expect(container.querySelector('[data-history-fold-open]')).not.toBeNull();
    expect(container.querySelector('[data-fold-member][data-block-id="s2"]')).not.toBeNull();
    // Moving turn t2 forward keeps t1's opened fold open.
    await render([user, step('s1'), step('s2'), assistantBlock('a1', 'Done', { turnId: 't1' }), nextUser, step('s3', 't2'), step('s4', 't2')]);
    expect(container.querySelector('[data-history-fold-open]')).not.toBeNull();
    expect(container.querySelector('[data-fold-member][data-block-id="s2"]')).not.toBeNull();
    expect(container.querySelectorAll('[data-history-fold]')).toHaveLength(1);
  });

  it('shows what the agent looked at as its own row: a preview while latest, a strip once history', async () => {
    const { root, container } = makeRoot();
    const render = (blocks: Block[]) => renderSettled(root, virtualTranscript(transcriptState(blocks, { busy: true })));
    await render([user, step('s1'), step('s2'), look('m1'), look('m2')]);
    const latest = container.querySelector('[data-media-run]');
    expect(latest?.getAttribute('data-media-run')).toBe('2');
    expect(latest?.hasAttribute('data-media-run-latest')).toBe(true);
    expect(latest?.textContent).toContain('Viewed images');
    await act(async () => { latest?.querySelectorAll<HTMLButtonElement>('[data-media-thumb] button').forEach((button) => button.click()); });
    expect(latest?.querySelectorAll('[data-media-thumb] img')).toHaveLength(2);
    expect(latest?.querySelector('img')?.className).toContain('h-[120px]');
    // Never inside a fold.
    expect(latest?.closest('[data-history-fold]')).toBeNull();
    await render([user, step('s1'), step('s2'), look('m1'), look('m2'), step('s3'), step('s4')]);
    const settled = container.querySelector('[data-media-run]');
    expect(settled?.hasAttribute('data-media-run-latest')).toBe(false);
    expect(settled?.querySelector('img')?.className).toContain('h-9');
    // Default (timelineExpandActiveSteps = false): earlier completed stretch folds while latest stays out.
    expect(container.querySelectorAll('[data-history-fold]')).toHaveLength(1);
  });

  it('shows an image the result reports as its own attachment, and only once beside its content part', async () => {
    const { root, container } = makeRoot();
    const render = (blocks: Block[]) => renderSettled(root, virtualTranscript(transcriptState(blocks, { busy: true })));
    // No content parts at all: the image is known only through the result's
    // own attachment reference — the shape an external harness reports.
    const attached: Block = {
      ...look('a1'),
      output: undefined,
      media: [{ kind: 'image', url: 'data:image/png;base64,iVBORw0KGgo=', name: 'answer.png', mime: 'image/png' }],
    };
    await render([user, step('s1'), attached]);
    const attachedRun = container.querySelector('[data-media-run]');
    expect(attachedRun?.getAttribute('data-media-run')).toBe('1');
    expect(attachedRun?.querySelector('[data-media-thumb]')?.getAttribute('title')).toBe('answer.png');
    // The same file, now reported twice (content part and reference): one slot.
    const described: Block = { ...look('a2'), media: [{ kind: 'image', url: 'data:image/png;base64,iVBORw0KGgo=', name: 'a2.png', mime: 'image/png' }] };
    await render([user, step('s1'), described]);
    const deduped = container.querySelector('[data-media-run]');
    expect(deduped?.getAttribute('data-media-run')).toBe('1');
    expect(deduped?.querySelectorAll('[data-media-thumb]')).toHaveLength(1);
    // The wire adapter aligns attachment IDs to output media parts by index.
    // One image may have a canonical session file ID and an inline output URL,
    // so identity-only matching would count both as separate thumbnails.
    const differentlyAddressed: Block = { ...look('a3'), media: [{ kind: 'image', fileId: 'saved-a3', name: 'a3.png' }] };
    await render([user, step('s1'), differentlyAddressed]);
    const paired = container.querySelector('[data-media-run]');
    expect(paired?.textContent).toContain('1 image');
    expect(paired?.querySelectorAll('[data-media-thumb]')).toHaveLength(1);
    await render([user, step('s1'), differentlyAddressed, look('distinct')]);
    const twoCalls = container.querySelector('[data-media-run]');
    expect(twoCalls?.textContent).toContain('2 images');
    expect(twoCalls?.querySelectorAll('[data-media-thumb]')).toHaveLength(2);
  });

  it('renders bounded inline attachment and content handles once per actual call, including a failure', async () => {
    const { root, container } = makeRoot();
    const hash = 'a'.repeat(64);
    const other = 'b'.repeat(64);
    const framed = (id: string, revision: string, failed = false): Block => ({
      ...look(id), status: failed ? 'error' : 'done', isError: failed,
      media: [{ kind: 'image', fileId: `inline:main:ZnJhbWUuYXR0MQ:${revision}`, name: `${id}.png` }],
      output: [{ type: 'image', source: { kind: 'session_media', file_id: `inline-content:main:eyJzb3VyY2UifQ:${revision}` } }],
    });
    const blocks = [user, framed('one', hash), framed('two', other, true)];
    for (const busy of [true, false]) {
      await renderSettled(root, virtualTranscript(transcriptState(blocks, { busy })));
      const run = container.querySelector('[data-media-run]');
      expect(run?.textContent).toContain('2 images');
      // The handles have no backing session here: a live row keeps both slots;
      // the history strip reports the missing originals without empty thumbnails.
      expect(run?.querySelectorAll('[data-media-thumb]')).toHaveLength(busy ? 2 : 0);
      if (!busy) expect(run?.textContent).toContain('Original file unavailable');
      expect(run?.querySelector('[aria-label="failed"]')).not.toBeNull();
    }
  });

  it('keeps one thumbnail per canonical result part as the turn settles, including failed calls', async () => {
    const { root, container } = makeRoot();
    const first = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jE1cAAAAASUVORK5CYII=';
    const second = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
    const frames = [
      { kind: 'tool' as const, frameId: 'media-a', toolCallId: 'media-a', name: 'ReadMediaFile', state: 'done' as const,
        attachmentIds: ['media-a.att1', 'media-a.att2'], output: [
          { type: 'image_url', imageUrl: { url: first } }, { type: 'image_url', imageUrl: { url: second } },
        ] },
      { kind: 'tool' as const, frameId: 'media-b', toolCallId: 'media-b', name: 'ReadMediaFile', state: 'error' as const,
        attachmentIds: ['media-b.att1'], output: [{ type: 'image_url', imageUrl: { url: first } }] },
    ];
    const items = [{ kind: 'turn' as const, turnId: 't1', ordinal: 1, state: 'completed' as const,
      origin: { kind: 'user' as const }, prompt: 'show pictures', steps: [
        { kind: 'step' as const, stepId: 't1.1', turnId: 't1', ordinal: 1, state: 'completed' as const, frames },
      ] }];
    const attachments = [
      { attachmentId: 'media-a.att1', mediaType: 'image/png', source: { kind: 'url' as const, url: first } },
      { attachmentId: 'media-a.att2', mediaType: 'image/gif', source: { kind: 'url' as const, url: second } },
      { attachmentId: 'media-b.att1', mediaType: 'image/png', source: { kind: 'session_media' as const, fileId: 'missing-original' } },
    ];
    const blocks = agentTranscriptToBlocks({ agent_id: 'main', items, attachments });
    for (const busy of [true, false]) {
      await renderSettled(root, virtualTranscript(transcriptState(blocks, { busy })));
      const run = container.querySelector('[data-media-run]');
      expect(run?.getAttribute('data-media-run')).toBe('2');
      expect(run?.textContent).toContain('3 images');
      expect(run?.querySelectorAll('[data-media-thumb]')).toHaveLength(busy ? 3 : 2);
      if (!busy) expect(run?.textContent).toContain('Original file unavailable');
      expect([...run!.querySelectorAll('[data-media-thumb] img')].map((img) => img.getAttribute('src'))).toEqual([first, second]);
      expect(run?.querySelector('[aria-label="failed"]')).not.toBeNull();
    }
  });

  it('scopes strip failure cache strictly per session and never freezes transient image_url onerror across remounts or sessions', async () => {
    const sharedUrl = 'https://example.test/r2-transient-strip.png';
    const urlBlocks: Block[] = [
      user,
      {
        ...look('url-call'),
        output: undefined,
        media: [{ kind: 'image', url: sharedUrl, name: 'transient.png' }],
      },
    ];

    const revealRemoteImg = async (rootContainer: HTMLElement): Promise<HTMLImageElement | null> => {
      const gate = rootContainer.querySelector<HTMLButtonElement>('[data-media-run] [data-media-thumb] [data-markdown-remote-image]');
      if (gate !== null) {
        await act(async () => {
          gate.click();
          await Promise.resolve();
        });
      }
      return rootContainer.querySelector<HTMLImageElement>('[data-media-run] [data-media-thumb] img');
    };

    // 1. Session A: image_url fires img.onerror (transient network error reported as 'decode').
    const sessionA = makeRoot();
    await renderSettled(
      sessionA.root,
      <MediaPreviewProvider sessionId="sess-strip-url-a">
        {virtualTranscript(transcriptState(urlBlocks, { busy: false }))}
      </MediaPreviewProvider>,
    );
    const imgA = await revealRemoteImg(sessionA.container);
    expect(imgA?.getAttribute('src')).toBe(sharedUrl);
    await act(async () => {
      imgA!.dispatchEvent(new Event('error'));
      await Promise.resolve();
    });
    expect(sessionA.container.querySelectorAll('[data-media-run] [data-media-thumb]')).toHaveLength(0);
    await act(async () => { sessionA.root.unmount(); });

    // 2. Session B with the SAME image_url must NOT be polluted by Session A's failure.
    const sessionB = makeRoot();
    await renderSettled(
      sessionB.root,
      <MediaPreviewProvider sessionId="sess-strip-url-b">
        {virtualTranscript(transcriptState(urlBlocks, { busy: false }))}
      </MediaPreviewProvider>,
    );
    expect(sessionB.container.querySelectorAll('[data-media-run] [data-media-thumb]')).toHaveLength(1);
    const imgB = await revealRemoteImg(sessionB.container);
    expect(imgB?.getAttribute('src')).toBe(sharedUrl);
    await act(async () => { sessionB.root.unmount(); });

    // 3. Remounting Session A itself also retries the ambiguous image_url error (never frozen).
    const sessionARemount = makeRoot();
    await renderSettled(
      sessionARemount.root,
      <MediaPreviewProvider sessionId="sess-strip-url-a">
        {virtualTranscript(transcriptState(urlBlocks, { busy: false }))}
      </MediaPreviewProvider>,
    );
    expect(sessionARemount.container.querySelectorAll('[data-media-run] [data-media-thumb]')).toHaveLength(1);
    expect((await revealRemoteImg(sessionARemount.container))?.getAttribute('src')).toBe(sharedUrl);
    await act(async () => { sessionARemount.root.unmount(); });

    // 4. Provably permanent local/session 404 'missing' IS cached within the same session (0-bounce remount)
    //    and strictly isolated from other sessions.
    const missingPreviewRead = vi.fn(async () => {
      throw new ApiError({ code: 404, msg: 'Original file not found', data: null });
    });
    const connectionValue = {
      scopeId: 'local',
      client: {
        readingOptions: () => ({ timeoutMs: 0 }),
        readSessionMediaPreviewBytes: missingPreviewRead,
        readSessionMediaBytes: missingPreviewRead,
      },
    } as unknown as ConnectionValue;
    const missingBlocks: Block[] = [
      user,
      {
        ...look('missing-call'),
        output: undefined,
        media: [{ kind: 'image', fileId: 'r2-missing-file-id', name: 'gone.png' }],
      },
    ];
    const sessionC = makeRoot();
    await renderSettled(
      sessionC.root,
      <ConnectionContext.Provider value={connectionValue}>
        <MediaPreviewProvider sessionId="sess-strip-missing-c">
          {virtualTranscript(transcriptState(missingBlocks, { busy: false }))}
        </MediaPreviewProvider>
      </ConnectionContext.Provider>,
    );
    expect(missingPreviewRead).toHaveBeenCalledTimes(1);
    expect(sessionC.container.querySelectorAll('[data-media-run] [data-media-thumb]')).toHaveLength(0);
    expect(sessionC.container.querySelector('[data-media-run]')?.textContent).toContain('Original file unavailable');
    await act(async () => { sessionC.root.unmount(); });

    // Synchronous remount of Session C immediately suppresses the 62px skeleton strip (0-bounce, 0 refetch).
    missingPreviewRead.mockClear();
    const sessionCRemount = makeRoot();
    act(() => {
      sessionCRemount.root.render(
        <MemoryRouter>
          <I18nProvider>
            <ConnectionContext.Provider value={connectionValue}>
              <MediaPreviewProvider sessionId="sess-strip-missing-c">
                {virtualTranscript(transcriptState(missingBlocks, { busy: false }))}
              </MediaPreviewProvider>
            </ConnectionContext.Provider>
          </I18nProvider>
        </MemoryRouter>,
      );
    });
    expect(missingPreviewRead).not.toHaveBeenCalled();
    expect(sessionCRemount.container.querySelectorAll('[data-media-run] [data-media-thumb]')).toHaveLength(0);
    expect(sessionCRemount.container.querySelector('[data-media-run]')?.textContent).toContain('Original file unavailable');
    await act(async () => { sessionCRemount.root.unmount(); });

    // Session D with the same fileId does NOT inherit Session C's cached missing state on initial render.
    const pendingRead = vi.fn(() => new Promise<never>(() => {}));
    const pendingConnection = {
      scopeId: 'local',
      client: {
        readingOptions: () => ({ timeoutMs: 0 }),
        readSessionMediaPreviewBytes: pendingRead,
        readSessionMediaBytes: pendingRead,
      },
    } as unknown as ConnectionValue;
    const sessionD = makeRoot();
    act(() => {
      sessionD.root.render(
        <MemoryRouter>
          <I18nProvider>
            <ConnectionContext.Provider value={pendingConnection}>
              <MediaPreviewProvider sessionId="sess-strip-missing-d">
                {virtualTranscript(transcriptState(missingBlocks, { busy: false }))}
              </MediaPreviewProvider>
            </ConnectionContext.Provider>
          </I18nProvider>
        </MemoryRouter>,
      );
    });
    expect(sessionD.container.querySelectorAll('[data-media-run] [data-media-thumb]')).toHaveLength(1);
    expect(sessionD.container.querySelector('[data-media-run]')?.textContent).not.toContain('Original file unavailable');
    await act(async () => { sessionD.root.unmount(); });
  });
});

describe('semantic tool cards', () => {
  const THREAD_REF = { host_id: 'local', workspace_id: 'ws_example', session_id: 'session_peer' };

  function semanticTool(
    name: string,
    args: unknown,
    output: unknown,
    overrides: Partial<Extract<Block, { kind: 'tool' }>> = {},
  ): Extract<Block, { kind: 'tool' }> {
    return {
      kind: 'tool',
      id: `tool-${name}`,
      toolCallId: `call-${name}`,
      name,
      argsText: JSON.stringify(args),
      args,
      display: undefined,
      description: undefined,
      status: 'done',
      output,
      isError: false,
      durationMs: undefined,
      progressText: undefined,
      ...overrides,
    };
  }

  /** Renders one card inside a router whose location the test can read. */
  async function renderCard(
    block: Extract<Block, { kind: 'tool' }>,
    options: { sessionId?: string; onOpenAgent?: (agentId: string) => void } = {},
  ): Promise<{ container: HTMLDivElement; path: () => string; navState: () => unknown }> {
    const { root, container } = makeRoot();
    const router = createMemoryRouter([{
      path: '*',
      element: (
        <I18nProvider>
          <MediaPreviewProvider sessionId={options.sessionId ?? 'session_here'}>
            <ToolCard block={block} onOpenAgent={options.onOpenAgent} />
          </MediaPreviewProvider>
        </I18nProvider>
      ),
    }], { initialEntries: ['/s/session_here'] });
    await act(async () => { root.render(<RouterProvider router={router} />); });
    return {
      container,
      path: () => router.state.location.pathname + router.state.location.search,
      navState: () => router.state.location.state,
    };
  }

  async function expand(container: HTMLElement): Promise<void> {
    await act(async () => { click(container.querySelector('[data-activity-toggle]')!); });
  }

  async function openRaw(container: HTMLElement): Promise<void> {
    await act(async () => { click(container.querySelector('[data-tool-raw-toggle]')!); });
  }

  type SemanticCardCase = {
    label: string;
    name: string;
    args: unknown;
    output: unknown;
    overrides?: Partial<Extract<Block, { kind: 'tool' }>>;
    semantic?: string;
    contains?: string[];
    notContains?: string[];
    detailMatch?: RegExp;
    stateText?: string | null;
    stateDanger?: boolean;
    statePlain?: boolean;
    count?: string | null;
    outcome?: string;
    running?: boolean;
    expand?: boolean;
    fieldsContain?: string[];
    firstFieldTitle?: string;
    previewNotice?: string;
    previewContains?: string;
    openRawContains?: string[];
    jumpSelector?: string;
    noJumpSelector?: string;
    expectedPath?: string;
  };

  it.each<SemanticCardCase>([
    {
      label: 'ThreadSend peer pending delivery + jump',
      name: 'ThreadSend',
      args: { thread: THREAD_REF, content: `Please rebase onto main and rerun the integration suite. ${'context '.repeat(20)}`, idempotency_key: 'send-1' },
      output: JSON.stringify({ messageId: 'msg_1', targetSeq: 4, acceptedAt: 1_767_225_600_000, deduplicated: false, delivery: 'pending' }, null, 2),
      semantic: 'ThreadSend',
      contains: ['Send to', 'session_peer'],
      notContains: ['"idempotency_key"'],
      detailMatch: /Please rebase onto main.*…$/,
      stateText: 'Pending delivery',
      expand: true,
      firstFieldTitle: 'session_peer',
      jumpSelector: '[data-tool-jump="session"]',
      expectedPath: '/s/session_peer',
    },
    {
      label: 'ThreadCreate title + jump',
      name: 'ThreadCreate',
      args: { title: 'Release notes draft', prompt: 'Draft the notes for 0.3' },
      output: JSON.stringify({ id: 'session_new', title: 'Release notes draft', cwd: 'C:/work/app', profile: 'agent', prompt_started: true, message: 'Thread created in the session list.' }, null, 2),
      contains: ['New thread', 'Release notes draft'],
      jumpSelector: '[data-tool-jump="session"]',
      expectedPath: '/s/session_new',
    },
    {
      label: 'ThreadSend peer undeliverable failure word',
      name: 'ThreadSend',
      args: { thread: THREAD_REF, content: 'ping', idempotency_key: 'k' },
      output: JSON.stringify({ messageId: 'm', targetSeq: 1, acceptedAt: 1, deduplicated: false, delivery: 'undeliverable' }),
      stateText: 'Not delivered',
      stateDanger: true,
    },
    {
      label: 'ThreadSend room delivered + jump',
      name: 'ThreadSend',
      args: { room: 'release-contract', content: 'status?', mentions: ['session_peer'] },
      output: JSON.stringify({ roomId: 'release-contract', messageId: 'msg_room', delivery: 'delivered' }),
      semantic: 'ThreadSend',
      contains: ['Post to room', 'Logged'],
      notContains: ['Send to', 'session_peer'],
      expand: true,
      fieldsContain: ['Asked'],
      jumpSelector: '[data-tool-jump="route"]',
      expectedPath: '/rooms/release-contract',
    },
    {
      label: 'ThreadSend room undeliverable',
      name: 'ThreadSend',
      args: { room: 'release-contract', content: 'status?' },
      output: JSON.stringify({ roomId: 'release-contract', messageId: undefined, delivery: 'undeliverable' }),
      contains: ['release-contract'],
      stateText: 'Not delivered',
      stateDanger: true,
    },
    {
      label: 'TaskWait timeout wording',
      name: 'TaskWait',
      args: { timeout: 30, task_id: 'agent-x1' },
      output: 'wait_status: timed_out\ntask_id: agent-x1\nwaited_ms: 30004\ntimeout_ms: 30000\nThe wait timed out, not the task. The task is still running.',
      contains: ['Wait for task', 'agent-x1'],
      stateText: 'Timed out',
    },
    {
      label: 'BoardWrite card title without route jump',
      name: 'BoardWrite',
      args: { action: 'create', requestKey: 'rk-1', title: 'Ship thread cards', priority: 'P1' },
      output: JSON.stringify({ ok: true, value: { id: 'card_1', workspaceId: 'ws_example', storage: { root: 'C:/work', storageId: 's1', kind: 'workspace' }, title: 'Ship thread cards', priority: 'P1', status: 'active', revision: 1, createdAt: 'x', updatedAt: 'x', completedAt: null, archived: false, category: 'gui', sessionIds: [], executionIds: [], description: '', prd: '' } }),
      contains: ['New card', 'Ship thread cards'],
      expand: true,
      fieldsContain: ['Workspace'],
      noJumpSelector: '[data-tool-jump="route"]',
    },
    {
      label: 'SelectTools loaded tools fold',
      name: 'SelectTools',
      args: { names: ['HistoryRead', 'HistorySearch'] },
      output: 'Loaded: HistoryRead, HistorySearch',
      semantic: 'SelectTools',
      contains: ['Load toolsHistoryRead, HistorySearch'],
      notContains: ['"names"'],
    },
    {
      label: 'CallTool bridge renders target card',
      name: 'CallTool',
      args: { name: 'HistoryList', arguments: { kind: 'turns', limit: 2 } },
      output: JSON.stringify({ schema_version: 2, status: 'ok', kind: 'turns', turns: [
        { ref: 'r1', turn: 1, started_at: 'x', prompt_excerpt: 'Set up CI', answer_excerpt: 'Done', step_count: 3, tool_count: 5 },
        { ref: 'r2', turn: 2, started_at: 'x', prompt_excerpt: 'Fix lint', answer_excerpt: 'Fixed', step_count: 1, tool_count: 1 },
      ], has_more: false }),
      semantic: 'HistoryList',
      contains: ['List turns'],
      notContains: ['CallTool'],
      count: '2 turns',
    },
    {
      label: 'TodoList progress',
      name: 'TodoList',
      args: { todos: [{ title: 'Inventory', status: 'done' }, { title: 'Wire cards', status: 'in_progress' }, { title: 'Screenshots', status: 'pending' }] },
      output: 'Todo list updated.\nCurrent todo list:\n  [done] Inventory\n  [in_progress] Wire cards\n  [pending] Screenshots',
      contains: ['Update todos', 'Wire cards'],
      count: '1/3',
    },
    {
      label: 'AskUserQuestion answered',
      name: 'AskUserQuestion',
      args: { questions: [{ question: 'Which branch?', header: 'Branch', options: [{ label: 'main', description: '' }, { label: 'dev', description: '' }], multi_select: false }] },
      output: JSON.stringify({ answers: { 'Which branch?': 'main' } }),
      contains: ['Which branch?'],
      stateText: 'Answered',
    },
    {
      label: 'FetchURL standard preview and raw',
      name: 'FetchURL',
      args: { url: 'https://example.com/docs' },
      output: 'Fetched https://example.com/docs. If you use it in your answer, cite this page as a markdown link, e.g. [title](url).\n\n# Docs\nBody text.',
      overrides: { display: { kind: 'url_fetch', url: 'https://example.com/docs' } },
      contains: ['Fetch page', 'https://example.com/docs'],
      expand: true,
      previewContains: 'Body text.',
      openRawContains: ['"url": "https://example.com/docs"', 'Body text.'],
    },
    {
      label: 'FetchURL absent result while running',
      name: 'FetchURL',
      args: { url: 'https://example.com/article' },
      output: undefined,
      overrides: { status: 'running' },
      expand: true,
      previewNotice: 'not yet loaded',
      openRawContains: ['not yet loaded'],
    },
    {
      label: 'WebSearch unknown shape preview and raw',
      name: 'WebSearch',
      args: { query: 'example' },
      output: '{"future_shape":"Useful evidence"}',
      count: null,
      expand: true,
      previewNotice: 'Preview unavailable',
      previewContains: 'Useful evidence',
      openRawContains: ['"query": "example"'],
    },
    {
      label: 'MemorySearch envelope partial',
      name: 'MemorySearch',
      args: { query: 'report' },
      output: JSON.stringify({ items: [{ id: 'm_1', title: 'One' }, { id: 'm_2', title: 'Two' }], mode: 'search', next_cursor: 'next-page', coverage: { scopes: [{ kind: 'global' }], statuses: ['active'], exhausted: false, complete: false, warnings: ['1 unreadable'] } }),
      contains: ['2 results, maybe more'],
    },
    {
      label: 'MemorySearch legacy plain array',
      name: 'MemorySearch',
      args: { query: 'report' },
      output: JSON.stringify([{ id: 'm_1' }]),
      contains: ['1 match'],
    },
    {
      label: 'ThreadSend error state',
      name: 'ThreadSend',
      args: { thread: THREAD_REF, content: 'ping', idempotency_key: 'k' },
      output: 'Thread communication is disabled for this session.',
      overrides: { status: 'error', isError: true },
      outcome: 'failed',
      contains: ['Thread communication is disabled'],
      stateText: null,
    },
    {
      label: 'TaskWait stopped state',
      name: 'TaskWait',
      args: { timeout: 60 },
      output: 'user cancelled',
      overrides: { status: 'stopped' },
      outcome: 'stopped',
      contains: ['Stopped — user cancelled'],
    },
    {
      label: 'TaskWait steer-detached state stays neutral plain instead of amber stopped',
      name: 'TaskWait',
      args: { timeout: 60, task_id: 'bash-build' },
      output: 'wait_status: interrupted\nreason: steer\ntask_id: bash-build\nwaited_ms: 1200\ntimeout_ms: 60000\nNew input ended this wait early. Read the new input before deciding what to do next. Background tasks have not been stopped; completion still arrives via automatic notification.',
      overrides: { status: 'stopped' },
      contains: ['Wait for task', 'bash-build'],
      notContains: ['Stopped —', 'Interrupted'],
      stateText: 'Continued in background',
      statePlain: true,
      noJumpSelector: '[data-outcome="stopped"]',
    },
    {
      label: 'HistorySearch running state',
      name: 'HistorySearch',
      args: { query: 'deploy' },
      output: undefined,
      overrides: { status: 'running' },
      contains: ['Search history', 'deploy'],
      count: null,
      running: true,
    },
  ])('$label', async (c) => {
    const { container, path } = await renderCard(semanticTool(c.name, c.args, c.output, c.overrides));
    const scope = c.semantic ? container.querySelector(`[data-tool-semantic="${c.semantic}"]`)! : container;
    if (c.semantic) expect(scope).not.toBeNull();
    for (const text of c.contains ?? []) expect(scope.textContent).toContain(text);
    for (const text of c.notContains ?? []) expect(scope.textContent).not.toContain(text);
    if (c.detailMatch) expect(scope.querySelector('[data-tool-semantic-detail]')?.textContent).toMatch(c.detailMatch);
    if (c.stateText === null) expect(scope.querySelector('[data-tool-state]')).toBeNull();
    else if (c.stateText !== undefined) {
      const state = scope.querySelector('[data-tool-state]');
      expect(state?.textContent).toContain(c.stateText);
      if (c.stateDanger) expect(state?.className).toContain('text-danger');
      if ('statePlain' in c && c.statePlain) {
        expect(state?.className).toContain('text-ink-faint');
        expect(state?.className).not.toContain('text-amber-ink');
      }
    }
    if (c.count === null) expect(container.querySelector('[data-tool-count]')).toBeNull();
    else if (c.count !== undefined) expect(container.querySelector('[data-tool-count]')?.textContent).toBe(c.count);
    if (c.outcome) expect(container.querySelector(`[data-outcome="${c.outcome}"]`)).not.toBeNull();
    if (c.running) expect(container.querySelector('[aria-label="running"]')).not.toBeNull();
    if (c.expand) {
      await expand(container);
      if (c.firstFieldTitle) expect([...container.querySelectorAll('[data-tool-semantic-fields] dd')][0]!.getAttribute('title')).toBe(c.firstFieldTitle);
      for (const text of c.fieldsContain ?? []) expect(container.querySelector('[data-tool-semantic-fields]')?.textContent).toContain(text);
      if (c.previewNotice) expect(container.querySelector('[data-tool-preview-notice]')?.textContent).toContain(c.previewNotice);
      if (c.previewContains) expect(container.querySelector('[data-tool-semantic-preview]')?.textContent).toContain(c.previewContains);
      if (c.openRawContains) {
        expect(container.querySelector('[data-tool-raw]')).toBeNull();
        await openRaw(container);
        for (const text of c.openRawContains) expect(container.querySelector('[data-tool-raw]')?.textContent).toContain(text);
      }
    }
    if (c.noJumpSelector) expect(container.querySelector(c.noJumpSelector)).toBeNull();
    if (c.jumpSelector) {
      await act(async () => { click(scope.querySelector(c.jumpSelector!)!); });
      expect(path()).toBe(c.expectedPath);
    }
  });

  it('shows one bounded inline tool image in the expanded result well', async () => {
    const revision = 'a'.repeat(64);
    const { container } = await renderCard(semanticTool('ReadMediaFile', { path: 'image.png' }, [
      { type: 'image', source: { kind: 'session_media', file_id: `inline-content:main:eyJzb3VyY2UifQ:${revision}` } },
    ], { media: [{ kind: 'image', fileId: `inline:main:ZnJhbWUuYXR0MQ:${revision}`, name: 'image.png' }] }));
    await expand(container);
    expect(container.querySelectorAll('[data-tool-record-field="output"] [data-media-broken], [data-tool-record-field="output"] img, [data-tool-record-field="output"] [aria-busy]')).toHaveLength(1);
  });

  it('shows what a thread wait returned, per thread, with the turn to open', async () => {
    const { container, path, navState } = await renderCard(semanticTool(
      'ThreadWait',
      { threads: [{ thread: THREAD_REF }], timeout_ms: 30_000 },
      JSON.stringify({
        threads: [{
          thread: { hostId: 'local', workspaceId: 'ws_example', sessionId: 'session_peer' },
          cursor: 'c2',
          activities: [{ ref: { hostId: 'local', workspaceId: 'ws_example', sessionId: 'session_peer' }, seq: 7, kind: 'terminal', at: 1, reason: 'completed', turnId: 3 }],
        }],
        timedOut: false,
      }),
    ));
    expect(container.textContent).toContain('Wait on');
    expect(container.querySelector('[data-tool-state]')?.textContent).toBe('1 update');
    await expand(container);
    const item = container.querySelector('[data-tool-semantic-items] [data-tool-semantic-link="session"]')!;
    expect(item.textContent).toContain('turn ended · Completed');
    await act(async () => { click(item); });
    // The session route stays bare. The turn rides the visit locator (`t3`), not `?turn=`.
    expect(path()).toBe('/s/session_peer');
    expect(readTimelineVisitLocator(navState())).toMatchObject({
      sessionId: 'session_peer', agentId: 'main', target: { kind: 'turn', turnId: 't3' },
    });
  });

  it('reads an AgentRun result as the agent, its profile and outcome, with a way to open it', async () => {
    const opened: string[] = [];
    const { container } = await renderCard(semanticTool(
      'AgentRun',
      { prompt: 'Map the auth flow', description: 'Map auth flow', profile: 'explore' },
      'agent_id: agent-7\nactual_profile: explore\nparent_notify: enabled\nstatus: completed\n\n[summary]\nThe auth flow starts in login.ts.',
    ), { onOpenAgent: (id) => { opened.push(id); } });
    expect(container.textContent).toContain('Run agent');
    expect(container.textContent).toContain('Map auth flow');
    expect(container.textContent).toContain('explore');
    expect(container.querySelector('[data-tool-state]')?.textContent).toBe('Completed');
    await act(async () => { click(container.querySelector('[data-tool-jump="agent"]')!); });
    expect(opened).toEqual(['agent-7']);
    await expand(container);
    expect(container.querySelector('[data-tool-semantic-preview]')?.textContent).toContain('The auth flow starts in login.ts.');
  });

  it('gives a task its id, status and the full loaded output preview, with the raw text one disclosure away', async () => {
    const output = [
      'retrieval_status: success', 'task_id: bash-k3', 'kind: process', 'description: pnpm test',
      'status: failed', 'exit_code: 1', 'output_size_bytes: 2048', '', '[output]',
      ...Array.from({ length: 30 }, (_, index) => `line ${String(index + 1)}`),
    ].join('\n');
    const { container } = await renderCard(semanticTool('TaskOutput', { task_id: 'bash-k3' }, output));
    expect(container.textContent).toContain('Task output');
    expect(container.textContent).toContain('pnpm test');
    const state = container.querySelector('[data-tool-state]');
    expect(state?.textContent).toBe('Failed');
    expect(state?.className).toContain('text-danger');
    await expand(container);
    const fields = container.querySelector('[data-tool-semantic-fields]')!;
    expect(fields.textContent).toContain('bash-k3');
    expect(fields.textContent).toContain('Exit code');
    const preview = container.querySelector('[data-tool-semantic-preview]')!.textContent!;
    expect(preview).toContain('line 1');
    expect(preview).toContain('line 30');
    expect(container.querySelector('[data-tool-preview-full]')).toBeNull();
    expect(container.querySelector('[data-tool-raw]')).toBeNull();
    await openRaw(container);
    expect(container.querySelector('[data-tool-raw]')?.textContent).toContain('retrieval_status: success');
  });

  it('shows a history search as its query and hit count, and jumps back to a hit turn in this session', async () => {
    resetTimelineLocatorsForTests();
    const { container, navState } = await renderCard(semanticTool(
      'HistorySearch',
      { query: 'rate limit', scope: 'session' },
      JSON.stringify({
        schema_version: 2,
        status: 'ok',
        target: { workspace_id: 'ws_example', session_id: 'session_here', agent_id: 'main' },
        scope_used: 'session',
        mode_used: 'auto',
        hits: [
          { session_id: 'session_here', agent_id: 'main', role: 'assistant', turn: 12, step_id: 't12.1', ref: 'r1', time: '2026-01-01T00:00:00.000Z', snippet: 'We hit the provider rate limit at 40 rpm.', matched: ['rate limit'] },
          { session_id: 'session_here', agent_id: 'main', role: 'user', turn: 4, step_id: null, ref: 'r2', time: '2026-01-01T00:00:00.000Z', snippet: 'Why is there a rate limit?', matched: ['rate limit'] },
        ],
        next_cursor: null,
        has_more: false,
      }),
    ));
    expect(container.textContent).toContain('Search history');
    expect(container.textContent).toContain('rate limit');
    expect(container.querySelector('[data-tool-count]')?.textContent).toBe('2 hits');
    await expand(container);
    const hits = container.querySelectorAll('[data-tool-semantic-items] [data-tool-semantic-link="session"]');
    expect(hits).toHaveLength(2);
    expect(hits[0]!.textContent).toContain('Turn 12');
    await act(async () => { click(hits[0]!); });
    // Same-session hits push a visit locator. The card does not call the mounted timeline locator itself.
    expect(readTimelineVisitLocator(navState())).toMatchObject({
      sessionId: 'session_here', agentId: 'main', target: { kind: 'turn', turnId: 't12' },
    });
  });

  it('expands a room send to its whole body immediately without a second expand inside it', async () => {
    const content = Array.from({ length: 60 }, (_, index) => `line ${index}: the full room message body`).join('\n');
    const { container } = await renderCard(semanticTool(
      'ThreadSend',
      { room: 'release-contract', content },
      JSON.stringify({ roomId: 'release-contract', messageId: 'msg_room', delivery: 'delivered' }),
    ));
    await expand(container);
    const preview = container.querySelector('[data-tool-semantic-preview]')!;
    expect(preview.textContent).toContain('line 0: the full room message body');
    expect(preview.textContent).toContain('line 59: the full room message body');
    expect(container.querySelector('[data-tool-preview-full]')).toBeNull();
    expect(container.querySelectorAll('[data-tool-semantic-preview]')).toHaveLength(1);
  });

  it('previews a native partial fetch with its full loaded article immediately and keeps Raw data separate', async () => {
    const body = '# Article\nReadable body\n' + 'paragraph\n'.repeat(40) + 'loaded article tail';
    const output = JSON.stringify({ schema_version: 1, mode: 'fetch', action: 'run', execution: 'sync', status: 'partial',
      documents: [{ url: 'https://example.com/article', content: body, content_type: 'text/html', truncated: true,
        warnings: [{ code: 'CONTENT_LIMIT', message: 'Content limit reached' }] }], hints: [] }, null, 2);
    const { container } = await renderCard(semanticTool('FetchURL', { source: { kind: 'url', url: 'https://example.com/article' }, max_content_chars: 10000 }, output,
      { status: 'error', isError: true }));
    await expand(container);
    expect(container.querySelector('[data-tool-semantic-preview]')?.textContent).toBe(body);
    expect(container.querySelector('[data-tool-semantic-fields]')?.textContent).not.toContain('truncated or incomplete');
    expect(container.querySelector('[data-tool-preview-notice]')?.textContent).toContain('Content limit reached');
    expect(container.querySelector('[data-tool-preview-full]')).toBeNull();
    expect(container.querySelector('[data-tool-raw]')).toBeNull();
    await openRaw(container);
    expect(container.querySelector('[data-tool-raw]')?.textContent).toContain('"max_content_chars": 10000');
  });

  it.each(['MemoryRead', 'MemorySearch'])('%s marks the display cut, reads the loaded tail and exposes the original parameters', async (name) => {
    localStorage.setItem('kiki.locale', 'zh');
    try {
      const output = JSON.stringify([{ title: 'Memory title', body: 'context '.repeat(400) + 'memory result tail' }]);
      const { container } = await renderCard(semanticTool(name, { query: 'memory query', scope: 'global' }, output));
      await act(async () => { click(container.querySelector('[data-memory-tool-toggle]')!); });
      expect(container.querySelector('[data-tool-show-full]')).toBeNull();
      expect(container.querySelector('[data-tool-record-field="output"] pre')?.textContent).toBe(output);
      expect(container.querySelector('[data-tool-record-field="input"]')?.textContent).toContain('"query": "memory query"');
      expect(container.querySelector('[data-tool-raw-toggle]')).toBeNull();
    } finally { localStorage.removeItem('kiki.locale'); }
  });

  it('preserves MemoryWrite View and Undo while adding original parameters and results', async () => {
    const { container } = await renderCard(semanticTool('MemoryWrite', { body: 'Remember this', reason: 'User preference' },
      JSON.stringify({ id: 'memory-example', title: 'Preference', scope: 'global', status: 'active', revision: '1', operation_id: 'operation-example' })));
    expect(container.querySelector('[data-memory-tool-view]')).not.toBeNull();
    expect(container.querySelector('[data-memory-tool-undo]')).not.toBeNull();
    await act(async () => { click(container.querySelector('[data-memory-tool-toggle]')!); });
    expect(container.textContent).toContain('User preference');
    expect(container.querySelector('[data-tool-record-field="output"]')?.textContent).toContain('operation-example');
    expect(container.querySelector('[data-tool-record-field="input"]')?.textContent).toContain('"body": "Remember this"');
    expect(container.querySelector('[data-tool-raw-toggle]')).toBeNull();
  });

  it('tells a stored write, a proposal and a no-op apart, and only offers Undo for a real operation', async () => {
    const receipt = (fields: Record<string, unknown>) => JSON.stringify({
      action: 'update', outcome: 'applied', id: 'memory-example', title: 'Preference',
      scope: 'global', owner_scope: { kind: 'global' },
      target: { scope: 'global', id: 'memory-example', expected_revision: '1' },
      status: 'active', revision: '1', operation_id: 'operation-example', ...fields,
    });
    const stored = await renderCard(semanticTool('MemoryWrite', { action: 'update', reason: 'User preference' }, receipt({})));
    expect(stored.container.querySelector('[data-memory-tool-undo]')).not.toBeNull();
    expect(stored.container.textContent).toContain('Updated memory');

    const proposal = await renderCard(semanticTool('MemoryWrite', { action: 'update', reason: 'Learned from review' }, receipt({
      outcome: 'pending', status: 'pending', operation_id: 'operation-pending',
      proposed_target: { scope: 'global', id: 'memory-old', expected_revision: '0' },
    })));
    expect(proposal.container.textContent).toContain('Sent to the memory inbox');
    expect(proposal.container.querySelector('[data-memory-tool-undo]')).not.toBeNull();
    await act(async () => { click(proposal.container.querySelector('[data-memory-tool-toggle]')!); });
    expect(proposal.container.querySelector('[data-memory-tool-pending]')?.textContent).toContain('original entry is unchanged');

    const duplicate = await renderCard(semanticTool('MemoryWrite', { action: 'create' }, receipt({ outcome: 'pending', status: 'pending', operation_id: null })));
    expect(duplicate.container.querySelector('[data-memory-tool-undo]')).toBeNull();
    await act(async () => { click(duplicate.container.querySelector('[data-memory-tool-toggle]')!); });
    expect(duplicate.container.querySelector('[data-memory-tool-pending]')?.textContent).toBe('This is a pending proposal and is not in effect yet.');

    const noop = await renderCard(semanticTool('MemoryWrite', { action: 'update', reason: 'Re-checking' }, receipt({ outcome: 'unchanged', operation_id: null })));
    expect(noop.container.textContent).toContain('No change');
    expect(noop.container.querySelector('[data-memory-tool-undo]')).toBeNull();
    await act(async () => { click(noop.container.querySelector('[data-memory-tool-toggle]')!); });
    expect(noop.container.querySelector('[data-memory-tool-unchanged]')?.textContent).toContain('no new version');
  });

  it('locates a persona-owned write in its own namespace instead of the session workspace', async () => {
    const { container } = await renderCard(semanticTool('MemoryWrite', { reason: 'Role agreement' }, JSON.stringify({
      action: 'create', outcome: 'applied', id: 'm_persona', title: 'Publish confirmation',
      scope: 'persona', owner_scope: { kind: 'persona', personaId: 'xiao-you' },
      target: { scope: 'persona', id: 'm_persona', expected_revision: '1' },
      status: 'active', revision: '1', operation_id: 'op_persona',
    })));
    expect(container.querySelector('[data-memory-tool-scope]')?.getAttribute('data-memory-scope-kind')).toBe('persona');
    expect(container.querySelector('[data-memory-tool-scope]')?.textContent).toContain('Persona');
  });

  it('reads and copies loaded input and generic JSON beyond 6000 characters without boundary status disclaimers', async () => {
    const args = { content: 'input '.repeat(1200) + 'input record tail' };
    const output = { result: 'output '.repeat(1100) + 'output record tail', truncated: true };
    const writeText = vi.fn().mockResolvedValue(undefined);
    const descriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    try {
      const { container } = await renderCard(semanticTool('ExampleTool', args, output));
      await expand(container);
      const wells = container.querySelectorAll('[data-loaded-tool-text]');
      expect(wells).toHaveLength(2);
      expect(container.querySelector('[data-tool-show-full]')).toBeNull();
      expect(container.textContent).toContain('input record tail');
      expect(container.textContent).toContain('output record tail');
      expect(container.querySelector('[data-tool-payload-status]')).toBeNull();
      const copies = [...container.querySelectorAll('[data-copy-state]')];
      expect(copies.map((button) => button.getAttribute('aria-label'))).toEqual(['Copy Input', 'Copy Output']);
      expect(copies.every((button) => button.textContent === '')).toBe(true);
      await act(async () => { click(copies[0]!); click(copies[1]!); });
      expect(writeText.mock.calls.map((call) => call[0])).toEqual([JSON.stringify(args, null, 2), JSON.stringify(output, null, 2)]);
      expect(wells[0]?.textContent).toBe(JSON.stringify(args, null, 2));
      expect(wells[1]?.textContent).toBe(JSON.stringify(output, null, 2));
    } finally {
      if (descriptor !== undefined) Object.defineProperty(navigator, 'clipboard', descriptor);
      else Reflect.deleteProperty(navigator, 'clipboard');
    }
  });

  it('drops a settled AgentSend call once its Input sent entry stands for it', () => {
    const call = semanticTool('AgentSend', { target: 'explorer', message: 'go' }, JSON.stringify({ message_id: 'm', status: 'delivered', deduplicated: false, target: { task_name: 'explorer', agent_id: 'agent-1' } }));
    const sent: Block = {
      kind: 'subagent-event', id: 'event-sent', subagentId: 'agent-1', parentAgentId: 'main', name: 'explorer',
      event: 'sent', status: 'running', at: '2026-01-01T00:00:00.000Z', message: 'go', delivery: 'delivered', anchorToolCallId: call.toolCallId,
    };
    expect(mergeSubagentRows([call, sent] as DisplayNode[])).toEqual([sent]);
    const failedCall = { ...call, status: 'error' as const, isError: true };
    expect(mergeSubagentRows([failedCall, sent] as DisplayNode[])).toEqual([failedCall, sent]);
  });

  it('keeps one right edge and proportional failure typography', async () => {
    const withJump = await renderCard(semanticTool(
      'ThreadSend',
      { thread: THREAD_REF, content: 'ping', idempotency_key: 'k' },
      JSON.stringify({ messageId: 'm', targetSeq: 1, acceptedAt: 1, deduplicated: false, delivery: 'delivered' }),
    ));
    const withoutJump = await renderCard(semanticTool('ThreadList', {}, JSON.stringify({ threads: [] })));
    expect(withJump.container.querySelector('[data-tool-jump="session"]')).not.toBeNull();
    expect(withoutJump.container.querySelector('[data-tool-jump-slot]')).not.toBeNull();
    for (const { container } of [withJump, withoutJump]) {
      const fact = container.querySelector('[data-tool-fact]')!;
      expect(fact.className).toContain('tabular-nums');
      expect(fact.closest('[class*="font-mono"]')).toBeNull();
    }
    expect(withoutJump.container.querySelector('[data-tool-count]')?.textContent).toBe('0 threads');

    const failed = await renderCard(semanticTool(
      'ThreadSend',
      { thread: THREAD_REF, content: 'ping', idempotency_key: 'k' },
      'Thread communication is disabled for this session.',
      { status: 'error', isError: true },
    ));
    const detail = [...failed.container.querySelectorAll('[data-activity-toggle] span')].find((node) => node.textContent === 'Thread communication is disabled for this session.')!;
    expect(detail.closest('[class*="font-mono"]')).toBeNull();
    expect(detail.closest('.text-danger')).not.toBeNull();
  });

  it('translates wire states in Chinese instead of showing the engine words', async () => {
    localStorage.setItem('kiki.locale', 'zh');
    try {
      const run = await renderCard(semanticTool('AgentRun', { prompt: 'x', description: 'Map auth flow' }, 'agent_id: agent-7\nactual_profile: explore\nstatus: completed'));
      expect(run.container.querySelector('[data-tool-state]')?.textContent).toBe('已完成');
      const stop = await renderCard(semanticTool('TaskStop', { task_id: 'bash-k2' }, 'task_id: bash-k2\nstatus: killed\nreason: done'));
      expect(stop.container.querySelector('[data-tool-state]')?.textContent).toBe('已停止');
      const list = await renderCard(semanticTool('AgentList', {}, JSON.stringify({ agents: [{ agent_id: 'a1', name: 'deps', status: 'running' }] })));
      await expand(list.container);
      expect(list.container.querySelector('[data-tool-semantic-items]')?.textContent).toContain('运行中');
      expect(list.container.querySelector('[data-tool-semantic-items]')?.textContent).not.toContain('running');
    } finally {
      localStorage.removeItem('kiki.locale');
    }
  });
});

describe('Kiki hook injections', () => {
  const hookText = '[Kiki memory]\nPrefers pnpm over npm.\n\n[Kiki goal_state]\nGoal (active): ship the limit fix';

  function hookBlocks(event: string, text: string): Block[] {
    return agentTranscriptToBlocks({
      agent_id: 'main',
      items: [{
        kind: 'turn', turnId: 't-hook', ordinal: 1, state: 'completed',
        origin: { kind: 'user', payload: { promptId: 'p-hook' } }, prompt: 'Fix the limit parser.',
        startedAt: '2026-01-01T00:00:00.000Z', endedAt: '2026-01-01T00:00:05.000Z',
        steps: [{
          kind: 'step', stepId: 't-hook.1', turnId: 't-hook', ordinal: 1, state: 'completed',
          frames: [{
            kind: 'text', frameId: 'f-hook', role: 'user', text,
            origin: { kind: 'hook_result', event, blocked: false },
          }],
        }],
      }],
      has_more: false,
    });
  }

  it('projects the hook event onto the system block', () => {
    const hook = hookBlocks('kiki:claude:SessionStart', hookText).find((block) => block.kind === 'system');
    expect(hook).toMatchObject({ kind: 'system', variant: 'hook_result', hookEvent: 'kiki:claude:SessionStart' });
  });

  it('says who and when on the row, and reveals the labelled parts on expand', async () => {
    const container = await renderTranscript(hookBlocks('kiki:claude:SessionStart', hookText));
    expect(container.querySelector('[data-kiki-hook="claude:SessionStart"]')).toBeNull();
    await act(async () => { click(container.querySelector('[data-history-fold] [data-activity-toggle]')!); });
    const row = container.querySelector('[data-kiki-hook="claude:SessionStart"]')!;
    expect(row?.getAttribute('data-hook-outcome')).toBe('injected');
    expect(row.textContent).toContain('Kiki added context for Claude Code');
    expect(row.textContent).toContain('Session start');
    expect(row.textContent).toContain('Memory, Goal');
    expect(row.textContent).not.toContain('Prefers pnpm');
    expect(row.querySelector('[data-hook-prepared]')).toBeNull();
    await act(async () => { click(row.querySelector('button')!); });
    const parts = [...row.querySelectorAll('[data-kiki-hook-part]')].map((part) => part?.getAttribute('data-kiki-hook-part'));
    expect(parts).toEqual(['memory', 'goal_state']);
    expect(row.textContent).toContain('Prefers pnpm over npm.');
    expect(row.textContent).not.toContain('[Kiki memory]');
  });

  it('shows PreCompact as prepared, never as delivered', async () => {
    const container = await renderTranscript(hookBlocks('kiki:codex:PreCompact',
      `[Handoff prepared; not injected by this hook]\n[Kiki handoff]\nPreserve the current goal.`));
    expect(container.querySelector('[data-kiki-hook="codex:PreCompact"]')).toBeNull();
    await act(async () => { click(container.querySelector('[data-history-fold] [data-activity-toggle]')!); });
    const row = container.querySelector('[data-kiki-hook="codex:PreCompact"]')!;
    expect(row?.getAttribute('data-hook-outcome')).toBe('prepared');
    expect(row.querySelector('[data-hook-prepared]')?.textContent).toBe('Prepared, not injected');
    expect(row.textContent).toContain('Kiki prepared a handoff for Codex');
    expect(row.textContent).not.toContain('added context');
    await act(async () => { click(row.querySelector('button')!); });
    expect(row.textContent).toContain('this hook sent nothing');
    expect(row.textContent).not.toContain('Handoff prepared; not injected by this hook');
  });

  it('leaves a non-Kiki hook result on the generic row', async () => {
    const container = await renderTranscript(hookBlocks('UserPromptSubmit', 'lint passed'));
    expect(container.querySelector('[data-system="hook_result"]')).toBeNull();
    await act(async () => { click(container.querySelector('[data-history-fold] [data-activity-toggle]')!); });
    expect(container.querySelector('[data-kiki-hook]')).toBeNull();
    expect(container.querySelector('[data-system="hook_result"]')?.textContent).toContain('Hook result');
  });
});

describe('injected context reading [m_20261002_4e0a323584]', () => {
  it('displays injected context directly readable without secondary toggle, and allows manual toggle', async () => {
    const injectedBlock: Block = {
      kind: 'system',
      id: 'sys-inject-1',
      variant: 'injection',
      text: 'Injected prompt context text for agent run.',
      createdAt: '2026-01-01T00:00:00.000Z',
    };
    const container = await renderTranscript([injectedBlock]);
    expect(container.querySelector('[data-system="injection"]')).toBeNull();
    await act(async () => { click(container.querySelector('[data-history-fold] [data-activity-toggle]')!); });
    const row = container.querySelector('[data-system="injection"]')!;
    expect(row).not.toBeNull();
    expect(row.textContent).toContain('System reminder');
    expect(row.textContent).toContain('Injected prompt context text for agent run.');
    expect(row.querySelector('button')?.getAttribute('aria-expanded')).toBe('false');

    await act(async () => { click(row.querySelector('button')!); });
    expect(row.querySelector('button')?.getAttribute('aria-expanded')).toBe('true');
    expect(row.textContent).toContain('Injected prompt context text for agent run.');
  });
});


it('keeps a legacy SSH host block as stored text and draws no per-message host row', async () => {
  const stored = 'Inspect the host\n\n<ssh_host_refs>\n[{"id":"example-host","name":"Example host"}]\n</ssh_host_refs>';
  const container = await renderTranscript([{ kind: 'user', id: 'ssh-user', createdAt: '2026-01-01T00:00:00.000Z', text: stored }]);
  // Host membership is session state. A block already stored in an old message
  // stays literal text and does not grow a per-message host row.
  const bubbleText = container.querySelector('.bg-bubble-user')?.textContent ?? '';
  expect(bubbleText).toContain('Inspect the host');
  expect(bubbleText).toContain('<ssh_host_refs>');
  expect(bubbleText).toContain('[{"id":"example-host","name":"Example host"}]');
  expect(bubbleText).toContain('</ssh_host_refs>');
  expect(container.querySelector('[data-user-ssh-hosts]')).toBeNull();
  expect(container.querySelector('[data-user-ssh-host]')).toBeNull();
});


describe('ordinary bounded message reading', () => {
  beforeAll(editFixture.start);
  it('continues prompt, assistant and thinking from their exact sources, then restores full copy/edit targets', async () => {
    const { TranscriptDetailProvider } = await import('./transcriptDetail');
    const source: import('@kiki/transcript').ContentSource = { kind: 'turn', id: 't0' };
    const frameSource: import('@kiki/transcript').ContentSource = { kind: 'frame', id: 'f0', turnId: 't0', stepId: 's0' };
    const thinkingSource = { ...frameSource, id: 'think0' };
    const refs: import('@kiki/transcript').ContentRef[] = [source, frameSource, thinkingSource].map((entry) => ({ source: entry, path: [entry.kind === 'turn' ? 'prompt' : 'text'], revision: entry.id, kind: 'text', offset: 6, total: 12 }));
    const loadContent = vi.fn(async (_ref: import('@kiki/transcript').ContentRef) => true);
    const actions: TranscriptRowActions = { disabled: false, onEditMessage: vi.fn(), onRegenerate: vi.fn(), onFork: vi.fn() };
    const blocks: Block[] = [userBlock({ id: 'user-m0', text: 'prefix', userMessageId: 'm0', turnId: 't0', contentSource: source }), { ...assistantBlock('agent-frame-f0', 'prefix'), frameId: 'f0', stepId: 's0', turnId: 't0' }, { kind: 'thinking', id: 'agent-frame-think0', text: 'prefix', frameId: 'think0', stepId: 's0', turnId: 't0', streaming: false, createdAt: undefined }];
    const { root, container } = makeRoot();
    const show = async (pending: typeof refs, values: Block[]) => renderSettled(root, <TranscriptDetailProvider load={async () => false} loads={{}} contentRefs={pending} loadContent={loadContent}><Transcript state={transcriptState(values)} onLoadOlder={async () => false} onResolveApproval={noopActions} onAnswerQuestion={noopActions} onDismissQuestion={noopActions} rowActions={actions} /></TranscriptDetailProvider>, true);
    await show(refs, blocks);
    const user = container.querySelector('[data-block-id="user-m0"]')!;
    const answer = container.querySelector('[data-block-id="agent-frame-f0"]')!;
    expect(user.querySelector('[data-row-action="copy"]')).toBeNull();
    expect(user.querySelector('[data-row-action="edit"]')).toBeNull();
    expect(answer.querySelector('[data-row-action="copy"]')).toBeNull();
    await act(async () => { (user.querySelector('[data-content-continuation-action]') as HTMLButtonElement).click(); });
    await act(async () => { (answer.querySelector('[data-content-continuation-action]') as HTMLButtonElement).click(); });
    const thought = container.querySelector('[data-block-id="agent-frame-think0"]')!;
    await act(async () => { (thought.querySelector('button') as HTMLButtonElement).click(); });
    await act(async () => { (thought.querySelector('[data-content-continuation-action]') as HTMLButtonElement).click(); });
    expect(loadContent.mock.calls.map(([ref]) => ref)).toEqual(refs);
    await show([], blocks.map((block) => 'text' in block ? { ...block, text: 'prefixsuffix' } : block));
    expect(container.querySelectorAll('[data-content-continuation]')).toHaveLength(0);
    expect(container.querySelector('[data-block-id="user-m0"] [data-row-action="copy"]')).not.toBeNull();
    const edit = container.querySelector('[data-block-id="user-m0"] [data-row-action="edit"]') as HTMLButtonElement;
    await act(async () => { edit.click(); });
    expect(composerInput(container.querySelector('[data-edit-editor]')!).value).toBe('prefixsuffix');
    expect(container.querySelector('[data-block-id="agent-frame-f0"] [data-row-action="copy"]')).not.toBeNull();
  });

  it('expands and hydrates bounded compaction summaries, subagent results (cross-turn and same-turn absorbed), and error disclosures', async () => {
    const { TranscriptDetailProvider } = await import('./transcriptDetail');
    const markerSource: import('@kiki/transcript').ContentSource = { kind: 'marker', id: 'compact-1' };
    const crossTaskSource: import('@kiki/transcript').ContentSource = { kind: 'task', id: 'task-cross' };
    const sameTaskSource: import('@kiki/transcript').ContentSource = { kind: 'task', id: 'task-same' };
    const eventSource: import('@kiki/transcript').ContentSource = { kind: 'frame', id: 'f-send', turnId: 't1', stepId: 's1' };
    const sysSource: import('@kiki/transcript').ContentSource = { kind: 'frame', id: 'f-plain-sys', turnId: 't1', stepId: 's1' };
    const refs: import('@kiki/transcript').ContentRef[] = [
      { source: markerSource, path: ['payload', 'summary'], revision: 'r1', kind: 'text', offset: 20, total: 2048 },
      { source: crossTaskSource, path: ['resultSummary'], revision: 'r1', kind: 'text', offset: 24, total: 2048 },
      { source: sameTaskSource, path: ['resultSummary'], revision: 'r1', kind: 'text', offset: 24, total: 2048 },
      { source: eventSource, path: ['input', 'message'], revision: 'r1', kind: 'text', offset: 18, total: 1024 },
      { source: sysSource, path: ['text'], revision: 'r1', kind: 'text', offset: 18, total: 1024 },
    ];
    const loadContent = vi.fn(async (_ref: import('@kiki/transcript').ContentRef) => true);

    const sameTurnCard = subagentBlock({
      id: 'subagent-same', subagentId: 'worker-same', parentAgentId: 'main', parentToolCallId: 'call-run-same',
      parentTurnId: 't1', name: 'worker_same', description: 'Verify bounded hydration',
      startedAt: '2026-01-01T00:00:00.000Z', endedAt: '2026-01-01T00:01:00.000Z',
    });
    const sameTurnRunTool = toolBlock({
      id: 'tool-run-same', toolCallId: 'call-run-same', name: 'AgentRun', argsText: '{}',
      args: { description: 'Verify bounded hydration', prompt: 'Inspect bounded hydration', background: true },
      output: 'task_id: task-same\nagent_id: worker-same\nstatus: running\nautomatic_notification: true',
      isError: false, durationMs: 12, turnId: 't1',
    });
    const taskNotice = (id: string, taskId: string, turnId: string, createdAt: string, preview: string): Block => ({
      kind: 'system', id, variant: 'task', taskId, turnId, createdAt, text: `Title: Background agent completed\n${preview}`,
    });
    const sameTurnNotice = taskNotice('sys-same-done', 'task-same', 't1', '2026-01-01T00:01:00.000Z', 'Same-turn preview prefix');
    const crossTurnNotice = taskNotice('sys-cross-done', 'task-cross', 't2', '2026-01-01T00:02:00.000Z', 'Cross-turn preview prefix');
    const dangerNotice: Block = {
      kind: 'notice',
      id: 'notice-err-1',
      text: 'Anthropic error: upstream gateway timeout [type=api_error]',
      errorDetails: 'Request ID: req_abc123\nUpstream status: 504',
      tone: 'danger',
      createdAt: '2026-01-01T00:02:10.000Z',
    };
    const compactionNotice: Block = {
      kind: 'notice',
      id: 'notice-compact-1',
      markerId: 'compact-1',
      text: 'compaction',
      tone: 'neutral',
      i18n: { key: 'transcript.marker.compactionFallback' },
      summary: '## Carryover\n- Initial prefix',
      summaryPending: true,
      createdAt: '2026-01-01T00:02:20.000Z',
    };
    const subagentEventErr: Block = {
      kind: 'subagent-event',
      id: 'event-err-1',
      subagentId: 'worker-err',
      parentAgentId: 'main',
      name: 'worker_err',
      event: 'failed',
      status: 'failed',
      error: 'Subagent crashed: ECONNRESET\nStack line 1\nStack line 2',
      at: '2026-01-01T00:02:30.000Z',
    };
    const subagentEventMsg: Block = {
      kind: 'subagent-event',
      id: 'event-msg-1',
      subagentId: 'worker-same',
      parentAgentId: 'main',
      name: 'worker_same',
      event: 'sent',
      status: 'running',
      message: 'Follow-up instruction prefix',
      delivery: 'queued',
      contentSource: eventSource,
      at: '2026-01-01T00:02:35.000Z',
    };
    const plainSystem: Block = {
      kind: 'system',
      id: 'plain-sys-1',
      variant: 'system',
      text: 'System note prefix',
      contentSource: sysSource,
      createdAt: '2026-01-01T00:02:40.000Z',
    };

    const tasks = [
      { id: 'task-same', session_id: 'session_test', kind: 'subagent' as const, agent_id: 'worker-same', description: 'Verify bounded hydration', status: 'completed' as const, created_at: '2026-01-01T00:00:00.000Z', output_preview: 'Same-turn preview prefix' },
      { id: 'task-cross', session_id: 'session_test', kind: 'subagent' as const, agent_id: 'worker-cross', description: 'Cross-turn check', status: 'completed' as const, created_at: '2026-01-01T00:00:00.000Z', output_preview: 'Cross-turn preview prefix' },
    ];
    const state: SessionViewState = {
      ...transcriptState([
        userBlock({ id: 'u-t1', text: 'Run checks', turnId: 't1' }),
        sameTurnRunTool,
        sameTurnCard,
        sameTurnNotice,
        userBlock({ id: 'u-t2', text: 'Next step', turnId: 't2' }),
        crossTurnNotice,
        dangerNotice,
        compactionNotice,
        subagentEventErr,
        subagentEventMsg,
        plainSystem,
      ]),
      tasks,
      turnTail: turnTailFixture({
        turnId: 't2', state: 'failed', endedAt: '2026-01-01T00:03:00.000Z', durationMs: 2500,
        error: 'Anthropic error: missing terminal response [type=api_error]',
        errorDetails: 'Diagnostic trace: stream closed prematurely at byte 4096',
      }),
    };

    const { root, container } = makeRoot();
    await renderSettled(
      root,
      <TranscriptDetailProvider load={async () => false} loads={{}} contentRefs={refs} loadContent={loadContent}>
        {transcriptEl(state)}
      </TranscriptDetailProvider>,
      true,
    );

    // 1. Danger notice headline is concise, expands full error + errorDetails
    const dangerToggle = container.querySelector<HTMLButtonElement>('[data-notice-tone="danger"] [data-notice-toggle]')!;
    expect(dangerToggle).not.toBeNull();
    expect(dangerToggle.textContent).not.toContain('req_abc123');
    await act(async () => { click(dangerToggle); });
    expect(container.querySelector('[data-notice-error-details]')?.textContent).toContain('Request ID: req_abc123');

    // 2. TurnTailLine error is concise single-line by default, expands full error + errorDetails on click
    const tailToggle = container.querySelector<HTMLButtonElement>('[data-turn-tail-error-toggle]')!;
    expect(tailToggle.getAttribute('aria-expanded')).toBe('false');
    expect(tailToggle.textContent).not.toContain('byte 4096');
    await act(async () => { click(tailToggle); });
    expect(tailToggle.getAttribute('aria-expanded')).toBe('true');
    expect(tailToggle.textContent).toContain('Diagnostic trace: stream closed prematurely at byte 4096');

    // 3. Compaction summary expands and mounts ContentContinuation for marker payload
    const compactToggle = container.querySelector<HTMLButtonElement>('[data-notice-key="transcript.marker.compactionFallback"] [data-notice-toggle]')!;
    expect(compactToggle.textContent).toBe('Context compacted · summary generated');
    await act(async () => { click(compactToggle); });
    expect(container.querySelector('[data-compaction-summary]')?.textContent).toContain('Initial prefix');
    await act(async () => { click(container.querySelector('[data-compaction-summary] [data-content-continuation-action]')!); });
    expect(loadContent).toHaveBeenCalledWith(expect.objectContaining({ source: markerSource, path: ['payload', 'summary'] }));

    // 4. Cross-turn SubagentEndedRow expands and mounts ContentContinuation for task resultSummary
    const endedRow = container.querySelector('[data-subagent-ended]')!;
    await act(async () => { click(endedRow.querySelector<HTMLButtonElement>('[data-activity-toggle]')!); });
    expect(endedRow.textContent).toContain('Cross-turn preview prefix');
    await act(async () => { click(endedRow.querySelector<HTMLButtonElement>('[data-content-continuation-action]')!); });
    expect(loadContent).toHaveBeenCalledWith(expect.objectContaining({ source: crossTaskSource, path: ['resultSummary'] }));

    // 5. Same-turn absorbed SubagentCompactCard reveals final subagent result directly (no visible Receipt Body heading) + hydrates task resultSummary
    const compactSubagent = container.querySelector('[data-subagent-id="worker-same"]')!;
    await act(async () => { click(compactSubagent.querySelector<HTMLButtonElement>('[data-invocation-toggle]')!); });
    const sameResultSummary = compactSubagent.querySelector('[data-subagent-result-summary]')!;
    expect(sameResultSummary.textContent).toContain('Same-turn preview prefix');
    expect(sameResultSummary.firstElementChild?.textContent).toBe('Same-turn preview prefix');
    expect(sameResultSummary.querySelector('[data-copy-state]')?.getAttribute('aria-label')).toContain(translate('en', 'subagent.call.receiptBody'));
    await act(async () => { click(sameResultSummary.querySelector<HTMLButtonElement>('[data-content-continuation-action]')!); });
    expect(loadContent).toHaveBeenCalledWith(expect.objectContaining({ source: sameTaskSource, path: ['resultSummary'] }));

    // 6. SubagentEventRow with error only (no message) expands full stack trace; sent message row hydrates frame input; PlainSystemMessage hydrates frame text
    const errEventRow = container.querySelector('[data-agent-event="failed"]')!;
    await act(async () => { click(errEventRow.querySelector<HTMLButtonElement>('[data-activity-toggle]')!); });
    expect(errEventRow.querySelector('[data-subagent-event-error]')?.textContent).toContain('Stack line 2');

    const msgEventRow = container.querySelector('[data-agent-event="sent"]')!;
    await act(async () => { click(msgEventRow.querySelector<HTMLButtonElement>('[data-activity-toggle]')!); });
    await act(async () => { click(msgEventRow.querySelector<HTMLButtonElement>('[data-content-continuation-action]')!); });
    expect(loadContent).toHaveBeenCalledWith(expect.objectContaining({ source: eventSource, path: ['input', 'message'] }));

    const sysRow = container.querySelector('[data-system="system"]')!;
    await act(async () => { click(sysRow.querySelector<HTMLButtonElement>('[data-activity-toggle]')!); });
    await act(async () => { click(sysRow.querySelector<HTMLButtonElement>('[data-content-continuation-action]')!); });
    expect(loadContent).toHaveBeenCalledWith(expect.objectContaining({ source: sysSource, path: ['text'] }));
  });
});


describe('serialized queue edit consumer', () => {
  async function openQueuedEditSession(
    activePromptId: string,
    queuedPromptId: string,
    content: NonNullable<ReturnType<typeof buildPromptContent>>,
    expectedBody: string,
    expectedNotes: string[],
  ) {
    const baseUrl = await editFixture.start();
    const reset = await fetch(`${baseUrl}/__control`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'scenario', name: 'queue' }) });
    expect(reset.ok).toBe(true);
    const { KikiClient } = await import('../lib/client');
    const client = new KikiClient({ baseUrl, token: 'kiki-fixture-token' });
    const sessionId = 'session_fixture_queue';
    await client.submitPrompt(sessionId, { prompt_id: activePromptId, content: [{ type: 'text', text: 'A: hold for queue editing' }] });
    const queued = await client.submitPrompt(sessionId, { prompt_id: queuedPromptId, content });
    expect(queued.status).toBe('queued');
    const session = await client.getSession(sessionId);
    const { root, container } = makeRoot();
    await renderSettled(root, <Routes><Route element={<ConversationShell />}><Route path="/s/:id" element={<SessionRouteView sessionId={sessionId} sessions={[session]} onToggleSidebar={() => {}} />} /></Route></Routes>, true, [`/s/${sessionId}`]);
    await vi.waitFor(() => { expect(container.querySelector('[data-queue-count]')?.textContent).toContain('1'); });
    await act(async () => { click(container.querySelector('[data-queue-count]')!.closest('button')!); });
    await vi.waitFor(() => { expect(container.querySelector('[aria-label="Edit queued prompt"]')).not.toBeNull(); });
    await act(async () => { click(container.querySelector('[aria-label="Edit queued prompt"]')!); });
    await vi.waitFor(() => { expect(container.querySelector<HTMLButtonElement>('[aria-label="Confirm edit"]')?.disabled).toBe(false); });
    const input = composerInput(container);
    expect(input.value).toBe(expectedBody);
    expect(container.querySelector('[data-composer-card]')?.textContent).not.toMatch(/thread_refs|original-host|original-workspace|kiki-source/);
    await act(async () => { click(container.querySelector('[data-composer-notes-pill]')!); });
    expect([...document.querySelectorAll('[data-composer-note] span[title]')].filter((node) => expectedNotes.includes(node.getAttribute('title') ?? '')).map((node) => node.getAttribute('title'))).toEqual(expectedNotes);
    return { client, sessionId, container, input };
  }

  it.each(['unchanged', 'prose', 'delete', 'retarget', 'selection-delete'] as const)('retains original hidden targets and ordered selection sources: %s', { timeout: 30_000 }, async (change) => {
    const fixture = serializedEditFixture();
    const { client, sessionId, container, input } = await openQueuedEditSession('active-round-trip', 'queued-round-trip', fixture.content, fixture.body, ['A', 'B', 'C']);
    if (change === 'selection-delete') await act(async () => { click(document.querySelectorAll('[data-composer-note-remove]')[1]!); });
    const editedBody = change === 'unchanged' || change === 'selection-delete' ? fixture.body : change === 'prose' ? `edited prose: ${fixture.body}`
      : change === 'delete' ? 'compare /s/session_second' : 'compare /s/session_new and /s/session_second';
    if (editedBody !== fixture.body) await act(async () => { setComposerInputValue(input, editedBody); });
    await act(async () => { click(container.querySelector('[aria-label="Confirm edit"]')!); });
    await vi.waitFor(() => { expect(container.querySelector('[aria-label="Confirm edit"]')).toBeNull(); });
    const prompts = await client.listPrompts(sessionId);
    const saved = prompts.queued.find((item) => item.prompt_id === 'queued-round-trip')!;
    const textPart = saved.content.find((part) => part.type === 'text')!;
    if (textPart.type !== 'text') throw new Error('missing queued text');
    const expectedSelections = change === 'selection-delete' ? [fixture.selections[0], fixture.selections[2]] : fixture.selections;
    expect(parseSelectionCarryovers(textPart.text, textPart.presentation)).toMatchObject({ selections: expectedSelections, body: editedBody });
    expect(textPart.text).toContain(fixture.second);
    expect(textPart.text).toContain('Original tool guidance');
    const prefix = change === 'selection-delete' ? selectionCarryoverPresentation(expectedSelections as typeof fixture.selections, []).prefix : fixture.carry.prefix;
    if (change === 'unchanged' || change === 'prose' || change === 'selection-delete') expect(textPart.text).toBe(prefix + editedBody + fixture.context);
    else expect(textPart.text).not.toContain(fixture.first);
    if (change === 'retarget') expect(textPart.text).toContain('<thread_ref id="session_new"');
    if (change === 'delete') expect(textPart.text).toBe(prefix + editedBody + fixture.context.replace(`${fixture.first}\n`, ''));
    expect(textPart.presentation?.spans.find((span) => span.kind === 'context')).toEqual({ start: prefix.length + editedBody.length, end: textPart.text.length, kind: 'context' });
    expect(input.value).toBe('');
  });

  it('round-trips valid null sources from legacy queued JSON in mixed order', { timeout: 30_000 }, async () => {
    const fixture = legacyNullSourceEditFixture();
    const { client, sessionId, container, input } = await openQueuedEditSession('active-legacy-null', 'queued-legacy-null', fixture.content, fixture.body, ['A', 'B', 'C', 'D']);
    const editedBody = 'edited legacy queue body';
    await act(async () => { setComposerInputValue(input, editedBody); });
    await act(async () => { click(container.querySelector('[aria-label="Confirm edit"]')!); });
    await vi.waitFor(() => { expect(container.querySelector('[aria-label="Confirm edit"]')).toBeNull(); });
    const prompts = await client.listPrompts(sessionId);
    const saved = prompts.queued.find((item) => item.prompt_id === 'queued-legacy-null')!;
    const textPart = saved.content.find((part) => part.type === 'text')!;
    if (textPart.type !== 'text') throw new Error('missing legacy queued text');
    expect(parseSelectionCarryovers(textPart.text, textPart.presentation)).toMatchObject({ selections: fixture.selections, body: editedBody });
    expect(textPart.text).toBe(fixture.carry.prefix + editedBody);
    expect(projectPresentedText(textPart.text, textPart.presentation)).toBe(editedBody);
    expect(input.value).toBe('');
  });
});

describe('phone mode pending tray records (#26)', () => {
  const media = window as unknown as { matchMedia?: unknown };
  let originalMatchMedia: unknown;

  afterEach(() => {
    if (originalMatchMedia === undefined) delete media.matchMedia;
    else media.matchMedia = originalMatchMedia;
  });

  it('merges 3 pending items into one "3 items need you" line on phones and keeps 3 records on desktop', async () => {
    originalMatchMedia = media.matchMedia;
    let phone = true;
    const listeners = new Set<() => void>();
    media.matchMedia = (query: string) => ({
      get matches() {
        return phone && (query === '(pointer: coarse)' || query === '(pointer: coarse) and (max-width: 639px)');
      },
      media: query,
      addEventListener: (_event: string, fn: () => void) => { listeners.add(fn); },
      removeEventListener: (_event: string, fn: () => void) => { listeners.delete(fn); },
    });

    const q1 = virtualQuestionBlock('q-first');
    const a1 = virtualApprovalBlock('a-second');
    const a2 = virtualApprovalBlock('a-third');
    const state = transcriptState([q1, a1, a2]);
    const onReview = vi.fn();
    const pendingItems = [
      { kind: 'approval' as const, id: 'a-second' },
      { kind: 'approval' as const, id: 'a-third' },
      { kind: 'question' as const, id: 'q-first' },
    ];

    const { root, container } = makeRoot();
    await renderSettled(
      root,
      <InteractionPlacementContext.Provider value={{ inTray: true, onReview, pendingItems }}>
        {virtualTranscript(state)}
      </InteractionPlacementContext.Provider>,
    );

    const phoneRecords = container.querySelectorAll('[data-interaction-record]');
    expect(phoneRecords).toHaveLength(1);
    expect(phoneRecords[0]?.textContent).toContain('3 items need you');
    await act(async () => { click(phoneRecords[0]!.querySelector('button')!); });
    expect(onReview).toHaveBeenCalledWith('approval', 'a-second');

    phone = false;
    await act(async () => { for (const fn of listeners) fn(); });
    await settleVirtualizer();
    expect(container.querySelectorAll('[data-interaction-record]')).toHaveLength(3);
  });

  it('uses singular copy when a single pending item is in the tray on a phone', async () => {
    originalMatchMedia = media.matchMedia;
    media.matchMedia = (query: string) => ({
      matches: query === '(pointer: coarse)' || query === '(pointer: coarse) and (max-width: 639px)',
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    });
    const state = transcriptState([virtualApprovalBlock('a-only')]);
    const { root, container } = makeRoot();
    await renderSettled(
      root,
      <InteractionPlacementContext.Provider value={{ inTray: true, pendingItems: [{ kind: 'approval', id: 'a-only' }] }}>
        {virtualTranscript(state)}
      </InteractionPlacementContext.Provider>,
    );
    const records = container.querySelectorAll('[data-interaction-record]');
    expect(records).toHaveLength(1);
    expect(records[0]?.textContent).toContain('1 item needs you');
  });
});

describe('virtualizer scroll row-measurement guards and compact assistant row actions', () => {
  it('guards ResizeObserver measurements against render-phase getItemKey drift when data-row-key disagrees', async () => {
    const { measureTranscriptRow, reconcileMountedRows } = await import('./transcriptVirtualizer');
    const element = document.createElement('div');
    element.dataset['index'] = '2';
    element.dataset['rowKey'] = 'row-old';
    Object.defineProperty(element, 'offsetHeight', { configurable: true, value: 14 });
    document.body.append(element);

    const scrollEl = document.createElement('div');
    Object.defineProperty(scrollEl, 'clientHeight', { configurable: true, value: 600 });
    document.body.append(scrollEl);

    const itemSizeCache = new Map<string, number>([['row-new', 175]]);
    const resized: Array<{ index: number; size: number }> = [];
    const elementsCache = new Map<string, HTMLDivElement>();
    const instance = {
      indexFromElement: (el: HTMLDivElement) => Number(el.dataset['index'] ?? -1),
      options: {
        count: 5,
        getItemKey: (idx: number) => (idx === 2 ? 'row-new' : idx === 3 ? 'row-matched' : `row-${idx}`),
        estimateSize: () => 120,
        scrollMargin: 24,
      },
      itemSizeCache,
      elementsCache,
      scrollElement: scrollEl,
      isScrolling: true,
      resizeItem: (index: number, size: number) => {
        resized.push({ index, size });
        itemSizeCache.set('row-matched', size);
      },
    } as unknown as Parameters<typeof measureTranscriptRow>[2];

    // Stale DOM node with data-row-key="row-old" must NOT overwrite "row-new"'s 175px cached height with 14px.
    expect(measureTranscriptRow(element, undefined, instance)).toBe(175);

    // Matching data-row-key reconciles mounted height cleanly.
    const matchedEl = document.createElement('div');
    matchedEl.dataset['index'] = '3';
    matchedEl.dataset['rowKey'] = 'row-matched';
    Object.defineProperty(matchedEl, 'offsetHeight', { configurable: true, value: 184 });
    document.body.append(matchedEl);
    elementsCache.set('row-matched', matchedEl);

    reconcileMountedRows(instance);

    expect(resized).toEqual([{ index: 3, size: 184 }]);
    expect(itemSizeCache.get('row-matched')).toBe(184);

    element.remove();
    matchedEl.remove();
    scrollEl.remove();
  });

  it('zeros unlayered .kiki-md edge margins on [data-assistant-prose] and renders MessageRowActions as a zero-height overlay', async () => {
    const state = transcriptState([
      {
        id: 'assistant-prose-tight',
        kind: 'assistant',
        text: 'Compact paper-and-ink prose row.',
        streaming: false,
      } as unknown as Block,
    ]);
    const { root, container } = makeRoot();
    await renderSettled(root, virtualTranscript(state));

    const prose = container.querySelector<HTMLElement>('[data-assistant-prose]')!;
    expect(prose).not.toBeNull();
    expect(prose.className).toContain('[&_.kiki-md:not(.kiki-md--edges)>div>*:first-child]:!mt-0');
    expect(prose.className).toContain('[&_.kiki-md:not(.kiki-md--edges)>div>*:last-child]:!mb-0');

    const actions = container.querySelector<HTMLElement>('[data-row-actions]')!;
    expect(actions).not.toBeNull();
    expect(actions.className).toContain('absolute');
    expect(actions.className).toContain('top-full');
    expect(actions.className).toContain('-mt-1.5');

    const vItem = prose.closest<HTMLElement>('[data-transcript-virtual-item]')!;
    expect(vItem.className).toContain('hover:z-20');
    expect(vItem.className).toContain('focus-within:z-20');
    expect(vItem.className).toContain('has-[[data-actions-open]]:z-20');
    expect(vItem.className).toContain('has-[[data-row-menu-open]]:z-20');
  });

  it('immediately disengages sticky bottom on a small upward wheel delta during active streaming and never yanks scrollTop back down', async () => {
    const blocks = virtualBlocks(80, 'stream-noyank');
    const live = { ...blocks.at(-1)!, streaming: true } as Extract<Block, { kind: 'assistant' }>;
    const initial = [...blocks.slice(0, -1), live];
    const { root, container } = makeRoot();
    await renderSettled(root, virtualTranscript(transcriptState(initial)));
    await settleVirtualizer();
    const scroll = container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
    await setTranscriptScroll(scroll, scroll.scrollHeight - scroll.clientHeight);
    await settleVirtualizer();
    expect(transcriptDistanceFromEnd(scroll)).toBeLessThanOrEqual(80);

    // User scrolls UP by a small intentional delta (40px — still inside the 80px end threshold).
    const targetTop = scroll.scrollTop - 40;
    await act(async () => {
      scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: -40, bubbles: true, cancelable: true }));
      scroll.scrollTop = targetTop;
      scroll.dispatchEvent(new Event('scroll'));
    });

    // Active streaming appends tokens and grows the last row dramatically.
    const liveRow = container.querySelector<HTMLElement>('[data-block-id="stream-noyank-79"]')!
      .closest<HTMLElement>('[data-transcript-virtual-item]')!;
    await renderSettled(
      root,
      virtualTranscript({
        ...transcriptState([...initial.slice(0, -1), { ...live, text: `${live.text}\n\nMore streamed paragraphs.` }]),
        busy: true,
      }),
    );
    await act(async () => {
      resizeElement(liveRow, 640);
    });
    await settleVirtualizer();
    expect(scroll.scrollTop).toBe(targetTop);

    // Even when a new trailing block appends during the same turn, scrollTop stays rock-steady.
    await renderSettled(
      root,
      virtualTranscript({
        ...transcriptState([
          ...initial.slice(0, -1),
          { ...live, text: `${live.text}\n\nMore streamed paragraphs.` },
          assistantBlock('stream-noyank-80', 'Additional streamed block'),
        ]),
        busy: true,
      }),
    );
    await settleVirtualizer();
    expect(scroll.scrollTop).toBe(targetTop);
  });

  it('preserves the visible anchor row offset when a mid-list stepsPartial turn hydrates into multiple rows above scrollTop while virtualNodes[0] stays unchanged', async () => {
    const head = virtualBlocks(20, 'mid-hydrate-head');
    const partialStub: Block = {
      ...assistantBlock('partial-t20-stub', 'Partial stub for turn 20'),
      turnId: 't20',
    };
    const tail = virtualBlocks(100, 'mid-hydrate-tail');
    const initial = [...head, partialStub, ...tail];
    const { root, container } = makeRoot();
    await renderSettled(root, virtualTranscript(transcriptState(initial)));
    const scroll = container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
    await settleVirtualizer();
    await setTranscriptScroll(scroll, 6000);
    await settleVirtualizer();
    const before = currentVirtualAnchor(container);
    const beforeTop = scroll.scrollTop;
    expect(before.blockId).toMatch(/^mid-hydrate-tail-/);

    const hydratedRows: Block[] = Array.from({ length: 12 }, (_, index) => ({
      ...assistantBlock(`hydrated-t20-row-${index}`, `Hydrated step ${index} for turn 20`),
      turnId: 't20',
    }));
    await renderSettled(root, virtualTranscript(transcriptState([...head, ...hydratedRows, ...tail])));
    await settleVirtualizer();
    const after = currentVirtualAnchor(container);
    expect(after.blockId).toBe(before.blockId);
    expect(Math.abs(after.offset - before.offset)).toBeLessThanOrEqual(1);
    expect(scroll.scrollTop).toBeGreaterThan(beforeTop);
  });

  it('falls back to the first surviving row of the same turnId when the top visible partial stub splits into multiple rows', async () => {
    const head = virtualBlocks(20, 'split-head');
    const partialStub: Block = {
      ...assistantBlock('split-t20-stub', 'Partial stub at viewport top'),
      turnId: 't20',
    };
    const tail = virtualBlocks(80, 'split-tail');
    const { root, container } = makeRoot();
    await renderSettled(root, virtualTranscript(transcriptState([...head, partialStub, ...tail])));
    const scroll = container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
    await settleVirtualizer();
    // Scroll directly onto row 20 (partialStub) + 12px inset.
    await setTranscriptScroll(scroll, 24 + 20 * (120 + 16) + 12);
    await settleVirtualizer();
    const stubEl = container.querySelector<HTMLElement>('[data-block-id="split-t20-stub"]')!;
    expect(stubEl).not.toBeNull();
    const stubRow = stubEl.closest<HTMLElement>('[data-transcript-virtual-item]')!;
    await setTranscriptScroll(scroll, virtualItemStart(stubRow) + 12);
    await settleVirtualizer();
    const before = currentVirtualAnchor(container);
    expect(before.blockId).toBe('split-t20-stub');

    const hydratedRows: Block[] = Array.from({ length: 8 }, (_, index) => ({
      ...assistantBlock(`split-t20-row-${index}`, `Hydrated turn 20 row ${index}`),
      turnId: 't20',
    }));
    await renderSettled(root, virtualTranscript(transcriptState([...head, ...hydratedRows, ...tail])));
    await settleVirtualizer();
    const after = currentVirtualAnchor(container);
    expect(after.blockId).toBe('split-t20-row-0');
    expect(Math.abs(after.offset - before.offset)).toBeLessThanOrEqual(1);
  });

  it('compensates async row height growth strictly above scrollTop without re-engaging stickToBottom', async () => {
    const blocks = virtualBlocks(100, 'above-resize');
    const { root, container } = makeRoot();
    await renderSettled(root, virtualTranscript(transcriptState(blocks)));
    const scroll = container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
    await settleVirtualizer();
    await setTranscriptScroll(scroll, 5500);
    await settleVirtualizer();
    const before = currentVirtualAnchor(container);
    const beforeTop = scroll.scrollTop;

    const mountedRows = [...container.querySelectorAll<HTMLElement>('[data-transcript-virtual-item]')];
    const aboveRow = mountedRows.find((row) => virtualItemStart(row) + row.offsetHeight <= scroll.scrollTop);
    expect(aboveRow).toBeDefined();
    const delta = 300;
    await act(async () => {
      resizeElement(aboveRow!, aboveRow!.offsetHeight + delta);
    });
    await settleVirtualizer();
    const after = currentVirtualAnchor(container);
    expect(after.blockId).toBe(before.blockId);
    expect(Math.abs(after.offset - before.offset)).toBeLessThanOrEqual(1);
    expect(scroll.scrollTop).toBe(beforeTop + delta);

    // A subsequent trailing append must NOT yank the scrolled-up reader to bottom.
    const compensatedTop = scroll.scrollTop;
    await renderSettled(
      root,
      virtualTranscript({
        ...transcriptState([...blocks, assistantBlock('above-resize-100', 'New streamed tail')]),
        busy: true,
      }),
    );
    await settleVirtualizer();
    expect(scroll.scrollTop).toBe(compensatedTop);
  });

  it.each([false, true])('lands a delayed interruption bar after a window resize unless the reader scrolled up: %s', async (reading) => {
    const { root, container } = makeRoot();
    const state = transcriptState(virtualBlocks(30, 'delayed-tail'), { refreshing: true });
    await renderSettled(root, transcriptEl(state));
    await settleVirtualizer();
    const scroll = container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
    const win = scroll.querySelector<HTMLElement>('[data-transcript-virtual-window]')!;
    const row = [...win.querySelectorAll<HTMLElement>('[data-transcript-virtual-item]')].at(-1)!;
    const content = scroll.querySelector<HTMLElement>('[data-transcript-virtual-content]')!;
    const start = Number.parseFloat(win.style.top);
    const height = scroll.scrollHeight - start;
    await act(async () => { resizeElement(win, height); });
    const landed = scroll.scrollTop;
    await act(async () => { resizeElement(row, row.offsetHeight + 1); });
    expect(Number.parseFloat(content.style.height)).toBeGreaterThanOrEqual(landed + scroll.clientHeight);
    if (reading) {
      await act(async () => { scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: -120 })); });
      await setTranscriptScroll(scroll, landed - 120);
    }
    const before = scroll.scrollTop;
    await renderSettled(root, transcriptEl({ ...state, refreshing: false }, {
      interruptedWork: {
        interrupted_at: '2026-01-01T00:00:02.000Z', lost_tasks: 1,
        targets: [{ agent_id: 'w1', kind: 'subagent', reason: 'lost_task', label: 'worker', lost_tasks: 1 }],
      },
      onRecoverInterruption: () => {},
    }));
    const tail = win.querySelector<HTMLElement>('[data-transcript-tail-slot]')!;
    expect(tail.querySelector('[data-interruption-recover]')).not.toBeNull();
    await act(async () => {
      resizeElement(win, height + 46);
      resizeElement(tail, 46);
    });
    await settleVirtualizer();
    if (reading) expect(scroll.scrollTop).toBe(before);
    else expect(transcriptDistanceFromEnd(scroll)).toBeLessThanOrEqual(1);
  });

  it('reserves independent measured tailSlot height so failed TurnTailLine never clips and follows bottom on growth', async () => {
    const blocks = virtualBlocks(30, 'tail-seat');
    const failedTail = turnTailFixture({
      turnId: 't-fail',
      state: 'failed',
      error: '400 invalid_request_error: Unable to process input: the file or media data is empty, corrupted, or unsupported.',
      errorDetails: 'HTTP 400 invalid_request_error\nrequest_id: req_tail_seat_test\nUnable to process input payload.',
      durationMs: 8_700,
    });
    const endGutter = 28;
    const { root, container } = makeRoot();
    await renderSettled(
      root,
      virtualTranscript({ ...transcriptState(blocks), busy: false, turnTail: failedTail }),
    );
    const scroll = container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
    const content = container.querySelector<HTMLElement>('[data-transcript-virtual-content]')!;
    const tailSlot = container.querySelector<HTMLElement>('[data-transcript-tail-slot]')!;
    expect(tailSlot).not.toBeNull();
    await settleVirtualizer();

    const rows = [...container.querySelectorAll<HTMLElement>('[data-transcript-virtual-item]')];
    const lastRow = rows.at(-1)!;
    const lastItemEnd = virtualItemStart(lastRow) + lastRow.offsetHeight;

    const initialTailHeight = 148;
    await act(async () => {
      resizeElement(tailSlot, initialTailHeight);
    });
    await settleVirtualizer();

    const heightWithTail = Number.parseFloat(content.style.height);
    const windowEl = tailSlot.closest<HTMLElement>('[data-transcript-virtual-window]')!;
    expect(windowEl).not.toBeNull();
    expect(windowEl.style.rowGap).toBe('16px');
    expect(tailSlot.className).not.toContain('absolute');
    expect(tailSlot.style.transform).toBe('');
    expect(tailSlot.style.marginTop).toBe('-4px');
    const tailY = virtualItemStart(tailSlot);
    expect(Math.abs(tailY - (lastItemEnd + 12))).toBeLessThanOrEqual(2);
    expect(heightWithTail).toBeGreaterThanOrEqual(lastItemEnd + 12 + initialTailHeight + endGutter);
    expect(scroll.scrollTop).toBeGreaterThanOrEqual(scroll.scrollHeight - scroll.clientHeight - 2);

    // Expanding the collapsible error detail grows the tail slot; scroll follows cleanly to reveal it.
    const expandedTailHeight = 264;
    await act(async () => {
      resizeElement(tailSlot, expandedTailHeight);
    });
    await settleVirtualizer();
    const heightExpanded = Number.parseFloat(content.style.height);
    expect(heightExpanded).toBeGreaterThanOrEqual(lastItemEnd + 12 + expandedTailHeight + endGutter);
    expect(heightExpanded - heightWithTail).toBe(expandedTailHeight - initialTailHeight);
    expect(scroll.scrollTop).toBeGreaterThanOrEqual(scroll.scrollHeight - scroll.clientHeight - 2);

    // Expanding the failure disclosure survives scrolling away into history and returning to the bottom.
    const errorToggle = tailSlot.querySelector<HTMLButtonElement>('[data-error-raw-toggle]')!;
    expect(errorToggle).not.toBeNull();
    expect(errorToggle.getAttribute('aria-expanded')).toBe('false');
    await act(async () => { click(errorToggle); });
    expect(errorToggle.getAttribute('aria-expanded')).toBe('true');
    await setTranscriptScroll(scroll, 0);
    await settleVirtualizer();
    expect(container.querySelector('[data-transcript-tail-slot]')).toBeNull();
    // JumpToBottom floats cleanly inside the flex transcript pane without --kiki-seat-height arithmetic.
    await settleJumpPillHysteresis();
    const jumpPill = container.querySelector<HTMLButtonElement>('[data-jump-to-latest]');
    expect(jumpPill).not.toBeNull();
    expect(jumpPill?.getAttribute('style')).toBeNull();
    expect(jumpPill?.className).toContain('bottom-3');
    await setTranscriptScroll(scroll, scroll.scrollHeight - scroll.clientHeight);
    await settleVirtualizer();
    const remountedToggle = container.querySelector<HTMLButtonElement>('[data-error-raw-toggle]')!;
    expect(remountedToggle).not.toBeNull();
    expect(remountedToggle.getAttribute('aria-expanded')).toBe('true');

    // Clearing turnTail removes the tail slot and drops the extra tail reserve cleanly.
    await renderSettled(
      root,
      virtualTranscript({ ...transcriptState(blocks), busy: false, turnTail: undefined }),
    );
    await settleVirtualizer();
    expect(container.querySelector('[data-transcript-tail-slot]')).toBeNull();
    const heightCleared = Number.parseFloat(content.style.height);
    expect(heightCleared).toBeLessThan(heightWithTail - 100);
  });

  it('keeps expanded system-reminder, rapid streaming Read/thinking/shell tool calls, and live tail slot strictly non-overlapping in single-offset flow', async () => {
    const turnId = 't-overlap-repro';
    const history = virtualBlocks(20, 'overlap-hist');
    const reminderBlock: Block = {
      kind: 'system-reminder',
      id: 'reminder-tall-repro',
      turnId,
      text: Array.from({ length: 30 }, (_, idx) =>
        `Line ${idx + 1}: 拆清供体的具体组织流程、状态流转、判分或实现机制、真实规模与本地留砍边界。`,
      ).join('\n'),
      createdAt: '2026-01-01T00:01:00.000Z',
    };
    const readTool = (id: string, path: string, status: 'running' | 'done' = 'done'): Block => toolBlock({
      id,
      toolCallId: id,
      turnId,
      name: 'Read',
      status,
      args: { path },
      output: status === 'done' ? 'ok' : undefined,
    });
    const bashTool = (id: string, cmd: string, status: 'running' | 'done' = 'running'): Block => toolBlock({
      id,
      toolCallId: id,
      turnId,
      name: 'Bash',
      status,
      args: { command: cmd },
      output: status === 'done' ? 'done' : undefined,
    });
    const thinkingBlock: Block = {
      kind: 'thinking',
      id: 'think-repro',
      turnId,
      text: 'Examining the logs and report data is crucial before continuing.',
      streaming: false,
      createdAt: '2026-01-01T00:01:02.000Z',
    };

    const assertNoOverlap = (container: HTMLDivElement) => {
      const windows = container.querySelectorAll<HTMLElement>('[data-transcript-virtual-window]');
      expect(windows).toHaveLength(1);
      const windowEl = windows[0]!;
      expect(windowEl.style.rowGap).toBe('16px');
      const items = [...container.querySelectorAll<HTMLElement>('[data-transcript-virtual-item]')]
        .toSorted((left, right) => Number(left.dataset['index']) - Number(right.dataset['index']));
      expect(items.length).toBeGreaterThan(0);
      for (const item of items) {
        expect(item.parentElement).toBe(windowEl);
        expect(item.className).not.toContain('absolute');
        expect(item.style.transform).toBe('');
      }
      for (let i = 0; i + 1 < items.length; i += 1) {
        const curr = items[i]!;
        const next = items[i + 1]!;
        const currBottom = virtualItemStart(curr) + curr.offsetHeight;
        const nextTop = virtualItemStart(next);
        expect(nextTop).toBeGreaterThanOrEqual(currBottom - 0.5);
      }
      const tailSlot = container.querySelector<HTMLElement>('[data-transcript-tail-slot]');
      if (tailSlot !== null) {
        expect(tailSlot.parentElement).toBe(windowEl);
        expect(tailSlot.className).not.toContain('absolute');
        expect(tailSlot.style.transform).toBe('');
        expect(tailSlot.style.marginTop).toBe('-4px');
        const last = items.at(-1)!;
        const lastBottom = virtualItemStart(last) + last.offsetHeight;
        expect(virtualItemStart(tailSlot)).toBeGreaterThanOrEqual(lastBottom - 0.5);
      }
    };

    const initialBlocks: Block[] = [
      ...history,
      userBlock({ id: 'u-repro', text: 'Check hot-switch logs and running processes', turnId }),
      reminderBlock,
      readTool('read-1', 'C:/Users/example/multi-space-hot-switch.log', 'done'),
      thinkingBlock,
      readTool('read-2', 'C:/Users/example/hot-switch-report.json', 'done'),
      bashTool('bash-1', 'powershell -NoProfile -Command "Get-CimInstance Win32_Process | Where-Object { $_.Name -like \'kiki*\' }"', 'running'),
    ];
    const { root, container } = makeRoot();
    await renderSettled(
      root,
      virtualTranscript({
        ...transcriptState(initialBlocks),
        busy: true,
        turnStartedAt: Date.now() - 138_000,
      }),
    );
    await settleVirtualizer();
    assertNoOverlap(container);

    // Open the live-turn fold if settled earlier steps were folded, then expand the tall system-reminder block.
    const foldToggle = container.querySelector<HTMLButtonElement>('[data-history-fold] [data-activity-toggle]');
    if (container.querySelector('[data-block-id="reminder-tall-repro"]') === null && foldToggle !== null) {
      await act(async () => {
        click(foldToggle);
      });
      await settleVirtualizer();
      assertNoOverlap(container);
    }
    const reminderEl = container.querySelector<HTMLElement>('[data-block-id="reminder-tall-repro"]')!;
    expect(reminderEl).not.toBeNull();
    const reminderToggle = reminderEl.querySelector<HTMLButtonElement>('[data-activity-toggle]')!;
    await act(async () => {
      click(reminderToggle);
    });
    const reminderRow = reminderEl.closest<HTMLElement>('[data-transcript-virtual-item]')!;
    act(() => {
      resizeElement(reminderRow, 468);
      // Even synchronously before settleVirtualizer, flow layout keeps all successors non-overlapping.
      assertNoOverlap(container);
    });
    await settleVirtualizer();
    assertNoOverlap(container);

    // Stream a second rapid shell tool call while busy and grow the last tool row + tail slot.
    const streamedBlocks: Block[] = [
      ...initialBlocks.slice(0, -1),
      bashTool('bash-1', 'powershell -NoProfile -Command "Get-CimInstance Win32_Process | Where-Object { $_.Name -like \'kiki*\' }"', 'done'),
      bashTool('bash-2', 'powershell -NoProfile -Command "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match \'kiki\' }"', 'running'),
    ];
    await renderSettled(
      root,
      virtualTranscript({
        ...transcriptState(streamedBlocks),
        busy: true,
        turnStartedAt: Date.now() - 140_000,
      }),
    );
    const tailSlot = container.querySelector<HTMLElement>('[data-transcript-tail-slot]')!;
    expect(tailSlot).not.toBeNull();
    const lastRow = [...container.querySelectorAll<HTMLElement>('[data-transcript-virtual-item]')].at(-1)!;
    act(() => {
      resizeElement(lastRow, 220);
      resizeElement(tailSlot, 44);
      assertNoOverlap(container);
    });
    await settleVirtualizer();
    assertNoOverlap(container);
  });

  it('deduplicates adjacent boundary user echo while preserving distinct same-turn steer prompts and calmed failed ToolCard inspection body', async () => {
    const container = await renderTranscript([
      userBlock({ id: 'user-msg-user-140', turnId: 't140', userMessageId: 'msg-user-140', text: 'TURN_MARKER_000140 Synthetic turn 140' }),
      userBlock({ id: 'user-prompt-140', turnId: 't140', text: 'TURN_MARKER_000140 Synthetic turn 140' }),
      toolBlock({
        id: 'tool-old-fail',
        toolCallId: 'tool-old-fail',
        turnId: 't140',
        name: 'plugin__kiki_media__generate',
        args: { prompt: 'storyboard frame 09' },
        status: 'error',
        isError: true,
        output: { code: 'MEDIA_PIPELINE_FAILED', detail: 'empty media buffer' },
      }),
      { ...assistantBlock('asst-140', 'Reply 140'), turnId: 't140' },
      userBlock({ id: 'user-msg-steer-1', turnId: 't141', userMessageId: 'msg-steer-1', text: 'continue' }),
      userBlock({ id: 'user-msg-steer-2', turnId: 't141', userMessageId: 'msg-steer-2', text: 'continue' }),
      userBlock({ id: 'user-prompt-distinct-a', turnId: 't141', promptId: 'p-a', text: 'continue' }),
      userBlock({ id: 'user-msg-distinct-b', turnId: 't141', promptId: 'p-b', text: 'continue' }),
      { ...assistantBlock('asst-141', 'Reply 141'), turnId: 't141' },
      userBlock({ id: 'user-prompt-steer-3', turnId: 't141', text: 'continue' }),
    ]);
    const turn140Users = [...container.querySelectorAll('[data-turn-id="t140"]')]
      .filter((el) => el.textContent?.includes('TURN_MARKER_000140'));
    expect(turn140Users).toHaveLength(1);
    expect(turn140Users[0]?.getAttribute('data-block-id')).toBe('user-msg-user-140');

    // Orphan t151 header recovery: synthetic user-prompt-151 carrying promptId='prompt-151'
    // collapses with recovered canonical user-msg-user-151 in the same turnId.
    const recoveryContainer = await renderTranscript([
      userBlock({
        id: 'user-prompt-151',
        turnId: 't151',
        promptId: 'prompt-151',
        text: 'TURN_MARKER_000151 Synthetic chaos benchmark turn 151 invoking TodoList',
      }),
      userBlock({
        id: 'user-msg-user-151',
        turnId: 't151',
        userMessageId: 'msg-user-151',
        text: 'TURN_MARKER_000151 Synthetic chaos benchmark turn 151 invoking TodoList',
      }),
    ]);
    const turn151Users = [...recoveryContainer.querySelectorAll('[data-turn-id="t151"]')]
      .filter((el) => el.textContent?.includes('TURN_MARKER_000151'));
    expect(turn151Users).toHaveLength(1);
    expect(turn151Users[0]?.getAttribute('data-block-id')).toBe('user-msg-user-151');

    // Cold wire pair (t142): turn.prompt carries userMessageId='msg-user-142' + promptId='prompt-142',
    // while context.append_message projects id='user-msg-user-142' with userMessageId=undefined.
    const wirePairContainer = await renderTranscript([
      userBlock({
        id: 'user-prompt-142',
        turnId: 't142',
        promptId: 'prompt-142',
        userMessageId: 'msg-user-142',
        text: 'TURN_MARKER_000142 Synthetic chaos benchmark turn 142 invoking ThreadList',
      }),
      userBlock({
        id: 'user-msg-user-142',
        turnId: 't142',
        text: 'TURN_MARKER_000142 Synthetic chaos benchmark turn 142 invoking ThreadList',
      }),
    ]);
    const turn142PairUsers = [...wirePairContainer.querySelectorAll('[data-turn-id="t142"]')]
      .filter((el) => el.textContent?.includes('TURN_MARKER_000142'));
    expect(turn142PairUsers).toHaveLength(1);
    expect(turn142PairUsers[0]?.getAttribute('data-block-id')).toBe('user-msg-user-142');

    // Distinct batched steers, distinct promptIds, and non-adjacent repeat after assistant reply stay separate.
    const turn141Users = [...container.querySelectorAll('[data-turn-id="t141"]')]
      .filter((el) => el?.getAttribute('data-block-id')?.startsWith('user-') === true);
    expect(turn141Users).toHaveLength(5);

    // Attachment-only (empty-text) messages never merge.
    const attachContainer = await renderTranscript([
      userBlock({ id: 'user-msg-attach-1', turnId: 't142', userMessageId: 'msg-attach-1', text: '' }),
      userBlock({ id: 'user-prompt-142', turnId: 't142', text: '' }),
    ]);
    const turn142Users = [...attachContainer.querySelectorAll('[data-turn-id="t142"]')]
      .filter((el) => el?.getAttribute('data-block-id')?.startsWith('user-') === true);
    expect(turn142Users).toHaveLength(2);

    // Superseded failed ToolCard keeps quiet header and expands to full input/output inspection body.
    const toolTrigger = container.querySelector<HTMLButtonElement>('[data-tool-id="tool-old-fail"] button');
    expect(toolTrigger).not.toBeNull();
    await act(async () => { toolTrigger!.click(); });
    expect(container.querySelector('[data-tool-id="tool-old-fail"]')?.textContent).toContain('storyboard frame 09');
    expect(container.querySelector('[data-tool-id="tool-old-fail"]')?.textContent).toContain('MEDIA_PIPELINE_FAILED');
  });

  it('preserves the exact reading anchor after older-page prepend even after a large upward wheel delta at scrollTop=0', async () => {
    const initial = virtualBlocks(30, 'anchor-s18');
    const older = virtualBlocks(20, 'older-s18');
    const { root, container } = makeRoot();
    let resolveOlder!: () => void;
    const onLoadOlder = vi.fn(async () => {
      await new Promise<void>((resolve) => { resolveOlder = resolve; });
      await renderSettled(root, virtualTranscript({ ...transcriptState([...older, ...initial]), hasMoreHistory: false }, onLoadOlder));
      return true;
    });
    await renderSettled(root, virtualTranscript({ ...transcriptState(initial), hasMoreHistory: true }, onLoadOlder));
    const scroll = container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
    await settleVirtualizer();
    await setTranscriptScroll(scroll, 0);
    await settleVirtualizer();
    const anchorBlock = container.querySelector<HTMLElement>('[data-block-id="anchor-s18-0"]')!;
    expect(anchorBlock).not.toBeNull();
    const topBefore = anchorBlock.getBoundingClientRect().top;

    await act(async () => {
      scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: -2400, bubbles: true }));
    });
    expect(onLoadOlder).toHaveBeenCalledOnce();
    resolveOlder();
    await (onLoadOlder.mock.results[0]?.value as Promise<boolean> | undefined);
    await settleVirtualizer();

    const anchorAfter = container.querySelector<HTMLElement>('[data-block-id="anchor-s18-0"]');
    expect(anchorAfter).not.toBeNull();
    expect(Math.abs(anchorAfter!.getBoundingClientRect().top - topBefore)).toBeLessThanOrEqual(4);
  });

  it('renders thread_watch notifications as compact system rows without raw XML or edit controls', async () => {
    const watchBlock: SystemBlock = {
      kind: 'system',
      id: 'system-watch-1',
      turnId: 't1',
      variant: 'thread_watch',
      text: 'Watched thread session_c07e (workspace ws-1) emitted terminal (failed).\n\nStep failed <err>.',
      createdAt: '2026-11-24T12:00:00.000Z',
      taskNotification: {
        category: 'thread',
        type: 'thread.terminal',
        sourceKind: 'thread',
        sourceId: 'session_c07e',
        agentId: 'main',
        title: 'Thread failed (session_c07e)',
        severity: 'warning',
        status: 'failed',
        body: 'Watched thread session_c07e (workspace ws-1) emitted terminal (failed).',
        outputPreview: 'Step failed <err>.',
      },
    };
    const container = await renderTranscript([watchBlock]);
    const row = container.querySelector<HTMLElement>('[data-system="thread_watch"]');
    expect(row).not.toBeNull();
    expect(row!.textContent).toContain('Thread failed (session_c07e)');
    expect(row!.textContent).not.toContain('<notification');
    expect(row!.querySelector('[data-edit-user]')).toBeNull();

    const toggle = row!.querySelector<HTMLButtonElement>('button');
    expect(toggle).not.toBeNull();
    await act(async () => { toggle!.click(); });
    expect(row!.textContent).toContain('Step failed <err>.');
  });

  it('routes recovery-cancelled turn tail and lost-task recovery bar to onRecoverInterruption without regenerating', async () => {
    const { root, container } = makeRoot();
    const onRecoverInterruption = vi.fn();
    const onResumeStopped = vi.fn();
    const baseBlocks = [
      userBlock({ id: 'u-rec', text: 'Long prompt that must not be duplicated', turnId: 't1', userMessageId: 'u-rec' }),
      assistantBlock('a-rec', 'Partial work before restart', { turnId: 't1', stepId: 's0', messageId: 'a-rec' }),
    ];

    // Case 1: turnTail cancelled by restart recovery -> clicks [data-interruption-recover] -> lossless recovery, NOT regenerate.
    await renderSettled(
      root,
      <Transcript
        state={transcriptState(baseBlocks, {
          busy: false,
          turnTail: {
            state: 'cancelled',
            cancellation: 'recovery',
            turnId: 't1',
            endedAt: '2026-01-01T00:00:02.000Z',
            durationMs: undefined,
            ttftMs: undefined,
            usage: undefined,
            tokensPerSecond: undefined,
          },
        })}
        onLoadOlder={async () => false}
        onResolveApproval={noopActions}
        onAnswerQuestion={noopActions}
        onDismissQuestion={noopActions}
        rowActions={{
          disabled: false,
          onEditMessage: vi.fn(),
          onRegenerate: vi.fn(),
          onFork: vi.fn(),
          onResumeStopped,
        }}
        onRecoverInterruption={onRecoverInterruption}
      />,
    );
    const tailRecoverBtn = container.querySelector<HTMLButtonElement>('[data-turn-tail-resume][data-interruption-recover]');
    expect(tailRecoverBtn).not.toBeNull();
    await act(async () => { tailRecoverBtn!.click(); });
    expect(onRecoverInterruption).toHaveBeenCalledTimes(1);
    expect(onResumeStopped).not.toHaveBeenCalled();

    // Case 2: main turn completed with stale lostTaskCount alone does NOT trigger recovery;
    // confirmed interruptedWork with 2 lost tasks renders one recovery callout.
    onRecoverInterruption.mockClear();
    await renderSettled(
      root,
      <Transcript
        state={transcriptState(baseBlocks, {
          busy: false,
          turnTail: {
            state: 'completed',
            turnId: 't1',
            endedAt: '2026-01-01T00:00:02.000Z',
            durationMs: undefined,
            ttftMs: undefined,
            usage: undefined,
            tokensPerSecond: undefined,
          },
          lostTaskCount: 2,
        })}
        onLoadOlder={async () => false}
        onResolveApproval={noopActions}
        onAnswerQuestion={noopActions}
        onDismissQuestion={noopActions}
        onRecoverInterruption={onRecoverInterruption}
      />,
    );
    expect(container.querySelector('[data-interruption-recovery]')).toBeNull();

    await renderSettled(
      root,
      <Transcript
        state={transcriptState(baseBlocks, {
          busy: false,
          turnTail: {
            state: 'completed',
            turnId: 't1',
            endedAt: '2026-01-01T00:00:02.000Z',
            durationMs: undefined,
            ttftMs: undefined,
            usage: undefined,
            tokensPerSecond: undefined,
          },
        })}
        interruptedWork={{
          interrupted_at: '2026-01-01T00:00:02.000Z',
          lost_tasks: 2,
          targets: [{ agent_id: 'w1', kind: 'subagent', reason: 'lost_task', label: 'worker', lost_tasks: 2 }],
        }}
        onLoadOlder={async () => false}
        onResolveApproval={noopActions}
        onAnswerQuestion={noopActions}
        onDismissQuestion={noopActions}
        onRecoverInterruption={onRecoverInterruption}
      />,
    );
    const bar = container.querySelector('[data-interruption-recovery]');
    expect(bar).not.toBeNull();
    expect(bar?.textContent).toContain('2');
    const barRecoverBtn = bar?.querySelector<HTMLButtonElement>('[data-interruption-recover]');
    expect(barRecoverBtn).not.toBeNull();
    await act(async () => { barRecoverBtn!.click(); });
    expect(onRecoverInterruption).toHaveBeenCalledTimes(1);
  });

  it('renders image-only steered user blocks with zero placeholder text bubble and clean non-dotted cancel controls', async () => {
    const { container, root } = makeRoot();
    const onCancelQueued = vi.fn();
    await renderSettled(
      root,
      <Transcript
        state={transcriptState([
          {
            kind: 'user',
            id: 'user-img-steer',
            promptId: 'img-steer-1',
            text: '',
            media: [{ kind: 'image', url: 'data:image/png;base64,AAAA', name: 'shot.png' }],
            createdAt: '2026-01-01T00:00:01.000Z',
            steerStatus: 'waiting',
          },
        ], { busy: true })}
        onLoadOlder={async () => false}
        onResolveApproval={noopActions}
        onAnswerQuestion={noopActions}
        onDismissQuestion={noopActions}
        onCancelQueued={onCancelQueued}
      />,
    );
    expect(container.querySelector('[data-user-media]')).not.toBeNull();
    expect(container.querySelector('[data-steer-status]')).toBeNull();
    expect(container.querySelector('[data-steer-line="waiting"]')).not.toBeNull();
    const cancelBtn = [...container.querySelectorAll('button')].find((btn) => btn.textContent?.trim() === 'Cancel' || btn.textContent?.trim() === '取消');
    expect(cancelBtn).toBeDefined();
    expect(cancelBtn?.className).not.toContain('decoration-dotted');
  });

  it('labels model_steering injections as Model Steer, resolves subagent model display_name, and suppresses lost-task banner when main session has no interrupted_work', async () => {
    const { container, root } = makeRoot();
    await renderSettled(
      root,
      <Transcript
        modelCatalog={[
          {
            id: 'gateway/model-fast',
            provider_id: 'cloud-gateway',
            remote_id: 'model-fast',
            display_name: 'Model Fast',
          },
        ]}
        state={transcriptState([
          {
            kind: 'system-reminder',
            id: 'rem-steer-1',
            text: 'Stay concise and verify diff first.',
            variant: 'model_steering',
            createdAt: '2026-01-01T00:00:01.000Z',
          },
          {
            kind: 'subagent',
            id: 'sub-1',
            subagentId: 'worker-1',
            parentAgentId: 'main',
            parentToolCallId: 'tc-sub-1',
            name: 'windows_everything_explorer_owner',
            model: 'gateway/model-fast',
            thinkingEffort: 'high',
            status: 'running',
            description: 'Diagnose RAM bloat',
            summary: undefined,
            error: undefined,
            toolCallCount: 0,
            toolCallCountKnown: false,
            startedAt: '2026-01-01T00:00:02.000Z',
            endedAt: undefined,
            transcript: [],
          },
        ], {
          busy: false,
          lostTaskCount: 6,
          session: {
            id: 'session_e170941a',
            title: 'Live session',
            created_at: '2026-01-01T00:00:00.000Z',
            updated_at: '2026-01-01T00:05:00.000Z',
            busy: false,
            metadata: { cwd: '/example' },
            agent_config: { model: 'gateway/model-fast' },
            usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 },
            permission_rules: [],
            message_count: 2,
            last_seq: 2,
          } as unknown as SessionViewState['session'],
        })}
        onLoadOlder={async () => false}
        onResolveApproval={noopActions}
        onAnswerQuestion={noopActions}
        onDismissQuestion={noopActions}
        onRecoverInterruption={vi.fn()}
      />,
    );
    expect(container.querySelector('[data-reminder-variant="model_steering"]')).toBeNull();
    await act(async () => { click(container.querySelector('[data-history-fold] [data-activity-toggle]')!); });
    const steerRow = container.querySelector('[data-reminder-variant="model_steering"]');
    expect(steerRow).not.toBeNull();
    expect(steerRow?.textContent).toContain('Model Steer');
    expect(steerRow?.textContent).not.toContain('System reminder');
    expect(container.textContent).toContain('Model Fast');
    expect(container.querySelector('[data-interruption-recovery]')).toBeNull();
  });

  it('suppresses JumpToBottom on transient <150ms detaches, shows at >=150ms, and hides at 0ms on re-arm', async () => {
    const initial = virtualBlocks(80, 'pill-hyst');
    const { root, container } = makeRoot();
    await renderSettled(root, virtualTranscript(transcriptState(initial, { sessionId: 'session_slice5_jump_pill' }), undefined, 'main'));
    const scroll = container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
    const pill = () => container.querySelector<HTMLButtonElement>('[data-jump-to-latest]');
    await setTranscriptScroll(scroll, scroll.scrollHeight - scroll.clientHeight);
    await settleVirtualizer();
    expect(pill()).toBeNull();

    vi.useFakeTimers();
    try {
      // Transient detach (< 150ms): scroll up, wait 100ms, return to bottom -> pill never flashes.
      await setTranscriptScroll(scroll, scroll.scrollTop - 500);
      await act(async () => { vi.advanceTimersByTime(100); });
      expect(pill()).toBeNull();
      await setTranscriptScroll(scroll, scroll.scrollHeight - scroll.clientHeight);
      await act(async () => { vi.advanceTimersByTime(100); });
      expect(pill()).toBeNull();

      // Genuine detach (>= 150ms): hidden at 140ms, then visible at 155ms.
      await setTranscriptScroll(scroll, scroll.scrollTop - 500);
      await act(async () => { vi.advanceTimersByTime(140); });
      expect(pill()).toBeNull();
      await act(async () => { vi.advanceTimersByTime(15); });
      expect(pill()).not.toBeNull();

      // Clicking JumpToBottom re-arms follow and hides the pill immediately (0ms, zero timer advance).
      await act(async () => { click(pill()!); });
      expect(pill()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('pins visible row keys for 2 rAFs on viewport width resize, remaps across prepend, and releases cleanly', async () => {
    const initial = virtualBlocks(120, 'resize-pin');
    const { root, container } = makeRoot();
    await renderSettled(root, virtualTranscript(transcriptState(initial, { sessionId: 'session_slice5_resize_pin' }), undefined, 'main'));
    const scroll = container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
    await settleVirtualizer();

    // Seed initial clientWidth (jsdom defaults clientWidth to 0) so the ResizeObserver records 760px baseline.
    let currentWidth = 760;
    Object.defineProperty(scroll, 'clientWidth', { get: () => currentWidth, configurable: true });
    await act(async () => {
      resizeElement(scroll, scroll.clientHeight, 760);
    });

    // Scroll mid-transcript so rows around index ~40 are visible.
    await setTranscriptScroll(scroll, 4800);
    await settleVirtualizer();
    const visibleBefore = [...container.querySelectorAll<HTMLElement>('[data-transcript-virtual-item]')]
      .map((el) => el.dataset['rowKey']!)
      .filter((key) => key.length > 0);
    expect(visibleBefore.length).toBeGreaterThan(0);
    const targetKey = visibleBefore[Math.floor(visibleBefore.length / 2)]!;

    // Capture rAF callbacks manually so we can assert exact 2-rAF lifetime and mid-resize remap.
    const rafQueue: FrameRequestCallback[] = [];
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    const cafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
    try {
      // Trigger a viewport width resize (760 -> 500, simulating inspector rail open).
      currentWidth = 500;
      await act(async () => {
        resizeElement(scroll, scroll.clientHeight, 500);
      });

      // Prepend 10 older rows AND jump scrollTop to 0 BEFORE the 2 rAFs flush:
      // the pinned key must remap to its shifted index (+10) and remain mounted!
      const older = virtualBlocks(10, 'prepend-mid-resize');
      await renderSettled(root, virtualTranscript(transcriptState([...older, ...initial], { sessionId: 'session_slice5_resize_pin' }), undefined, 'main'));
      await setTranscriptScroll(scroll, 0);
      expect(scroll.scrollTop).toBe(0);

      const pinnedEl = container.querySelector<HTMLElement>(`[data-row-key="${targetKey}"]`);
      expect(pinnedEl).not.toBeNull();
      const expectedShiftedIndex = initial.findIndex((block) => block.id === targetKey) + older.length;
      expect(Number(pinnedEl!.dataset['index'])).toBe(expectedShiftedIndex);

      // Flush 1st rAF (outer) -> still pinned until 2nd rAF completes.
      const firstBatch = rafQueue.splice(0);
      await act(async () => {
        for (const cb of firstBatch) cb(16);
      });
      expect(container.querySelector(`[data-row-key="${targetKey}"]`)).not.toBeNull();

      // Flush 2nd rAF (inner) -> resize pins cleanly release and far-offscreen row unmounts.
      const secondBatch = rafQueue.splice(0);
      await act(async () => {
        for (const cb of secondBatch) cb(32);
      });
      expect(container.querySelector(`[data-row-key="${targetKey}"]`)).toBeNull();
    } finally {
      rafSpy.mockRestore();
      cafSpy.mockRestore();
    }
  });

  it('locks clicked Worked fold trigger screen Y within <= 1px across expand and collapse in Transcript', async () => {
    const before = virtualBlocks(25, 'disc-before');
    const foldBlocks: Block[] = [
      userBlock({ id: 'disc-u', turnId: 't-disc', text: 'Run checks' }),
      toolBlock({ id: 'disc-t1', toolCallId: 'disc-t1', turnId: 't-disc', name: 'Read', args: { path: 'a.ts' }, status: 'done' }),
      toolBlock({ id: 'disc-t2', toolCallId: 'disc-t2', turnId: 't-disc', name: 'Bash', args: { command: 'pnpm test' }, status: 'done' }),
      toolBlock({ id: 'disc-t3', toolCallId: 'disc-t3', turnId: 't-disc', name: 'Read', args: { path: 'b.ts' }, status: 'done' }),
      assistantBlock('disc-a', 'Done', { turnId: 't-disc' }),
    ];
    const after = virtualBlocks(25, 'disc-after');
    const { root, container } = makeRoot();
    await renderSettled(root, virtualTranscript(transcriptState([...before, ...foldBlocks, ...after], { sessionId: 'session_slice5_disclosure' }), undefined, 'main'));
    const scroll = container.querySelector<HTMLElement>('[data-transcript-scroll]')!;
    await settleVirtualizer();

    // Scroll until the HistoryFold row is mounted near the middle of the viewport.
    await setTranscriptScroll(scroll, Math.round(scroll.scrollHeight * 0.45));
    await settleVirtualizer();
    const foldRow = container.querySelector<HTMLElement>('[data-history-fold]')?.closest<HTMLElement>('[data-transcript-virtual-item]');
    expect(foldRow).not.toBeNull();
    const trigger = foldRow!.querySelector<HTMLButtonElement>('[data-activity-toggle]')!;
    expect(trigger).not.toBeNull();

    let extraTopShift = 0;
    const originalRect = HTMLElement.prototype.getBoundingClientRect;
    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this === trigger) {
        const top = virtualItemStart(foldRow!) + extraTopShift - scroll.scrollTop;
        return { x: 0, y: top, top, bottom: top + 28, left: 0, right: 760, width: 760, height: 28, toJSON: () => ({}) };
      }
      return originalRect.call(this);
    });
    try {
      const preExpandY = trigger.getBoundingClientRect().top;
      const beforeExpandScrollTop = scroll.scrollTop;
      await act(async () => {
        click(trigger);
        // Simulate layout shift occurring after React commits the expanded disclosure.
        extraTopShift = 180;
        resizeElement(foldRow!, 420);
      });
      await settleVirtualizer();
      expect(scroll.scrollTop).toBeCloseTo(beforeExpandScrollTop + 180, 0);
      expect(Math.abs(trigger.getBoundingClientRect().top - preExpandY)).toBeLessThanOrEqual(1);

      const preCollapseY = trigger.getBoundingClientRect().top;
      await act(async () => {
        click(trigger);
        extraTopShift = 0;
        resizeElement(foldRow!, 120);
      });
      await settleVirtualizer();
      expect(scroll.scrollTop).toBeCloseTo(beforeExpandScrollTop, 0);
      expect(Math.abs(trigger.getBoundingClientRect().top - preCollapseY)).toBeLessThanOrEqual(1);
    } finally {
      rectSpy.mockRestore();
    }
  });
});
