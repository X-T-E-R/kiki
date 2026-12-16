// @vitest-environment jsdom

import { act, useState, useSyncExternalStore, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import type { SessionViewFacade, SessionViewSignal } from '@kiki/klient/session-view';
import type { SessionSnapshotResponse } from '@kiki/protocol';
import type { SessionTransport } from '@kiki/session-core/transport';
import {
  transcriptDetailKey,
  SessionController,
  type Block,
  type TranscriptDetailStatus,
} from '@kiki/session-core/session';
import type { MediaRef } from '@kiki/session-core/composer/media';
import type { ContentRef } from '@kiki/transcript';

import { I18nProvider } from '../i18n';
import * as clipboard from '../lib/clipboard';
import { CopyButton } from './timeline/ContentCopyButton';
import { ContentContinuation, contentRefProgress } from './ContentContinuation';
import { MediaPartList } from './mediaPreview';
import { ShellMessage } from './Transcript';
import { SessionRemainder, useSessionRemainderPending } from './SessionRemainder';
import { ToolCard } from './ToolCard';
import { contentSegmentKey, TranscriptDetailProvider } from './transcriptDetail';

const roots: Root[] = [];

// The original-file outlet needs a connection and a save sink; this file's
// other cases render without either.
const host = vi.hoisted(() => ({
  client: undefined as unknown as { downloadTranscriptContent: (sessionId: string, agentId: string, ref: ContentRef, consume: (chunk: Uint8Array, progress: unknown) => Promise<void>, options?: unknown) => Promise<unknown> } | undefined,
  openSaveSink: vi.fn(),
}));
vi.mock('../host', () => ({ useHost: () => ({ kind: 'browser', openSaveSink: host.openSaveSink }) }));
vi.mock('../state/connection', () => ({ useOptionalConnection: () => ({ client: host.client }) }));

class NeverVisibleIntersectionObserver {
  readonly root = null;
  readonly rootMargin = '';
  readonly thresholds: readonly number[] = [];

  constructor(_callback: IntersectionObserverCallback, _options?: IntersectionObserverInit) {}
  observe(_target: Element) {}
  unobserve(_target: Element) {}
  disconnect() {}
  takeRecords(): IntersectionObserverEntry[] { return []; }
}

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal('IntersectionObserver', NeverVisibleIntersectionObserver);
  localStorage.setItem('kiki.locale', 'en');
});

afterEach(() => {
  for (const root of roots.splice(0)) act(() => { root.unmount(); });
  document.body.innerHTML = '';
});

async function render(node: ReactNode): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    flushSync(() => { root.render(<MemoryRouter><I18nProvider>{node}</I18nProvider></MemoryRouter>); });
  });
  return container;
}

async function click(element: Element | null | undefined): Promise<void> {
  expect(element).toBeTruthy();
  await act(async () => { (element as HTMLElement).click(); });
}

const truncatedShell: Extract<Block, { kind: 'shell' }> = {
  kind: 'shell', id: 'shell-task', commandId: 'task-1', command: 'pnpm build',
  output: '…last line', outputDetail: { agentId: 'main', taskId: 'task-1' }, done: true, isError: undefined,
};

/** Detail provider backed by a controllable loader; mirrors the controller's load states. */
function Harness({ load, children }: {
  load: (setLoads: (next: Record<string, TranscriptDetailStatus>) => void) => Promise<boolean>;
  children: ReactNode;
}) {
  const [loads, setLoads] = useState<Record<string, TranscriptDetailStatus>>({});
  return (
    <TranscriptDetailProvider load={() => load(setLoads)} loads={loads}>
      {children}
    </TranscriptDetailProvider>
  );
}

function renderShell(block: Extract<Block, { kind: 'shell' }>, load: Parameters<typeof Harness>[0]['load']) {
  return render(<Harness load={load}><ShellMessage block={block} /></Harness>);
}

