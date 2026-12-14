// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ErrorCode } from '@kiki/protocol';
import { ApiError } from '@kiki/session-core/transport';
import { createViewState, SessionController, type AgentForest, type AgentTreeNode, type SessionViewState } from '@kiki/session-core/session';
import type { SessionTransport } from '@kiki/session-core/transport';
import type { SessionViewFacade } from '@kiki/klient/session-view';
import { AgentTranscript, type AgentTranscriptSnapshot, type ContentRef, type ContentSegment, type TranscriptOperation, type TranscriptTodo } from '@kiki/transcript';
import { boundedTranscriptSnapshot, boundedTranscriptOps, boundedEntity, readContentSegment } from '../test/boundedTranscriptFixture';
import { UNKNOWN_AGENT_PANEL_METRICS } from '@kiki/session-core/session/agentPanel';
import { I18nProvider } from '../i18n';
import { AgentPanelContainer } from './AgentPanelContainer';
import { subscribeUsageFreshness } from '../lib/usageFreshness';
import type { Klient } from '@kiki/klient';

/**
 * The panel must read every agent-scoped field from the tab's OWN agent, which
 * it resolves through the session's live controller registry — never from the
 * routed `state` prop (that view belongs to whatever agent the session page is
 * showing). The harness therefore publishes a fake registry of per-agent view
 * states while the `state` prop always carries another agent's data ("routed
 * agent todo"), so a panel rendering that checklist for a different agentId is
 * caught borrowing it. `registry.holder.value = null` simulates "no live
 * connection", where nothing agent-scoped exists at all.
 */
const harness = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const agents: Record<string, unknown> = {};
  const releaseTodoRead = vi.fn();
  const retryTodoRead = vi.fn();
  const beginContentRead = vi.fn(() => ({ release: releaseTodoRead, retry: retryTodoRead }));
  const loadTranscriptEntities = vi.fn();
  const retryOpen = vi.fn();
  const resync = vi.fn();
  const getAutoCompact = vi.fn();
  const getAgentCapabilities = vi.fn();
  const getAgentPlan = vi.fn();
  const sessionUsageAccounting = vi.fn();
  const events = { on: vi.fn((_name: string, _listener: (source: { sessionId?: string; agentId?: string }) => void) => ({ ready: Promise.resolve(), dispose: vi.fn() })) };
  const klient = {
    global: { agentPanel: { read: (query: unknown, options: { signal: AbortSignal }) => getAgentCapabilities(query, options.signal) } },
    events,
    rest: { sessionUsageAccounting },
    session: (_sessionId: string) => ({
      events,
      agent: (agentId: string) => ({ getPlan: () => getAgentPlan(agentId) }),
    }),
  };
  const client = { getAutoCompact, klient };
  const controller = {
    beginContentRead,
    loadTranscriptEntities,
    retryOpen,
    resync,
    sessionId: 'session',
    getState: () => agents['main'],
    getAgentState: (agentId: string) => agents[agentId],
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    subscribeAgent: vi.fn((_agentId: string, listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; }),
    retainAgentView: vi.fn(),
    releaseAgentView: vi.fn(),
  };
  const registry = {
    add: () => undefined,
    delete: () => undefined,
    [Symbol.iterator]: () => [controller][Symbol.iterator](),
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    snapshot: () => 0,
  };
  return {
    agents,
    registry,
    beginContentRead,
    releaseTodoRead,
    retryTodoRead,
    loadTranscriptEntities,
    retryOpen,
    resync,
    subscribeAgent: controller.subscribeAgent,
    retainAgentView: controller.retainAgentView,
    releaseAgentView: controller.releaseAgentView,
    /** What the mocked `useOptionalControllerRegistry` hands back per render. */
    holder: { value: registry as unknown },
    emit: () => { for (const listener of listeners) listener(); },
    getAgentCapabilities,
    getAgentPlan,
    sessionUsageAccounting,
    getAutoCompact,
    client,
    klient,
    spaceKey: 'main',
    scopeId: 'local',
    serverId: 'server-a',
  };
});
const { getAgentCapabilities, getAgentPlan } = harness;

vi.mock('../state/connection', () => {
  const connection = () => ({
    spaceKey: harness.spaceKey,
    scopeId: harness.scopeId,
    meta: { server_id: harness.serverId },
    client: harness.client,
    klient: harness.klient,
  });
  return {
    useOptionalControllerRegistry: () => harness.holder.value,
    useConnection: connection,
    useOptionalConnection: connection,
  };
});

function viewState(overrides: Partial<SessionViewState> = {}): SessionViewState {
  return { ...createViewState('session'), loaded: true, ...overrides };
}

function todo(title: string, status = 'pending'): SessionViewState['todos'][number] {
  return { title, status };
}

/** The routed view — another agent's data, which no panel may present as its own. */
function routedState(overrides: Partial<SessionViewState> = {}): SessionViewState {
  return viewState({ todos: [todo('routed agent todo')], ...overrides });
}

function forestOf(agentIds: readonly string[]): AgentForest {
  const nodes: AgentTreeNode[] = agentIds.map((agentId) => ({
    agentId, name: agentId, label: agentId, status: 'completed', busy: false,
    toolCallCount: 0, childIds: [],
  }));
  return { roots: nodes, byId: Object.fromEntries(nodes.map((node) => [node.agentId, node])) };
}

let root: Root;
let element: HTMLDivElement;
let queryClient: QueryClient;
let offUsage: (() => void) | undefined;
beforeEach(() => {
  offUsage = undefined;
  harness.klient = { ...harness.klient };
  getAgentCapabilities.mockReset();
  getAgentPlan.mockReset();
  getAgentPlan.mockResolvedValue(null);
  harness.sessionUsageAccounting.mockReset();
  harness.sessionUsageAccounting.mockImplementation(() => new Promise(() => {}));
  harness.getAutoCompact.mockReset();
  harness.getAutoCompact.mockRejectedValue(new Error('Fixture has no compaction status'));
  harness.beginContentRead.mockClear();
  harness.releaseTodoRead.mockClear();
  harness.retryTodoRead.mockClear();
  harness.loadTranscriptEntities.mockReset();
  harness.retryOpen.mockClear();
  harness.resync.mockClear();
  harness.subscribeAgent.mockClear();
  harness.retainAgentView.mockClear();
  harness.releaseAgentView.mockClear();
  for (const agentId of Object.keys(harness.agents)) delete harness.agents[agentId];
  harness.agents['main'] = viewState();
  harness.holder.value = harness.registry;
  harness.spaceKey = 'main';
  harness.scopeId = 'local';
  harness.serverId = 'server-a';
  localStorage.setItem('kiki.locale', 'zh');
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  element = document.createElement('div');
  document.body.append(element);
  root = createRoot(element);
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});
afterEach(async () => {
  offUsage?.();
  await act(async () => root.unmount());
  queryClient.clear();
  element.remove();
});

async function flushRender() {
  for (let i = 0; i < 5; i += 1) {
    await act(async () => { await new Promise((done) => setTimeout(done, 0)); });
  }
}

async function render(agentId: string, options: {
  routed?: SessionViewState; forest?: AgentForest; visible?: boolean;
  part?: 'all' | 'work' | 'plan' | 'notes' | 'hooks' | 'usage' | 'overview' | 'profile';
  renderOverview?: Parameters<typeof AgentPanelContainer>[0]['renderOverview'];
} = {}) {
  await act(async () => root.render(<QueryClientProvider client={queryClient}><MemoryRouter><I18nProvider>
    <AgentPanelContainer state={options.routed ?? routedState()} forest={options.forest ?? forestOf([agentId])} agentId={agentId} visible={options.visible} part={options.part} renderOverview={options.renderOverview} />
  </I18nProvider></MemoryRouter></QueryClientProvider>));
  for (let i = 0; i < 5; i++) await act(async () => {
    if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0);
    else await new Promise((done) => setTimeout(done, 0));
  });
}

function todosStatus(): string | undefined {
  return element.querySelector<HTMLElement>('[data-agent-todos-status]')?.dataset['agentTodosStatus'];
}

it('observes tree metric revisions without asking for every historical agent transcript', async () => {
  getAgentCapabilities.mockResolvedValue({
    context: 'live', owner: { agent_id: 'main' }, available: true,
    targets: [], tools: [], skills: [], metrics: { main: UNKNOWN_AGENT_PANEL_METRICS },
  });
  await render('main', { part: 'overview', forest: forestOf(['main', 'child-a', 'child-b', 'child-c']) });
  expect(harness.subscribeAgent.mock.calls.every(([agentId]) => agentId === 'main')).toBe(true);
  expect(harness.retainAgentView.mock.calls.map(([, agentId]) => agentId)).toEqual(['main']);
});

it('holds its own agent at turn while shown and releases it when hidden or unmounted', async () => {
  harness.agents['child'] = viewState();
  await render('child', { part: 'work' });
  expect(harness.retainAgentView).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^agent-panel:child:/), 'child', 'turn');
  const viewId = harness.retainAgentView.mock.calls[0]?.[0] as string;
  await render('child', { part: 'work', visible: false });
  expect(harness.releaseAgentView).toHaveBeenCalledExactlyOnceWith(viewId);
  await render('child', { part: 'work' });
  expect(harness.retainAgentView).toHaveBeenCalledTimes(2);
});

it('defers agent panel reads until visible and stops reads while hidden', async () => {
  getAgentCapabilities.mockResolvedValue({
    context: 'live', owner: { agent_id: 'child' }, available: false,
    targets: [], tools: [], skills: [], metrics: {},
  });
  await render('child', { visible: false });
  expect(getAgentCapabilities).not.toHaveBeenCalled();
  await render('child', { visible: true });
  const reads = getAgentCapabilities.mock.calls.map((call) => call[0]);
  expect(reads).toHaveLength(3);
  expect(reads).toEqual(expect.arrayContaining([
    { session_id: 'session', agent_id: 'child' },
    { session_id: 'session', agent_id: 'child', metrics_only: true },
    { session_id: 'session', agent_id: 'child', metrics_settle: true, metrics_only: true, metrics_agent_ids: ['child'] },
  ]));
  await render('child', { visible: false });
  expect(getAgentCapabilities).toHaveBeenCalledTimes(3);
});

it('queries the selected identity, keeps missing billing unknown and does not reuse another agent todo', async () => {
  getAgentCapabilities.mockImplementation(async (query) => ({
    context: 'live', owner: { agent_id: query.agent_id }, available: false, targets: [], tools: [], skills: [],
    profile: { name: query.agent_id === 'main' ? 'leader' : 'researcher', source: 'definition:fixture' },
    metrics: { [query.agent_id]: UNKNOWN_AGENT_PANEL_METRICS },
  }));
  harness.agents['main'] = viewState({ todos: [todo('main private todo')] });
  harness.agents['child'] = viewState({ todos: [todo('child todo')] });
  await render('main');
  expect(element.textContent).toContain('main private todo');
  expect(element.textContent).not.toContain('routed agent todo');
  await render('child');
  expect(getAgentCapabilities).toHaveBeenLastCalledWith({ session_id: 'session', agent_id: 'child', metrics_only: true }, expect.any(AbortSignal));
  expect(getAgentCapabilities).toHaveBeenCalledWith({ session_id: 'session', agent_id: 'child' }, expect.any(AbortSignal));
  expect(element.textContent).toContain('child todo');
  expect(element.textContent).not.toContain('main private todo');
  expect(element.textContent).not.toContain('routed agent todo');
  expect(element.textContent).toContain('researcher');
  // Missing billing stays unknown: the inspector hides the row rather than
  // inventing a $0 figure.
  expect(element.textContent).not.toContain('费用');
  expect(element.textContent).not.toContain('$0');
});

it('labels forced effort, detached routes and temporary profile files', async () => {
  getAgentCapabilities.mockResolvedValue({
    context: 'live', owner: { agent_id: 'child' }, available: true, targets: [], tools: [], skills: [],
    profile: {
      name: 'temporary-reviewer', model: 'review-model', thinking_effort: 'max',
      thinking_effort_source: 'forced', route_detached: true, profile_source: 'profile-file',
    },
    metrics: { child: UNKNOWN_AGENT_PANEL_METRICS },
  });
  harness.agents['child'] = viewState();

  await render('child');

  expect(element.querySelector('[data-thinking-effort-source="forced"]')?.textContent).toBe('强制');
  expect(element.querySelector('[data-route-status="detached"]')?.textContent).toBe('路由已脱离');
  expect(element.querySelector('[data-profile-source="profile-file"]')?.textContent).toBe('临时文件');
});

it('shows dispatch policy, recommendation and advisory deviation badges, including unknown legacy fields', async () => {
  getAgentCapabilities.mockResolvedValue({
    context: 'live', owner: { agent_id: 'child' }, available: true, tools: [], skills: [],
    targets: [
      {
        profile: 'reviewer', executor: 'native', defaults_available: true,
        dispatch_policy: 'fixed', recommendation_status: 'allowed_nonpreferred', advisory_deviation: true,
      },
      {
        profile: 'preferred', executor: 'native', defaults_available: true,
        dispatch_policy: 'fixed', recommendation_status: 'preferred', advisory_deviation: false,
      },
      {
        profile: 'blocked', executor: 'native', defaults_available: true,
        dispatch_policy: 'fixed', recommendation_status: 'blocked', advisory_deviation: false,
      },
      {
        profile: 'unconfigured', executor: 'native', defaults_available: true,
        dispatch_policy: 'fixed', recommendation_status: 'unconfigured', advisory_deviation: false,
      },
      { profile: 'legacy', executor: 'native', defaults_available: true },
    ],
    profile: { name: 'caller' }, metrics: { child: UNKNOWN_AGENT_PANEL_METRICS },
  });
  harness.agents['child'] = viewState();

  await render('child');

  expect(element.querySelector('[data-dispatch-policy="fixed"]')?.textContent).toBe('由策略固定');
  expect(element.querySelector('[data-dispatch-policy="fixed"]')?.textContent).toBe('由策略固定');
  expect(element.querySelector('[data-recommendation-status="allowed_nonpreferred"]')?.textContent).toBe('允许偏离推荐名单');
  expect(element.querySelector('[data-recommendation-status="preferred"]')?.textContent).toBe('推荐目标');
  expect(element.querySelector('[data-recommendation-status="blocked"]')?.textContent).toBe('当前禁止启动');
  expect(element.querySelector('[data-recommendation-status="unconfigured"]')?.textContent).toBe('未配置推荐');
  expect(element.querySelector('[data-advisory-deviation="true"]')).not.toBeNull();
  expect(element.querySelector('[data-advisory-deviation="false"]')).not.toBeNull();
  expect(element.querySelector('[data-dispatch-policy="unknown"]')?.textContent).toBe('未报告');
  expect(element.querySelector('[data-advisory-deviation="unknown"]')?.textContent).toBe('未报告');
});

it('uses the profile policy when the caller has no dispatch targets', async () => {
  getAgentCapabilities.mockResolvedValue({
    context: 'live', owner: { agent_id: 'child' }, available: true, targets: [], tools: [], skills: [],
    profile: { name: 'general', can_spawn_subagents: false },
    metrics: { child: UNKNOWN_AGENT_PANEL_METRICS },
  });
  harness.agents['child'] = viewState();

  await render('child');

  expect(element.querySelector('[data-dispatch-policy="fixed"]')?.textContent).toBe('由策略固定');
  expect(element.querySelector('[data-dispatch-policy="unknown"]')).toBeNull();
  expect(element.querySelector('[data-recommendation-status="unknown"]')?.textContent).toBe('未报告');
});

it('reports unknown instead of the routed agent todo when the tab agent has no data', async () => {
  getAgentCapabilities.mockResolvedValue({
    context: 'live', owner: { agent_id: 'ghost' }, available: false, targets: [], tools: [], skills: [], metrics: {},
  });
  harness.agents['main'] = viewState({ todos: [todo('main private todo')] });
  await render('ghost', { forest: forestOf(['main']) });
  expect(todosStatus()).toBe('unknown');
  expect(element.querySelector('[data-agent-todo-section]')).toBeNull();
  expect(element.textContent).not.toContain('main private todo');
  expect(element.textContent).not.toContain('routed agent todo');
});

it('reports unknown rather than another agent todo when no live controller owns the session', async () => {
  getAgentCapabilities.mockResolvedValue({
    context: 'live', owner: { agent_id: 'child' }, available: false, targets: [], tools: [], skills: [], metrics: {},
  });
  harness.agents['child'] = viewState({ todos: [todo('child todo')] });
  harness.holder.value = null;
  await render('child');
  expect(todosStatus()).toBe('unknown');
  expect(element.querySelector('[data-agent-todo-section]')).toBeNull();
  expect(element.textContent).not.toContain('child todo');
  expect(element.textContent).not.toContain('routed agent todo');
});