describe('on-demand transcript detail', () => {
  it('offers the full output for a truncated shell tail and shows loading, error and retry', async () => {
    const key = transcriptDetailKey('task', 'task-1');
    const load = vi.fn()
      .mockImplementationOnce(async (setLoads: (next: Record<string, TranscriptDetailStatus>) => void) => {
        setLoads({ [key]: { status: 'error', message: 'offline' } });
        return false;
      })
      .mockImplementationOnce(async (setLoads: (next: Record<string, TranscriptDetailStatus>) => void) => {
        setLoads({ [key]: { status: 'loading' } });
        return true;
      });
    const container = await renderShell(truncatedShell, load);
    await click(container.querySelector('[data-shell] button'));

    const row = () => container.querySelector('[data-shell-output-detail]');
    expect(row()?.getAttribute('data-shell-output-detail')).toBe('idle');
    expect(row()?.textContent).toContain('Showing the last lines only.');
    const action = () => container.querySelector<HTMLButtonElement>('[data-shell-output-detail-action]');
    expect(action()?.textContent).toBe('Show full output');

    await click(action());
    expect(row()?.getAttribute('data-shell-output-detail')).toBe('error');
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('Could not load the full output.');
    expect(action()?.textContent).toBe('Try again');

    await click(action());
    expect(row()?.getAttribute('data-shell-output-detail')).toBe('loading');
    expect(action()?.disabled).toBe(true);
    expect(action()?.getAttribute('aria-busy')).toBe('true');
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('shows no affordance when the output is already complete or no reader is available', async () => {
    const complete = await renderShell({ ...truncatedShell, outputDetail: undefined }, vi.fn());
    await click(complete.querySelector('[data-shell] button'));
    expect(complete.querySelector('[data-shell-output-detail]')).toBeNull();

    const readOnly = await render(<ShellMessage block={truncatedShell} />);
    await click(readOnly.querySelector('[data-shell] button'));
    expect(readOnly.querySelector('[data-shell-output-detail]')).toBeNull();
    expect(readOnly.querySelector('pre')?.textContent).toBe('…last line');
  });

  it('defers a windowed attachment until the reader asks for it, and auto-requests once visible even for omitted file placeholders', async () => {
    const item: MediaRef = { kind: 'image', name: 'screenshot.png', size: 912_000, mime: 'image/png', detail: { agentId: 'main', attachmentId: 'att-1' } };
    const load = vi.fn(async () => true);
    const container = await render(
      <Harness load={load}><MediaPartList media={[item]} /></Harness>,
    );
    const chip = container.querySelector<HTMLButtonElement>('[data-media-deferred]');
    expect(chip?.getAttribute('data-media-deferred')).toBe('idle');
    expect(chip?.getAttribute('aria-label')).toBe('Load screenshot.png');
    expect(container.querySelector('img')).toBeNull();
    expect(load).not.toHaveBeenCalled();
    await click(chip);
    expect(load).toHaveBeenCalledTimes(1);

    vi.stubGlobal('IntersectionObserver', undefined);
    try {
      const autoLoad = vi.fn(async () => true);
      const omittedFile: MediaRef = { kind: 'file', detail: { agentId: 'main', attachmentId: 'att-omitted' } };
      await render(<Harness load={autoLoad}><MediaPartList media={[omittedFile]} /></Harness>);
      expect(autoLoad).toHaveBeenCalledTimes(1);
    } finally {
      vi.stubGlobal('IntersectionObserver', NeverVisibleIntersectionObserver);
    }
  });

  it('reads main loading and error states when a detail row in a child timeline references main content', async () => {
    const key = transcriptDetailKey('task', 'task-1');
    const contentListeners = new Set<() => void>();
    let contentRevision = 0;
    let mainDetailLoads: Record<string, TranscriptDetailStatus> = {};
    const childDetailLoads: Record<string, TranscriptDetailStatus> = {};
    const publishMainLoads = (next: Record<string, TranscriptDetailStatus>) => {
      mainDetailLoads = next;
      contentRevision += 1;
      for (const listener of contentListeners) listener();
    };
    const controller = {
      subscribeContent: (listener: () => void) => {
        contentListeners.add(listener);
        return () => { contentListeners.delete(listener); };
      },
      getContentRevision: () => contentRevision,
      getAgentState: (agentId: string) => ({
        detailLoads: agentId === 'main' ? mainDetailLoads : childDetailLoads,
      }),
    } as unknown as SessionController;
    const load = vi.fn()
      .mockImplementationOnce(async (agentId: string) => {
        expect(agentId).toBe('main');
        publishMainLoads({ [key]: { status: 'loading' } });
        return true;
      })
      .mockImplementationOnce(async (agentId: string) => {
        expect(agentId).toBe('main');
        publishMainLoads({ [key]: { status: 'error', message: 'offline' } });
        return false;
      });

    const container = await render(
      <TranscriptDetailProvider
        controller={controller}
        load={load}
        loads={childDetailLoads}
        sessionId="sess-1"
        agentId="child"
      >
        <ShellMessage block={truncatedShell} />
      </TranscriptDetailProvider>,
    );
    await click(container.querySelector('[data-shell] button'));

    const row = () => container.querySelector('[data-shell-output-detail]');
    const action = () => container.querySelector<HTMLButtonElement>('[data-shell-output-detail-action]');
    expect(row()?.getAttribute('data-shell-output-detail')).toBe('idle');

    await click(action());
    expect(row()?.getAttribute('data-shell-output-detail')).toBe('loading');
    expect(action()?.disabled).toBe(true);
    expect(action()?.getAttribute('aria-busy')).toBe('true');

    await act(async () => {
      publishMainLoads({ [key]: { status: 'error', message: 'offline' } });
    });
    expect(row()?.getAttribute('data-shell-output-detail')).toBe('error');
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('Could not load the full output.');
    expect(action()?.textContent).toBe('Try again');
    expect(load).toHaveBeenCalledTimes(1);
  });
});

type Shell = Extract<Block, { kind: 'shell' }>;
type Tool = Extract<Block, { kind: 'tool' }>;

/** One bounded field of one canonical entity, as the server published it. */
function boundedRef(
  source: ContentRef['source'],
  path: readonly (string | number)[],
  kind: ContentRef['kind'],
  offset: number,
  total: number,
): ContentRef {
  return { source, revision: 'rev-1', path: [...path], kind, offset, total };
}

const TASK_SOURCE: ContentRef['source'] = { kind: 'task', id: 'task-1' };
const FRAME_SOURCE: ContentRef['source'] = { kind: 'frame', id: 't1.1.call-1', turnId: 't1', stepId: 't1.1' };
const FRAME_BLOCK: Tool = {
  kind: 'tool', id: 'tool-call-1', toolCallId: 'call-1', frameId: 't1.1.call-1', stepId: 't1.1', turnId: 't1',
  name: 'Read', argsText: '{"file_path":"a.txt"}', args: { file_path: 'a.txt' }, display: undefined,
  description: undefined, status: 'done', output: 'first line', isError: undefined, durationMs: undefined,
  progressText: undefined,
};

/** A read that settles when the test says so. */
function deferred<T>(): { readonly promise: Promise<T>; readonly resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => { resolve = settle; });
  return { promise, resolve };
}

interface ReadResult {
  readonly status?: TranscriptDetailStatus;
  /** The canonical refs the read leaves behind: the next segment, or none. */
  readonly refs?: readonly ContentRef[];
}

/**
 * Provider harness mirroring the controller: the request publishes a loading
 * state under the segment's own key, then the canonical refs the read left.
 */
function ContentHarness({ refs: initialRefs, read, sessionId, agentId, children }: {
  refs: readonly ContentRef[];
  read: (ref: ContentRef) => ReadResult | Promise<ReadResult>;
  /** The session and agent these refs address; an original-file read needs them. */
  sessionId?: string;
  agentId?: string;
  children: ReactNode;
}) {
  const [state, setState] = useState<{ readonly refs: readonly ContentRef[]; readonly loads: Record<string, TranscriptDetailStatus> }>(
    () => ({ refs: initialRefs, loads: {} }),
  );
  const loadContent = async (ref: ContentRef): Promise<boolean> => {
    const key = contentSegmentKey(ref);
    setState((current) => ({ ...current, loads: { ...current.loads, [key]: { status: 'loading' } } }));
    const result = await read(ref);
    setState((current) => {
      const loads = { ...current.loads };
      if (result.status === undefined) delete loads[key];
      else loads[key] = result.status;
      return { refs: result.refs ?? current.refs, loads };
    });
    return result.status === undefined;
  };
  return (
    <TranscriptDetailProvider
      load={() => Promise.resolve(false)}
      loads={state.loads}
      contentRefs={state.refs}
      sessionId={sessionId}
      agentId={agentId}
      loadContent={loadContent}
    >
      {children}
    </TranscriptDetailProvider>
  );
}

const boundedShell: Shell = {
  kind: 'shell', id: 'shell-task', commandId: 'call-1', frameId: 't1.1.call-1', stepId: 't1.1', turnId: 't1',
  command: 'pnpm build', output: '…last line', outputTaskId: 'task-1', done: true, isError: undefined,
};

function continuation(container: HTMLDivElement) {
  return {
    row: () => container.querySelector('[data-content-continuation]'),
    progress: () => container.querySelector('[data-content-continuation-progress]')?.textContent,
    action: () => container.querySelector<HTMLButtonElement>('[data-content-continuation-action]'),
    rows: () => container.querySelectorAll('[data-content-continuation]'),
  };
}

describe('bounded content continuation', () => {
  it('adds nothing when the server sent the whole body', async () => {
    const read = vi.fn(async (_ref: ContentRef): Promise<ReadResult> => ({}));
    const container = await render(
      <ContentHarness refs={[]} read={read}><ShellMessage block={boundedShell} /></ContentHarness>,
    );
    await click(container.querySelector('[data-shell] button'));
    expect(continuation(container).row()).toBeNull();
    expect(read).not.toHaveBeenCalled();
  });

  it('reads one segment per press and stops offering once the last one lands', async () => {
    const ref = boundedRef(TASK_SOURCE, ['outputTail'], 'text', 1024, 1_048_576);
    const read = vi.fn(async (_ref: ContentRef): Promise<ReadResult> => ({ refs: [] }));
    const container = await render(
      <ContentHarness refs={[ref]} read={read}><ShellMessage block={boundedShell} /></ContentHarness>,
    );
    await click(container.querySelector('[data-shell] button'));
    const view = continuation(container);
    expect(view.row()?.getAttribute('data-content-continuation')).toBe('idle');
    expect(view.progress()).toBe('Output · <1% loaded');
    expect(view.action()?.textContent).toBe('Continue loading');
    expect(view.action()?.getAttribute('aria-label')).toBe('Continue loading Output');

    await click(view.action());
    expect(read).toHaveBeenCalledTimes(1);
    expect(read.mock.calls[0]?.[0]).toBe(ref);
    expect(view.row()).toBeNull();
    expect(container.querySelector('pre')?.textContent).toBe('…last line');
  });

  it('holds the body and reports the failure in place, then retries', async () => {
    const ref = boundedRef(TASK_SOURCE, ['outputTail'], 'text', 512, 4096);
    const read = vi.fn()
      .mockResolvedValueOnce({ status: { status: 'error', message: 'offline' } } satisfies ReadResult)
      .mockResolvedValueOnce({ refs: [] } satisfies ReadResult);
    const container = await render(
      <ContentHarness refs={[ref]} read={read}><ShellMessage block={boundedShell} /></ContentHarness>,
    );
    await click(container.querySelector('[data-shell] button'));
    const view = continuation(container);

    await click(view.action());
    expect(view.row()?.getAttribute('data-content-continuation')).toBe('error');
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('Could not load the rest of this content.');
    expect(view.action()?.textContent).toBe('Try again');
    expect(container.querySelector('pre')?.textContent).toBe('…last line');

    await click(view.action());
    expect(read).toHaveBeenCalledTimes(2);
    expect(view.row()).toBeNull();
  });

  it('shows the request in place and refuses a second press while it is open', async () => {
    const ref = boundedRef(TASK_SOURCE, ['outputTail'], 'text', 512, 4096);
    const pending = deferred<ReadResult>();
    const read = vi.fn((_ref: ContentRef) => pending.promise);
    const container = await render(
      <ContentHarness refs={[ref]} read={read}><ShellMessage block={boundedShell} /></ContentHarness>,
    );
    await click(container.querySelector('[data-shell] button'));
    const view = continuation(container);

    await click(view.action());
    expect(view.row()?.getAttribute('data-content-continuation')).toBe('loading');
    expect(view.action()?.disabled).toBe(true);
    expect(view.action()?.getAttribute('aria-busy')).toBe('true');
    expect(view.action()?.textContent).toContain('Loading more');

    await click(view.action());
    expect(read).toHaveBeenCalledTimes(1);

    await act(async () => { pending.resolve({ refs: [] }); });
    expect(view.row()).toBeNull();
  });

  it('counts array items from the contract, and keeps args and output in their own areas', async () => {
    const args = boundedRef(FRAME_SOURCE, ['input', 'content'], 'text', 512, 4096);
    const output = boundedRef(FRAME_SOURCE, ['output'], 'array', 4, 30);
    const read = vi.fn(async (_ref: ContentRef): Promise<ReadResult> => ({}));
    const container = await render(
      <ContentHarness refs={[args, output]} read={read}><ToolCard block={FRAME_BLOCK} /></ContentHarness>,
    );
    await click(container.querySelector('[data-tool] button'));
    const view = continuation(container);
    expect(view.rows().length).toBe(2);
    expect(view.progress()).toBe('Input · 12% loaded');
    expect(view.rows()[1]?.querySelector('[data-content-continuation-progress]')?.textContent)
      .toBe('Output · 4 / 30 items loaded');

    await click(view.rows()[1]?.querySelector('[data-content-continuation-action]'));
    expect(read).toHaveBeenCalledTimes(1);
    expect(read.mock.calls[0]?.[0]).toBe(output);
  });

  it('says how much of the body is still cut when more than one field is unread', async () => {
    const refs = [
      boundedRef(FRAME_SOURCE, ['output'], 'text', 1024, 8192),
      boundedRef(FRAME_SOURCE, ['error'], 'text', 16, 2048),
      boundedRef(FRAME_SOURCE, ['output', 'stderr'], 'text', 8, 1024),
    ];
    const container = await render(
      <ContentHarness refs={refs} read={vi.fn(async (): Promise<ReadResult> => ({}))}>
        <ToolCard block={FRAME_BLOCK} />
      </ContentHarness>,
    );
    await click(container.querySelector('[data-tool] button'));
    expect(continuation(container).progress()).toBe('Output · 12% loaded · 2 more parts cut off');
  });

  it('offers nothing for another frame, another field root, or a task', async () => {
    const refs = [
      boundedRef({ kind: 'frame', id: 't1.9.other', turnId: 't1', stepId: 't1.9' }, ['output'], 'text', 8, 64),
      boundedRef({ ...FRAME_SOURCE, turnId: 't2' }, ['output'], 'text', 8, 64),
      boundedRef(FRAME_SOURCE, ['progress', 'text'], 'text', 8, 64),
      boundedRef(FRAME_SOURCE, ['output'], 'text', 8, 64),
    ];
    const read = vi.fn(async (_ref: ContentRef): Promise<ReadResult> => ({}));
    const container = await render(
      <ContentHarness refs={refs} read={read}><ToolCard block={FRAME_BLOCK} /></ContentHarness>,
    );
    await click(container.querySelector('[data-tool] button'));
    const view = continuation(container);
    expect(view.rows().length).toBe(1);
    await click(view.action());
    expect(read.mock.calls[0]?.[0]).toBe(refs[3]);
  });

  it('offers the frame command line its own control in the shell card', async () => {
    const ref = boundedRef(FRAME_SOURCE, ['input', 'command'], 'text', 512, 7125);
    const read = vi.fn(async (_ref: ContentRef): Promise<ReadResult> => ({}));
    const container = await render(
      <ContentHarness refs={[ref]} read={read}><ShellMessage block={boundedShell} /></ContentHarness>,
    );
    await click(container.querySelector('[data-shell] button[aria-expanded]'));
    const view = continuation(container);
    expect(view.rows().length).toBe(1);
    expect(view.progress()).toBe('Command · 7% loaded');
    await click(view.action());
    expect(read.mock.calls[0]?.[0]).toBe(ref);
  });

  it('keeps a read bound to the agent it started from across a switch', async () => {
    const refA = boundedRef({ kind: 'task', id: 'task-a' }, ['outputTail'], 'text', 512, 2048);
    const refB = boundedRef({ kind: 'task', id: 'task-b' }, ['outputTail'], 'text', 9, 1024);
    const shell = (taskId: string): Shell => ({ ...boundedShell, outputTaskId: taskId });
    const pending = deferred<boolean>();
    const load = vi.fn((_agent: string, _ref: ContentRef) => pending.promise);
    function SwitchHarness() {
      const [agent, setAgent] = useState<'a' | 'b'>('a');
      const [loads, setLoads] = useState<Record<string, TranscriptDetailStatus>>({});
      return (
        <TranscriptDetailProvider
          load={() => Promise.resolve(false)}
          loads={loads}
          contentRefs={agent === 'a' ? [refA] : [refB]}
          loadContent={(ref: ContentRef) => {
            setLoads((current) => ({ ...current, [contentSegmentKey(ref)]: { status: 'loading' } }));
            return load(agent, ref);
          }}
        >
          <button type="button" data-switch-agent onClick={() => { setAgent((value) => (value === 'a' ? 'b' : 'a')); }}>switch</button>
          <ShellMessage block={shell(agent === 'a' ? 'task-a' : 'task-b')} />
        </TranscriptDetailProvider>
      );
    }
    const container = await render(<SwitchHarness />);
    await click(container.querySelector('[data-shell] button'));
    const view = continuation(container);
    expect(view.progress()).toBe('Output · 25% loaded');
    await click(view.action());
    expect(load).toHaveBeenCalledTimes(1);
    expect(load.mock.calls[0]?.[0]).toBe('a');
    expect(load.mock.calls[0]?.[1]).toBe(refA);

    await click(container.querySelector('[data-switch-agent]'));
    expect(view.progress()).toBe('Output · <1% loaded');
    expect(view.row()?.getAttribute('data-content-continuation')).toBe('idle');

    await act(async () => { pending.resolve(false); });
    expect(view.row()?.getAttribute('data-content-continuation')).toBe('idle');
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(view.action()?.textContent).toBe('Continue loading');
  });

  it('projects presentation spans for a range without changing its raw read offset', async () => {
    const ref: ContentRef = { source: { kind: 'frame', id: 'f', turnId: 't1', stepId: 's1' }, path: ['output'], revision: 'presented', kind: 'text', offset: 0, total: 600 };
    const readContentRange = vi.fn(async (_agentId: string, _contentRef: ContentRef, offset: number) => {
      expect(offset).toBe(0);
      return 'abcd';
    });
    const controller = {
      contentRefsFor: () => [ref],
      isContentRange: () => true,
      beginContentRead: () => ({ release() {}, retry() {} }),
      readContentRange,
    } as unknown as SessionController;
    const renderText = vi.fn((text: string) => <span data-presented-range>{text}</span>);
    const presentation = { spans: [{ start: 1, end: 3, kind: 'context' as const }] };
    const previousOffsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight');
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, value: 240 });
    try {
      const container = await render(<TranscriptDetailProvider controller={controller} load={async () => false} loads={{}} sessionId="s" agentId="main"><ContentContinuation source={ref.source} roots={['output']} label="Output" presentation={presentation} renderText={renderText} /></TranscriptDetailProvider>);
      await act(async () => { await vi.waitFor(() => { expect(renderText).toHaveBeenCalledWith('ad'); }); });
      expect(container.querySelector('[data-presented-range]')?.textContent).toBe('ad');
      expect(container.querySelector('[data-presented-range]')?.parentElement?.className).toContain('whitespace-pre-wrap');
      expect(readContentRange).toHaveBeenCalledWith('main', ref, 0, expect.any(AbortSignal));
    } finally {
      if (previousOffsetHeight === undefined) Reflect.deleteProperty(HTMLElement.prototype, 'offsetHeight');
      else Object.defineProperty(HTMLElement.prototype, 'offsetHeight', previousOffsetHeight);
    }
  });

  it('re-fetches interior range blocks when a large streaming frame revision rewrites content', async () => {
    const source = { kind: 'frame' as const, id: 'f-large', turnId: 't1', stepId: 's1' };
    const refV1: ContentRef = { source, path: ['text'], revision: 'rev-v1', kind: 'text', offset: 0, total: 600_000 };
    const refV2: ContentRef = { source, path: ['text'], revision: 'rev-v2', kind: 'text', offset: 0, total: 620_000 };
    let emitSignal: ((signal: SessionViewSignal) => void) | undefined;
    const readContent = vi.fn<NonNullable<SessionViewFacade['transcript']['content']>>(async ({ ref }) => ({
      ref,
      value: ref.revision === 'rev-v1' ? `${'A'.repeat(4092)}OLD!` : `${'A'.repeat(4092)}NEW!`,
      contentRefs: [],
    }));
    const snapshot: SessionSnapshotResponse = {
      as_of_seq: 1,
      epoch: 'e',
      session: {
        id: 's',
        workspace_id: 'ws',
        title: 'Test',
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
        busy: false,
        metadata: { cwd: '/tmp' },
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
    const view: SessionViewFacade = {
      snapshot: async () => snapshot,
      transcript: {
        page: vi.fn(),
        catchUp: vi.fn(),
        content: readContent,
      },
      subscribe: (_input, onSignal) => {
        emitSignal = onSignal;
        return {
          updateSessionCursor() {},
          setTranscriptGrades() {},
          updateTranscriptCursor() {},
          restart() {},
          nudge() {},
          close() {},
        };
      },
    };
    const controller = new SessionController(
      {} as SessionTransport,
      view,
      's',
      { scheduler: { schedule: (callback) => { callback(); return 0; }, cancel() {} } },
    );
    await controller.open();
    const frameOf = (ref: ContentRef) => ({
      kind: 'thinking' as const,
      frameId: 'f-large',
      text: '',
      contentRefs: [ref],
    });
    emitSignal?.({
      type: 'transcript',
      generation: 1,
      event: {
        type: 'transcript.reset',
        session_id: 's',
        agent_id: 'main',
        grade: 'delta',
        cursor: { epoch: 'e', seq: 1 },
        coverage: { kind: 'full', hasMoreOlder: false },
        snapshot: {
          items: [{
            kind: 'turn',
            turnId: 't1',
            ordinal: 1,
            state: 'running',
            origin: { kind: 'user' },
            steps: [{ kind: 'step', stepId: 's1', turnId: 't1', ordinal: 1, state: 'running', frames: [frameOf(refV1)] }],
          }],
          tasks: [],
          attachments: [],
          interactions: [],
          todos: [],
          prompts: [],
          meta: { agent: {}, modes: {} },
          globalCoverage: {
            version: 1,
            tasks: { returned: 0, total: 0, hasMore: false },
            attachments: { returned: 0, total: 0, hasMore: false },
            prompts: { returned: 0, total: 0, hasMore: false },
          },
        },
      },
    });
    controller.flushFrames();
    const previousOffsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight');
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, value: 240 });
    function LargeRangeHarness() {
      const state = useSyncExternalStore(controller.subscribe, controller.getState);
      return (
        <TranscriptDetailProvider
          controller={controller}
          load={async () => false}
          loads={state.detailLoads}
          contentRefs={state.contentRefs}
          sessionId="s"
          agentId="main"
        >
          <button
            type="button"
            data-bump-rev
            onClick={() => {
              emitSignal?.({
                type: 'transcript',
                generation: 1,
                event: {
                  type: 'transcript.ops',
                  session_id: 's',
                  agent_id: 'main',
                  cursor: { epoch: 'e', seq: 2 },
                  through_seq: 2,
                  ops: [{ op: 'frame.upsert', turnId: 't1', stepId: 's1', frame: frameOf(refV2) }],
                },
              });
              controller.flushFrames();
            }}
          >
            bump
          </button>
          <ContentContinuation source={source} roots={['text']} label="Text" />
        </TranscriptDetailProvider>
      );
    }
    try {
      const container = await render(<LargeRangeHarness />);
      await act(async () => { await vi.waitFor(() => { expect(container.textContent).toContain('OLD!'); }); });
      await click(container.querySelector('[data-bump-rev]'));
      await act(async () => { await vi.waitFor(() => { expect(container.textContent).toContain('NEW!'); }); });
      expect(container.textContent).not.toContain('OLD!');
    } finally {
      controller.close();
      if (previousOffsetHeight === undefined) Reflect.deleteProperty(HTMLElement.prototype, 'offsetHeight');
      else Object.defineProperty(HTMLElement.prototype, 'offsetHeight', previousOffsetHeight);
    }
  });
});