it('keeps the loading placeholder, not another agent todo, while the tab agent state is unloaded', async () => {
  getAgentCapabilities.mockResolvedValue({
    context: 'live', owner: { agent_id: 'child' }, available: false, targets: [], tools: [], skills: [], metrics: {},
  });
  harness.agents['child'] = viewState({ loaded: false, todos: [] });
  await render('child');
  expect(todosStatus()).toBe('loading');
  expect(element.querySelector('[data-agent-todo-section]')).toBeNull();
  expect(element.textContent).not.toContain('routed agent todo');
});

it('polls on the tab agent own activity and stops once that agent settles', async () => {
  getAgentCapabilities.mockResolvedValue({ context: 'live', owner: { agent_id: 'child' }, available: true, targets: [],
    tools: [], skills: [], metrics: { child: UNKNOWN_AGENT_PANEL_METRICS } });
  harness.agents['child'] = viewState({ busy: true });
  vi.useFakeTimers();
  try {
    await render('child', { routed: routedState({ busy: false }) });
    const initial = getAgentCapabilities.mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(5_001); });
    expect(getAgentCapabilities).toHaveBeenCalledTimes(initial);
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(getAgentCapabilities.mock.calls.length).toBeGreaterThan(initial);
    harness.agents['child'] = viewState({ busy: false });
    await act(async () => { harness.emit(); });
    const settled = getAgentCapabilities.mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(getAgentCapabilities).toHaveBeenCalledTimes(settled);
  } finally {
    vi.useRealTimers();
  }
});

it('defers signature refresh while the metrics request is running instead of aborting and restarting it', async () => {
  let resolve!: (value: unknown) => void;
  getAgentCapabilities.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
  getAgentCapabilities.mockResolvedValue({ context: 'live', owner: { agent_id: 'child' }, available: true,
    targets: [], tools: [], skills: [], metrics: { child: UNKNOWN_AGENT_PANEL_METRICS } });
  harness.agents['child'] = viewState({ profile: 'first' });
  await render('child', { part: 'overview' });
  const signal = getAgentCapabilities.mock.calls[0]?.[1] as AbortSignal;
  harness.agents['child'] = viewState({ profile: 'second' });
  await act(async () => { harness.emit(); });
  harness.agents['child'] = viewState({ profile: 'third' });
  await act(async () => { harness.emit(); });
  expect(getAgentCapabilities).toHaveBeenCalledTimes(1);
  expect(signal.aborted).toBe(false);
  await act(async () => { resolve({ context: 'live', owner: { agent_id: 'child' }, available: true,
    targets: [], tools: [], skills: [], metrics: { child: UNKNOWN_AGENT_PANEL_METRICS } }); });
  await act(async () => { await new Promise((done) => setTimeout(done, 0)); });
  expect(getAgentCapabilities).toHaveBeenCalledTimes(2);
  expect(signal.aborted).toBe(false);
});

it('does not poll a settled tab agent just because the routed agent is busy', async () => {
  getAgentCapabilities.mockResolvedValue({ context: 'live', owner: { agent_id: 'child' }, available: true, targets: [],
    tools: [], skills: [], metrics: { child: UNKNOWN_AGENT_PANEL_METRICS } });
  harness.agents['child'] = viewState({ busy: false });
  vi.useFakeTimers();
  try {
    await render('child', { routed: routedState({ busy: true }) });
    const initial = getAgentCapabilities.mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(getAgentCapabilities).toHaveBeenCalledTimes(initial);
  } finally {
    vi.useRealTimers();
  }
});