/**
 * The session's own remainder: refs that belong to no rendered body. Only the
 * fields a reading surface actually shows are offered, so the section and the
 * blank-transcript rule agree by construction.
 */
describe('session remainder', () => {
  function PendingProbe() {
    return <span data-remainder-probe={useSessionRemainderPending() ? 'yes' : 'no'} />;
  }

  it('offers nothing for a snapshot field no surface renders', async () => {
    // SCA-02's own counter-example: a legal custom key in the catchall metadata,
    // cut at the preview limit, with no client component that ever reads it.
    const hiddenMetadata = boundedRef({ kind: 'snapshot', id: '' }, ['session', 'metadata', 'review_unused_metadata'], 'text', 1024, 5024);
    const hiddenOffset = boundedRef({ kind: 'snapshot', id: '' }, ['context_tokens'], 'text', 1, 4);
    const read = vi.fn(async (_ref: ContentRef): Promise<ReadResult> => ({}));
    for (const hidden of [hiddenMetadata, hiddenOffset]) {
      const container = await render(
        <ContentHarness refs={[hidden]} read={read}><PendingProbe /><SessionRemainder /></ContentHarness>,
      );
      expect(container.querySelector('[data-session-remainder]')).toBeNull();
      // The blank-transcript rule reads the same selection, so an empty
      // session with only this ref still says it is empty.
      expect(container.querySelector('[data-remainder-probe]')?.getAttribute('data-remainder-probe')).toBe('no');
    }
    expect(read).not.toHaveBeenCalled();
  });

  it('keeps the outlet for the fields the header really shows', async () => {
    const read = vi.fn(async (_ref: ContentRef): Promise<ReadResult> => ({ refs: [] }));
    for (const path of [['session', 'title'], ['session', 'metadata', 'cwd'], ['session', 'agent_config']]) {
      const container = await render(
        <ContentHarness refs={[boundedRef({ kind: 'snapshot', id: '' }, path, 'text', 10, 100)]} read={read}>
          <PendingProbe /><SessionRemainder />
        </ContentHarness>,
      );
      expect(container.querySelector('[data-remainder-probe]')?.getAttribute('data-remainder-probe')).toBe('yes');
      expect(container.querySelector('[data-session-remainder]')).not.toBeNull();
    }
  });

  it('reports automatic roster array progress without requiring a continuation click', async () => {
    const roster = boundedRef({ kind: 'snapshot', id: '' }, ['subagents'], 'array', 4, 706);
    const read = vi.fn(async (_ref: ContentRef): Promise<ReadResult> => ({}));
    const container = await render(
      <ContentHarness refs={[roster]} read={read}><SessionRemainder /></ContentHarness>,
    );
    await click(container.querySelector('[data-session-remainder-toggle]'));
    expect(container.querySelector('[data-roster-reading]')?.textContent).toContain('Reading the agent roster automatically');
    expect(container.querySelector('[data-content-continuation-action]')).toBeNull();
    expect(read).not.toHaveBeenCalled();
  });

  it('reads the session title and a roster entry one segment at a time', async () => {
    const title = boundedRef({ kind: 'snapshot', id: '' }, ['session', 'title'], 'text', 12, 40);
    const roster = boundedRef({ kind: 'roster', id: 'child-1' }, ['label'], 'text', 2, 8);
    const read = vi.fn(async (ref: ContentRef): Promise<ReadResult> => ({ refs: ref === title ? [roster] : [] }));
    const container = await render(
      <ContentHarness refs={[title, roster]} read={read}><PendingProbe /><SessionRemainder /></ContentHarness>,
    );
    expect(container.querySelector('[data-remainder-probe]')?.getAttribute('data-remainder-probe')).toBe('yes');
    // One quiet summary line until the reader opens it.
    expect(container.querySelector('[data-session-remainder-rows]')).toBeNull();
    await click(container.querySelector('[data-session-remainder-toggle]'));
    const sessionRow = container.querySelector('[data-continuation-kind="session"]');
    expect(sessionRow?.textContent).toContain('Session info');
    expect(sessionRow?.textContent).toContain('30% loaded');
    expect(container.querySelector('[data-continuation-kind="agents"]')?.textContent).toContain('Agents');
    await click(sessionRow?.querySelector('[data-content-continuation-action]'));
    expect(read).toHaveBeenCalledTimes(1);
    expect(read.mock.calls[0]?.[0]).toEqual(title);
    await click(container.querySelector('[data-continuation-kind="agents"] [data-content-continuation-action]'));
    expect(read).toHaveBeenCalledTimes(2);
    expect(read.mock.calls[1]?.[0]).toEqual(roster);
  });
});