it('does not keep polling a settled historical agent', async () => {
  getAgentCapabilities.mockResolvedValue({ context: 'live', owner: { agent_id: 'child' }, available: false, targets: [],
    metrics: { child: UNKNOWN_AGENT_PANEL_METRICS } });
  harness.agents['child'] = viewState({ busy: false });
  await render('child', { part: 'overview' });
  expect(getAgentCapabilities).toHaveBeenCalledTimes(1);
  vi.useFakeTimers();
  try {
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(getAgentCapabilities).toHaveBeenCalledTimes(1);
    expect(getAgentCapabilities.mock.calls.some((call) => call[0].metrics_settle === true)).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

it('reads a plan only after the tab agent is loaded, settled, and known to be in plan mode', async () => {
  getAgentCapabilities.mockResolvedValue({ context: 'persisted', owner: { agent_id: 'child' }, available: false, targets: [], tools: [], skills: [], metrics: {} });
  getAgentPlan.mockResolvedValue({ id: 'child-plan', content: '# Child plan', path: '/fixture/child/PLAN.md' });
  harness.agents['child'] = viewState({ planMode: undefined });
  await render('child', { routed: routedState({ planMode: true }) });
  expect(getAgentPlan).not.toHaveBeenCalled();
  harness.agents['child'] = viewState({ planMode: false });
  await render('child', { routed: routedState({ planMode: true }) });
  expect(getAgentPlan).not.toHaveBeenCalled();
  harness.agents['child'] = viewState({ planMode: true, loaded: false });
  await render('child');
  expect(getAgentPlan).not.toHaveBeenCalled();
  harness.agents['child'] = viewState({ planMode: true, resyncing: true });
  await render('child');
  expect(getAgentPlan).not.toHaveBeenCalled();
  harness.agents['child'] = viewState({ planMode: true });
  await render('child', { routed: routedState({ planMode: false }) });
  expect(getAgentPlan).toHaveBeenCalledExactlyOnceWith('child');
  expect(element.querySelector('[data-agent-plan]')).not.toBeNull();
});

it('keeps the current plan agent-scoped, collapsed by default, and expandable', async () => {
  getAgentCapabilities.mockResolvedValue({ context: 'live', owner: { agent_id: 'main' }, available: false, targets: [], tools: [], skills: [], metrics: { main: UNKNOWN_AGENT_PANEL_METRICS } });
  getAgentPlan.mockImplementation(async (agentId: string) => ({
    id: `${agentId}-plan`,
    content: agentId === 'main' ? '# Main plan\n- Main only' : '# Child plan\n- Child only',
    path: `/fixture/${agentId}/PLAN.md`,
  }));
  harness.agents['main'] = viewState({ planMode: true });
  harness.agents['child'] = viewState({ planMode: true });

  // The routed agent is not in plan mode; the panel's plan query must still be
  // keyed on the tab agent's own plan mode.
  await render('main', { routed: routedState({ planMode: false }) });
  const mainPlan = element.querySelector<HTMLElement>('[data-agent-plan]');
  expect(mainPlan).not.toBeNull();
  expect(mainPlan?.querySelector('button')?.getAttribute('aria-expanded')).toBe('false');
  expect(mainPlan?.textContent).not.toContain('Main only');
  await act(async () => { mainPlan?.querySelector('button')?.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  expect(element.textContent).toContain('Main only');

  await render('child', { routed: routedState({ planMode: false }) });
  expect(getAgentPlan).toHaveBeenLastCalledWith('child');
  const planQueryKey = queryClient.getQueryCache().getAll()
    .map((query) => query.queryKey)
    .find((key) => key[0] === 'agentPlan' && key[2] === 'child');
  expect(planQueryKey).toEqual(['agentPlan', 'session', 'child', true]);
  const childPlan = element.querySelector<HTMLElement>('[data-agent-plan]');
  expect(childPlan?.querySelector('button')?.getAttribute('aria-expanded')).toBe('false');
  expect(element.textContent).not.toContain('Child only');
  await act(async () => { childPlan?.querySelector('button')?.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  expect(element.textContent).toContain('Child only');
  expect(element.textContent).not.toContain('Main only');
});

it('shows a recoverable query error instead of silently presenting an empty capability catalog', async () => {
  getAgentCapabilities.mockRejectedValue(new Error('fixture unavailable'));
  harness.agents['child'] = viewState({ todos: [todo('kept local todo')] });
  await render('child');
  expect(element.querySelector('[role="alert"]')?.textContent).toContain('fixture unavailable');
  expect(element.textContent).toContain('kept local todo');
});

it('localizes known capability-query API errors', async () => {
  getAgentCapabilities.mockRejectedValue(new ApiError({
    code: ErrorCode.AGENT_PROFILE_NOT_FOUND,
    msg: 'profile missing from server',
    data: null,
  }));
  harness.agents['child'] = viewState();
  await render('child');
  expect(element.querySelector('[role="alert"]')?.textContent).toContain('无法加载 Agent 能力：找不到 Agent 配置档。');
  expect(element.querySelector('[role="alert"]')?.textContent).not.toContain('profile missing from server');
});

it('does not label main-only persisted usage as a complete agent-tree total', async () => {
  getAgentCapabilities.mockResolvedValue({
    context: 'live', owner: { agent_id: 'main' }, available: true, targets: [], tools: [], skills: [],
    metrics: { main: { ...UNKNOWN_AGENT_PANEL_METRICS, totalTokens: 120, totalCostUsd: 0.05,
      inputTokens: 100, cacheReadTokens: 68 } },
  });
  await render('main', { forest: forestOf(['main', 'child']) });
  // Only main's usage is persisted, so no tree-wide total is claimed at all.
  expect(element.querySelector('[data-tree-metrics]')?.textContent ?? '').not.toContain('整树总 Tokens');
  expect(element.querySelector('[data-tree-metrics]')?.textContent ?? '').not.toContain('整树缓存率');
  expect(element.textContent).toContain('缓存率68%');
});

it('renders cache hit rate percentage on single agent and aggregated on agent tree', async () => {
  getAgentCapabilities.mockResolvedValue({
    context: 'live',
    owner: { agent_id: 'main' },
    available: true,
    targets: [],
    tools: [],
    skills: [],
    profile: { name: 'main-agent', source: 'definition:fixture' },
    metrics: {
      main: {
        ...UNKNOWN_AGENT_PANEL_METRICS,
        inputTokens: 100,
        cacheReadTokens: 68,
        cacheWriteTokens: 10,
        totalTokens: 120,
        totalCostUsd: 0.05,
      },
      child: {
        ...UNKNOWN_AGENT_PANEL_METRICS,
        inputTokens: 200,
        cacheReadTokens: 100,
        cacheWriteTokens: 20,
        totalTokens: 250,
        totalCostUsd: 0.10,
      },
    },
  });

  await render('main', { forest: forestOf(['main', 'child']) });

  // Single agent cache rate: 68 / 100 = 68%
  expect(element.textContent).toContain('缓存率68%');

  // Tree cache rate: (68 + 100) / (100 + 200) = 168 / 300 = 56%
  const treeMetrics = element.querySelector('[data-tree-metrics]');
  expect(treeMetrics).not.toBeNull();
  expect(treeMetrics?.textContent).toContain('整树缓存率56%');
});

const notesMeta = { rev: 4, hash: 'h', writtenTurn: 12, writtenStep: 't12.3', coveredMessageId: 'msg-9', windowEpoch: 2 };

it('shows each agent its own working notes in the work part, never the routed agent\'s', async () => {
  harness.agents['main'] = viewState({ todoNotes: { goal: 'Main goal', next: 'Main next' }, todoNotesMeta: notesMeta });
  harness.agents['child'] = viewState({ todoNotes: { goal: 'Child goal' }, todoNotesMeta: { ...notesMeta, rev: 1 } });
  const routed = routedState({ todoNotes: { goal: 'Routed goal' }, todoNotesMeta: notesMeta });

  await render('main', { part: 'work', routed });
  expect(element.textContent).toContain('Main goal');
  expect(element.textContent).not.toContain('Routed goal');
  expect(element.querySelector<HTMLElement>('[data-agent-notes-state]')?.dataset['agentNotesState']).toBe('written');

  await render('child', { part: 'work', routed });
  expect(element.textContent).toContain('Child goal');
  expect(element.textContent).not.toContain('Main goal');
  expect(element.textContent).not.toContain('Routed goal');
});

it('tells a still-loading agent from one that has no notes', async () => {
  harness.agents['child'] = viewState({ loaded: false, todos: [] });
  await render('child', { part: 'work' });
  expect(element.querySelector<HTMLElement>('[data-agent-notes-state]')?.dataset['agentNotesState']).toBe('loading');
  expect(element.textContent).toContain('正在读取工作笔记…');
  expect(element.textContent).not.toContain('还没有工作笔记');

  harness.agents['child'] = viewState({ todos: [] });
  await render('child', { part: 'work' });
  expect(element.querySelector<HTMLElement>('[data-agent-notes-state]')?.dataset['agentNotesState']).toBe('empty');
  expect(element.textContent).toContain('还没有工作笔记。');
  expect(element.textContent).not.toContain('正在读取工作笔记');
});

it('settles to the empty state when the agent clears its notes', async () => {
  harness.agents['child'] = viewState({ todoNotes: { goal: 'Temporary goal' }, todoNotesMeta: notesMeta });
  await render('child', { part: 'work' });
  expect(element.textContent).toContain('Temporary goal');
  harness.agents['child'] = viewState({ todos: [] });
  await act(async () => { harness.emit(); });
  expect(element.textContent).not.toContain('Temporary goal');
  expect(element.querySelector<HTMLElement>('[data-agent-notes-state]')?.dataset['agentNotesState']).toBe('empty');
});

it('renders unknown state without a dead retry button when no live controller owns the session', async () => {
  harness.holder.value = null;
  await render('main', { part: 'work' });
  expect(element.querySelector('[data-agent-notes-section]')).not.toBeNull();
  expect(element.querySelector<HTMLElement>('[data-agent-notes-state]')?.dataset['agentNotesState']).toBe('unknown');
  expect(element.querySelector('[data-agent-notes-section] [role="status"]')?.textContent).toBe('工作笔记尚未读取');
  expect(element.querySelector('[data-agent-notes-section] button')).toBeNull();
});

it('renders unknown state for working notes when controller is live but agent state is unreported', async () => {
  delete harness.agents['unreported'];
  await render('unreported', { part: 'work' });
  expect(element.querySelector<HTMLElement>('[data-agent-notes-state]')?.dataset['agentNotesState']).toBe('unknown');
  expect(element.querySelector('[data-agent-notes-section] [role="status"]')?.textContent).toBe('工作笔记尚未读取');
});

const renderOverviewLayout = (body: React.ReactNode, scopeSwitch: React.ReactNode) => (
  <><header data-overview-test-head><h3>Overview</h3>{scopeSwitch}</header><div data-overview-test-body>{body}</div></>
);

it.each([
  ['zh', '本智能体', '全树', '整棵智能体树'],
  ['en', 'This agent', 'Tree', 'Whole tree'],
])('renders the %s short scope labels in the supplied header and keeps the scope interactive', async (locale, agentLabel, treeLabel, fullTreeLabel) => {
  localStorage.setItem('kiki.locale', locale);
  getAgentCapabilities.mockResolvedValue({
    context: 'live', owner: { agent_id: 'main' }, available: true, targets: [], tools: [], skills: [],
    metrics: {
      main: { ...UNKNOWN_AGENT_PANEL_METRICS, totalTokens: 120, totalCostUsd: 0.05 },
      child: { ...UNKNOWN_AGENT_PANEL_METRICS, totalTokens: 250, totalCostUsd: 0.10 },
    },
  });
  await render('main', { part: 'overview', forest: forestOf(['main', 'child']), renderOverview: renderOverviewLayout });
  const head = element.querySelector('[data-overview-test-head]')!;
  const agent = head.querySelector<HTMLButtonElement>('[data-usage-scope="agent"]')!;
  const tree = head.querySelector<HTMLButtonElement>('[data-usage-scope="tree"]')!;
  expect(agent.textContent).toBe(agentLabel);
  expect(tree.textContent).toBe(treeLabel);
  expect(tree.getAttribute('aria-label')).toBe(fullTreeLabel);
  expect(tree.title).toBe(fullTreeLabel);
  expect(head.querySelector('[role="radiogroup"]')?.classList.contains('min-w-0')).toBe(true);
  expect(agent.classList.contains('truncate')).toBe(true);
  expect(tree.classList.contains('shrink-0')).toBe(true);
  expect(element.querySelector('[data-overview-test-body] [role="radiogroup"]')).toBeNull();
  expect(element.querySelector('[data-overview-fact="cost"]')?.textContent).toContain('$0.05');
  const readsBeforeSwitch = getAgentCapabilities.mock.calls.length;
  await act(async () => { tree.click(); });
  expect(tree.getAttribute('aria-checked')).toBe('true');
  expect(agent.getAttribute('aria-checked')).toBe('false');
  expect(element.querySelector('[data-overview-fact="cost"]')?.textContent).toContain('$0.15');
  await act(async () => { agent.click(); });
  expect(agent.getAttribute('aria-checked')).toBe('true');
  expect(element.querySelector('[data-overview-fact="cost"]')?.textContent).toContain('$0.05');
  expect(getAgentCapabilities).toHaveBeenCalledTimes(readsBeforeSwitch);
});

const coldMetrics = {
  ...UNKNOWN_AGENT_PANEL_METRICS,
  usagePartial: true,
  costPartial: true,
  usageSource: 'persisted' as const,
};

it('retains a measured header captured before a streaming revision and a later cold header', async () => {
  let resolveHeader!: (value: unknown) => void;
  let headers = 0;
  getAgentCapabilities.mockImplementation((query: { metrics_settle?: boolean }) => {
    if (query.metrics_settle) return new Promise(() => {});
    headers += 1;
    return headers === 1 ? new Promise((resolve) => { resolveHeader = resolve; }) : Promise.resolve({ metrics: { main: coldMetrics } });
  });
  await render('main', { part: 'overview' });
  harness.agents['main'] = viewState({ usage: { total: { inputOther: 10, output: 0, inputCacheRead: 0, inputCacheCreation: 0 } } });
  await act(async () => { harness.emit(); });
  await act(async () => { resolveHeader({ metrics: { main: countedMetrics(1_200, 0.05) } }); });
  await flushRender();
  expect(element.querySelector('[data-overview-fact="tokens"]')?.textContent).toContain('1.20k');
  harness.agents['main'] = viewState({ profile: 'new-binding', usage: { total: { inputOther: 20, output: 0, inputCacheRead: 0, inputCacheCreation: 0 } } });
  await act(async () => { harness.emit(); });
  await flushRender();
  expect(headers).toBeGreaterThan(1);
  expect(element.querySelector('[data-overview-fact="tokens"]')?.textContent).toContain('1.20k');
  expect(element.querySelector('[data-metrics-counting]')).not.toBeNull();
});

it.each(['state', 'forest'] as const)('shows %s usage tokens before a cold panel settle without double-counting cache input', async (source) => {
  getAgentCapabilities.mockImplementation((query: { metrics_settle?: boolean }) => query.metrics_settle
    ? new Promise(() => {}) : Promise.resolve({ metrics: { child: coldMetrics } }));
  const usage = { total: { inputOther: 1_000, output: 200, inputCacheRead: 300, inputCacheCreation: 100 } };
  const base = forestOf(['child']);
  const forest = source === 'forest' ? { ...base, byId: { child: { ...base.byId['child']!, usage } } } : base;
  if (source === 'state') harness.agents['child'] = viewState({ usage });
  await render('child', { part: 'overview', forest });
  expect(element.querySelector('[data-overview-fact="tokens"]')?.textContent).toContain('1.60k');
  expect(element.querySelector('[data-metrics-counting]')).not.toBeNull();
});

it('derives a missing total from inclusive input and output metrics', async () => {
  getAgentCapabilities.mockResolvedValue({ metrics: { main: { ...countedMetrics(1_600, 0), totalTokens: null,
    inputTokens: 1_400, outputTokens: 200, cacheReadTokens: 300, cacheWriteTokens: 100 } } });
  await render('main', { part: 'overview' });
  expect(element.querySelector('[data-overview-fact="tokens"]')?.textContent).toContain('1.60k');
});

it('shows canonical session tokens as an incomplete tree subtotal while per-agent metrics settle', async () => {
  getAgentCapabilities.mockImplementation((query: { metrics_settle?: boolean }) => query.metrics_settle
    ? new Promise(() => {}) : Promise.resolve({ metrics: { main: coldMetrics } }));
  harness.sessionUsageAccounting.mockResolvedValue({ version: 2, subject: { session_id: 'session', scope: 'session' }, covered_at: 1,
    complete: false, freshness: 'stale', tokens: { input_other: 1_000, output: 200, input_cache_read: 300, input_cache_creation: 100 },
    tokens_unknown: false, cost_usd_estimated: 0, cost_unknown: true });
  await render('main', { part: 'overview', forest: forestOf(['main', 'child']) });
  await act(async () => { element.querySelector<HTMLButtonElement>('[data-usage-scope="tree"]')?.click(); });
  await flushRender();
  expect(harness.sessionUsageAccounting).toHaveBeenCalledWith('session', expect.objectContaining({ signal: expect.any(AbortSignal) }));
  expect(element.querySelector('[data-overview-fact="tokens"]')?.textContent).toContain('1.60k');
  expect(element.querySelector('[data-metrics-counting]')).not.toBeNull();
});

it('keeps canonical session total when a partial per-agent subset arrives and updates when the tree exceeds or covers it', async () => {
  const settles: Array<(value: unknown) => void> = [];
  getAgentCapabilities.mockImplementation((query: { metrics_settle?: boolean }) => query.metrics_settle
    ? new Promise((resolve) => { settles.push(resolve); })
    : Promise.resolve({ metrics: { main: countedMetrics(100, 0.01), child: coldMetrics } }));
  harness.sessionUsageAccounting.mockResolvedValue({
    version: 2,
    subject: { session_id: 'session', scope: 'session' },
    covered_at: 1,
    complete: true,
    freshness: 'current',
    tokens: { input_other: 10_000, output: 2_000, input_cache_read: 3_000, input_cache_creation: 1_000 },
    tokens_unknown: false,
    cost_usd_estimated: 0.08,
    cost_unknown: false,
  });
  await render('main', { part: 'overview', forest: forestOf(['main', 'child']) });
  await act(async () => { element.querySelector<HTMLButtonElement>('[data-usage-scope="tree"]')?.click(); });
  await flushRender();
  const tokenSelector = '[data-overview-fact="tokens"]';
  expect(element.querySelector(tokenSelector)?.textContent).toContain('16.0k');
  expect(element.querySelector(tokenSelector)?.textContent).not.toContain('100');
  expect(element.querySelector('[data-metrics-counting]')).not.toBeNull();
  harness.agents['child'] = viewState({ usage: { total: { inputOther: 18_000, output: 900, inputCacheRead: 0, inputCacheCreation: 0 } } });
  await act(async () => { harness.emit(); });
  await flushRender();
  expect(element.querySelector(tokenSelector)?.textContent).toContain('19.0k');
  await act(async () => {
    settles.at(-1)?.({ metrics: { child: countedMetrics(17_900, 0.06) } });
  });
  await flushRender();
  expect(element.querySelector(tokenSelector)?.textContent).toContain('18.0k');
  expect(element.querySelector('[data-metrics-counting]')).toBeNull();
});

it('paints the overview before a cold settle and then shows the completed tokens', async () => {
  let resolveSettle: ((value: unknown) => void) | undefined;
  getAgentCapabilities.mockImplementation((query: { metrics_settle?: boolean; agent_id: string }) => {
    if (query.metrics_settle === true) return new Promise((resolve) => { resolveSettle = resolve; });
    return Promise.resolve({
      context: 'live', owner: { agent_id: 'main' }, available: true, targets: [], tools: [{ name: 'read' }], skills: [],
      profile: { name: 'leader' },
      metrics: { main: coldMetrics },
    });
  });
  await render('main', { part: 'overview', forest: forestOf(['main']) });
  expect(element.querySelector('[data-usage-scope="agent"]')).not.toBeNull();
  expect(element.querySelector('[data-overview-fact="cost"]')).toBeNull();
  expect(element.querySelector('[data-overview-fact="tokens"]')).toBeNull();
  expect(getAgentCapabilities).toHaveBeenCalledTimes(2);
  expect(getAgentCapabilities.mock.calls[0]?.[0]).toEqual({ session_id: 'session', agent_id: 'main', metrics_only: true });
  expect(getAgentCapabilities.mock.calls[1]?.[0]).toEqual({
    session_id: 'session', agent_id: 'main', metrics_settle: true, metrics_only: true, metrics_agent_ids: ['main'],
  });
  await act(async () => {
    resolveSettle?.({
      context: 'live', owner: { agent_id: 'main' }, available: true, targets: [], tools: [], skills: [],
      metrics: { main: { ...UNKNOWN_AGENT_PANEL_METRICS, totalTokens: 1_200, totalCostUsd: 0.05, inputTokens: 1_000, outputTokens: 200, usagePartial: false, usageSource: 'persisted' } },
    });
  });
  await flushRender();
  expect(element.querySelector('[data-overview-fact="cost"]')?.textContent).toContain('$0.05');
  expect(element.querySelector('[data-overview-fact="tokens"]')?.textContent).toContain('1.20k');
  expect(element.querySelector('[data-usage-scope-incomplete]')).toBeNull();
});

it('settles only the missing tree agents once, then keeps the total on a local scope switch', async () => {
  let resolveSettle: ((value: unknown) => void) | undefined;
  getAgentCapabilities.mockImplementation((query: { metrics_settle?: boolean }) => {
    if (query.metrics_settle === true) return new Promise((resolve) => { resolveSettle = resolve; });
    return Promise.resolve({
      context: 'live', owner: { agent_id: 'main' }, available: true, targets: [], tools: [], skills: [],
      metrics: { main: { ...UNKNOWN_AGENT_PANEL_METRICS, totalTokens: 1_200, totalCostUsd: 0.05 } },
    });
  });
  await render('main', { part: 'overview', forest: forestOf(['main', 'child']), renderOverview: renderOverviewLayout });
  expect(settleCalls()).toEqual([]);
  await act(async () => { element.querySelector<HTMLButtonElement>('[data-usage-scope="tree"]')?.click(); });
  expect(element.querySelector('[data-usage-scope-incomplete]')).not.toBeNull();
  expect(settleCalls()).toEqual([{
    session_id: 'session', agent_id: 'main', metrics_settle: true, metrics_only: true, metrics_agent_ids: ['child'],
  }]);
  const readsAfterSwitch = getAgentCapabilities.mock.calls.length;
  await act(async () => {
    resolveSettle?.({
      context: 'live', owner: { agent_id: 'main' }, available: true, targets: [], tools: [], skills: [],
      metrics: {
        main: { ...UNKNOWN_AGENT_PANEL_METRICS, totalTokens: 1_200, totalCostUsd: 0.05 },
        child: { ...UNKNOWN_AGENT_PANEL_METRICS, totalTokens: 3_400, totalCostUsd: 0.10 },
      },
    });
  });
  await flushRender();
  expect(element.querySelector('[data-overview-tree-incomplete]')).toBeNull();
  expect(element.querySelector('[data-overview-fact="tokens"]')?.textContent).toContain('4.60k');
  expect(element.querySelector('[data-overview-fact="cost"]')?.textContent).toContain('$0.15');
  await act(async () => { element.querySelector<HTMLButtonElement>('[data-usage-scope="agent"]')?.click(); });
  await act(async () => { element.querySelector<HTMLButtonElement>('[data-usage-scope="tree"]')?.click(); });
  expect(getAgentCapabilities).toHaveBeenCalledTimes(readsAfterSwitch);
  expect(element.querySelector('[data-overview-fact="tokens"]')?.textContent).toContain('4.60k');
});

it('aborts a cold settle while hidden and resumes the missing projection on reopen', async () => {
  let settleSignal: AbortSignal | undefined;
  getAgentCapabilities.mockImplementation((query: { metrics_settle?: boolean }, signal: AbortSignal) => {
    if (query.metrics_settle === true) {
      settleSignal = signal;
      return new Promise(() => {});
    }
    return Promise.resolve({
      context: 'live', owner: { agent_id: 'main' }, available: true, targets: [], tools: [], skills: [],
      metrics: { main: coldMetrics },
    });
  });
  await render('main', { part: 'overview' });
  expect(settleSignal?.aborted).toBe(false);
  const reads = getAgentCapabilities.mock.calls.length;
  await render('main', { part: 'overview', visible: false });
  expect(settleSignal?.aborted).toBe(true);
  expect(getAgentCapabilities).toHaveBeenCalledTimes(reads);
  await render('main', { part: 'overview', visible: true });
  await flushRender();
  expect(getAgentCapabilities.mock.calls.filter((call) => call[0].metrics_settle === true)).toHaveLength(2);
  expect(settleSignal?.aborted).toBe(false);
});

it('reads the completed cache when an idle panel reopens before the header becomes stale', async () => {
  let cacheReady = false;
  getAgentCapabilities.mockImplementation((query: { metrics_settle?: boolean }) => {
    if (query.metrics_settle === true) return new Promise(() => {});
    return Promise.resolve({
      context: 'live', owner: { agent_id: 'main' }, available: true, targets: [], tools: [], skills: [],
      metrics: { main: cacheReady ? countedMetrics(1_200, 0.05) : coldMetrics },
    });
  });
  await render('main', { part: 'overview' });
  await render('main', { part: 'overview', visible: false });
  cacheReady = true;
  await render('main', { part: 'overview', visible: true });
  expect(element.querySelector('[data-overview-fact="tokens"]')?.textContent).toContain('1.20k');
  expect(element.querySelector('[data-overview-fact="cost"]')?.textContent).toContain('$0.05');
  expect(settleCalls()).toHaveLength(1);
  expect(getAgentCapabilities.mock.calls.filter((call) => call[0].metrics_settle !== true)).toHaveLength(2);
});

it('does not publish a delayed header from a previous connection scope or server', async () => {
  const pending: Array<(value: unknown) => void> = [];
  getAgentCapabilities.mockImplementation(() => new Promise((resolve) => { pending.push(resolve); }));
  await render('main', { part: 'overview' });
  harness.spaceKey = 'other';
  harness.scopeId = 'remote';
  await render('main', { part: 'overview' });
  await act(async () => {
    pending[0]?.({
      context: 'live', owner: { agent_id: 'main' }, available: true, targets: [], tools: [], skills: [],
      metrics: { main: countedMetrics(1_200, 0.05) },
    });
  });
  await flushRender();
  expect(element.querySelector('[data-overview-fact="cost"]')).toBeNull();
  expect(settleCalls()).toHaveLength(0);
  await act(async () => {
    pending.at(-1)?.({
      context: 'live', owner: { agent_id: 'main' }, available: true, targets: [], tools: [], skills: [],
      metrics: { main: countedMetrics(4_800, 0.20) },
    });
  });
  await flushRender();
  expect(element.querySelector('[data-overview-fact="cost"]')?.textContent).toContain('$0.20');
  expect(element.textContent).not.toContain('$0.05');
});

it('does not leak delayed header or settle across server changes in the same scope and does not refetch on same-server rerender', async () => {
  const pendingHeader: Array<(value: unknown) => void> = [];
  const pendingSettle: Array<(value: unknown) => void> = [];
  getAgentCapabilities.mockImplementation((query: { metrics_settle?: boolean }) => {
    if (query.metrics_settle === true) return new Promise((resolve) => { pendingSettle.push(resolve); });
    return new Promise((resolve) => { pendingHeader.push(resolve); });
  });

  // Server A under scope 'local'
  harness.spaceKey = 'main';
  harness.scopeId = 'local';
  harness.serverId = 'server-a';
  await render('main', { part: 'overview' });
  expect(pendingHeader).toHaveLength(1);

  // Switch to Server B under the SAME scope ('local')
  harness.serverId = 'server-b';
  await render('main', { part: 'overview' });
  expect(pendingHeader).toHaveLength(2);

  // Server A's delayed header returns with $0.05
  await act(async () => {
    pendingHeader[0]?.({
      context: 'live', owner: { agent_id: 'main' }, available: true, targets: [], tools: [], skills: [],
      metrics: { main: countedMetrics(1_200, 0.05) },
    });
  });
  await flushRender();
  // Must NOT display Server A's figure on Server B
  expect(element.querySelector('[data-overview-fact="cost"]')).toBeNull();
  expect(element.textContent).not.toContain('$0.05');

  // Server B's header returns with cold placeholder
  await act(async () => {
    pendingHeader[1]?.({
      context: 'live', owner: { agent_id: 'main' }, available: true, targets: [], tools: [], skills: [],
      metrics: { main: coldMetrics },
    });
  });
  await flushRender();
  expect(pendingSettle).toHaveLength(1);

  // Server B's settle completes with $0.20
  await act(async () => {
    pendingSettle[0]?.({
      context: 'live', owner: { agent_id: 'main' }, available: true, targets: [], tools: [], skills: [],
      metrics: { main: countedMetrics(4_800, 0.20) },
    });
  });
  await flushRender();
  expect(element.querySelector('[data-overview-fact="cost"]')?.textContent).toContain('$0.20');

  // Same-server re-render with client wrapper recreation should NOT re-trigger reads
  const headerCallsBefore = pendingHeader.length;
  const settleCallsBefore = pendingSettle.length;
  await render('main', { part: 'overview' });
  await flushRender();
  expect(pendingHeader).toHaveLength(headerCallsBefore);
  expect(pendingSettle).toHaveLength(settleCallsBefore);
  expect(element.querySelector('[data-overview-fact="cost"]')?.textContent).toContain('$0.20');
});

it('keeps live usage visible when an old settle is discarded during its initial flight', async () => {
  const pending: Array<(value: unknown) => void> = [];
  getAgentCapabilities.mockImplementation((query: { metrics_settle?: boolean }) => {
    if (query.metrics_settle === true) return new Promise((resolve) => { pending.push(resolve); });
    return Promise.resolve({
      context: 'live', owner: { agent_id: 'main' }, available: true, targets: [], tools: [], skills: [],
      metrics: { main: coldMetrics },
    });
  });
  await render('main', { part: 'overview' });
  harness.agents['main'] = viewState({ usage: { total: { inputOther: 2_000, output: 400, inputCacheRead: 0, inputCacheCreation: 0 } } });
  await act(async () => { harness.emit(); });
  await flushRender();
  expect(settleCalls()).toHaveLength(2);
  await act(async () => {
    pending[0]?.({
      context: 'live', owner: { agent_id: 'main' }, available: true, targets: [], tools: [], skills: [],
      metrics: { main: countedMetrics(1_200, 0.05) },
    });
  });
  await flushRender();
  expect(element.querySelector('[data-overview-fact="tokens"]')?.textContent).toContain('2.40k');
  expect(element.querySelector('[data-metrics-counting]')).not.toBeNull();
  await act(async () => {
    pending[1]?.({
      context: 'live', owner: { agent_id: 'main' }, available: true, targets: [], tools: [], skills: [],
      metrics: { main: countedMetrics(2_400, 0.08) },
    });
  });
  await flushRender();
  expect(element.querySelector('[data-overview-fact="tokens"]')?.textContent).toContain('2.40k');
  expect(settleCalls()).toHaveLength(2);
});

it('recovers a failed settle from the existing retry without polling the wire', async () => {
  let settleAttempt = 0;
  getAgentCapabilities.mockImplementation((query: { metrics_settle?: boolean }) => {
    if (query.metrics_settle === true) {
      settleAttempt += 1;
      if (settleAttempt === 1) return Promise.reject(new Error('scan failed'));
      return Promise.resolve({
        context: 'live', owner: { agent_id: 'main' }, available: true, targets: [], tools: [], skills: [],
        metrics: { main: { ...UNKNOWN_AGENT_PANEL_METRICS, totalTokens: 1_200, totalCostUsd: 0.05, usagePartial: false, usageSource: 'persisted' } },
      });
    }
    return Promise.resolve({
      context: 'live', owner: { agent_id: 'main' }, available: true, targets: [], tools: [], skills: [],
      profile: { name: 'leader' },
      metrics: { main: coldMetrics },
    });
  });
  await render('main', { part: 'overview' });
  const failed = element.querySelector<HTMLButtonElement>('[data-metrics-settle-error] button');
  expect(failed?.textContent).toBe('重试');
  expect(element.querySelector('[data-usage-scope="agent"]')).not.toBeNull();
  await act(async () => { failed?.click(); });
  await flushRender();
  expect(element.querySelector('[data-overview-fact="cost"]')?.textContent).toContain('$0.05');
  expect(element.querySelector('[data-metrics-settle-error]')).toBeNull();
  vi.useFakeTimers();
  try {
    const reads = getAgentCapabilities.mock.calls.filter((call) => call[0].metrics_settle === true).length;
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(getAgentCapabilities.mock.calls.filter((call) => call[0].metrics_settle === true)).toHaveLength(reads);
  } finally {
    vi.useRealTimers();
  }
});

function settleCalls(): unknown[] {
  return getAgentCapabilities.mock.calls.filter((call) => call[0].metrics_settle === true).map((call) => call[0]);
}

function countedMetrics(totalTokens: number, totalCostUsd: number) {
  return {
    ...UNKNOWN_AGENT_PANEL_METRICS,
    totalTokens,
    totalCostUsd,
    inputTokens: totalTokens,
    outputTokens: 0,
    usagePartial: false,
    usageSource: 'persisted' as const,
  };
}

it('updates a settled agent when its usage grows and does not scan an unchanged source', async () => {
  const pending: Array<(value: unknown) => void> = [];
  let headerTokens = 0;
  let headerComplete = false;
  getAgentCapabilities.mockImplementation((query: { metrics_settle?: boolean }) => {
    if (query.metrics_settle === true) return new Promise((resolve) => { pending.push(resolve); });
    return Promise.resolve({
      context: 'live', owner: { agent_id: 'main' }, available: true, targets: [], tools: [], skills: [],
      profile: { name: 'leader' },
      metrics: headerComplete
        ? { main: countedMetrics(headerTokens, 0.2) }
        : { main: coldMetrics },
    });
  });
  await render('main', { part: 'overview', forest: forestOf(['main']) });
  expect(settleCalls()).toEqual([
    { session_id: 'session', agent_id: 'main', metrics_settle: true, metrics_only: true, metrics_agent_ids: ['main'] },
  ]);
  pending[0]?.({
    context: 'live', owner: { agent_id: 'main' }, available: true, targets: [], tools: [], skills: [],
    metrics: { main: countedMetrics(1_200, 0.05) },
  });
  await flushRender();
  expect(element.querySelector('[data-overview-fact="tokens"]')?.textContent).toContain('1.20k');

  harness.agents['main'] = {
    ...harness.agents['main'] as object,
    usage: { total: { inputOther: 2_000, output: 400, inputCacheRead: 0, inputCacheCreation: 0 } },
  };
  await act(async () => { harness.emit(); });
  await flushRender();
  expect(settleCalls()).toEqual([
    { session_id: 'session', agent_id: 'main', metrics_settle: true, metrics_only: true, metrics_agent_ids: ['main'] },
    { session_id: 'session', agent_id: 'main', metrics_settle: true, metrics_only: true, metrics_agent_ids: ['main'] },
  ]);
  pending[1]?.({
    context: 'live', owner: { agent_id: 'main' }, available: true, targets: [], tools: [], skills: [],
    metrics: { main: countedMetrics(2_400, 0.08) },
  });
  await flushRender();
  expect(element.querySelector('[data-overview-fact="tokens"]')?.textContent).toContain('2.40k');
  expect(element.querySelector('[data-overview-fact="cost"]')?.textContent).toContain('$0.08');

  const afterUsage = settleCalls().length;
  headerComplete = true;
  headerTokens = 9_000;
  harness.agents['main'] = { ...harness.agents['main'] as object, profile: 'leader-2' };
  await act(async () => { harness.emit(); });
  await flushRender();
  expect(element.querySelector('[data-overview-fact="tokens"]')?.textContent).toContain('9.00k');
  expect(element.querySelector('[data-overview-fact="cost"]')?.textContent).toContain('$0.20');
  vi.useFakeTimers();
  try {
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    await act(async () => { element.querySelector<HTMLButtonElement>('[data-usage-scope="tree"]')?.click(); });
    await act(async () => { element.querySelector<HTMLButtonElement>('[data-usage-scope="agent"]')?.click(); });
    expect(settleCalls()).toHaveLength(afterUsage);
  } finally {
    vi.useRealTimers();
  }
});

it('refreshes only the agent whose roster usage changed and keeps the scope local', async () => {
  const pending: Array<(value: unknown) => void> = [];
  getAgentCapabilities.mockImplementation((query: { metrics_settle?: boolean }) => {
    if (query.metrics_settle === true) return new Promise((resolve) => { pending.push(resolve); });
    return Promise.resolve({
      context: 'live', owner: { agent_id: 'main' }, available: true, targets: [], tools: [], skills: [],
      metrics: { main: countedMetrics(1_200, 0.05) },
    });
  });
  const forest = forestOf(['main', 'child']);
  await render('main', { part: 'overview', forest, renderOverview: renderOverviewLayout });
  expect(settleCalls()).toEqual([]);
  await act(async () => { element.querySelector<HTMLButtonElement>('[data-usage-scope="tree"]')?.click(); });
  expect(settleCalls()[0]).toMatchObject({ metrics_agent_ids: ['child'] });
  pending[0]?.({
    context: 'live', owner: { agent_id: 'main' }, available: true, targets: [], tools: [], skills: [],
    metrics: { main: countedMetrics(1_200, 0.05), child: countedMetrics(3_400, 0.10) },
  });
  await flushRender();
  await act(async () => { element.querySelector<HTMLButtonElement>('[data-usage-scope="tree"]')?.click(); });
  expect(element.querySelector('[data-overview-fact="tokens"]')?.textContent).toContain('4.60k');
  const reads = settleCalls().length;
  const child = forest.byId['child'];
  if (child === undefined) throw new Error('missing child');
  const next = {
    ...forest,
    byId: {
      ...forest.byId,
      child: { ...child, usage: { total: { inputOther: 0, output: 10, inputCacheRead: 0, inputCacheCreation: 0 } } },
    },
  };
  await render('main', { part: 'overview', forest: next, renderOverview: renderOverviewLayout });
  expect(settleCalls()).toHaveLength(reads + 1);
  expect(settleCalls().at(-1)).toMatchObject({ metrics_agent_ids: ['child'] });
  pending[1]?.({
    context: 'live', owner: { agent_id: 'main' }, available: true, targets: [], tools: [], skills: [],
    metrics: { child: countedMetrics(5_000, 0.20) },
  });
  await flushRender();
  expect(element.querySelector('[data-overview-fact="tokens"]')?.textContent).toContain('6.20k');
  expect(element.querySelector('[data-overview-fact="cost"]')?.textContent).toContain('$0.25');
  expect(settleCalls()).toHaveLength(reads + 1);
  const withGrand = forestOf(['main', 'child', 'grand']);
  const grown = { ...withGrand, byId: { ...withGrand.byId, child: next.byId['child']! } };
  await render('main', { part: 'overview', forest: grown, renderOverview: renderOverviewLayout });
  expect(settleCalls()).toHaveLength(reads + 2);
  expect(settleCalls().at(-1)).toMatchObject({ metrics_agent_ids: ['grand'] });
});

it('reads Standard main only until tree demand, then keeps 1210 rows and continues only the unpublished child', async () => {
  const ids = ['main', 'active', ...Array.from({ length: 1208 }, (_, i) => `history-${i}`)];
  const forest = forestOf(ids);
  const pending: Array<(value: unknown) => void> = [];
  let headerPartial = false;
  getAgentCapabilities.mockImplementation((query: { metrics_settle?: boolean }) => {
    if (query.metrics_settle) return new Promise((resolve) => { pending.push(resolve); });
    return Promise.resolve({ metrics: { main: { ...countedMetrics(headerPartial ? 1 : 100, 0), usageComplete: !headerPartial, usagePartial: headerPartial } } });
  });
  await render('main', { part: 'overview', forest });
  expect(settleCalls()).toEqual([]);
  expect(element.querySelector('[data-agent-usage] [data-overview-fact="tokens"]')?.textContent).toContain('100');
  await act(async () => { element.querySelector<HTMLButtonElement>('[data-usage-scope="tree"]')?.click(); });
  expect(settleCalls()).toEqual([expect.objectContaining({ metrics_agent_ids: ids.filter((id) => id !== 'main').toSorted() })]);
  pending[0]?.({ metrics: Object.fromEntries(ids.filter((id) => id !== 'main').map((id) => [id, {
    ...countedMetrics(id === 'active' ? 20 : 1, 0), usageComplete: id !== 'active', usagePartial: id === 'active',
  }])) });
  await flushRender();
  expect(settleCalls()).toHaveLength(2);
  expect(settleCalls().at(-1)).toMatchObject({ metrics_agent_ids: ['active'] });
  expect(element.querySelector('[data-tree-metrics] [data-overview-fact="tokens"]')?.getAttribute('title')).toBe('1,328');
  expect(element.querySelector('[data-metrics-counting]')).not.toBeNull();
  pending[1]?.({ metrics: { active: { ...countedMetrics(20, 0), usageComplete: true } } });
  await flushRender();
  expect(element.querySelector('[data-metrics-counting]')).toBeNull();
  headerPartial = true;
  harness.agents['main'] = viewState({ profile: 'changed' });
  await act(async () => { harness.emit(); });
  await flushRender();
  expect(element.querySelector('[data-tree-metrics] [data-overview-fact="tokens"]')?.getAttribute('title')).toBe('1,328');
  expect(settleCalls()).toHaveLength(2);
  const statusOnly = { ...forest, byId: { ...forest.byId, active: { ...forest.byId['active']!, busy: true, status: 'running' as const } } };
  await render('main', { part: 'overview', forest: statusOnly });
  expect(settleCalls()).toHaveLength(2);
  offUsage = subscribeUsageFreshness(harness.klient as unknown as Klient, queryClient);
  await flushRender();
  const emitUsage = harness.klient.events.on.mock.calls.findLast(([name]) => name === 'usage.settled')![1];
  await act(async () => { emitUsage({ sessionId: 'elsewhere', agentId: 'active' }); emitUsage({}); });
  expect(settleCalls()).toHaveLength(2);
  await act(async () => { emitUsage({ sessionId: 'session', agentId: 'active' }); });
  expect(settleCalls()).toHaveLength(3);
  expect(settleCalls().at(-1)).toMatchObject({ metrics_agent_ids: ['active'] });
  expect(element.querySelector('[data-metrics-counting]')).not.toBeNull();
  pending[2]?.({ metrics: { active: { ...countedMetrics(23, 0), usageComplete: true } } });
  await flushRender();
  expect(element.querySelector('[data-tree-metrics] [data-overview-fact="tokens"]')?.getAttribute('title')).toBe('1,331');
  expect(element.querySelector('[data-metrics-counting]')).toBeNull();
  await act(async () => { element.querySelector<HTMLButtonElement>('[data-usage-scope="agent"]')?.click(); });
  await act(async () => { element.querySelector<HTMLButtonElement>('[data-usage-scope="tree"]')?.click(); });
  expect(settleCalls()).toHaveLength(3);
});

it('settles known agents before roster continuation and retains the complete prefix', async () => {
  const ref = { source: { kind: 'snapshot' as const, id: '' }, path: ['subagents'], kind: 'array' as const, offset: 2, total: 1209, revision: 'roster' };
  harness.agents['main'] = viewState({ contentRefs: [ref] });
  getAgentCapabilities.mockImplementation((query: { metrics_settle?: boolean; metrics_agent_ids?: string[] }) => Promise.resolve({ metrics: query.metrics_settle
    ? Object.fromEntries(query.metrics_agent_ids!.map((id) => [id, { ...countedMetrics(1, 0), usageComplete: true }]))
    : { main: { ...countedMetrics(100, 0), usageComplete: true } } }));
  await render('main', { part: 'overview', forest: forestOf(['main', 'child-1', 'child-2']) });
  await act(async () => { element.querySelector<HTMLButtonElement>('[data-usage-scope="tree"]')?.click(); });
  await flushRender();
  expect(settleCalls()).toHaveLength(1);
  expect(settleCalls()[0]).toMatchObject({ metrics_agent_ids: ['child-1', 'child-2'] });
  expect(element.querySelector('[data-metrics-counting]')).toBeNull();
  harness.agents['main'] = viewState();
  await render('main', { part: 'overview', forest: forestOf(['main', ...Array.from({ length: 1209 }, (_, i) => `child-${i}`)]) });
  expect(settleCalls()).toHaveLength(2);
  expect((settleCalls()[1] as { metrics_agent_ids: string[] }).metrics_agent_ids).toHaveLength(1207);
  expect(element.querySelector('[data-tree-metrics] [data-overview-fact="tokens"]')?.getAttribute('title')).toBe('1,309');
});

it('does not keep the previous agent or space totals, or its retry', async () => {
  const pending: Array<(value: unknown) => void> = [];
  let failMain = true;
  getAgentCapabilities.mockImplementation((query: { metrics_settle?: boolean; agent_id: string }) => {
    if (query.metrics_settle === true) {
      if (query.agent_id === 'main' && failMain) return Promise.reject(new Error('scan failed'));
      return new Promise((resolve) => { pending.push(resolve); });
    }
    if (query.agent_id === 'child') {
      return Promise.resolve({
        context: 'live', owner: { agent_id: 'child' }, available: true, targets: [], tools: [], skills: [],
        metrics: { child: coldMetrics },
      });
    }
    return Promise.resolve({
      context: 'live', owner: { agent_id: 'main' }, available: true, targets: [], tools: [], skills: [],
      metrics: { main: coldMetrics },
    });
  });
  await render('main', { part: 'overview' });
  expect(element.querySelector('[data-metrics-settle-error] button')?.textContent).toBe('重试');
  const mainSettles = settleCalls().length;
  await render('child', { part: 'overview' });
  expect(element.querySelector('[data-overview-fact="cost"]')).toBeNull();
  expect(element.querySelector('[data-metrics-settle-error]')).toBeNull();
  expect(settleCalls().filter((call) => (call as { agent_id: string }).agent_id === 'main')).toHaveLength(mainSettles);
  expect(element.textContent).not.toContain('$0.05');

  failMain = false;
  await render('main', { part: 'overview' });
  await flushRender();
  pending.at(-1)?.({
    context: 'live', owner: { agent_id: 'main' }, available: true, targets: [], tools: [], skills: [],
    metrics: { main: countedMetrics(1_200, 0.05) },
  });
  await flushRender();
  expect(element.querySelector('[data-overview-fact="cost"]')?.textContent).toContain('$0.05');
  harness.spaceKey = 'other';
  await render('main', { part: 'overview' });
  expect(element.querySelector('[data-overview-fact="cost"]')).toBeNull();
  expect(element.textContent).not.toContain('$0.05');
});

it('paints this agent, the whole tree, and a roster update from the current overview', async () => {
  const pending: Array<(value: unknown) => void> = [];
  getAgentCapabilities.mockImplementation((query: { metrics_settle?: boolean }) => {
    if (query.metrics_settle === true) return new Promise((resolve) => { pending.push(resolve); });
    return Promise.resolve({
      context: 'live', owner: { agent_id: 'main' }, available: true, targets: [], tools: [], skills: [],
      metrics: { main: countedMetrics(1_200, 0.05) },
    });
  });
  const forest = forestOf(['main', 'child']);
  await render('main', { part: 'overview', forest, renderOverview: renderOverviewLayout });
  expect(settleCalls()).toEqual([]);
  expect(element.querySelector('[data-usage-scope="agent"]')?.getAttribute('aria-checked')).toBe('true');
  expect(element.querySelector('[data-overview-fact="cost"]')?.textContent).toContain('$0.05');
  expect(element.querySelector('[data-overview-fact="tokens"]')?.textContent).toContain('1.20k');
  const agentHtml = element.innerHTML;
  await act(async () => { element.querySelector<HTMLButtonElement>('[data-usage-scope="tree"]')?.click(); });
  pending[0]?.({ metrics: { child: countedMetrics(3_400, 0.10) } });
  await flushRender();
  expect(element.querySelector('[data-usage-scope="tree"]')?.getAttribute('aria-checked')).toBe('true');
  expect(element.querySelector('[data-overview-fact="tokens"]')?.textContent).toContain('4.60k');
  expect(element.querySelector('[data-overview-fact="cost"]')?.textContent).toContain('$0.15');
  const treeHtml = element.innerHTML;
  const child = forest.byId['child'];
  if (child === undefined) throw new Error('missing child');
  await render('main', { part: 'overview', renderOverview: renderOverviewLayout, forest: {
    ...forest,
    byId: { ...forest.byId, child: { ...child, usage: { total: { inputOther: 0, output: 10, inputCacheRead: 0, inputCacheCreation: 0 } } } },
  } });
  pending[1]?.({
    context: 'live', owner: { agent_id: 'main' }, available: true, targets: [], tools: [], skills: [],
    metrics: { child: countedMetrics(5_000, 0.20) },
  });
  await flushRender();
  expect(element.querySelector('[data-overview-fact="tokens"]')?.textContent).toContain('6.20k');
  expect(settleCalls().at(-1)).toMatchObject({ metrics_agent_ids: ['child'] });
  const updatedHtml = element.innerHTML;

  const { chromium } = await import('playwright');
  const { existsSync } = await import('node:fs');
  const { mkdir, readdir } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const assets = [join(process.cwd(), 'apps', 'kiki-gui', 'dist', 'assets'), join(process.cwd(), 'dist', 'assets')].find((dir) => existsSync(dir));
  if (assets === undefined) throw new Error('compiled gui stylesheet is missing');
  const cssName = (await readdir(assets)).find((name) => name.startsWith('index-') && name.endsWith('.css'));
  if (cssName === undefined) throw new Error(`no compiled stylesheet in ${assets}`);
  const { tmpdir } = await import('node:os');
  const out = join(process.env['TEMP'] ?? tmpdir(), 'kiki-overview-settle');
  await mkdir(out, { recursive: true });
  const browser = await chromium.launch();
  try {
    for (const [name, html] of [['agent', agentHtml], ['tree', treeHtml], ['updated', updatedHtml]] as const) {
      const page = await browser.newPage({ viewport: { width: 440, height: 320 }, deviceScaleFactor: 2 });
      await page.setContent(
        `<!doctype html><html data-theme="light"><head><meta charset="utf-8"></head>`
        + `<body class="bg-canvas text-ink"><div style="width:380px;padding:18px">${html}</div></body></html>`,
      );
      await page.addStyleTag({ path: join(assets, cssName) });
      await page.screenshot({ path: join(out, `${name}.png`) });
      await page.close();
    }
  } finally {
    await browser.close();
  }
}, 30_000);

it('keeps the supplied overview header without a scope switch for children without subtrees', async () => {
  getAgentCapabilities.mockResolvedValue({
    context: 'live', owner: { agent_id: 'child' }, available: true, targets: [], tools: [], skills: [], metrics: {},
  });
  await render('child', { part: 'overview', renderOverview: renderOverviewLayout });
  expect(element.querySelector('[data-overview-test-head] h3')).not.toBeNull();
  expect(element.querySelector('[role="radiogroup"]')).toBeNull();
});

it('keeps the tree scope standing on main even when it has no children', async () => {
  // Main alone: there is nothing to sum, but the control is the standing scope
  // of these figures and must not blink out on a cold open.
  getAgentCapabilities.mockResolvedValue({
    context: 'live', owner: { agent_id: 'main' }, available: true, targets: [], tools: [], skills: [],
    metrics: { main: { ...UNKNOWN_AGENT_PANEL_METRICS, totalTokens: 1_200, totalCostUsd: 0.05 } },
  });
  await render('main', { part: 'overview', forest: forestOf(['main']), renderOverview: renderOverviewLayout });
  const head = element.querySelector('[data-overview-test-head]')!;
  const agent = head.querySelector<HTMLButtonElement>('[data-usage-scope="agent"]')!;
  const tree = head.querySelector<HTMLButtonElement>('[data-usage-scope="tree"]')!;
  expect(agent).not.toBeNull();
  expect(tree).not.toBeNull();
  expect(tree.disabled).toBe(false);
  // A one-agent tree is fully counted: the total really is main's own, so
  // nothing is marked incomplete and no caveat is printed.
  expect(tree.hasAttribute('data-usage-scope-incomplete')).toBe(false);
  expect(element.querySelector('[data-overview-tree-incomplete]')).toBeNull();
  await act(async () => { tree.click(); });
  expect(element.querySelector('[data-tree-metrics]')).not.toBeNull();
  expect(element.querySelector('[data-overview-fact="cost"]')?.textContent).toContain('$0.05');
});

it('marks the tree scope incomplete with a quiet icon while a child has not reported', async () => {
  // The cold-open case the rail used to hide: a child exists in the forest but
  // the server has sent no metrics row for it. The switch stays, the summed
  // numbers are marked partial, and the status stays on a quiet icon.
  getAgentCapabilities.mockResolvedValue({
    context: 'live', owner: { agent_id: 'main' }, available: true, targets: [], tools: [], skills: [],
    metrics: { main: { ...UNKNOWN_AGENT_PANEL_METRICS, totalTokens: 1_200, totalCostUsd: 0.05 } },
  });
  await render('main', { part: 'overview', forest: forestOf(['main', 'child']), renderOverview: renderOverviewLayout });
  const tree = () => element.querySelector<HTMLButtonElement>('[data-overview-test-head] [data-usage-scope="tree"]')!;
  expect(tree().hasAttribute('data-usage-scope-incomplete')).toBe(false);
  expect(tree().disabled).toBe(false);
  // Switching to the tree changes the scope and keeps the partial state on the
  // compact status icon. The sum is the real one over the agents that reported.
  await act(async () => { tree().click(); });
  expect(tree().getAttribute('aria-checked')).toBe('true');
  expect(tree().hasAttribute('data-usage-scope-incomplete')).toBe(true);
  expect(tree().title).toContain('整棵树部分统计');
  expect(tree().querySelector('[data-icon="partial"]')).not.toBeNull();
  const counting = element.querySelector<HTMLElement>('[data-metrics-counting]');
  expect(counting?.getAttribute('aria-label')).toBe('统计中');
  expect(counting?.textContent).toBe('');
  expect(element.querySelector('[data-tree-metrics]')).not.toBeNull();
  expect(element.querySelector('[data-overview-fact="tokens"]')?.textContent).toContain('1.20k');
  // Back on the agent scope the caveat is gone and the real count returns.
  await act(async () => { element.querySelector<HTMLButtonElement>('[data-usage-scope="agent"]')!.click(); });
  expect(element.querySelector('[data-overview-tree-incomplete]')).toBeNull();
  expect(element.querySelector('[data-agent-usage]')).not.toBeNull();
});

it('shows the tree total when every agent has reported, and no caveat', async () => {
  // The positive case: a full metrics map really is summed and really switches.
  getAgentCapabilities.mockResolvedValue({
    context: 'live', owner: { agent_id: 'main' }, available: true, targets: [], tools: [], skills: [],
    metrics: {
      main: { ...UNKNOWN_AGENT_PANEL_METRICS, totalTokens: 1_200, totalCostUsd: 0.05 },
      child: { ...UNKNOWN_AGENT_PANEL_METRICS, totalTokens: 3_400, totalCostUsd: 0.10 },
    },
  });
  await render('main', { part: 'overview', forest: forestOf(['main', 'child']), renderOverview: renderOverviewLayout });
  const tree = () => element.querySelector<HTMLButtonElement>('[data-overview-test-head] [data-usage-scope="tree"]')!;
  expect(tree().hasAttribute('data-usage-scope-incomplete')).toBe(false);
  await act(async () => { tree().click(); });
  expect(element.querySelector('[data-tree-metrics]')).not.toBeNull();
  expect(element.querySelector('[data-overview-fact="tokens"]')?.textContent).toContain('4.60k');
  expect(element.querySelector('[data-overview-fact="cost"]')?.textContent).toContain('$0.15');
  expect(element.querySelector('[data-overview-tree-incomplete]')).toBeNull();
});

it('keeps the permission mode out of the overview; the composer and profile own it', async () => {
  getAgentCapabilities.mockResolvedValue({
    context: 'live', owner: { agent_id: 'main' }, available: true, targets: [], tools: [], skills: [],
    metrics: { main: { ...UNKNOWN_AGENT_PANEL_METRICS, totalTokens: 1_200, totalCostUsd: 0.05 } },
  });
  harness.agents['main'] = viewState({ permissionMode: 'yolo' });
  await render('main', { part: 'overview' });
  // "完全放行" / "自动" / "权限" belong to the composer's permission chip and
  // the profile card, never below the overview's numbers.
  expect(element.querySelector('[data-overview-setup]')).toBeNull();
  expect(element.textContent).not.toContain('完全放行');
  expect(element.textContent).not.toContain('权限');
});

const todoItemsRef: NonNullable<SessionViewState['contentRefs']>[number] = {
  source: { kind: 'todo', id: 'todo' }, path: ['items'], kind: 'array', offset: 0, total: 14, revision: 'todo-revision',
};

it('reads only the selected todo items and renders the complete list without waiting for history', async () => {
  harness.agents['main'] = viewState({ todos: [], contentRefs: [todoItemsRef], hasMoreHistory: true });
  await render('main', { part: 'work' });
  expect(todosStatus()).toBe('loading');
  expect(element.textContent).toContain('正在读取待办');
  expect(element.querySelector('[data-agent-todos-status]')?.classList.contains('sr-only')).toBe(false);
  expect(harness.beginContentRead).toHaveBeenCalledExactlyOnceWith('main', { kind: 'todo', id: 'todo' }, ['items']);
  expect(harness.loadTranscriptEntities).not.toHaveBeenCalled();
  const items = Array.from({ length: 14 }, (_, index) => todo(`Main task ${index + 1}`, index === 0 ? 'in_progress' : 'pending'));
  await act(async () => {
    harness.agents['main'] = viewState({ todos: items, contentRefs: [], hasMoreHistory: true });
    harness.emit();
  });
  expect(todosStatus()).toBeUndefined();
  expect(element.querySelectorAll('[data-agent-todo-section] li')).toHaveLength(14);
  expect(element.textContent).toContain('Main task 14');
  expect(harness.beginContentRead).toHaveBeenCalledTimes(1);
  await act(async () => {
    harness.agents['main'] = viewState({ todos: [todo('Updated task', 'done')], contentRefs: [] });
    harness.emit();
  });
  expect(element.textContent).toContain('Updated task');
  expect(element.textContent).not.toContain('Main task 14');
  expect(element.textContent).toContain('1/1');
  await render('child', { part: 'work' });
  expect(harness.releaseTodoRead).toHaveBeenCalledTimes(1);
  expect(harness.beginContentRead).toHaveBeenLastCalledWith('child', { kind: 'todo', id: 'todo' }, ['items']);
  expect(element.textContent).not.toContain('Updated task');
  await render('main', { part: 'work', visible: false });
  expect(harness.releaseTodoRead).toHaveBeenCalledTimes(2);
  expect(harness.beginContentRead).toHaveBeenCalledTimes(2);
});

it('keeps an unread todo distinct from empty on a failed item read and offers retry', async () => {
  harness.agents['main'] = viewState({ todos: [], contentRefs: [todoItemsRef],
    detailLoads: { [`content:${JSON.stringify(todoItemsRef)}`]: { status: 'error', message: 'Read failed' } } });
  await render('main', { part: 'work' });
  expect(todosStatus()).toBe('error');
  expect(element.textContent).toContain('待办读取失败');
  expect(element.textContent).not.toContain('暂无待办');
  const retry = element.querySelector<HTMLElement>('[data-agent-todos-status] button');
  expect(retry?.textContent).toBe('重试');
  await act(async () => retry?.click());
  expect(harness.retryTodoRead).toHaveBeenCalledTimes(1);
});

it('reads omitted todo entities only, while a complete empty todo stays hidden', async () => {
  harness.agents['main'] = viewState({ todos: [], globalCoverage: {
    version: 1, tasks: { returned: 0, total: 0, hasMore: false },
    attachments: { returned: 0, total: 0, hasMore: false }, prompts: { returned: 0, total: 0, hasMore: false },
    todos: { returned: 0, total: 1, hasMore: true },
  } });
  await render('main', { part: 'work' });
  expect(todosStatus()).toBe('loading');
  expect(harness.loadTranscriptEntities).toHaveBeenCalledExactlyOnceWith('main', 'todo');
  await act(async () => {
    harness.agents['main'] = viewState({ todos: [] });
    harness.emit();
  });
  expect(todosStatus()).toBeUndefined();
  expect(element.querySelector('[data-agent-todo-section]')).toBeNull();
  expect(element.textContent).not.toContain('正在读取待办');
});

it('continues todo refs from a delayed baseline and live updates through the canonical controller without history reads', async () => {
  const page = vi.fn();
  const firstItems = Array.from({ length: 14 }, (_, index) => todo(`Task ${index + 1}`, index === 0 ? 'in_progress' : 'pending'));
  const content = vi.fn(async ({ ref }: { ref: ContentRef }) => ({ ref,
    value: ref.revision === 'updated' ? [todo('Live updated task', 'done')] : firstItems, contentRefs: [] }));
  const view = {
    snapshot: async () => ({ as_of_seq: 1, epoch: 'e', session: { id: 'session', workspace_id: 'workspace_example',
      metadata: { cwd: 'C:/example' }, agent_config: {}, usage: { turn_count: 0 } }, in_flight_turn: null }),
    transcript: { page, content },
    subscribe: () => ({ close() {}, updateTranscriptCursor() {}, updateSessionCursor() {}, setTranscriptGrades() {} }),
  } as unknown as SessionViewFacade;
  const controller = new SessionController({} as SessionTransport, view, 'session', {
    scheduler: { schedule: (fn) => { fn(); return 0; }, cancel() {} },
  });
  await controller.open();
  harness.holder.value = { subscribe: harness.registry.subscribe, snapshot: harness.registry.snapshot,
    [Symbol.iterator]: () => [controller][Symbol.iterator]() };
  try {
    await render('main', { part: 'work' });
    expect(content).not.toHaveBeenCalled();
    const snapshot: AgentTranscriptSnapshot = { items: [], tasks: [], interactions: [], attachments: [], prompts: [], meta: {},
      todos: [{ todoId: 'todo', items: [], contentRefs: [todoItemsRef] }], hasMoreOlder: true };
    await act(async () => { controller.handleTranscript({ type: 'transcript.reset', session_id: 'session', agent_id: 'main', snapshot,
      grade: 'delta', coverage: { kind: 'tail', hasMoreOlder: true }, cursor: { seq: 1, epoch: 'e' } }); });
    await act(async () => { await vi.waitFor(() => { expect(controller.getState().todos).toHaveLength(14); }); });
    expect(element.querySelectorAll('[data-agent-todo-section] li')).toHaveLength(14);
    const updatedRef = { ...todoItemsRef, total: 1, revision: 'updated' };
    const ops: TranscriptOperation[] = [{ op: 'todo.upsert', todo: { todoId: 'todo', items: [], contentRefs: [updatedRef] } }];
    await act(async () => { controller.handleTranscript({ type: 'transcript.ops', session_id: 'session', agent_id: 'main', ops,
      cursor: { seq: 2, epoch: 'e' }, through_seq: 2 }); });
    await act(async () => { await vi.waitFor(() => { expect(controller.getState().todos[0]?.title).toBe('Live updated task'); }); });
    expect(element.textContent).toContain('Live updated task');
    expect(element.textContent).not.toContain('Task 14');
    expect(element.textContent).toContain('1/1');
    expect(content).toHaveBeenCalledTimes(2);
    for (const [input] of content.mock.calls) expect(input).toMatchObject({ agentId: 'main', ref: { source: { kind: 'todo', id: 'todo' }, path: ['items'] } });
    expect(page).not.toHaveBeenCalled();
  } finally {
    await act(async () => { root.render(null); });
    controller.close();
  }
});

it('restores bounded notes on first open and keeps the latest revision through a delayed old reply without history or scroll resets', async () => {
  const fields = ['goal', 'directives', 'decided', 'rejected', 'evidence', 'files', 'next', 'open'];
  const makeTodo = (rev: number): TranscriptTodo => ({ todoId: 'todo', items: [],
    notes: Object.fromEntries(fields.map((field) => [field, Array.from({ length: ['goal', 'directives', 'evidence', 'files'].includes(field) ? 18 : 4 }, (_, index) => `Revision ${rev} ${field} line ${index}: complete evidence and next action.`).join('\n')])),
    notesMeta: { ...notesMeta, rev },
  });
  let canonical = makeTodo(4);
  const page = vi.fn();
  let delayed: (() => void) | undefined;
  let delayNext = false;
  const content = vi.fn(({ ref }: { agentId: string; ref: ContentRef }): Promise<ContentSegment> => {
    const segment = readContentSegment(canonical, ref);
    if (!delayNext) return Promise.resolve(segment);
    delayNext = false;
    return new Promise((resolve) => { delayed = () => { resolve(segment); }; });
  });
  const view = {
    snapshot: async () => ({ as_of_seq: 1, epoch: 'e', session: { id: 'session', workspace_id: 'workspace_example',
      metadata: { cwd: 'C:/example' }, agent_config: {}, usage: { turn_count: 0 } }, in_flight_turn: null }),
    transcript: { page, content },
    subscribe: () => ({ close() {}, updateTranscriptCursor() {}, updateSessionCursor() {}, setTranscriptGrades() {} }),
  } as unknown as SessionViewFacade;
  const controller = new SessionController({} as SessionTransport, view, 'session', {
    scheduler: { schedule: (fn) => { fn(); return 0; }, cancel() {} },
  });
  await controller.open();
  harness.holder.value = { subscribe: harness.registry.subscribe, snapshot: harness.registry.snapshot,
    [Symbol.iterator]: () => [controller][Symbol.iterator]() };
  const snapshot: AgentTranscriptSnapshot = { items: [], tasks: [], interactions: [], attachments: [], prompts: [], meta: {},
    todos: [boundedEntity(canonical, { kind: 'todo', id: 'todo' }, 2048)] };
  expect(snapshot.todos[0]?.notes?.evidence?.length).toBeLessThan(canonical.notes!.evidence!.length);
  const serverStore = new AgentTranscript('main');
  const publish = (rev: number, seq: number) => {
    canonical = makeTodo(rev);
    const ops: TranscriptOperation[] = rev === 5
      ? [{ op: 'todo.upsert', todo: boundedEntity(canonical, { kind: 'todo', id: 'todo' }, 2048) }]
      : boundedTranscriptOps([{ op: 'todo.upsert', todo: canonical }], serverStore);
    controller.handleTranscript({ type: 'transcript.ops', session_id: 'session', agent_id: 'main', ops, cursor: { seq, epoch: 'e' }, through_seq: seq });
  };
  try {
    controller.handleTranscript({ type: 'transcript.reset', session_id: 'session', agent_id: 'main', snapshot,
      grade: 'delta', coverage: { kind: 'tail', hasMoreOlder: true }, cursor: { seq: 1, epoch: 'e' } });
    await render('main', { part: 'work' });
    expect(content).not.toHaveBeenCalled();
    const toggle = element.querySelector<HTMLButtonElement>('[data-agent-notes-section] button[aria-expanded]')!;
    await act(async () => { toggle.click(); });
    await act(async () => { await vi.waitFor(() => { expect(controller.getState().todoNotes).toEqual(canonical.notes); }); });
    for (const field of fields) expect(element.querySelector(`[data-agent-notes-part="${field}"] dd`)?.textContent).toBe(canonical.notes![field]);
    expect(element.querySelector('[data-agent-notes-meta]')?.textContent).toContain('第 4 版');
    const list = element.querySelector<HTMLElement>('[data-agent-notes-section] dl')!;
    list.scrollTop = 77;
    delayNext = true;
    await act(async () => { publish(5, 2); });
    await vi.waitFor(() => { expect(delayed).toBeDefined(); });
    await act(async () => { publish(6, 3); delayed!(); });
    await act(async () => { await vi.waitFor(() => { expect(controller.getState().todoNotes).toEqual(canonical.notes); }); });
    expect(controller.getState().todoNotesMeta?.rev).toBe(6);
    expect(element.querySelector('[data-agent-notes-meta]')?.textContent).toContain('第 6 版');
    expect(element.textContent).not.toContain('Revision 5');
    expect(element.querySelector('[data-agent-notes-section] dl')).toBe(list);
    expect(list.scrollTop).toBe(77);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    const reads = content.mock.calls.length;
    await act(async () => { toggle.click(); publish(7, 4); });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(content).toHaveBeenCalledTimes(reads);
    for (const [input] of content.mock.calls) expect(input).toMatchObject({ agentId: 'main', ref: { source: { kind: 'todo', id: 'todo' }, path: ['notes', expect.any(String)] } });
    expect(page).not.toHaveBeenCalled();
  } finally {
    delayed?.();
    await act(async () => { root.render(null); });
    controller.close();
  }
});

it('scopes expanded notes reads to the selected agent and releases them on hide or navigation', async () => {
  const ref = { ...todoItemsRef, path: ['notes', 'goal'], kind: 'text' as const, offset: 4, total: 40 };
  harness.agents['main'] = viewState({ todoNotes: { goal: 'Main' }, todoNotesMeta: notesMeta, contentRefs: [ref] });
  harness.agents['child'] = viewState({ todoNotes: { goal: 'Child' }, todoNotesMeta: { ...notesMeta, rev: 1 }, contentRefs: [ref] });
  await render('main', { part: 'work' });
  expect(harness.beginContentRead.mock.calls.map((call) => call)).not.toContainEqual(['main', { kind: 'todo', id: 'todo' }, ['notes', 'notesMeta']]);
  await act(async () => { element.querySelector<HTMLButtonElement>('[data-agent-notes-section] button[aria-expanded]')!.click(); });
  expect(harness.beginContentRead).toHaveBeenLastCalledWith('main', { kind: 'todo', id: 'todo' }, ['notes', 'notesMeta']);
  const released = harness.releaseTodoRead.mock.calls.length;
  await render('child', { part: 'work' });
  expect(harness.releaseTodoRead.mock.calls.length).toBe(released + 2);
  expect(element.querySelector('[data-agent-notes-section] button[aria-expanded]')?.getAttribute('aria-expanded')).toBe('false');
  expect(element.textContent).not.toContain('Main');
  await act(async () => { element.querySelector<HTMLButtonElement>('[data-agent-notes-section] button[aria-expanded]')!.click(); });
  expect(harness.beginContentRead).toHaveBeenLastCalledWith('child', { kind: 'todo', id: 'todo' }, ['notes', 'notesMeta']);
  const calls = harness.beginContentRead.mock.calls.length;
  const releasedChild = harness.releaseTodoRead.mock.calls.length;
  await render('child', { part: 'work', visible: false });
  expect(harness.releaseTodoRead.mock.calls.length).toBe(releasedChild + 2);
  expect(harness.beginContentRead).toHaveBeenCalledTimes(calls);
});

it('shows legal complete inline working notes and all 14 todos on first open and hot update without content or history reads', async () => {
  const fields = ['goal', 'directives', 'decided', 'rejected', 'evidence', 'files', 'next', 'open'];
  const makeTodo = (rev: number): TranscriptTodo => ({ todoId: 'todo',
    items: Array.from({ length: 14 }, (_, index): TranscriptTodo['items'][number] => ({ title: `Revision ${rev} task ${index + 1}`, status: index === 0 ? 'in_progress' : 'pending' })),
    notes: Object.fromEntries(fields.map((field, index) => [field, `Revision ${rev} ${field}: `.padEnd([1500, 1500, 1500, 1500, 499, 499, 499, 3][index]!, '字').slice(0, [1500, 1500, 1500, 1500, 499, 499, 499, 3][index]!)])),
    notesMeta: { ...notesMeta, rev },
  });
  let canonical = makeTodo(4);
  expect(Object.values(canonical.notes!).every((text) => text!.length <= 1500)).toBe(true);
  expect(Object.values(canonical.notes!).reduce((sum, text) => sum + text!.length, 0)).toBeLessThanOrEqual(7500);
  const page = vi.fn();
  const content = vi.fn();
  const view = {
    snapshot: async () => ({ as_of_seq: 1, epoch: 'e', session: { id: 'session', workspace_id: 'workspace_example',
      metadata: { cwd: 'C:/example' }, agent_config: {}, usage: { turn_count: 0 } }, in_flight_turn: null }),
    transcript: { page, content },
    subscribe: () => ({ close() {}, updateTranscriptCursor() {}, updateSessionCursor() {}, setTranscriptGrades() {} }),
  } as unknown as SessionViewFacade;
  const controller = new SessionController({} as SessionTransport, view, 'session', {
    scheduler: { schedule: (fn) => { fn(); return 0; }, cancel() {} },
  });
  await controller.open();
  harness.holder.value = { subscribe: harness.registry.subscribe, snapshot: harness.registry.snapshot,
    [Symbol.iterator]: () => [controller][Symbol.iterator]() };
  const snapshot = boundedTranscriptSnapshot({ items: [], tasks: [], interactions: [], attachments: [], prompts: [], meta: {}, todos: [canonical] }, 'main');
  const serverStore = new AgentTranscript('main');
  try {
    controller.handleTranscript({ type: 'transcript.reset', session_id: 'session', agent_id: 'main', snapshot,
      grade: 'turn', coverage: { kind: 'tail', hasMoreOlder: true }, cursor: { seq: 1, epoch: 'e' } });
    await render('main', { part: 'work' });
    expect(controller.getState().todoNotes).toEqual(canonical.notes);
    expect(element.querySelectorAll('[data-agent-todo-section] li')).toHaveLength(14);
    const toggle = element.querySelector<HTMLButtonElement>('[data-agent-notes-section] button[aria-expanded]')!;
    await act(async () => { toggle.click(); });
    for (const field of fields) expect(element.querySelector(`[data-agent-notes-part="${field}"] dd`)?.textContent).toBe(canonical.notes![field]);
    const list = element.querySelector<HTMLElement>('[data-agent-notes-section] dl')!;
    list.scrollTop = 77;
    canonical = makeTodo(5);
    await act(async () => {
      controller.handleTranscript({ type: 'transcript.ops', session_id: 'session', agent_id: 'main',
        ops: boundedTranscriptOps([{ op: 'todo.upsert', todo: canonical }], serverStore), cursor: { seq: 2, epoch: 'e' }, through_seq: 2 });
    });
    for (const field of fields) expect(element.querySelector(`[data-agent-notes-part="${field}"] dd`)?.textContent).toBe(canonical.notes![field]);
    expect(element.textContent).toContain('Revision 5 task 14');
    expect(element.querySelectorAll('[data-agent-todo-section] li')).toHaveLength(14);
    expect(element.querySelector('[data-agent-notes-meta]')?.textContent).toContain('第 5 版');
    expect(element.querySelector('[data-agent-notes-section] dl')).toBe(list);
    expect(list.scrollTop).toBe(77);
    expect(content).not.toHaveBeenCalled();
    expect(page).not.toHaveBeenCalled();
  } finally {
    await act(async () => { root.render(null); });
    controller.close();
  }
});

it('retries entity page and notes lease for this agent when entity coverage has more and detail load failed', async () => {
  const ref = { ...todoItemsRef, path: ['notes', 'goal'], kind: 'text' as const, offset: 0, total: 20 };
  harness.agents['main'] = viewState({
    todoNotes: { goal: 'Incomplete notes' },
    todoNotesMeta: notesMeta,
    globalCoverage: {
      version: 1, tasks: { returned: 0, total: 0, hasMore: false },
      attachments: { returned: 0, total: 0, hasMore: false }, prompts: { returned: 0, total: 0, hasMore: false },
      todos: { returned: 1, total: 5, hasMore: true },
    },
    detailLoads: { 'entities:todo': { status: 'error', message: 'Failed to load entities' } },
    contentRefs: [ref],
  });
  await render('main', { part: 'work' });
  const toggle = element.querySelector<HTMLButtonElement>('[data-agent-notes-section] button[aria-expanded]')!;
  await act(async () => { toggle.click(); });
  expect(element.querySelector('[data-agent-notes-state="error"]')).not.toBeNull();
  expect(element.querySelector('[data-agent-notes-read-status="error"]')?.textContent).toContain('工作笔记读取失败');

  const retriesBefore = harness.retryTodoRead.mock.calls.length;
  const retryBtn = element.querySelector<HTMLButtonElement>('[data-agent-notes-read-status="error"] button')!;
  expect(retryBtn).not.toBeNull();
  await act(async () => { retryBtn.click(); });
  expect(harness.retryTodoRead).toHaveBeenCalledTimes(retriesBefore + 1);
  expect(harness.loadTranscriptEntities).toHaveBeenCalledWith('main', 'todo');
});

it('does not cross-read or leak retries when switching agents', async () => {
  const refMain = { ...todoItemsRef, path: ['notes', 'goal'], kind: 'text' as const, offset: 0, total: 20 };
  const refChild = { ...todoItemsRef, path: ['notes', 'goal'], kind: 'text' as const, offset: 0, total: 30 };
  harness.agents['main'] = viewState({
    todoNotes: { goal: 'Main goal' },
    todoNotesMeta: notesMeta,
    globalCoverage: {
      version: 1, tasks: { returned: 0, total: 0, hasMore: false },
      attachments: { returned: 0, total: 0, hasMore: false }, prompts: { returned: 0, total: 0, hasMore: false },
      todos: { returned: 1, total: 2, hasMore: true },
    },
    detailLoads: { 'entities:todo': { status: 'error', message: 'Example read failed' } },
    contentRefs: [refMain],
  });
  harness.agents['child'] = viewState({
    todoNotes: { goal: 'Child goal' },
    todoNotesMeta: { ...notesMeta, rev: 2 },
    globalCoverage: {
      version: 1, tasks: { returned: 0, total: 0, hasMore: false },
      attachments: { returned: 0, total: 0, hasMore: false }, prompts: { returned: 0, total: 0, hasMore: false },
      todos: { returned: 1, total: 2, hasMore: true },
    },
    detailLoads: { 'entities:todo': { status: 'error', message: 'Example read failed' } },
    contentRefs: [refChild],
  });

  await render('main', { part: 'work' });
  await act(async () => { element.querySelector<HTMLButtonElement>('[data-agent-notes-section] button[aria-expanded]')!.click(); });
  expect(harness.beginContentRead).toHaveBeenLastCalledWith('main', { kind: 'todo', id: 'todo' }, ['notes', 'notesMeta']);

  await render('child', { part: 'work' });
  expect(element.textContent).toContain('Child goal');
  expect(element.textContent).not.toContain('Main goal');
  expect(element.querySelector('[data-agent-notes-section] button[aria-expanded]')?.getAttribute('aria-expanded')).toBe('false');

  await act(async () => { element.querySelector<HTMLButtonElement>('[data-agent-notes-section] button[aria-expanded]')!.click(); });
  expect(harness.beginContentRead).toHaveBeenLastCalledWith('child', { kind: 'todo', id: 'todo' }, ['notes', 'notesMeta']);

  const childRetryBtn = element.querySelector<HTMLButtonElement>('[data-agent-notes-read-status="error"] button')!;
  await act(async () => { childRetryBtn.click(); });
  expect(harness.loadTranscriptEntities).toHaveBeenLastCalledWith('child', 'todo');
  expect(harness.loadTranscriptEntities).not.toHaveBeenCalledWith('main', 'todo');
});

it('prioritizes todoRead over historyRead and keeps child notes state isolated', async () => {
  harness.agents['main'] = {
    ...viewState({
      todoNotes: { goal: 'Main goal' },
      todoNotesMeta: notesMeta,
      historyRead: { source: 'live', readiness: 'ready' },
    }),
    todoRead: { readiness: 'partial' },
  };
  harness.agents['child'] = viewState({
    todoNotes: { goal: 'Child goal' },
    todoNotesMeta: { ...notesMeta, rev: 1 },
    historyRead: { source: 'live', readiness: 'ready' },
  });

  await render('main', { part: 'work', forest: forestOf(['main', 'child']) });
  const mainToggle = element.querySelector<HTMLButtonElement>('[data-agent-notes-section] button[aria-expanded]')!;
  await act(async () => { mainToggle.click(); });
  expect(element.querySelector('[data-agent-notes-state="partial"]')).not.toBeNull();
  expect(element.querySelector('[data-agent-notes-read-status="partial"]')?.textContent).toBe('');
  expect(element.querySelector('[data-agent-notes-read-status="partial"] [aria-label]')?.getAttribute('aria-label')).toContain('笔记部分已加载');
  expect(element.textContent).toContain('Main goal');

  await render('child', { part: 'work', forest: forestOf(['main', 'child']) });
  const childToggle = element.querySelector<HTMLButtonElement>('[data-agent-notes-section] button[aria-expanded]')!;
  await act(async () => { childToggle.click(); });
  expect(element.querySelector('[data-agent-notes-state="written"]')).not.toBeNull();
  expect(element.querySelector('[data-agent-notes-read-status="partial"]')).toBeNull();
  expect(element.textContent).toContain('Child goal');
  expect(element.textContent).not.toContain('Main goal');
});

it('preserves notes content on partial read without rendering a manual refresh button', async () => {
  harness.agents['main'] = {
    ...viewState({
      todoNotes: { goal: 'Partial goal' },
      todoNotesMeta: notesMeta,
      globalCoverage: {
        version: 1, tasks: { returned: 0, total: 0, hasMore: false },
        attachments: { returned: 0, total: 0, hasMore: false }, prompts: { returned: 0, total: 0, hasMore: false },
        todos: { returned: 1, total: 1, hasMore: false },
      },
    }),
    todoRead: { readiness: 'partial' },
  };
  await render('main', { part: 'work' });
  const toggle = element.querySelector<HTMLButtonElement>('[data-agent-notes-section] button[aria-expanded]')!;
  await act(async () => { toggle.click(); });
  expect(element.querySelector('[data-agent-notes-state="partial"]')).not.toBeNull();
  expect(element.textContent).toContain('Partial goal');
  expect(element.querySelector('[data-agent-notes-read-status="partial"] button')).toBeNull();
  expect(element.querySelector('[data-agent-notes-read-status="partial"] [data-icon="partial"]')).not.toBeNull();
});

it('calls session resync instead of no-op retryOpen when selected child fails to load in an already loaded session', async () => {
  harness.agents['main'] = viewState({ loaded: true });
  harness.agents['child'] = viewState({ loaded: false, loadError: 'Child failed to load' });
  await render('child', { part: 'work', forest: forestOf(['main', 'child']) });

  expect(element.querySelector('[data-agent-notes-state="error"]')).not.toBeNull();
  expect(element.textContent).toContain('工作笔记读取失败');

  const retryBtn = element.querySelector<HTMLButtonElement>('[data-agent-notes-state="error"] button');
  expect(retryBtn).not.toBeNull();
  await act(async () => { retryBtn!.click(); });

  expect(harness.resync).toHaveBeenCalledTimes(1);
  expect(harness.resync).toHaveBeenCalledWith();
  expect(harness.retryOpen).not.toHaveBeenCalled();
});

it('preserves existing notes body and meta revision without dead retry when controller is missing and old refs or errors remain', async () => {
  const ref = { ...todoItemsRef, path: ['notes', 'goal'], kind: 'text' as const, offset: 0, total: 20 };
  harness.agents['main'] = viewState({
    todoNotes: { goal: 'Preserved disconnected goal' },
    todoNotesMeta: notesMeta,
    contentRefs: [ref],
    detailLoads: { [`content:${JSON.stringify(ref)}`]: { status: 'error', message: 'Old error' } },
  });
  await render('main', { part: 'work' });

  harness.holder.value = null;
  await render('main', { part: 'work' });

  const toggle = element.querySelector<HTMLButtonElement>('[data-agent-notes-section] button[aria-expanded]')!;
  await act(async () => { toggle.click(); });

  expect(element.querySelector<HTMLElement>('[data-agent-notes-state]')?.dataset['agentNotesState']).toBe('unknown');
  expect(element.querySelector('[data-agent-notes-read-status="unknown"]')?.textContent).toBe('工作笔记尚未读取');
  expect(element.querySelector('[data-agent-notes-section] [data-agent-notes-read-status] button')).toBeNull();
  expect(element.textContent).toContain('Preserved disconnected goal');
  expect(element.querySelector('[data-agent-notes-meta]')?.textContent).toContain('第 4 版');
});

it('shows true unknown without borrowing or unfolding when agent has never been read and controller is missing from the start', async () => {
  harness.agents['main'] = viewState({
    todoNotes: { goal: 'Unobserved notes' },
    todoNotesMeta: notesMeta,
  });
  harness.holder.value = null;

  await render('main', { part: 'work' });
  expect(element.querySelector('[data-agent-notes-section] button[aria-expanded]')).toBeNull();
  expect(element.querySelector('[data-agent-notes-state="unknown"]')).not.toBeNull();
  expect(element.textContent).toContain('工作笔记尚未读取');
  expect(element.textContent).not.toContain('Unobserved notes');
});

it('does not leak preserved notes across agent switches when second agent has not read notes', async () => {
  harness.agents['main'] = viewState({
    todoNotes: { goal: 'Main goal' },
    todoNotesMeta: notesMeta,
  });
  await render('main', { part: 'work', forest: forestOf(['main', 'child']) });

  harness.holder.value = null;
  await render('child', { part: 'work', forest: forestOf(['main', 'child']) });

  expect(element.querySelector('[data-agent-notes-section] button[aria-expanded]')).toBeNull();
  expect(element.querySelector('[data-agent-notes-state="unknown"]')).not.toBeNull();
  expect(element.textContent).toContain('工作笔记尚未读取');
  expect(element.textContent).not.toContain('Main goal');
});

it('does not leak preserved notes across connection spaces', async () => {
  harness.agents['main'] = viewState({
    todoNotes: { goal: 'Space 1 notes' },
    todoNotesMeta: notesMeta,
  });
  await render('main', { part: 'work' });

  harness.holder.value = null;
  harness.spaceKey = 'remote:other-space';
  await render('main', { part: 'work' });

  expect(element.querySelector('[data-agent-notes-section] button[aria-expanded]')).toBeNull();
  expect(element.querySelector('[data-agent-notes-state="unknown"]')).not.toBeNull();
  expect(element.textContent).toContain('工作笔记尚未读取');
  expect(element.textContent).not.toContain('Space 1 notes');
});

it('does not leak preserved notes across scopes sharing the same spaceKey when disconnected', async () => {
  harness.agents['main'] = viewState({
    todoNotes: { goal: 'Scope A notes' },
    todoNotesMeta: notesMeta,
  });
  harness.spaceKey = 'main';
  harness.scopeId = 'ssh:profile-a';
  await render('main', { part: 'work' });

  harness.holder.value = null;
  harness.scopeId = 'ssh:profile-b';
  await render('main', { part: 'work' });

  expect(element.querySelector('[data-agent-notes-section] button[aria-expanded]')).toBeNull();
  expect(element.querySelector('[data-agent-notes-state="unknown"]')).not.toBeNull();
  expect(element.textContent).toContain('工作笔记尚未读取');
  expect(element.textContent).not.toContain('Scope A notes');
});

it('settles to empty baseline when reconnecting and agent explicitly clears notes', async () => {
  harness.agents['main'] = viewState({
    todoNotes: { goal: 'Old notes' },
    todoNotesMeta: notesMeta,
  });
  await render('main', { part: 'work' });

  harness.holder.value = null;
  await render('main', { part: 'work' });

  harness.holder.value = harness.registry;
  harness.agents['main'] = viewState({
    todoNotes: undefined,
    todoNotesMeta: undefined,
    loaded: true,
  });
  await render('main', { part: 'work' });

  expect(element.querySelector('[data-agent-notes-section] button[aria-expanded]')).toBeNull();
  expect(element.querySelector('[data-agent-notes-state="empty"]')).not.toBeNull();
  expect(element.textContent).toContain('还没有工作笔记。');
  expect(element.textContent).not.toContain('Old notes');
});

it('resumes notes content lease and actionable retry when controller becomes available', async () => {
  const ref = { ...todoItemsRef, path: ['notes', 'goal'], kind: 'text' as const, offset: 0, total: 20 };
  harness.agents['main'] = viewState({
    todoNotes: { goal: 'Recoverable goal' },
    todoNotesMeta: notesMeta,
    contentRefs: [ref],
    detailLoads: { [`content:${JSON.stringify(ref)}`]: { status: 'error', message: 'Load error' } },
  });
  harness.holder.value = harness.registry;

  await render('main', { part: 'work' });
  const toggle = element.querySelector<HTMLButtonElement>('[data-agent-notes-section] button[aria-expanded]')!;
  await act(async () => { toggle.click(); });

  expect(element.querySelector<HTMLElement>('[data-agent-notes-state]')?.dataset['agentNotesState']).toBe('error');
  expect(element.querySelector('[data-agent-notes-read-status="error"]')?.textContent).toContain('工作笔记读取失败');
  const retryBtn = element.querySelector<HTMLButtonElement>('[data-agent-notes-read-status="error"] button');
  expect(retryBtn).not.toBeNull();

  const retriesBefore = harness.retryTodoRead.mock.calls.length;
  await act(async () => { retryBtn!.click(); });
  expect(harness.retryTodoRead).toHaveBeenCalledTimes(retriesBefore + 1);
  expect(element.textContent).toContain('Recoverable goal');
});

it('falls back to history unknown coverage as partial while preserving notes body when todoRead is absent', async () => {
  harness.agents['main'] = viewState({
    todoNotes: { goal: 'Fallback preserved goal' },
    todoNotesMeta: notesMeta,
    historyCoverageKind: 'unknown',
  });
  await render('main', { part: 'work' });
  const toggle = element.querySelector<HTMLButtonElement>('[data-agent-notes-section] button[aria-expanded]')!;
  await act(async () => { toggle.click(); });
  expect(element.querySelector('[data-agent-notes-state="partial"]')).not.toBeNull();
  expect(element.querySelector('[data-agent-notes-read-status="partial"]')?.textContent).toBe('');
  expect(element.querySelector('[data-agent-notes-read-status="partial"] [aria-label]')?.getAttribute('aria-label')).toContain('笔记部分已加载');
  expect(element.textContent).toContain('Fallback preserved goal');
});

it('prioritizes ready todoRead over old unknown history coverage without reverting to partial', async () => {
  harness.agents['main'] = {
    ...viewState({
      todoNotes: { goal: 'Confirmed latest goal' },
      todoNotesMeta: notesMeta,
      historyCoverageKind: 'unknown',
      historyRead: { source: 'live', readiness: 'partial', reason: 'source_unverified' },
    }),
    todoRead: { source: 'live', readiness: 'ready' },
  };
  await render('main', { part: 'work' });
  const toggle = element.querySelector<HTMLButtonElement>('[data-agent-notes-section] button[aria-expanded]')!;
  await act(async () => { toggle.click(); });
  expect(element.querySelector('[data-agent-notes-state="written"]')).not.toBeNull();
  expect(element.querySelector('[data-agent-notes-read-status="partial"]')).toBeNull();
  expect(element.textContent).toContain('Confirmed latest goal');
});


it('updates the selected agent window through serialized subscription ops, including model switches and unknown limits', async () => {
  const limits: Record<string, number> = { main: 131_072, child: 64_000 };
  getAgentCapabilities.mockResolvedValue({
    context: 'live', owner: { agent_id: 'main' }, available: true, targets: [], tools: [], skills: [],
    metrics: { main: { ...countedMetrics(1_200, 0.05), contextLimit: 131_072 }, child: { ...countedMetrics(3_400, 0.10), contextLimit: 64_000 } },
  });
  harness.getAutoCompact.mockImplementation(async (_sessionId: string, agentId: string) => ({
    tokens: Math.round((limits[agentId] ?? 0) * 0.8), source: 'legacy',
    effectiveMaxContextTokens: limits[agentId] ?? 0, reservedContextTokens: 0,
  }));
  let emitSignal: ((signal: Parameters<Parameters<SessionViewFacade['subscribe']>[1]>[0]) => void) | undefined;
  const view: SessionViewFacade = {
    snapshot: async () => ({ as_of_seq: 1, epoch: 'e', session: { id: 'session', workspace_id: 'workspace_example',
      title: 'Fixture', created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z', busy: false,
      negotiated: {}, permission_rules: [], message_count: 1, last_seq: 1,
      metadata: { cwd: 'C:/example' }, agent_config: { model: 'fixture' },
      usage: { input_tokens: 100, output_tokens: 12, cache_read_tokens: 0, cache_creation_tokens: 0, total_cost_usd: 0,
        turn_count: 1, context_tokens: 79_100, context_limit: 131_072 } }, in_flight_turn: null,
      messages: { items: [], has_more: false }, pending_approvals: [], pending_questions: [] }),
    transcript: { page: vi.fn(), catchUp: vi.fn() },
    subscribe: (_input, onSignal) => {
      emitSignal = onSignal;
      onSignal({ type: 'ready', generation: 1, currentSessionCursor: { seq: 1, epoch: 'e' }, reconnected: false });
      return { close() {}, updateTranscriptCursor() {}, updateSessionCursor() {}, setTranscriptGrades() {}, nudge() {}, restart() {} };
    },
  };
  const controller = new SessionController({} as SessionTransport, view, 'session', {
    scheduler: { schedule: () => 0, cancel() {} },
  });
  await controller.open();
  harness.holder.value = { subscribe: harness.registry.subscribe, snapshot: harness.registry.snapshot,
    [Symbol.iterator]: () => [controller][Symbol.iterator]() };
  const seq: Record<string, number> = { main: 1, child: 1 };
  const snapshots: Array<{ name: string; agentId: string; html: string }> = [];
  const send = (event: Parameters<SessionController['handleTranscript']>[0]) => {
    const serialized = JSON.parse(JSON.stringify(event));
    emitSignal!({ type: 'transcript', generation: 1, event: serialized });
  };
  const publish = async (agentId: 'main' | 'child', model: string, maxContextTokens: number) => {
    limits[agentId] = maxContextTokens;
    const ops: TranscriptOperation[] = [{ op: 'meta.merge', meta: { agent: { model, maxContextTokens } } }];
    const nextSeq = (seq[agentId] ?? 1) + 1;
    seq[agentId] = nextSeq;
    await act(async () => {
      send({ type: 'transcript.ops', session_id: 'session', agent_id: agentId,
        ops, cursor: { seq: nextSeq, epoch: 'e' }, through_seq: nextSeq });
      controller.flushFrames();
    });
    await flushRender();
  };
  const capture = (name: string, agentId: string) => snapshots.push({ name, agentId, html: element.innerHTML });
  const meter = () => element.querySelector('[data-inspector-overview] [role="meter"]');
  try {
    for (const agentId of ['main', 'child'] as const) {
      const snapshot: AgentTranscriptSnapshot = { items: [{ kind: 'turn', turnId: 'historic', ordinal: 0,
        state: 'completed', origin: { kind: 'user' }, steps: [], usage: { inputTokens: 100, outputTokens: 12 } }],
        tasks: [], interactions: [], attachments: [], prompts: [], todos: [],
        meta: { agent: { model: agentId === 'main' ? 'fixture' : 'child-model', contextTokens: agentId === 'main' ? 79_100 : 32_000,
          maxContextTokens: limits[agentId] } } };
      await act(async () => { send({ type: 'transcript.reset', session_id: 'session', agent_id: agentId, snapshot,
        grade: 'delta', coverage: { kind: 'tail', hasMoreOlder: false }, cursor: { seq: 1, epoch: 'e' } }); });
    }
    const historyBefore = JSON.stringify(controller.getState().blocks);
    await render('main', { part: 'overview', forest: forestOf(['main', 'child']) });
    expect(element.querySelector('[data-overview-context-figures]')?.textContent).toBe('79.1k / 131k');
    expect(meter()?.getAttribute('aria-valuenow')).toBe('60');
    capture('main-before', 'main');
    await publish('main', 'fixture', 262_144);
    expect(element.querySelector('[data-overview-context-figures]')?.textContent).toBe('79.1k / 262k');
    expect(meter()?.getAttribute('aria-valuenow')).toBe('30');
    expect(meter()?.getAttribute('aria-valuetext')).toContain('210k');
    expect(Number.parseFloat(element.querySelector<HTMLElement>('[data-overview-compact-mark]')?.style.left ?? '')).toBeCloseTo(80, 3);
    capture('main-hot', 'main');
    expect(controller.getAgentState('child')?.maxContextTokens).toBe(64_000);
    await render('child', { part: 'overview', forest: forestOf(['main', 'child']) });
    expect(element.querySelector('[data-overview-context-figures]')?.textContent).toBe('32.0k / 64.0k');
    await publish('child', 'child-model', 128_000);
    expect(meter()?.getAttribute('aria-valuenow')).toBe('25');
    expect(meter()?.getAttribute('aria-valuetext')).toContain('102k');
    capture('child-hot', 'child');
    expect(controller.getState().maxContextTokens).toBe(262_144);
    await publish('child', 'switched-model', 160_000);
    expect(meter()?.getAttribute('aria-valuenow')).toBe('20');
    await publish('child', 'unknown', 0);
    await render('child', { part: 'overview', forest: forestOf(['main', 'child']) });
    expect(meter()).toBeNull();
    expect(element.querySelector('[data-overview-context-figures]')?.textContent).toBe('32.0k');
    expect(element.querySelector('[data-overview-compact-mark]')).toBeNull();
    capture('child-unknown', 'child');
    await render('main', { part: 'overview', forest: forestOf(['main', 'child']) });
    expect(meter()?.getAttribute('aria-valuenow')).toBe('30');
    await publish('main', 'unknown', 0);
    expect(meter()).toBeNull();
    expect(element.querySelector('[data-overview-context-figures]')?.textContent).toBe('79.1k');
    capture('main-unknown', 'main');
    expect(JSON.stringify(controller.getState().blocks)).toBe(historyBefore);
    expect(harness.getAutoCompact.mock.calls.map((call) => call[1])).toContain('child');
    const { existsSync } = await import('node:fs');
    const { mkdir, writeFile } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const repo = existsSync(join(process.cwd(), 'pnpm-workspace.yaml')) ? process.cwd() : join(process.cwd(), '../..');
    const out = join(repo, '.tmp', 'context-limit-proof');
    await mkdir(out, { recursive: true });
    await writeFile(join(out, 'states.json'), JSON.stringify(snapshots, null, 2));
  } finally {
    await act(async () => { root.render(null); });
    controller.close();
  }
});

it('loads the folded profile summary independently of metrics settlement', async () => {
  getAgentCapabilities.mockImplementation((query) => {
    expect(query.metrics_settle).not.toBe(true);
    expect(query.metrics_only).toBeUndefined();
    return Promise.resolve({ context: 'live', owner: { agent_id: query.agent_id }, available: true, tools: [], skills: [], targets: [] });
  });
  await render('main', { part: 'profile', forest: forestOf(['main', 'child']) });
  expect(getAgentCapabilities).toHaveBeenCalledTimes(1);
  const toggle = element.querySelector<HTMLButtonElement>('[data-profile-toggle]')!;
  await act(async () => { toggle.click(); });
  await flushRender();
  expect(getAgentCapabilities).toHaveBeenCalledTimes(1);
  expect(element.querySelector('[data-agent-capabilities-section]')).not.toBeNull();
  await act(async () => { toggle.click(); });
  await act(async () => { harness.agents['main'] = viewState({ busy: true }); harness.emit(); });
  await flushRender();
  expect(getAgentCapabilities).toHaveBeenCalledTimes(1);
  await act(async () => { toggle.click(); });
  await flushRender();
  expect(getAgentCapabilities).toHaveBeenCalledTimes(1);
});

it('continues successful partial metrics with backoff, keeps known numbers, and stops at complete', async () => {
  vi.useFakeTimers();
  try {
    let attempts = 0;
    const starts: number[] = [];
    getAgentCapabilities.mockImplementation((query: { metrics_settle?: boolean }) => {
      if (query.metrics_settle !== true) return Promise.resolve({ metrics: { main: { ...coldMetrics, usageComplete: false } } });
      attempts += 1;
      starts.push(Date.now());
      return Promise.resolve({ metrics: { main: {
        ...countedMetrics(attempts * 1_200, attempts * 0.05),
        usageComplete: attempts === 4,
        usagePartial: attempts !== 4,
      } } });
    });
    await render('main', { part: 'overview' });
    await act(async () => { await vi.advanceTimersByTimeAsync(5); });
    expect(attempts).toBe(1);
    const counting = element.querySelector<HTMLElement>('[data-metrics-counting]');
    expect(counting?.getAttribute('aria-label')).toBe('统计中');
    expect(counting?.textContent).toBe('');
    const cost = () => element.querySelector('[data-overview-fact="cost"]')?.textContent;
    expect(cost()).toContain('$0.05');
    for (const [delay, count] of [[1_000, 2], [2_000, 3], [4_000, 4]] as const) {
      const remaining = starts.at(-1)! + delay - Date.now();
      await act(async () => { await vi.advanceTimersByTimeAsync(remaining - 1); });
      expect(attempts).toBe(count - 1);
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(attempts).toBe(count);
      await act(async () => { await vi.advanceTimersByTimeAsync(5); });
      expect(cost()).toContain(`$${(count * 0.05).toFixed(2)}`);
    }
    expect(starts.map((at) => at - starts[0]!)).toEqual([0, 1_000, 3_000, 7_000]);
    expect(element.querySelector('[data-metrics-counting]')).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(attempts).toBe(4);
  } finally {
    vi.useRealTimers();
  }
});

it('stops partial continuation while hidden, resumes on reopen, and never renders unknown usage as zero', async () => {
  vi.useFakeTimers();
  try {
    let attempts = 0;
    getAgentCapabilities.mockImplementation((query: { metrics_settle?: boolean }) => {
      if (query.metrics_settle === true) attempts += 1;
      return Promise.resolve({ metrics: { main: { ...coldMetrics, usageComplete: false } } });
    });
    await render('main', { part: 'overview' });
    expect(attempts).toBe(1);
    expect(element.querySelector('[data-metrics-counting]')).not.toBeNull();
    expect(element.querySelector('[data-overview-fact="tokens"]')).toBeNull();
    expect(element.querySelector('[data-overview-fact="cost"]')).toBeNull();
    await render('main', { part: 'overview', visible: false });
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(attempts).toBe(1);
    await render('main', { part: 'overview', visible: true });
    await act(async () => { await vi.advanceTimersByTimeAsync(5); });
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(attempts).toBeGreaterThan(1);
  } finally {
    vi.useRealTimers();
  }
});

it('continues a dirty source partial even while the header retains its earlier complete total', async () => {
  vi.useFakeTimers();
  try {
    let attempts = 0;
    getAgentCapabilities.mockImplementation((query: { metrics_settle?: boolean }) => {
      if (query.metrics_settle !== true) return Promise.resolve({ metrics: { main: countedMetrics(1_200, 0.05) } });
      attempts += 1;
      return Promise.resolve({ metrics: { main: {
        ...countedMetrics(attempts === 1 ? 2_400 : 3_600, attempts === 1 ? 0.10 : 0.15),
        usageComplete: attempts > 1, usagePartial: attempts === 1,
      } } });
    });
    await render('main', { part: 'overview' });
    expect(settleCalls()).toHaveLength(0);
    harness.agents['main'] = viewState({ usage: { total: { inputOther: 2_000, output: 400, inputCacheRead: 0, inputCacheCreation: 0 } } });
    await act(async () => { harness.emit(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(5); });
    expect(attempts).toBe(1);
    expect(element.querySelector('[data-overview-fact="tokens"]')?.textContent).toContain('2.40k');
    expect(element.querySelector('[data-metrics-counting]')).not.toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    await act(async () => { await vi.advanceTimersByTimeAsync(5); });
    expect(attempts).toBe(2);
    expect(element.querySelector('[data-overview-fact="tokens"]')?.textContent).toContain('3.60k');
    expect(element.querySelector('[data-metrics-counting]')).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it('renders cold overview context, turns and compactions from persisted panel and session facts', async () => {
  const session = { id: 'session', workspace_id: 'workspace_example', title: 'Cold session', busy: false,
    created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z', metadata: { cwd: 'C:/example' },
    agent_config: { model: 'example-model' }, permission_rules: [], message_count: 0, last_seq: 0,
    usage: { input_tokens: 100, output_tokens: 20, cache_read_tokens: 50, cache_creation_tokens: 10,
      total_cost_usd: 0.25, context_tokens: 32000, context_limit: 64000, turn_count: 7 } };
  harness.agents['main'] = viewState({ session });
  getAgentCapabilities.mockResolvedValue({ metrics: { main: { ...countedMetrics(180, 0.25),
    contextTokens: 32000, contextLimit: 64000, compactionCount: 3 } } });
  await render('main', { part: 'overview', routed: viewState({ session }) });
  expect(element.querySelector('[data-overview-context-figures]')?.textContent).toBe('32.0k / 64.0k');
  expect(element.textContent).toContain('7');
  expect(element.textContent).toContain('3');
  expect(element.querySelector('[data-metrics-counting]')).toBeNull();
});

it('settles visible agents with an undrained roster ref and shows whole-session cost/cache', async () => {
  const ref: ContentRef = { source: { kind: 'snapshot', id: '' }, path: ['subagents'], kind: 'array', offset: 2, total: 100, revision: 'cold-roster' };
  const session = { id: 'session', workspace_id: 'workspace_example', title: 'Cold tree', busy: false,
    created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z', metadata: { cwd: 'C:/example' },
    agent_config: { model: 'example-model' }, permission_rules: [], message_count: 0, last_seq: 0,
    usage: { input_tokens: 1000, output_tokens: 200, cache_read_tokens: 3000, cache_creation_tokens: 1000,
      total_cost_usd: 2.5, context_tokens: 320, context_limit: 1000, turn_count: 7 } };
  harness.agents['main'] = viewState({ session, contentRefs: [ref] });
  harness.sessionUsageAccounting.mockResolvedValue({ version: 2, subject: { session_id: 'session', scope: 'session' },
    covered_at: 1, complete: false, freshness: 'stale', tokens: { input_other: 10, output: 20, input_cache_read: 30, input_cache_creation: 0 },
    cost_usd_estimated: 0.01, cost_unknown: false });
  getAgentCapabilities.mockImplementation((query: { metrics_settle?: boolean }) => Promise.resolve({ metrics: query.metrics_settle
    ? { main: countedMetrics(100, 0.01), child: countedMetrics(50, 0.01) }
    : { main: countedMetrics(100, 0.01), child: coldMetrics } }));
  await render('main', { part: 'overview', routed: viewState({ session }), forest: forestOf(['main', 'child']) });
  await act(async () => { element.querySelector<HTMLButtonElement>('[data-usage-scope="tree"]')?.click(); });
  await flushRender();
  expect(getAgentCapabilities.mock.calls.some(([query]) => query.metrics_settle === true && query.metrics_agent_ids.includes('child'))).toBe(true);
  expect(element.querySelector('[data-overview-fact="tokens"]')?.textContent).toContain('5.20k');
  expect(element.textContent).toContain('2.50');
  expect(element.textContent).toContain('60%');
  expect(element.querySelector('[data-metrics-counting]')).toBeNull();
});

it('defers metrics_settle on a non-main branch/subagent view until its first-screen transcript has loaded, and scopes cockpit settle to the branch itself', async () => {
  getAgentCapabilities.mockResolvedValue({
    context: 'live',
    owner: { agent_id: 'branch-1' },
    available: true,
    targets: [],
    tools: [],
    skills: [],
    metrics: {
      'branch-1': { ...countedMetrics(600, 0.04), usageComplete: false, usagePartial: true },
      'sub-1': { ...countedMetrics(300, 0.02), usageComplete: false, usagePartial: true },
    },
  });
  const branchForest: AgentForest = {
    roots: [
      { agentId: 'main', name: 'main', label: 'main', status: 'idle', busy: false, toolCallCount: 0, childIds: ['branch-1'] },
    ],
    byId: {
      main: { agentId: 'main', name: 'main', label: 'main', status: 'idle', busy: false, toolCallCount: 0, childIds: ['branch-1'] },
      'branch-1': { agentId: 'branch-1', parentAgentId: 'main', isBranch: true, name: 'branch-1', label: 'Polish rail', status: 'running', busy: true, toolCallCount: 2, childIds: ['sub-1'] },
      'sub-1': { agentId: 'sub-1', parentAgentId: 'branch-1', name: 'sub-1', label: 'Reviewer', status: 'running', busy: true, toolCallCount: 1, childIds: [] },
    },
  };
  harness.agents['branch-1'] = viewState({ loaded: false });

  await act(async () => root.render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <I18nProvider>
          <AgentPanelContainer
            state={routedState()}
            forest={branchForest}
            agentId="branch-1"
            scopeRootId="branch-1"
            part="overview"
          />
        </I18nProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  ));
  await flushRender();
  await act(async () => { element.querySelector<HTMLButtonElement>('[data-usage-scope="tree"]')?.click(); });
  await flushRender();

  // While branch-1 first screen is still loading (`loaded: false`), heavy metrics_settle must wait.
  expect(getAgentCapabilities.mock.calls.some(([q]) => q.metrics_settle === true)).toBe(false);
  expect(getAgentCapabilities.mock.calls.every(([q]) => q.agent_id === 'branch-1')).toBe(true);
  expect(harness.sessionUsageAccounting).not.toHaveBeenCalled();

  // Once branch-1's first screen finishes loading, metrics_settle runs scoped to branch-1 + sub-1 (never main).
  harness.agents['branch-1'] = viewState({ loaded: true });
  await act(async () => { harness.emit(); });
  await flushRender();

  const settled = getAgentCapabilities.mock.calls.find(([q]) => q.metrics_settle === true)?.[0];
  expect(settled).toEqual({
    session_id: 'session',
    agent_id: 'branch-1',
    metrics_settle: true,
    metrics_only: true,
    metrics_agent_ids: ['branch-1', 'sub-1'],
  });
});

it.each(['codex-app-server', 'custom-acp-agent'] as const)(
  'does not query native auto-compact for external executor %s overview panels',
  async (executorId) => {
    harness.getAutoCompact.mockClear();
    getAgentCapabilities.mockResolvedValue({
      context: 'live', owner: { agent_id: 'main' }, available: true, targets: [], tools: [], skills: [],
      profile: { name: 'external', model: 'test' },
      metrics: { main: UNKNOWN_AGENT_PANEL_METRICS },
    });
    const mainNode = {
      agentId: 'main',
      name: 'main',
      label: 'Main',
      status: 'idle' as const,
      busy: false,
      executorId,
      toolCallCount: 0,
      childIds: [],
    };
    const extForest: AgentForest = {
      roots: [mainNode],
      byId: { main: mainNode },
    };
    harness.agents['main'] = viewState({ model: 'test' });
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <I18nProvider>
              <AgentPanelContainer
                state={viewState({ model: 'test' })}
                forest={extForest}
                agentId="main"
                part="overview"
                visible={true}
              />
            </I18nProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await flushRender();
    expect(harness.getAutoCompact).not.toHaveBeenCalled();
  },
);

it('skips persistent sessionUsageAccounting polling when sessionEphemeral is true (U1)', async () => {
  harness.sessionUsageAccounting.mockClear();
  getAgentCapabilities.mockResolvedValue({
    context: 'live',
    owner: { agent_id: 'main' },
    available: true,
    targets: [],
    tools: [],
    skills: [],
    profile: { name: 'default', model: 'test' },
    metrics: { main: countedMetrics(500, 0.02) },
  });
  const mainNode = {
    agentId: 'main',
    name: 'main',
    label: 'Main',
    status: 'idle' as const,
    busy: false,
    toolCallCount: 0,
    childIds: [],
  };
  const forest: AgentForest = { roots: [mainNode], byId: { main: mainNode } };
  const ephemeralState = viewState({
    loaded: true,
    model: 'test',
    session: { id: 'session', ephemeral: true, metadata: {}, agent_config: {} } as NonNullable<SessionViewState['session']>,
  });
  harness.agents['main'] = ephemeralState;
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <I18nProvider>
            <AgentPanelContainer
              state={ephemeralState}
              forest={forest}
              agentId="main"
              part="overview"
              visible={true}
            />
          </I18nProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );
  });
  await flushRender();
  expect(harness.sessionUsageAccounting).not.toHaveBeenCalled();
});