/**
 * The original-file outlet beside a failed read: offered only for a field the
 * server keeps an original for, and only while the row is in error.
 */
describe('original-file download', () => {
  /** One reading area whose body the server cut, driven by the harness' reads. */
  function OutputArea({ source, roots }: { readonly source: ContentRef['source']; readonly roots: readonly string[] }) {
    return <ContentContinuation source={source} roots={roots} label="Output" />;
  }

  it('offers the original in the error state, and for no other field or state', async () => {
    // A frame's own `output` is one of the fields the server keeps an original
    // for; a turn's nested frame path is not.
    const withOriginal = boundedRef(FRAME_SOURCE, ['output'], 'text', 512, 4096);
    const read = vi.fn(async (_ref: ContentRef): Promise<ReadResult> => ({ status: { status: 'error', message: 'offline' } }));
    const sink = { streaming: true, write: vi.fn(async () => {}), close: vi.fn(async () => true), abort: vi.fn(async () => {}) };
    host.client = { downloadTranscriptContent: vi.fn(async (_session: string, _agent: string, _ref: ContentRef, consume: (chunk: Uint8Array, progress: unknown) => Promise<void>) => {
      await consume(new Uint8Array([1, 2, 3, 4]), { bytes: 4, mime: 'text/plain;charset=utf-8', notModified: false });
      return { bytes: 4, mime: 'text/plain;charset=utf-8', name: 'output.txt', notModified: false };
    }) };
    host.openSaveSink.mockResolvedValue(sink);
    const container = await render(
      <ContentHarness refs={[withOriginal]} read={read} sessionId="sess-1" agentId="main"><OutputArea source={FRAME_SOURCE} roots={['output']} /></ContentHarness>,
    );
    const view = continuation(container);
    // Idle: the row's own action is the way forward, so no second outlet.
    expect(view.row()?.getAttribute('data-content-continuation')).toBe('idle');
    expect(container.querySelector('[data-content-original-action]')).toBeNull();

    await click(view.action());
    expect(view.row()?.getAttribute('data-content-continuation')).toBe('error');
    const original = container.querySelector<HTMLButtonElement>('[data-content-original-action]');
    expect(original?.textContent).toContain('Download original');
    expect(original?.getAttribute('aria-label')).toBe('Download the original Output');
    expect(container.querySelector('[data-content-original]')?.getAttribute('data-content-original')).toBe('idle');
    // The failed read is still recoverable from the same row.
    expect(view.action()?.textContent).toBe('Try again');

    // Pressing it streams the same ref through the same sink, then closes.
    await click(original);
    expect(host.client.downloadTranscriptContent).toHaveBeenCalledWith(
      'sess-1', 'main', withOriginal, expect.any(Function), expect.anything(),
    );
    expect(sink.write).toHaveBeenCalledTimes(1);
    await act(async () => {});
    expect(sink.close).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-content-original]')?.getAttribute('data-content-original')).toBe('saved');

    // A cut value under the same field root but deeper in it (the contract
    // names an original only for a single-root field) still gets no outlet.
    const nested = boundedRef(FRAME_SOURCE, ['output', 'nested'], 'text', 512, 4096);
    const without = await render(
      <ContentHarness refs={[nested]} read={read} sessionId="sess-1" agentId="main"><OutputArea source={FRAME_SOURCE} roots={['output']} /></ContentHarness>,
    );
    await click(continuation(without).action());
    expect(without.querySelector('[data-content-original-action]')).toBeNull();
  });
});

/** A download in flight belongs to one row: leaving it, or cancelling, ends it. */
describe('original-file download scope', () => {
  function Area({ source, roots }: { readonly source: ContentRef['source']; readonly roots: readonly string[] }) {
    return <ContentContinuation source={source} roots={roots} label="Output" />;
  }

  it('cancels on a target change and on unmount, and returns the row to ready', async () => {
    const ref = boundedRef(FRAME_SOURCE, ['output'], 'text', 512, 4096);
    const read = vi.fn(async (_ref: ContentRef): Promise<ReadResult> => ({ status: { status: 'error', message: 'offline' } }));
    const signals: AbortSignal[] = [];
    const sink = { streaming: true, write: vi.fn(async () => {}), close: vi.fn(async () => true), abort: vi.fn(async () => {}) };
    // A real stream ends when its signal aborts; this one behaves that way, so
    // the test exercises the same settle path a cancelled download takes.
    host.client = { downloadTranscriptContent: vi.fn(async (_s: string, _a: string, _r: ContentRef, _c: unknown, options?: unknown) => {
      const signal = (options as { signal?: AbortSignal } | undefined)?.signal;
      if (signal !== undefined) signals.push(signal);
      return new Promise<unknown>((_, reject) => {
        signal?.addEventListener('abort', () => { reject(new DOMException('aborted', 'AbortError')); });
      });
    }) };
    host.openSaveSink.mockResolvedValue(sink);

    // The provider's own identity changes while the row stays mounted: this is
    // the real case a session or agent switch produces, and it is not an
    // unmount (a separate case below).
    function Target() {
      const [agentId, setAgentId] = useState('main');
      return (
        <>
          <button type="button" data-switch-agent onClick={() => { setAgentId((value) => (value === 'main' ? 'child' : 'main')); }}>switch</button>
          <ContentHarness refs={[ref]} read={read} sessionId="sess-1" agentId={agentId}>
            <Area source={FRAME_SOURCE} roots={['output']} />
          </ContentHarness>
        </>
      );
    }
    const container = await render(<Target />);
    await click(continuation(container).action());
    await click(container.querySelector('[data-content-original-action]'));
    expect(signals.length).toBe(1);
    expect(signals[0]?.aborted).toBe(false);
    expect(container.querySelector('[data-content-original]')?.getAttribute('data-content-original')).toBe('downloading');
    // The row is still the same DOM node; only the target under it changed.
    expect(container.querySelectorAll('[data-content-original]')).toHaveLength(1);

    await click(container.querySelector('[data-switch-agent]'));
    expect(signals[0]?.aborted).toBe(true);
    expect(container.querySelector('[data-content-original]')?.getAttribute('data-content-original')).toBe('idle');
    expect(container.querySelector<HTMLButtonElement>('[data-content-original-action]')?.disabled).toBe(false);

    // Leaving the row entirely (here: it stops being rendered) also ends it.
    function Shown() {
      const [visible, setVisible] = useState(true);
      return (
        <>
          <button type="button" data-hide-row onClick={() => { setVisible(false); }}>hide</button>
          {visible
            ? <ContentHarness refs={[ref]} read={read} sessionId="sess-1" agentId="main"><Area source={FRAME_SOURCE} roots={['output']} /></ContentHarness>
            : null}
        </>
      );
    }
    const unmounting = await render(<Shown />);
    await click(continuation(unmounting).action());
    await click(unmounting.querySelector('[data-content-original-action]'));
    expect(signals.length).toBe(2);
    await click(unmounting.querySelector('[data-hide-row]'));
    expect(signals[1]?.aborted).toBe(true);

    // An explicit cancel returns the row to ready and abandons the save.
    const survivor = await render(<Target />);
    await click(continuation(survivor).action());
    const before = sink.abort.mock.calls.length;
    await click(survivor.querySelector('[data-content-original-action]'));
    expect(survivor.querySelector('[data-content-original]')?.getAttribute('data-content-original')).toBe('downloading');
    await click(survivor.querySelector('[data-content-original-cancel]'));
    await act(async () => {});
    expect(survivor.querySelector('[data-content-original]')?.getAttribute('data-content-original')).toBe('idle');
    expect(sink.abort.mock.calls.length).toBe(before + 1);
    expect(sink.close).not.toHaveBeenCalled();
  });

  it('keeps a press on its own client while the save picker is still open', async () => {
    const ref = boundedRef(FRAME_SOURCE, ['output'], 'text', 512, 4096);
    const read = vi.fn(async (_ref: ContentRef): Promise<ReadResult> => ({ status: { status: 'error', message: 'offline' } }));
    // The save picker is the one await here that can outlast a home switch, so
    // it is held open on purpose: the press has not reached the client yet.
    let openPicker!: (sink: unknown) => void;
    const picker = new Promise((resolve) => { openPicker = resolve; });
    const sink = { streaming: true, write: vi.fn(async () => {}), close: vi.fn(async () => true), abort: vi.fn(async () => {}) };
    const first = { downloadTranscriptContent: vi.fn(async () => ({ bytes: 2 })) };
    const second = { downloadTranscriptContent: vi.fn(async () => ({ bytes: 2 })) };
    host.client = first;
    host.openSaveSink.mockReturnValue(picker as unknown as Promise<typeof sink>);

    // The session, agent and ref never change here — only the client the
    // connection hands down, which is what a home switch looks like from inside
    // this row.
    function Home() {
      const [next, setNext] = useState(false);
      return (
        <>
          <button type="button" data-switch-home onClick={() => { host.client = next ? first : second; setNext((value) => !value); }}>switch home</button>
          <ContentHarness refs={[ref]} read={read} sessionId="sess-1" agentId="main">
            <Area source={FRAME_SOURCE} roots={['output']} />
          </ContentHarness>
        </>
      );
    }
    const container = await render(<Home />);
    await click(continuation(container).action());
    await click(container.querySelector('[data-content-original-action]'));
    // Still waiting on the picker: nothing has been sent to either client.
    expect(first.downloadTranscriptContent).not.toHaveBeenCalled();
    expect(second.downloadTranscriptContent).not.toHaveBeenCalled();

    await click(container.querySelector('[data-switch-home]'));
    openPicker(sink);
    await act(async () => {});
    // The press belonged to the old home, so its request is abandoned rather
    // than re-aimed: the new client is never asked for it, and the picker the
    // reader opened for it is not committed.
    expect(first.downloadTranscriptContent).not.toHaveBeenCalled();
    expect(second.downloadTranscriptContent).not.toHaveBeenCalled();
    expect(sink.close).not.toHaveBeenCalled();
    expect(sink.abort).toHaveBeenCalledTimes(1);
    // And the row is left pressable, not stuck mid-download.
    expect(container.querySelector('[data-content-original]')?.getAttribute('data-content-original')).not.toBe('downloading');
    expect(container.querySelector<HTMLButtonElement>('[data-content-original-action]')?.disabled).toBe(false);
  });
});


describe('real roster remainder', () => {
  it('offers a roster entry under the existing agents row and never offers hidden metadata', async () => {
    const ref = boundedRef({ kind: 'roster', id: 'child-1' }, ['label'], 'text', 2, 8);
    const hidden = boundedRef({ kind: 'snapshot', id: '' }, ['session', 'metadata', 'custom_hidden'], 'text', 3, 30);
    const loadContent = vi.fn(async () => true);
    const container = await render(<TranscriptDetailProvider load={async () => false} loads={{}} contentRefs={[hidden, ref]} loadContent={loadContent}><SessionRemainder /></TranscriptDetailProvider>);
    await click(container.querySelector('[data-session-remainder-toggle]'));
    expect(container.querySelectorAll('[data-content-continuation]')).toHaveLength(1);
    expect(container.querySelector('[data-continuation-kind="agents"]')).not.toBeNull();
    await click(container.querySelector('[data-content-continuation-action]'));
    expect(loadContent).toHaveBeenCalledWith(ref);
  });

  /**
   * The composer's footer outlet. The composer renders outside
   * `TranscriptDetailProvider`, so it is handed the refs instead — and the point
   * of these is that a supplied handle is the *same* source, not a second copy:
   * the same refs, the same per-ref load states, and the same loader.
   */
  it('reads a supplied handle when there is no provider, offering the same rows', async () => {
    const title = boundedRef({ kind: 'snapshot', id: '' }, ['session', 'title'], 'text', 12, 40);
    const request = vi.fn();
    const container = await render(
      <SessionRemainder handle={{
        pending: [title],
        statusOf: () => undefined,
        request,
      }} />,
    );
    await click(container.querySelector('[data-session-remainder-toggle]'));
    const row = container.querySelector('[data-continuation-kind="session"]');
    expect(row?.textContent).toContain('Session info');
    await click(row?.querySelector('[data-content-continuation-action]'));
    expect(request).toHaveBeenCalledWith(title);
  });

  it('renders nothing from a supplied handle when nothing is remaining', async () => {
    const container = await render(
      <SessionRemainder handle={{ pending: [], statusOf: () => undefined, request: vi.fn() }} />,
    );
    expect(container.querySelector('[data-session-remainder]')).toBeNull();
  });

  it('carries a per-ref load state into the supplied outlet, so recovery is the same', async () => {
    const title = boundedRef({ kind: 'snapshot', id: '' }, ['session', 'title'], 'text', 12, 40);
    const container = await render(
      <SessionRemainder handle={{
        pending: [title],
        statusOf: () => ({ status: 'error', message: 'refused' }),
        request: vi.fn(),
      }} />,
    );
    await click(container.querySelector('[data-session-remainder-toggle]'));
    const row = container.querySelector('[data-continuation-kind="session"]');
    // A failed read offers the retry rather than a silent dead row, exactly as
    // it does inside the provider.
    expect(row?.textContent).toContain('Could not load the rest of this content');
    expect(row?.querySelector('[data-content-continuation-action]')).not.toBeNull();
  });

  it('ignores nested subagent snapshot field cuts while still recognizing root subagents array cuts', async () => {
    const nestedSummary = boundedRef({ kind: 'snapshot', id: '' }, ['subagents', 0, 'result_summary'], 'text', 1024, 4096);
    const rootRoster = boundedRef({ kind: 'snapshot', id: '' }, ['subagents'], 'array', 64, 96);
    const nestedContainer = await render(
      <TranscriptDetailProvider load={async () => false} loads={{}} contentRefs={[nestedSummary]} loadContent={async () => true}>
        <SessionRemainder />
      </TranscriptDetailProvider>,
    );
    expect(nestedContainer.querySelector('[data-session-remainder]')).toBeNull();

    const rootContainer = await render(
      <TranscriptDetailProvider load={async () => false} loads={{}} contentRefs={[nestedSummary, rootRoster]} loadContent={async () => true}>
        <SessionRemainder />
      </TranscriptDetailProvider>,
    );
    await click(rootContainer.querySelector('[data-session-remainder-toggle]'));
    expect(rootContainer.querySelector('[data-roster-reading]')).not.toBeNull();
  });
});

it('automatically completes all visible snapshot fields after one real retry and leaves hidden metadata unread', async () => {
  const source = { kind: 'snapshot' as const, id: '' };
  const title = boundedRef(source, ['session', 'title'], 'text', 3, 9);
  const cwd = boundedRef(source, ['session', 'metadata', 'cwd'], 'text', 3, 9);
  const hidden = boundedRef(source, ['session', 'metadata', 'custom_hidden'], 'text', 3, 9);
  const read = vi.fn().mockRejectedValueOnce(new Error('Fixture snapshot failure'))
    .mockImplementation(async ({ ref }: { ref: ContentRef }) => ({ ref, value: ref.offset === 3 ? 'def' : 'ghi', next: ref.offset === 3 ? { ...ref, offset: 6 } : undefined, contentRefs: [] }));
  const view = { snapshot: async () => ({ session: { id: 'test', title: 'abc', agent_config: { model: '' }, metadata: { cwd: 'abc', custom_hidden: 'abc' } }, as_of_seq: 1, epoch: 'e', in_flight_turn: null, contentRefs: [title, cwd, hidden] }), transcript: { content: read }, subscribe: () => ({ updateSessionCursor() {}, setTranscriptGrades() {}, updateTranscriptCursor() {}, restart() {}, nudge() {}, close() {} }) } as unknown as import('@kiki/klient/session-view').SessionViewFacade;
  const controller = new SessionController({} as import('@kiki/session-core/transport').SessionTransport, view, 'test', { scheduler: { schedule: callback => { callback(); return 0; }, cancel() {} } });
  await controller.open();
  function SnapshotReading() {
    const state = useSyncExternalStore(controller.subscribe, controller.getState);
    return <TranscriptDetailProvider controller={controller} load={async () => false} loads={state.detailLoads} contentRefs={state.contentRefs} sessionId="test" agentId="main"><SessionRemainder /></TranscriptDetailProvider>;
  }
  try {
    const container = await render(<SnapshotReading />);
    await act(async () => { await vi.waitFor(() => expect(controller.getState().detailLoads[contentSegmentKey(title)]?.status).toBe('error')); });
    await click(container.querySelector('[data-session-remainder-toggle]'));
    expect(container.querySelector('[data-content-continuation="error"]')).not.toBeNull();
    expect(read).toHaveBeenCalledTimes(1);
    await click(container.querySelector('[data-content-continuation-action]'));
    await act(async () => { await vi.waitFor(() => expect(controller.getState().contentRefs).toEqual([hidden])); });
    expect(read).toHaveBeenCalledTimes(5);
    expect(read.mock.calls.map(([input]) => input.ref.path)).not.toContainEqual(hidden.path);
    expect(controller.getState().session?.title).toBe('abcdefghi');
    expect(container.querySelector('[data-session-remainder]')).toBeNull();
    await act(async () => { roots.pop()!.unmount(); });
    expect(controller.contentMemoryReport().bodyBytes).toBe(0);
  } finally { controller.close(); }
});

it('a real controller-backed open tool automatically finishes both fields without a continuation click', async () => {
  const inputRef = boundedRef(FRAME_SOURCE, ['input', 'prompt'], 'text', 3, 9);
  const outputRef = boundedRef(FRAME_SOURCE, ['output'], 'text', 3, 9);
  const read = vi.fn(async ({ ref }: { ref: ContentRef }) => ({ ref, value: ref.offset === 3 ? 'def' : 'ghi', next: ref.offset === 3 ? { ...ref, offset: 6 } : undefined, contentRefs: [] }));
  const view = { snapshot: async () => ({ session: { id: 'test', title: 'Reading' }, as_of_seq: 1, epoch: 'e', in_flight_turn: null }), transcript: { content: read }, subscribe: () => ({ updateSessionCursor() {}, setTranscriptGrades() {}, updateTranscriptCursor() {}, restart() {}, nudge() {}, close() {} }) } as unknown as import('@kiki/klient/session-view').SessionViewFacade;
  const controller = new SessionController({} as import('@kiki/session-core/transport').SessionTransport, view, 'test', { scheduler: { schedule: (callback) => { callback(); return 0; }, cancel() {} } });
  await controller.open();
  controller.handleTranscript({ type: 'transcript.reset', session_id: 'test', agent_id: 'main', grade: 'delta', cursor: { seq: 1, epoch: 'e' }, coverage: { kind: 'full', hasMoreOlder: false }, snapshot: { items: [{ kind: 'turn', turnId: 't1', ordinal: 1, state: 'completed', origin: { kind: 'user' }, steps: [{ kind: 'step', turnId: 't1', stepId: 't1.1', ordinal: 1, state: 'completed', frames: [{ kind: 'tool', frameId: FRAME_SOURCE.id, toolCallId: 'call-1', name: 'ExampleTool', state: 'done', input: { prompt: 'abc' }, output: 'abc', contentRefs: [inputRef, outputRef] }] }] }], tasks: [], attachments: [], prompts: [], interactions: [], todos: [], meta: {} } });
  function AutomaticHarness() {
    const state = useSyncExternalStore(controller.subscribe, controller.getState);
    const tool = state.blocks.find((block): block is Tool => block.kind === 'tool')!;
    return <TranscriptDetailProvider controller={controller} load={async () => false} loads={state.detailLoads} contentRefs={state.contentRefs} sessionId="test" agentId="main"><ToolCard block={tool} /></TranscriptDetailProvider>;
  }
  const container = await render(<AutomaticHarness />);
  expect(read).not.toHaveBeenCalled();
  await click(container.querySelector('[data-tool] button'));
  expect(container.textContent).toContain('abc');
  await act(async () => { await vi.waitFor(() => expect(controller.getState().contentRefs).toEqual([])); });
  expect(read).toHaveBeenCalledTimes(4);
  expect(container.textContent).toContain('abcdefghi');
  expect(container.querySelector('[data-content-continuation]')).toBeNull();
  await click(container.querySelector('[data-tool] button'));
  await click(container.querySelector('[data-tool] button'));
  expect(read).toHaveBeenCalledTimes(4);
  controller.close();
});


it('cancels copy preparation without writing a late prefix or claiming success', async () => {
  const write = vi.spyOn(clipboard, 'copyTextToClipboard').mockResolvedValue(undefined);
  let finish!: (value: string) => void;
  let signal: AbortSignal | undefined;
  try {
    const container = await render(<CopyButton text="prefix" prepare={(input) => { signal = input; return new Promise((resolve) => { finish = resolve; }); }} />);
    const button = container.querySelector('button')!;
    // The control is the glyph: it carries the state in its accessible name,
    // never as a word beside the icon.
    expect(button.querySelector('svg')).not.toBeNull();
    expect(button.textContent).toBe('');
    expect(button.getAttribute('aria-label')).toBe('copy');
    await click(button);
    expect(button.getAttribute('aria-label')).toBe('Preparing to copy…');
    expect(button.getAttribute('data-copy-state')).toBe('reading');
    await click(container.querySelector('[data-copy-cancel]')!);
    await act(async () => { finish('late prefix'); });
    expect(signal?.aborted).toBe(true);
    expect(write).not.toHaveBeenCalled();
    expect(button.getAttribute('data-copy-state')).toBe('idle');
    expect(button.disabled).toBe(false);
  } finally { write.mockRestore(); }
});

it('offers a working retry after a real copy read failure without inventing a download', async () => {
  const write = vi.spyOn(clipboard, 'copyTextToClipboard').mockResolvedValue(undefined);
  const prepare = vi.fn().mockRejectedValueOnce(new Error('read failed')).mockResolvedValueOnce('complete');
  try {
    const container = await render(<CopyButton text="prefix" prepare={prepare} />);
    const button = container.querySelector('button')!;
    await click(button);
    // The failure is the one thing that must still be read: it is spoken, and
    // the tile stays pressable so the retry is the same gesture.
    expect(container.querySelector('[data-copy-failed]')?.textContent).toBe('Could not copy the full content. Try again.');
    expect(container.textContent).not.toMatch(/download/i);
    expect(button.disabled).toBe(false);
    await click(button);
    expect(write).toHaveBeenCalledWith('complete');
    expect(button.getAttribute('data-copy-state')).toBe('copied');
    expect(container.querySelector('[data-copy-failed]')).toBeNull();
  } finally { write.mockRestore(); }
});

it('names the body it copies in the tooltip, so a column of tiles stays distinguishable', async () => {
  const write = vi.spyOn(clipboard, 'copyTextToClipboard').mockResolvedValue(undefined);
  try {
    const container = await render(<section><CopyButton label="Output" text="a" /><CopyButton label="Input" text="b" /></section>);
    const tiles = [...container.querySelectorAll('button')];
    expect(tiles.map((tile) => tile.getAttribute('title'))).toEqual(['Copy Output', 'Copy Input']);
    expect(tiles.map((tile) => tile.getAttribute('aria-label'))).toEqual(['Copy Output', 'Copy Input']);
    await click(tiles[0]!);
    expect(tiles[0]!.getAttribute('data-copy-state')).toBe('copied');
    expect(tiles[0]!.querySelector('[data-icon="check"]')).not.toBeNull();
    expect(tiles[1]!.getAttribute('data-copy-state')).toBe('idle');
  } finally { write.mockRestore(); }
});


it('omits a range heading only when its caller already labels the field, keeping the standalone label and aria', async () => {
  const ref: ContentRef = { source: { kind: 'frame', id: 'f', turnId: 't1', stepId: 's1' }, path: ['output'], revision: 'heading', kind: 'text', offset: 3, total: 600_000 };
  const controller = { contentRefsFor: () => [ref], isContentRange: () => true, beginContentRead: () => ({ release() {}, retry() {} }), readContentRange: async () => 'body' } as unknown as SessionController;
  const container = await render(<TranscriptDetailProvider controller={controller} load={async () => false} loads={{}} sessionId="s" agentId="main"><section data-headed><p>Output</p><ContentContinuation source={ref.source} roots={['output']} label="Output" headingPresent /></section><section data-standalone><ContentContinuation source={ref.source} roots={['output']} label="Output" /></section></TranscriptDetailProvider>);
  expect(container.querySelectorAll('[data-headed] p')).toHaveLength(1);
  expect(container.querySelector('[data-standalone] p')?.textContent).toBe('Output');
  expect(container.querySelector('[data-headed] [aria-label="Output"]')).not.toBeNull();
});


it.each(['MemoryRead', 'MemoryWrite', 'MemorySearch', 'ExampleTool'])('%s reads structured historical fields on first expansion and retries the original ref', async (name) => {
  const reason = 'Historical reason '.repeat(80) + 'REASON_TAIL';
  const output = { items: Array.from({ length: 10 }, (_, i) => ({ id: `entry-${i}`, body: 'Recorded body '.repeat(100) + `BODY_TAIL_${i}`, status: 'archived', revision: 'old-revision' })), next_cursor: 'actual-next-page', coverage: { exhausted: false, complete: true } };
  const inputRef = boundedRef(FRAME_SOURCE, ['input', 'reason'], 'text', 3, reason.length);
  const outputRef = boundedRef(FRAME_SOURCE, ['output', 'items'], 'array', 0, 10);
  let fail = true;
  const read = vi.fn(async ({ ref }: { ref: ContentRef }) => {
    if (ref.path[0] === 'input') {
      if (fail) { fail = false; throw new Error('fixture refused'); }
      return { ref, value: reason.slice(ref.offset), contentRefs: [] };
    }
    return { ref, value: output.items.slice(ref.offset, ref.offset + 2), next: ref.offset + 2 < 10 ? { ...ref, offset: ref.offset + 2 } : undefined, contentRefs: [] };
  });
  const view = { snapshot: async () => ({ session: { id: 'test', title: 'Historical receipt' }, as_of_seq: 1, epoch: 'e', in_flight_turn: null }), transcript: { content: read }, subscribe: () => ({ updateSessionCursor() {}, setTranscriptGrades() {}, updateTranscriptCursor() {}, restart() {}, nudge() {}, close() {} }) } as unknown as import('@kiki/klient/session-view').SessionViewFacade;
  const controller = new SessionController({} as import('@kiki/session-core/transport').SessionTransport, view, 'test', { scheduler: { schedule: (callback) => { callback(); return 0; }, cancel() {} } });
  const copied = vi.spyOn(clipboard, 'copyTextToClipboard').mockResolvedValue(undefined);
  try {
    await controller.open();
    controller.handleTranscript({ type: 'transcript.reset', session_id: 'test', agent_id: 'reader', grade: 'delta', cursor: { seq: 1, epoch: 'e' }, coverage: { kind: 'full', hasMoreOlder: false }, snapshot: { items: [{ kind: 'turn', turnId: 't1', ordinal: 1, state: 'completed', origin: { kind: 'user' }, steps: [{ kind: 'step', turnId: 't1', stepId: 't1.1', ordinal: 1, state: 'completed', frames: [{ kind: 'tool', frameId: FRAME_SOURCE.id, toolCallId: 'call-1', name, state: 'done', input: { reason: reason.slice(0, 3) }, output: { ...output, items: [] }, contentRefs: [inputRef, outputRef] }] }] }], tasks: [], attachments: [], prompts: [], interactions: [], todos: [], meta: {} } });
    const subscribe = controller.subscribeAgent.bind(controller, 'reader');
    const snapshot = controller.getAgentState.bind(controller, 'reader');
    function HistoricalTool() {
      const state = useSyncExternalStore(subscribe, snapshot);
      const tool = state.blocks.find((block): block is Tool => block.kind === 'tool')!;
      return <TranscriptDetailProvider controller={controller} load={async () => false} loads={state.detailLoads} contentRefs={state.contentRefs} sessionId="test" agentId="reader"><ToolCard block={tool} agentId="reader" /></TranscriptDetailProvider>;
    }
    const container = await render(<HistoricalTool />);
    expect(read).not.toHaveBeenCalled();
    if (name === 'MemorySearch') expect(container.textContent).not.toContain('0 matches');
    await click(container.querySelector('[data-tool] button'));
    if (name === 'ExampleTool') expect(container.querySelector('[data-tool-raw-toggle]')).toBeNull();
    await act(async () => { await vi.waitFor(() => expect(container.querySelector('[data-content-continuation="error"]')).not.toBeNull()); });
    await click(container.querySelector('[data-content-continuation="error"] button'));
    await act(async () => { await vi.waitFor(() => expect(controller.getAgentState('reader').contentRefs).toEqual([])); });
    expect(container.textContent).toContain('REASON_TAIL');
    expect(container.textContent).toContain('BODY_TAIL_0');
    expect(container.textContent).toContain('old-revision');
    const virtualOutput = container.querySelector<HTMLElement>('[data-tool-record-field="output"] [data-virtual-tool-text]');
    if (virtualOutput !== null) {
      await act(async () => {
        virtualOutput.scrollTop = 900;
        virtualOutput.dispatchEvent(new Event('scroll'));
      });
    }
    expect(container.textContent).toContain('BODY_TAIL_9');
    expect(container.textContent).toContain('actual-next-page');
    expect(read.mock.calls.every(([request]) => request.ref.revision === inputRef.revision)).toBe(true);
    await click(container.querySelector('[data-tool-record-field="output"] [data-copy-state]'));
    expect(copied).toHaveBeenCalledWith(JSON.stringify(output, null, 2));
    const calls = read.mock.calls.length;
    await click(container.querySelector('[data-tool] button'));
    await click(container.querySelector('[data-tool] button'));
    const reopenedVirtual = container.querySelector<HTMLElement>('[data-tool-record-field="output"] [data-virtual-tool-text]');
    if (reopenedVirtual !== null) {
      await act(async () => {
        reopenedVirtual.scrollTop = 900;
        reopenedVirtual.dispatchEvent(new Event('scroll'));
      });
    }
    expect(container.textContent).toContain('BODY_TAIL_9');
    expect(read).toHaveBeenCalledTimes(calls);
  } finally { copied.mockRestore(); controller.close(); }
});


it('restores a range-backed write receipt action metadata from the original, retaining scope and revision', async () => {
  const output = { id: 'memory-example', title: 'Original title', scope: 'persona_workspace', owner_scope: { kind: 'persona_workspace', personaId: 'persona-example', workspaceId: 'workspace-example' }, target: { scope: 'persona_workspace', id: 'memory-example', expected_revision: 'original-revision' }, revision: 'original-revision', status: 'pending', outcome: 'pending', operation_id: 'original-operation', proposed_target: { scope: 'persona_workspace', id: 'target-example', expected_revision: 'older-revision' } };
  const ref = boundedRef(FRAME_SOURCE, ['output'], 'text', 3, 600_000);
  const copy = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(JSON.stringify(output));
  const controller = { contentRefsFor: () => [ref], isContentRange: () => true, beginContentRead: () => ({ release() {}, retry() {} }), copyToolCallField: copy, readContentRange: async () => 'original receipt range' } as unknown as SessionController;
  const block = { kind: 'tool', id: 'range-write', frameId: FRAME_SOURCE.id, turnId: FRAME_SOURCE.turnId, stepId: FRAME_SOURCE.stepId, toolCallId: 'range-write', name: 'MemoryWrite', status: 'done', argsText: '', args: { action: 'update' }, output: '{"i' } as Tool;
  const container = await render(<TranscriptDetailProvider controller={controller} load={async () => false} loads={{}} sessionId="test" agentId="reader"><ToolCard block={block} agentId="reader" /></TranscriptDetailProvider>);
  expect(copy).not.toHaveBeenCalled();
  await click(container.querySelector('[data-memory-tool-toggle]'));
  expect(container.querySelector('[data-memory-receipt-error]')).not.toBeNull();
  await click(container.querySelector('[data-memory-receipt-error] button'));
  expect(copy).toHaveBeenCalledWith('reader', 'range-write', 'output', expect.any(AbortSignal));
  expect(container.querySelector('[data-memory-tool-view]')).not.toBeNull();
  expect(container.querySelector('[data-memory-tool-undo]')).not.toBeNull();
  expect(container.querySelector('[data-memory-tool-scope]')?.getAttribute('data-memory-scope-kind')).toBe('persona_workspace');
  expect(container.textContent).toContain('Sent to the memory inbox');
  expect(container.textContent).toContain('original entry is unchanged');
  await click(container.querySelector('[data-memory-tool-toggle]'));
  await click(container.querySelector('[data-memory-tool-toggle]'));
  expect(copy).toHaveBeenCalledTimes(2);
});


it('renders a failed 9-of-17 structural read, retries to every step, and cancels on leaving the reader', async () => {
  const source = { kind: 'turn' as const, id: 't17' };
  const ref: ContentRef = { source, revision: 'fixed-seventeen', path: ['steps'], kind: 'array', offset: 8, total: 17, direction: 'backward' };
  const steps = Array.from({ length: 17 }, (_, ordinal) => ({ kind: 'step' as const, stepId: `step-${ordinal}`, turnId: source.id, ordinal, state: 'completed' as const, frames: [{ kind: 'text' as const, frameId: `frame-${ordinal}`, role: 'assistant' as const, text: `Step ${ordinal + 1}` }] }));
  const content = vi.fn<NonNullable<import('@kiki/klient/session-view').SessionViewFacade['transcript']['content']>>()
    .mockRejectedValueOnce(new Error('failed segment'))
    .mockImplementation(async ({ ref: requested }) => {
      const start = Math.max(0, requested.offset - 4);
      return { ref: requested, start, value: steps.slice(start, requested.offset), next: start === 0 ? undefined : { ...requested, offset: start }, contentRefs: [] };
    });
  const view = { snapshot: async () => ({ session: {}, in_flight_turn: null }), subscribe: () => ({ restart() {}, nudge() {}, updateSessionCursor() {}, setTranscriptGrades() {}, updateTranscriptCursor() {}, close() {} }), transcript: { content } } as unknown as import('@kiki/klient/session-view').SessionViewFacade;
  const controller = new SessionController({} as import('@kiki/session-core/transport').SessionTransport, view, 'test', { scheduler: { schedule: (callback) => { callback(); return 0; }, cancel() {} } });
  await controller.open();
  const reset = () => controller.handleTranscript({ type: 'transcript.reset', session_id: 'test', agent_id: 'main', grade: 'delta', cursor: { seq: 1, epoch: 'e' }, coverage: { kind: 'full', hasMoreOlder: false }, snapshot: { items: [{ kind: 'turn', turnId: source.id, ordinal: 1, state: 'completed', origin: { kind: 'user' }, steps: steps.slice(8), contentRefs: [ref] }], tasks: [], attachments: [], prompts: [], interactions: [], todos: [], meta: {} } });
  reset();
  function Reader() {
    const state = useSyncExternalStore(controller.subscribe, controller.getState);
    return <TranscriptDetailProvider controller={controller} load={async () => false} loads={state.detailLoads} contentRefs={state.contentRefs} sessionId="test" agentId="main"><div data-step-body>{state.blocks.filter((block) => block.kind === 'assistant').map((block) => <p key={block.id}>{block.kind === 'assistant' ? block.text : ''}</p>)}</div><ContentContinuation source={source} roots={['steps']} label="Steps" /></TranscriptDetailProvider>;
  }
  try {
    const container = await render(<Reader />);
    await act(async () => { await vi.waitFor(() => expect(container.querySelector('[data-content-continuation]')?.getAttribute('data-content-continuation')).toBe('error')); });
    expect(container.querySelector('[data-content-continuation-progress]')?.textContent).toContain('9 / 17');
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('Could not load the rest of this content.');
    await click(container.querySelector('[data-content-continuation-action]'));
    await act(async () => { await vi.waitFor(() => expect(controller.getState().contentRefs).toEqual([])); });
    expect(container.querySelector('[data-content-continuation]')).toBeNull();
    const text = container.querySelector('[data-step-body]')?.textContent ?? '';
    for (let ordinal = 1; ordinal <= 17; ordinal += 1) expect(text).toContain(`Step ${ordinal}`);
    expect(container.querySelectorAll('[data-step-body] p')).toHaveLength(17);
    expect(content).toHaveBeenCalledTimes(3);
    let settle!: (segment: import('@kiki/transcript').ContentSegment) => void;
    let signal: AbortSignal | undefined;
    content.mockImplementation((_input, options) => {
      signal = options?.signal;
      return new Promise((resolve) => { settle = resolve; });
    });
    const replacementRef = { ...ref, revision: 'replacement-seventeen' };
    await act(async () => {
      controller.handleTranscript({ type: 'transcript.reset', session_id: 'test', agent_id: 'main', grade: 'delta', cursor: { seq: 2, epoch: 'e' }, coverage: { kind: 'full', hasMoreOlder: false }, snapshot: { items: [{ kind: 'turn', turnId: source.id, ordinal: 1, state: 'completed', origin: { kind: 'user' }, steps: steps.slice(8), contentRefs: [replacementRef] }], tasks: [], attachments: [], prompts: [], interactions: [], todos: [], meta: {} } });
      await vi.waitFor(() => expect(content).toHaveBeenCalledTimes(4));
    });
    await act(async () => { roots.pop()!.unmount(); });
    expect(signal?.aborted).toBe(true);
    const before = controller.getState();
    settle({ ref: replacementRef, start: 0, value: steps.slice(0, 8), contentRefs: [] });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(controller.getState().blocks).toEqual(before.blocks);
    expect(controller.getState().contentRefs).toEqual(before.contentRefs);
  } finally { controller.close(); }
});


const CHILD_TASK_SOURCE = { kind: 'task' as const, id: 'task-1' };
const OUTPUT_TAIL_ROOTS = ['outputTail'];

it('refreshes a row that reads another agent\'s content when only that agent publishes', async () => {
  // A subagent's task body shown in the main timeline reads the child's refs
  // through the controller. Main publishes nothing that changes its own refs or
  // load states here, so only the controller's content revision can tell the
  // row that the child's field was read.
  const ref = boundedRef(TASK_SOURCE, ['outputTail'], 'text', 3, 9);
  const read = vi.fn(async ({ ref: requested }: { ref: ContentRef }) => ({ ref: requested, value: 'defghi', contentRefs: [] }));
  const view = { snapshot: async () => ({ session: { id: 'test', title: 'Reading' }, as_of_seq: 1, epoch: 'e', in_flight_turn: null }), transcript: { content: read }, subscribe: () => ({ updateSessionCursor() {}, setTranscriptGrades() {}, updateTranscriptCursor() {}, restart() {}, nudge() {}, close() {} }) } as unknown as import('@kiki/klient/session-view').SessionViewFacade;
  const controller = new SessionController({} as import('@kiki/session-core/transport').SessionTransport, view, 'test', { scheduler: { schedule: (callback) => { callback(); return 0; }, cancel() {} } });
  await controller.open();
  controller.retainAgentView('test-child', 'child', 'delta');
  controller.handleTranscript({ type: 'transcript.reset', session_id: 'test', agent_id: 'child', grade: 'delta', cursor: { seq: 1, epoch: 'e' }, coverage: { kind: 'full', hasMoreOlder: false }, snapshot: { items: [], tasks: [{ taskId: 'task-1', kind: 'shell', state: 'completed', detached: false, outputTail: 'abc', contentRefs: [ref] }], attachments: [], prompts: [], interactions: [], todos: [], meta: {} } });
  function MainTimeline() {
    const state = useSyncExternalStore(controller.subscribe, controller.getState);
    return (
      <TranscriptDetailProvider controller={controller} load={async () => false} loads={state.detailLoads} contentRefs={state.contentRefs} sessionId="test" agentId="main">
        <ContentContinuation source={CHILD_TASK_SOURCE} roots={OUTPUT_TAIL_ROOTS} callerAgentId="child" autoRead={false} label="Output" />
      </TranscriptDetailProvider>
    );
  }
  try {
    const container = await render(<MainTimeline />);
    expect(continuation(container).row()?.getAttribute('data-content-continuation')).toBe('idle');
    const mainRefs = controller.getState().contentRefs;
    await act(async () => { expect(await controller.loadContentSegment('child', ref)).toBe(true); });
    expect(controller.getState().contentRefs).toBe(mainRefs);
    expect(continuation(container).row()).toBeNull();
  } finally { controller.close(); }
});

it('counts backward structural progress from the suffix while preserving forward progress and empty windows', () => {
  const base: ContentRef = { source: { kind: 'turn', id: 'example' }, revision: 'fixed', path: ['steps'], kind: 'array', offset: 9, total: 17 };
  const translate: Parameters<typeof contentRefProgress>[1] = (_key, params) => `${params?.['shown']}/${params?.['total']}`;
  expect(contentRefProgress(base, translate)).toBe('9/17');
  expect(contentRefProgress({ ...base, direction: 'backward' }, translate)).toBe('8/17');
  expect(contentRefProgress({ ...base, direction: 'backward', offset: 17 }, translate)).toBe('0/17');
  expect(contentRefProgress({ ...base, direction: 'backward', offset: 0, total: 0 }, translate)).toBe('0/0');
});

it('upgrades a truncated ToolRecordField into ContentRangeText on frame 1 with zero loading flash', async () => {
  const preview = `FIRST_CHUNK_PREVIEW:${'A'.repeat(16_384)}`;
  const ref = boundedRef(FRAME_SOURCE, ['output'], 'text', preview.length, 600_000);
  const contentRead = vi.fn(async () => ({ ref, value: '', contentRefs: [] }));
  const view = {
    snapshot: async () => ({ session: { id: 'test', title: 'Range instant' }, as_of_seq: 1, epoch: 'e', in_flight_turn: null }),
    transcript: { content: contentRead },
    subscribe: () => ({ updateSessionCursor() {}, setTranscriptGrades() {}, updateTranscriptCursor() {}, restart() {}, nudge() {}, close() {} }),
  } as unknown as import('@kiki/klient/session-view').SessionViewFacade;
  const controller = new SessionController(
    {} as import('@kiki/session-core/transport').SessionTransport,
    view,
    'test',
    { scheduler: { schedule: (callback) => { callback(); return 0; }, cancel() {} } },
  );
  try {
    await controller.open();
    controller.handleTranscript({
      type: 'transcript.reset',
      session_id: 'test',
      agent_id: 'main',
      grade: 'delta',
      cursor: { seq: 1, epoch: 'e' },
      coverage: { kind: 'full', hasMoreOlder: false },
      snapshot: {
        items: [{
          kind: 'turn',
          turnId: 't1',
          ordinal: 1,
          state: 'completed',
          origin: { kind: 'user' },
          steps: [{
            kind: 'step',
            turnId: 't1',
            stepId: 't1.1',
            ordinal: 1,
            state: 'completed',
            frames: [{
              kind: 'tool',
              frameId: FRAME_SOURCE.id,
              toolCallId: 'call-huge-output',
              name: 'CustomLargeTool',
              state: 'done',
              input: { query: 'logs' },
              output: preview,
              contentRefs: [ref],
            }],
          }],
        }],
        tasks: [],
        attachments: [],
        prompts: [],
        interactions: [],
        todos: [],
        meta: {},
      },
    });
    expect(controller.isContentRange('main', ref)).toBe(true);
    expect(controller.peekContentRange('main', ref, 0)).toBe(preview.slice(0, 4096));
    expect(controller.peekContentRange('main', ref, 4096)).toBe(preview.slice(4096, 8192));

    function ExpandableTool() {
      const state = useSyncExternalStore(controller.subscribe, controller.getState);
      const tool = state.blocks.find((block): block is Tool => block.kind === 'tool')!;
      return (
        <TranscriptDetailProvider controller={controller} load={async () => false} loads={state.detailLoads} contentRefs={state.contentRefs} sessionId="test" agentId="main">
          <ToolCard block={tool} agentId="main" />
        </TranscriptDetailProvider>
      );
    }

    const container = await render(<ExpandableTool />);
    await click(container.querySelector('[data-tool] button'));
    const rangeView = container.querySelector('[data-content-range-text]');
    expect(rangeView).not.toBeNull();
    expect(rangeView?.querySelector('[role="status"]')).toBeNull();
    expect(rangeView?.textContent).toContain('FIRST_CHUNK_PREVIEW:');
    expect(contentRead).not.toHaveBeenCalled();

    const resolvers = new Map<number, (value: string) => void>();
    const shortPreview = 'SHORT_PREFIX_VISIBLE_IMMEDIATELY';
    const shortRef = boundedRef(FRAME_SOURCE, ['output'], 'text', shortPreview.length, 600_000);
    const readRange = vi.fn((_agentId: string, _contentRef: ContentRef, offset: number) => new Promise<string>((resolve) => { resolvers.set(offset, resolve); }));
    const mockController = {
      contentRefsFor: () => [shortRef],
      isContentRange: () => true,
      beginContentRead: () => ({ release() {}, retry() {} }),
      readContentRange: readRange,
    } as unknown as SessionController;
    const shortBlock = {
      kind: 'tool',
      id: 'tool-short-range',
      frameId: FRAME_SOURCE.id,
      turnId: FRAME_SOURCE.turnId,
      stepId: FRAME_SOURCE.stepId,
      toolCallId: 'call-short-range',
      name: 'CustomLargeTool',
      status: 'done',
      argsText: '',
      args: {},
      output: shortPreview,
    } as Tool;
    const fallbackContainer = await render(
      <TranscriptDetailProvider controller={mockController} load={async () => false} loads={{}} sessionId="test" agentId="main">
        <ToolCard block={shortBlock} agentId="main" />
      </TranscriptDetailProvider>,
    );
    await click(fallbackContainer.querySelector('[data-tool] button'));
    const fallbackRange = fallbackContainer.querySelector('[data-content-range-text]');
    expect(fallbackRange).not.toBeNull();
    const firstChunk = fallbackRange?.querySelector('[data-index="0"]');
    expect(firstChunk).not.toBeNull();
    expect(firstChunk?.querySelector('[role="status"]')).toBeNull();
    expect(firstChunk?.textContent).toContain(shortPreview);
    expect(readRange).toHaveBeenCalledWith('main', shortRef, 0, expect.any(AbortSignal));
    await act(async () => { resolvers.get(0)?.(`${shortPreview}_AND_FULL_CHUNK_0`); });
    expect(firstChunk?.textContent).toContain(`${shortPreview}_AND_FULL_CHUNK_0`);
  } finally {
    controller.close();
  }
});
