// @vitest-environment jsdom
import { act, createRef, useMemo, useState, useSyncExternalStore, type ComponentProps, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes, useLocation, useNavigate, useParams } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { translate } from '@kiki/session-core/i18n';
import type { PromptItem } from '@kiki/protocol';
import { agentDraftKey, beginPendingSubmissionFlight, buildAnnotationsPrefix, clearStoredDrafts, readDraft, readPendingSubmission, resetDraftMemoryForTests, resetComposerMemoryForTests, writeDraft } from '@kiki/session-core/composer';
import {
  createViewState,
  SendNowError,
  type AgentForest,
  type AgentTreeNode,
  type SessionController,
  type UserBlock,
  type AssistantBlock,
} from '@kiki/session-core/session';

import { I18nProvider } from '../../i18n';
import { withPortalQueries } from '../../test/portalQuery';
import { ApiError, ExternalAgentAttachmentUnsupportedError, NativeChildPromptConflictError, NativeChildPromptSendError, type AgentModelSwitchEvent, type QueuedModelSwitch } from '../../lib/client';
import type { MediaPreviewApi } from '../mediaPreviewContext';
import { composerInput, setComposerInputValue, type ComposerInputElement } from '../composerInputTestUtils';
import { AgentTreeView } from '../AgentTreeView';
import { AgentFamilyPopover, relatedAgentNodes } from '../AgentBreadcrumb';
import { configureSubagentScale } from '../../lib/subagentScaleConfig';
import { Composer } from '../Composer';
import { pluginGuiSlotsQueryKey } from '../plugins/PluginComposerSlots';
import { readTimelineVisitLocator } from '../../lib/useTimelineNavigation';
import { registerTimelineLocator, type TimelineTarget } from '../../lib/timelineLocate';
import { InteractionPlacementContext, useInteractionPlacement } from '../Interactions';
import { agentContinuationAvailable } from './AgentWorkspace';
import { AgentWorkspace } from './OwnedAgentWorkspace';
import { useAgentTimeline } from './useAgentTimeline';
import { useModelSwitchFlow, type ModelSwitchCatalogItem, type ModelSwitchFlowClient, type UseModelSwitchFlowResult } from './useModelSwitchFlow';

const harness = vi.hoisted(() => ({
  header: null as HTMLElement | null,
  dock: null as HTMLElement | null,
  shellEnabled: true,
  scopeId: 'direct:one',
  listModels: vi.fn(),
  getAgentExecutor: vi.fn(),
  agent: vi.fn(),
  sendPrompt: vi.fn(),
  setPermission: vi.fn(),
  getPermission: vi.fn(),
  enterPlan: vi.fn(),
  exitPlan: vi.fn(),
  getExecutorModels: vi.fn(),
  sendAgentMessage: vi.fn(),
  isNativeAgent: vi.fn(),
  stopAgentTask: vi.fn(),
  cancelAgent: vi.fn(),
  getAutoCompact: vi.fn(),
  setAgentModel: vi.fn(),
  setAgentEffort: vi.fn(),
  switchAgentModel: vi.fn(),
  updateAgentModelSwitch: vi.fn(),
  cancelAgentModelSwitch: vi.fn(),
  recoverAgentModelSwitch: vi.fn(),
  listAgentModelSwitches: vi.fn(),
  subscribeAgentModelSwitches: vi.fn(),
  getConfig: vi.fn(),
  patchConfig: vi.fn(),
  foldBranch: vi.fn(),
  readCapabilities: vi.fn(),
  fsSearch: vi.fn(),
  referenceCandidates: vi.fn(),
  listSessionSkills: vi.fn(),
  activateSkill: vi.fn(),
  pushToast: vi.fn(),
  promoteAgent: vi.fn(),
  promoteAvailable: false,
  mountRealRail: false,
  railState: undefined as import('@kiki/session-core/session').SessionViewState | undefined,
  transcriptRenders: 0,
  transcript: undefined as import('../Transcript').TranscriptProps | undefined,
  readMedia: vi.fn(),
  mediaProviderProps: [] as Array<{ apiRef?: unknown }>,
  host: { kind: 'browser' } as {
    kind: string;
    pickFiles?: () => Promise<Array<{ name: string; size: number; type: string; read(): Promise<File> }> | null>;
  },
}));

vi.mock('../../state/connection', () => {
  const client = {
      listModels: harness.listModels,
      readSessionMediaPreviewBytes: harness.readMedia,
      readingOptions: () => ({}),
      getAgentCapabilities: harness.readCapabilities,
      fsSearch: harness.fsSearch,
      listSessionSkills: harness.listSessionSkills,
      activateSkill: harness.activateSkill,
      sendAgentMessage: harness.sendAgentMessage,
      isNativeAgent: harness.isNativeAgent,
      stopAgentTask: harness.stopAgentTask,
      getAutoCompact: harness.getAutoCompact,
      setAgentModel: harness.setAgentModel,
      setAgentEffort: harness.setAgentEffort,
      // Model-switch surface the workspace now mounts (panel + queue state).
      switchAgentModel: harness.switchAgentModel,
      updateAgentModelSwitch: harness.updateAgentModelSwitch,
      cancelAgentModelSwitch: harness.cancelAgentModelSwitch,
      recoverAgentModelSwitch: harness.recoverAgentModelSwitch,
      listAgentModelSwitches: harness.listAgentModelSwitches,
      subscribeAgentModelSwitches: harness.subscribeAgentModelSwitches,
      getConfig: harness.getConfig,
      patchConfig: harness.patchConfig,
      foldBranch: harness.foldBranch,
      get promoteAgent() { return harness.promoteAvailable ? harness.promoteAgent : undefined; },
      get sessions() { return harness.promoteAvailable ? { promoteAgent: harness.promoteAgent } : {}; },
      klient: { rest: { executors: { getModels: harness.getExecutorModels }, agents: { referenceCandidates: harness.referenceCandidates } } },
  };
  const connection = () => ({ scopeId: harness.scopeId, client,
    klient: {
      session: () => ({ getAgentExecutor: harness.getAgentExecutor, agent: harness.agent }),
      events: { on: () => ({ ready: Promise.resolve(), dispose: () => {} }) },
      global: {
        agentPanel: {
          read: (query: unknown, options: { signal: AbortSignal }) =>
            harness.readCapabilities(query, options.signal),
        },
      },
    },
  });
  return {
    useConnection: connection,
    useOptionalConnection: connection,
    useOptionalControllerRegistry: () => null,
  };
});

vi.mock('../ConversationShell', () => ({
  EMPTY_SLOTS: { header: null, dock: null, heroFooter: null, rail: null, footer: null, preview: null },
  useOptionalConversationShell: () =>
    harness.shellEnabled
      ? {
          slots: {
            header: harness.header,
            dock: harness.dock,
            heroFooter: null,
            rail: null,
            footer: null,
            preview: null,
          },
        }
      : null,
}));
vi.mock('../ActivityHistory', () => ({ revealSubagentCard: () => true }));
vi.mock('../AgentBreadcrumb', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../AgentBreadcrumb')>();
  return {
    ...actual,
    AgentBreadcrumb: () => null,
    AgentRelations: () => null,
  };
});
vi.mock('../mediaPreview', () => ({
  MediaPreviewProvider: (props: { children?: ReactNode; apiRef?: unknown }) => {
    harness.mediaProviderProps.push(props);
    return props.children;
  },
}));
vi.mock('../PreviewToggleButton', () => ({ PreviewToggleButton: () => <div data-preview-toggle-probe /> }));
vi.mock('../rail-variants/DefaultSections', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../rail-variants/DefaultSections')>()),
  ProfileHead: ({ label }: { label: string }) => <div data-rail-profile-head>{label}</div>,
  CapabilitiesBlock: () => null,
}));
vi.mock('../persona/PersonaSettingsUpdate', () => ({ PersonaSettingsUpdate: () => null }));
vi.mock('../AgentPanelContainer', () => ({ AgentPanelContainer: () => null }));
vi.mock('../RightRail', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../RightRail')>();
  return {
    ...actual,
    RightRail: (props: ComponentProps<typeof actual.RightRail>) => {
      harness.railState = props.state;
      return harness.mountRealRail ? <actual.RightRail {...props} /> : null;
    },
  };
});
vi.mock('../../host', () => ({ useHost: () => harness.host }));
vi.mock('../../host/vscode', () => ({ isVscodeWebview: () => false, vscodeHost: { preparePrompt: vi.fn() } }));
// `memo` like the real component, so a render count shows whether the props
// the workspace passes keep their identity.
vi.mock('../Transcript', async () => {
  const { memo } = await import('react');
  const { useInteractionPlacement: readPlacement } = await import('../Interactions');
  const { AdmissionLine, useAdmissionView } = await import('../timeline/AdmissionLine');
  function Admission({ promptId }: { promptId?: string }) {
    const view = useAdmissionView(promptId);
    return view && <AdmissionLine view={view} />;
  }
  const { useMessageViewContext: readMessageView } = await import('../message/messageViewContext');
  return { Transcript: memo((props: import('../Transcript').TranscriptProps) => {
    harness.transcript = props;
    const { state, agentId, showQueuedPrompts } = props;
    harness.transcriptRenders += 1;
    const placement = readPlacement();
    const messageView = readMessageView();
    return <div data-timeline-agent={agentId ?? 'main'} data-timeline-blocks={state.blocks.length}
      data-timeline-queued={showQueuedPrompts === true ? 'shown' : 'hidden'}
      data-timeline-error={state.loadError} data-timeline-ready={state.transcriptReady === true ? 'true' : 'false'}
      data-interaction-in-tray={placement.inTray ? 'true' : 'false'}
      data-message-view-session={messageView.sessionId ?? ''}
      data-message-view-persona={messageView.persona?.name ?? ''}
      data-message-view-internal={messageView.internalProse ? 'true' : 'false'}>
      {state.blocks.filter((block) => block.kind === 'user').map(block =>
        <span key={block.id} data-timeline-user={block.text} data-timeline-optimistic={block.optimisticStatus}>
          <Admission promptId={block.promptId} />
        </span>)}
      {state.blocks.filter((block) => block.kind === 'assistant').map((block, index) => {
        const blockId = block.id ?? `assistant-${index}`;
        return <p key={`assistant-${blockId}`} data-quote-source={blockId} data-source-block-id={blockId}>{block.text}</p>;
      })}
    </div>;
  }) };
});
vi.mock('./ResyncStatusBanner', () => ({ ResyncStatusBanner: () => null }));
vi.mock('../../lib/toasts', () => ({ pushToast: harness.pushToast }));

let root: Root;
let container: HTMLDivElement;
let header: HTMLDivElement;
let dock: HTMLDivElement;
let queries: QueryClient;

beforeEach(() => {
  vi.resetAllMocks();
  harness.transcript = undefined;
  harness.sendPrompt.mockResolvedValue({ status: 'running' });
  resetDraftMemoryForTests();
  resetComposerMemoryForTests();
  clearStoredDrafts();
  localStorage.setItem('kiki.locale', 'en');
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  harness.listModels.mockResolvedValue({ items: [] });
  harness.getAgentExecutor.mockResolvedValue('native');
  harness.switchAgentModel.mockImplementation(async (_sessionId, agentId, input) => ({ operationId: input.operationId, agentId, state: 'pending', fromModel: input.model, toModel: input.model, mode: input.mode }));
  harness.agent.mockReturnValue({ setPermission: harness.setPermission, getPermission: harness.getPermission, enterPlan: harness.enterPlan, exitPlan: harness.exitPlan, cancel: harness.cancelAgent });
  harness.getPermission.mockResolvedValue('auto');
  harness.getAutoCompact.mockRejectedValue(new Error('auto-compact unavailable'));
  harness.setPermission.mockResolvedValue(undefined);
  harness.enterPlan.mockResolvedValue(undefined);
  harness.exitPlan.mockResolvedValue(undefined);
  harness.getExecutorModels.mockResolvedValue(externalModelCatalog());
  harness.readCapabilities.mockResolvedValue({
    context: 'live',
    owner: { profile: 'general', agent_id: 'child' },
    available: true,
    profile: { name: 'general' },
    targets: [],
    tools: [],
    skills: [],
    metrics: {},
  });
  harness.shellEnabled = true;
  harness.promoteAvailable = false;
  harness.mountRealRail = false;
  harness.isNativeAgent.mockResolvedValue(true);
  harness.scopeId = 'direct:one';
  harness.host = { kind: 'browser' };
  harness.mediaProviderProps.length = 0;
  harness.listSessionSkills.mockResolvedValue({ skills: [] });
  harness.fsSearch.mockResolvedValue({ items: [], sort_scope: 'page' });
  harness.referenceCandidates.mockResolvedValue({ items: [], delegation_available: true });
  harness.activateSkill.mockResolvedValue({});
  // The child workspace mounts the model-switch surface: an empty list, an
  // attachable event pair, and the config reads behind the preferences.
  harness.listAgentModelSwitches.mockResolvedValue([]);
  harness.subscribeAgentModelSwitches.mockReturnValue({ ready: Promise.resolve(), dispose: () => {} });
  harness.getConfig.mockResolvedValue({});
  harness.patchConfig.mockResolvedValue({});
  harness.foldBranch.mockResolvedValue({ sealed: true });
  harness.listModels.mockResolvedValue({ items: [
    { id: 'fixture/kiki-pro', provider_id: 'fixture', remote_id: 'kiki-pro' },
    { id: 'fixture/other', provider_id: 'fixture', remote_id: 'other' },
  ] });
  const rawContainer = document.createElement('div');
  header = document.createElement('div');
  const rawDock = document.createElement('div');
  document.body.append(rawContainer, header, rawDock);
  harness.header = header;
  harness.dock = rawDock;
  root = createRoot(rawContainer);
  container = withPortalQueries(rawContainer);
  dock = withPortalQueries(rawDock);
  queries = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(async () => {
  await act(async () => root.unmount());
  queries.clear();
  harness.header = null;
  container.remove();
  header.remove();
  dock.remove();
  harness.dock = null;
});

async function settle() {
  for (let i = 0; i < 5; i += 1) {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  }
}

async function attachmentButton(scope: HTMLElement = dock): Promise<HTMLButtonElement> {
  if (scope.querySelector('[data-attach-button]') === null) {
    await act(async () => { scope.querySelector<HTMLButtonElement>('[data-add-menu-trigger]')!.click(); });
  }
  return scope.querySelector<HTMLButtonElement>('[data-attach-button]')!;
}

async function clickAttach(): Promise<void> {
  const button = await attachmentButton();
  await act(async () => { button.click(); });
}

async function sendNowFromComposer(): Promise<void> {
  await act(async () => {
    composerInput(dock).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }));
  });
}

async function typeText(input: ComposerInputElement, value: string): Promise<void> {
  await act(async () => {
    setComposerInputValue(input, value);
  });
}

it('keeps dispatch policy out of the workspace header and mounts the shared composer', async () => {
  harness.readCapabilities.mockResolvedValue({
    context: 'live',
    owner: { profile: 'general', agent_id: 'child' },
    available: true,
    profile: { name: 'general', subagent_policy: 'strict' },
    targets: [],
    tools: [],
    skills: [],
    metrics: {},
  });
  const main: AgentTreeNode = {
    agentId: 'main', name: 'main', label: 'Main', status: 'completed', busy: false,
    toolCallCount: 0, childIds: ['child'],
  };
  const child: AgentTreeNode = {
    agentId: 'child', parentAgentId: 'main', name: 'general', label: 'General',
    status: 'completed', busy: false, toolCallCount: 0, childIds: [],
  };
  const forest: AgentForest = { roots: [main], byId: { main, child } };
  const sessionState = { ...createViewState('session'), loaded: true };

  await act(async () => root.render(
    <QueryClientProvider client={queries}>
      <I18nProvider>
        <MemoryRouter>
          <AgentWorkspace
          target={{ sessionId: 'session', agentId: 'child' }}
          controller={null}
          sessionState={sessionState}
          forest={forest}
          navigation={{ openAgent: vi.fn(), openAgentRoute: vi.fn(), openSession: vi.fn() }}
          railOpen={false}
          railIsOverlay={false}
          onToggleRail={vi.fn()}
          onCloseRail={vi.fn()}
          onCancelTask={vi.fn()}
          onStopAgentTask={vi.fn().mockResolvedValue(undefined)}
          previewApiRef={createRef<MediaPreviewApi>()}
        />
        </MemoryRouter>
      </I18nProvider>
    </QueryClientProvider>,
  ));
  await settle();

  const reads = harness.readCapabilities.mock.calls;
  expect(reads.length).toBeGreaterThanOrEqual(1);
  for (const call of reads) {
    expect(call[0]).toEqual({ session_id: 'session', agent_id: 'child' });
  }
  expect(header.querySelector('[data-dispatch-policy]')).toBeNull();
  expect(header.querySelector('[data-recommendation-status]')).toBeNull();
  expect(dock.querySelector('[data-composer-variant="subagent"]')).not.toBeNull();
});

it('enables running fullscreen composer send, model switch, and stop', async () => {
  harness.sendAgentMessage.mockResolvedValue({});
  harness.setAgentModel.mockResolvedValue(undefined);
  harness.stopAgentTask.mockResolvedValue(undefined);
  await renderWorkspace({
    forest: testForest('running', true),
    sessionState: {
      ...createViewState('session'),
      loaded: true,
      tasks: [{ id: 'task-1', kind: 'subagent', status: 'running', agent_id: 'child' }] as never,
    },
  });
  await settle();
  const textarea = composerInput(dock);
  await typeText(textarea, 'next step');
  await settle();
  expect(textarea.value).toBe('next step');
  const sendButton = dock.querySelector<HTMLButtonElement>('[aria-label="Queue prompt"]');
  expect(sendButton?.disabled).toBe(false);
  await act(async () => { sendButton?.click(); });
  await settle();
  expect(harness.sendAgentMessage).toHaveBeenCalledWith('session', 'child', 'next step', [
    { type: 'text', text: 'next step' },
  ], expect.any(String), undefined);
  const modelSelect = dock.querySelector<HTMLButtonElement>('#composer-model-select')!;
  expect(modelSelect.disabled).toBe(false);
  await act(async () => { modelSelect.click(); });
  await act(async () => {
    dock.querySelector<HTMLButtonElement>('[role="option"][data-option-value="fixture/other"]')?.click();
  });
  expect(harness.setAgentModel).toHaveBeenCalledWith('session', 'child', 'fixture/other');
  // A running child without a pending interaction shows its live working status
  // in the composer status line just like main.
  expect(dock.querySelector('[data-composer-working]')).not.toBeNull();
  await act(async () => { dock.querySelector<HTMLButtonElement>('[aria-label="Stop this turn"]')?.click(); });
  expect(harness.stopAgentTask).toHaveBeenCalledWith('session', 'main', 'task-1');
});

it('stops an initial branch turn without a parent task through the selected agent facade', async () => {
  await renderWorkspace({ forest: testForest('running', true) });
  await settle();
  const stop = dock.querySelector<HTMLButtonElement>('[aria-label="Stop this turn"]');
  expect(stop).not.toBeNull();
  await act(async () => { stop!.click(); });
  expect(harness.agent).toHaveBeenCalledWith('child');
  expect(harness.cancelAgent).toHaveBeenCalledExactlyOnceWith();
  expect(harness.stopAgentTask).not.toHaveBeenCalled();
});

it.each(['approval', 'question'] as const)('preserves child pending %s state instead of showing working', async (pendingInteraction) => {
  const forest = testForest('running', true);
  await renderWorkspace({
    forest,
    railOpen: true,
    slots: { header, dock, rail: document.createElement('div'), heroFooter: null, footer: null, preview: null },
    controller: controllerStub({ forest, agentStates: { child: {
      ...createViewState('session'), loaded: true, busy: true, pendingInteraction,
    } } }),
  });
  await settle();
  expect(harness.railState?.pendingInteraction).toBe(pendingInteraction);
  expect(dock.querySelector('[data-composer-working]')).toBeNull();
});

it('renders working status and last-response time in child composer status line while running', async () => {
  const now = Date.now();
  const child1Time = now - 15_000;
  const child1Iso = new Date(child1Time).toISOString();
  const forest = {
    roots: [{ agentId: 'main', name: 'main', label: 'Main', status: 'completed', busy: false, toolCallCount: 0, childIds: ['child-1'] }],
    byId: {
      main: { agentId: 'main', name: 'main', label: 'Main', status: 'completed', busy: false, toolCallCount: 0, childIds: ['child-1'] },
      'child-1': { agentId: 'child-1', parentAgentId: 'main', name: 'worker1', label: 'Worker 1', model: 'fixture/kiki-pro', status: 'running', busy: true, toolCallCount: 0, childIds: [] },
    },
  } as AgentForest;

  const agentStates: Record<string, ReturnType<typeof createViewState>> = {
    'child-1': {
      ...createViewState('session'),
      loaded: true,
      busy: true,
      turnStartedAt: child1Time - 50_000,
      blocks: [
        { id: 'u1', kind: 'user', text: 'start child 1' },
        { id: 'a1', kind: 'assistant', text: 'working on it', createdAt: child1Iso, streaming: false },
      ] as never,
    },
  };

  const controller = {
    subscribeAgent: () => () => {},
    getAgentState: (agentId: string) => agentStates[agentId] ?? EMPTY_AGENT_STATE,
    getForest: () => forest,
    retainHistoryRead: () => () => {},
    retainHistoryPreview: () => () => {},
  } as unknown as SessionController;

  await renderWorkspace({
    target: { sessionId: 'session', agentId: 'child-1' },
    controller,
    forest,
  });
  await settle();

  const workingLine = dock.querySelector<HTMLElement>('[data-composer-working]');
  expect(workingLine).not.toBeNull();
  expect(workingLine!.dataset['turnStartedAt']).toBe(String(child1Time - 50_000));
  expect(workingLine!.dataset['lastResponseAt']).toBe(String(child1Time));
  expect(workingLine?.textContent).toContain('Working · 1m 5s');
  expect(workingLine?.textContent).toContain('last response 15s ago');
  expect(header.querySelector('header')?.className).toContain('@container/center');
});

async function sendNowToBusyChild(
  sendPromptNow: ReturnType<typeof vi.fn>,
): Promise<ComposerInputElement> {
  const controller = Object.assign(
    controllerStub({ forest: testForest('running', true), agentStates: {} }),
    { sendPromptNow },
  );
  await renderWorkspace({ controller, forest: testForest('running', true) });
  await settle();
  const textarea = composerInput(dock);
  await typeText(textarea, 'look at the tests too');
  await settle();
  await act(async () => { dock.querySelector<HTMLButtonElement>('[aria-label="Send into this turn"]')?.click(); });
  await settle();
  return textarea;
}

it('steers a busy native child on plain send (button and Enter) through the shared send-now ledger, not its mailbox', async () => {
  const sendPromptNow = vi.fn().mockResolvedValue({ promptId: 'p', outcome: 'steered' });
  const textarea = await sendNowToBusyChild(sendPromptNow);
  expect(sendPromptNow).toHaveBeenCalledWith({
    agentId: 'child', text: 'look at the tests too', content: [{ type: 'text', text: 'look at the tests too' }],
  });
  expect(harness.sendAgentMessage).not.toHaveBeenCalled();
  expect(textarea.value).toBe('');
  expect(harness.pushToast).not.toHaveBeenCalled();

  await typeText(textarea, 'enter steers too');
  await act(async () => {
    textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  });
  await settle();
  expect(sendPromptNow).toHaveBeenCalledTimes(2);
  expect(sendPromptNow).toHaveBeenLastCalledWith({
    agentId: 'child', text: 'enter steers too', content: [{ type: 'text', text: 'enter steers too' }],
  });
  expect(harness.sendAgentMessage).not.toHaveBeenCalled();
});

it('does not render a duplicate optimistic user bubble when Send now already publishes a pending steer row', async () => {
  const forest = testForest('running', true);
  let childState = { ...createViewState('session'), loaded: true, transcriptReady: true, busy: true };
  const listeners = new Set<() => void>();
  let resolveSendNow!: (value: { promptId: string; outcome: 'steered' }) => void;
  const sendPromptNow = vi.fn(({ text }: { agentId?: string; text: string }) => {
    childState = {
      ...childState,
      blocks: [
        ...childState.blocks,
        {
          kind: 'user',
          id: 'user-steer-controller-1',
          promptId: 'steer-controller-1',
          text,
          createdAt: '2026-11-22T01:00:00.000Z',
          steerStatus: 'sending',
        },
      ],
    };
    for (const listener of listeners) listener();
    return new Promise<{ promptId: string; outcome: 'steered' }>((resolve) => { resolveSendNow = resolve; });
  });
  const controller = Object.assign(controllerStub({ forest, agentStates: { child: childState } }), {
    getAgentState: (id: string) => (id === 'child' ? childState : createViewState('session')),
    subscribeAgent: (id: string, listener: () => void) => {
      if (id !== 'child') return () => {};
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    sendPromptNow,
  }) as unknown as SessionController;
  await renderWorkspace({ forest, controller, sessionState: { ...createViewState('session'), loaded: true } });
  await settle();
  await typeText(composerInput(dock), 'steer once without echo dup');
  await sendNowFromComposer();
  await settle();
  const timeline = container.querySelector('[data-timeline-agent="child"]')!;
  expect(timeline.querySelectorAll('[data-timeline-user="steer once without echo dup"]')).toHaveLength(1);
  await act(async () => { resolveSendNow({ promptId: 'steer-controller-1', outcome: 'steered' }); });
  await settle();
  expect(timeline.querySelectorAll('[data-timeline-user="steer once without echo dup"]')).toHaveLength(1);
});

it('sends a busy native child timing pick once, then returns to steering on the next plain send', async () => {
  harness.sendAgentMessage.mockResolvedValue(null);
  const sendPromptNow = vi.fn().mockResolvedValue({ promptId: 'p', outcome: 'steered' });
  const forest = testForest('running', true);
  const controller = Object.assign(controllerStub({ forest, agentStates: {} }), { sendPromptNow });
  await renderWorkspace({ controller, forest });
  await settle();
  const textarea = composerInput(dock);
  await typeText(textarea, 'defer this child prompt');
  expect(dock.querySelector('[aria-label="Send into this turn"]')).not.toBeNull();
  await act(async () => {
    dock.querySelector('[data-send-timing-root]')!
      .dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
  });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 300)); });
  expect(dock.querySelector('[data-send-timing="default"]')).toBeNull();
  expect(dock.querySelector('[data-send-timing="agent_idle"]')).not.toBeNull();
  const pick = dock.querySelector<HTMLButtonElement>('[data-send-timing="subagents_done"]');
  expect(pick).not.toBeNull();
  await act(async () => { pick!.click(); });
  await settle();
  expect(sendPromptNow).not.toHaveBeenCalled();
  expect(harness.sendAgentMessage).toHaveBeenCalledTimes(1);
  expect(harness.sendAgentMessage).toHaveBeenLastCalledWith('session', 'child', 'defer this child prompt', [
    { type: 'text', text: 'defer this child prompt' },
  ], expect.any(String), undefined, 'subagents_done');

  await typeText(textarea, 'defer until turn ends');
  await act(async () => {
    dock.querySelector('[data-send-timing-root]')!
      .dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
  });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 300)); });
  await act(async () => { dock.querySelector<HTMLButtonElement>('[data-send-timing="agent_idle"]')!.click(); });
  await settle();
  expect(sendPromptNow).not.toHaveBeenCalled();
  expect(harness.sendAgentMessage).toHaveBeenCalledTimes(2);
  expect(harness.sendAgentMessage).toHaveBeenLastCalledWith('session', 'child', 'defer until turn ends', [
    { type: 'text', text: 'defer until turn ends' },
  ], expect.any(String), undefined);

  await typeText(textarea, 'plain child prompt');
  await clickComposerSend();
  expect(harness.sendAgentMessage).toHaveBeenCalledTimes(2);
  expect(sendPromptNow).toHaveBeenCalledExactlyOnceWith({
    agentId: 'child', text: 'plain child prompt', content: [{ type: 'text', text: 'plain child prompt' }],
  });
});

it('keeps the original key and timing on an unconfirmed same-draft retry, then returns to steering after acceptance', async () => {
  harness.sendAgentMessage
    .mockRejectedValueOnce(new NativeChildPromptSendError(new Error('response lost')))
    .mockResolvedValue(null);
  const sendPromptNow = vi.fn().mockResolvedValue({ promptId: 'p', outcome: 'steered' });
  const forest = testForest('running', true);
  const controller = Object.assign(controllerStub({ forest, agentStates: {} }), { sendPromptNow });
  await renderWorkspace({ controller, forest });
  await settle();
  const textarea = composerInput(dock);
  await typeText(textarea, 'defer this unconfirmed prompt');
  await act(async () => {
    dock.querySelector('[data-send-timing-root]')!
      .dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
  });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 300)); });
  await act(async () => { dock.querySelector<HTMLButtonElement>('[data-send-timing="subagents_done"]')!.click(); });
  await settle();
  expect(sendPromptNow).not.toHaveBeenCalled();
  expect(harness.sendAgentMessage).toHaveBeenCalledTimes(1);
  const originalKey = harness.sendAgentMessage.mock.calls[0]?.[4];
  expect(harness.sendAgentMessage.mock.calls[0]?.[6]).toBe('subagents_done');
  expect(textarea.value).toBe('defer this unconfirmed prompt');

  await clickComposerSend();
  expect(sendPromptNow).not.toHaveBeenCalled();
  expect(harness.sendAgentMessage).toHaveBeenCalledTimes(2);
  expect(harness.sendAgentMessage.mock.calls[1]?.[4]).toBe(originalKey);
  expect(harness.sendAgentMessage.mock.calls[1]?.[6]).toBe('subagents_done');
  expect(textarea.value).toBe('');

  await typeText(textarea, 'next plain prompt');
  await clickComposerSend();
  expect(harness.sendAgentMessage).toHaveBeenCalledTimes(2);
  expect(sendPromptNow).toHaveBeenCalledExactlyOnceWith({
    agentId: 'child', text: 'next plain prompt', content: [{ type: 'text', text: 'next plain prompt' }],
  });
});

it('searches session files from @ mentions in a known child composer and chips the picked file', async () => {
  harness.fsSearch.mockResolvedValue({
    items: [{ path: 'src/agent.ts', name: 'agent.ts', kind: 'file', score: 1, match_positions: [] }],
    sort_scope: 'page',
  });
  const sendPromptNow = vi.fn().mockResolvedValue({ promptId: 'p', outcome: 'steered' });
  const forest = testForest('running', true);
  const controller = Object.assign(controllerStub({ forest, agentStates: {} }), { sendPromptNow });
  await renderWorkspace({ controller, forest });
  await settle();
  const textarea = composerInput(dock);
  await typeText(textarea, '@agent');
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 280)); });
  await settle();
  expect(harness.fsSearch).toHaveBeenCalledWith(
    'session',
    { query: 'agent', limit: 30 },
    expect.any(AbortSignal),
  );
  const option = dock.querySelector<HTMLElement>('[data-mention-file-list] [role="option"]');
  expect(option?.textContent).toContain('agent.ts');
  await act(async () => { option!.click(); });
  await settle();
  expect(textarea.value).toBe('');
  expect(dock.querySelector('[data-attachment-chips]')?.textContent).toContain('agent.ts');
});

it('hands a refused child send-now back to the composer with the reason', async () => {
  const sendPromptNow = vi.fn().mockRejectedValue(new SendNowError('refused', new Error('model differs')));
  const textarea = await sendNowToBusyChild(sendPromptNow);
  expect(textarea.value).toBe('look at the tests too');
  expect(harness.pushToast).toHaveBeenCalledWith(expect.objectContaining({ tone: 'error' }));
});

it('recovers a failed child send-now into a newly mounted empty composer, including attachments', async () => {
  let rejectSend!: (error: unknown) => void;
  const sendPromptNow = vi.fn(() => new Promise<never>((_resolve, reject) => { rejectSend = reject; }));
  const controller = Object.assign(
    controllerStub({ forest: testForest('running', true), agentStates: {} }),
    { sendPromptNow },
  );
  harness.host = { kind: 'browser', pickFiles: async () => [{
    name: 'shot.png', size: 1, type: 'image/png',
    read: async () => new File(['x'], 'shot.png', { type: 'image/png' }),
  }] };
  await renderWorkspace({ controller, forest: testForest('running', true) });
  await settle();
  const textarea = composerInput(dock);
  await typeText(textarea, 'recover this turn');
  await clickAttach();
  await settle();
  expect(dock.querySelector('[data-attachment-chips]')).not.toBeNull();
  await sendNowFromComposer();
  await settle();
  expect(sendPromptNow).toHaveBeenCalledWith(expect.objectContaining({ text: 'recover this turn' }));
  expect(textarea.value).toBe('');

  await act(async () => root.render(null));
  await renderWorkspace({ controller: controllerStub({ forest: testForest('running', true), agentStates: {} }), forest: testForest('running', true) });
  await settle();
  const remounted = composerInput(dock);
  expect(remounted.value).toBe('');
  expect(dock.querySelector('[data-attachment-chips]')).toBeNull();

  await act(async () => { rejectSend(new SendNowError('refused', new Error('turn rejected'))); });
  await settle();
  expect(remounted.value).toBe('recover this turn');
  expect(dock.querySelector('[data-attachment-chips] img')).not.toBeNull();
});

it('does not overwrite a newer draft written by a remounted child before send-now fails', async () => {
  let rejectSend!: (error: unknown) => void;
  const sendPromptNow = vi.fn(() => new Promise<never>((_resolve, reject) => { rejectSend = reject; }));
  const forest = testForest('running', true);
  await renderWorkspace({
    controller: Object.assign(controllerStub({ forest, agentStates: {} }), { sendPromptNow }),
    forest,
  });
  await settle();
  const textarea = composerInput(dock);
  await typeText(textarea, 'stale in-flight text');
  await sendNowFromComposer();
  await settle();
  await act(async () => root.render(null));
  await renderWorkspace({ controller: controllerStub({ forest, agentStates: {} }), forest });
  await settle();
  const remounted = composerInput(dock);
  await typeText(remounted, 'newer mounted draft');
  await settle();
  await act(async () => { rejectSend(new SendNowError('refused', new Error('turn rejected'))); });
  await settle();
  expect(remounted.value).toBe('newer mounted draft');
});

it('uses the executor steer contract for an external child plain send while withholding deferred timing menus', async () => {
  harness.isNativeAgent.mockResolvedValue(false);
  const sendPromptNow = vi.fn().mockResolvedValue({ promptId: 'p', outcome: 'steered' });
  const forest = testForest('running', true, { executorId: 'example-acp', model: 'gemini-3.8-flash-medium' });
  const controller = Object.assign(controllerStub({ forest, agentStates: {} }), { sendPromptNow });
  await renderWorkspace({ controller, forest });
  await settle();
  const textarea = composerInput(dock);
  await typeText(textarea, 'look at the tests too');
  await settle();
  await act(async () => {
    dock.querySelector('[data-send-timing-root]')!
      .dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
  });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 300)); });
  expect(dock.querySelector('[data-send-timing-menu]')).toBeNull();
  await act(async () => { dock.querySelector<HTMLButtonElement>('[aria-label="Send into this turn"]')?.click(); });
  await settle();
  expect(sendPromptNow).toHaveBeenCalledWith({
    agentId: 'child', text: 'look at the tests too', content: [{ type: 'text', text: 'look at the tests too' }],
  });
  expect(harness.sendAgentMessage).not.toHaveBeenCalled();
});

it('explains a queued child Send now with the reason the server reported', async () => {
  const sendPromptNow = vi.fn().mockResolvedValue({ promptId: 'p', outcome: 'queued', reason: 'steer_rejected' });
  await sendNowToBusyChild(sendPromptNow);
  expect(harness.pushToast).toHaveBeenCalledWith({ tone: 'info', text: translate('en', 'sv.steerQueuedRejected') });
});

it('keeps an acknowledged external unknown off the child composer and explains the queue hold', async () => {
  harness.isNativeAgent.mockResolvedValue(false);
  const sendPromptNow = vi.fn().mockResolvedValue({ promptId: 'external-original', outcome: 'queued', reason: 'external_retry' });
  const textarea = await sendNowToBusyChild(sendPromptNow);
  expect(textarea.value).toBe('');
  expect(sendPromptNow).toHaveBeenCalledTimes(1);
  expect(harness.sendAgentMessage).not.toHaveBeenCalled();
  expect(harness.pushToast).toHaveBeenCalledExactlyOnceWith({ tone: 'info', text: translate('en', 'sv.steerQueuedExternalUnknown') });
});

it('does not guess delivery for a child Send now whose response was lost', async () => {
  const sendPromptNow = vi.fn().mockRejectedValue(new SendNowError('unknown', new Error('response lost')));
  const textarea = await sendNowToBusyChild(sendPromptNow);
  // The message may already be in the turn: it is neither re-sent nor claimed
  // as queued, and the composer stays empty for an explicit follow-up.
  expect(sendPromptNow).toHaveBeenCalledTimes(1);
  expect(textarea.value).toBe('');
  expect(harness.pushToast).toHaveBeenCalledWith(expect.objectContaining({
    tone: 'error',
    text: translate('en', 'sv.steerUnknown', { detail: 'response lost' }),
  }));
  expect(harness.pushToast).not.toHaveBeenCalledWith(expect.objectContaining({ text: translate('en', 'sv.steerQueued') }));
});

it('consumes the final durable reason after the first acknowledgement, once', async () => {
  const sendPromptNow = vi.fn().mockResolvedValue({ promptId: 'p', outcome: 'restoring' });
  const forest = testForest('running', true);
  const controller = Object.assign(controllerStub({ forest, agentStates: {} }), { sendPromptNow });
  await renderWorkspace({ controller, forest });
  await settle();
  const textarea = composerInput(dock);
  await typeText(textarea, 'late receipt');
  await settle();
  await sendNowFromComposer();
  await settle();
  expect(sendPromptNow).toHaveBeenCalled();
  expect(harness.pushToast).not.toHaveBeenCalled();

  const queued: PromptItem = {
    prompt_id: 'p', user_message_id: 'u', agent_id: 'child', status: 'queued', admission: 'admitted',
    delivery_state: 'queued', delivery_reason: 'target_changed',
    content: [{ type: 'text', text: 'late receipt' }], created_at: '2026-10-20T00:00:00.000Z',
  };
  await renderWorkspace({
    controller, forest,
    sessionState: { ...createViewState('session'), loaded: true, durableIngress: [queued] },
  });
  await settle();
  expect(harness.pushToast).toHaveBeenCalledWith({ tone: 'info', text: translate('en', 'sv.steerQueuedTargetChanged') });

  // The same final receipt read again is not a second explanation.
  await renderWorkspace({
    controller, forest,
    sessionState: { ...createViewState('session'), loaded: true, durableIngress: [{ ...queued }] },
  });
  await settle();
  expect(harness.pushToast).toHaveBeenCalledTimes(1);

  // Once the prompt runs, the transcript owns it: no late queued notice.
  await renderWorkspace({
    controller, forest,
    sessionState: {
      ...createViewState('session'), loaded: true,
      durableIngress: [{ ...queued, status: 'running', delivery_state: undefined, delivery_reason: undefined }],
    },
  });
  await settle();
  expect(harness.pushToast).toHaveBeenCalledTimes(1);
});

it('lets a started child prompt win over a stale queued durable receipt', async () => {
  const sendPromptNow = vi.fn().mockResolvedValue({ promptId: 'p', outcome: 'restoring' });
  const forest = testForest('running', true);
  await renderWorkspace({ controller: Object.assign(controllerStub({ forest, agentStates: {} }), { sendPromptNow }), forest });
  await settle();
  const textarea = composerInput(dock);
  await typeText(textarea, 'already running');
  await settle();
  await sendNowFromComposer();
  await settle();
  expect(harness.pushToast).not.toHaveBeenCalled();

  // The transcript already shows the prompt running; the ingress still keeps
  // its earlier admitted/queued receipt with a reason. Canonical wins.
  const started = {
    ...createViewState('session'), loaded: true,
    blocks: [{ kind: 'user', id: 'row', promptId: 'p', promptStatus: 'running', text: 'already running', createdAt: '2026-10-20T00:00:00.000Z' }],
  } as ReturnType<typeof createViewState>;
  const stale: PromptItem = {
    prompt_id: 'p', user_message_id: 'u', status: 'queued', admission: 'admitted',
    delivery_state: 'queued', delivery_reason: 'target_changed',
    content: [{ type: 'text', text: 'already running' }], created_at: '2026-10-20T00:00:00.000Z',
  };
  await renderWorkspace({
    controller: Object.assign(controllerStub({ forest, agentStates: { child: started } }), { sendPromptNow }),
    forest,
    sessionState: { ...createViewState('session'), loaded: true, durableIngress: [stale] },
  });
  await settle();
  expect(harness.pushToast).not.toHaveBeenCalled();
});

/** Minimal durable-mailbox acceptance returned by `client.sendAgentMessage`. */
function mailboxReceipt(overrides: {
  delivery: 'queued' | 'delivered';
  resumed?: boolean;
  deduplicated?: boolean;
  payloadConflict?: boolean;
}) {
  return {
    message: {
      messageId: 'message-1', sessionId: 'session', sourceAgentId: 'main', sourceTaskName: 'user',
      senderKind: 'user' as const, targetAgentId: 'child', targetTaskName: 'child',
      acceptedAt: 1, targetSeq: 1,
    },
    deduplicated: overrides.deduplicated ?? false,
    payloadConflict: overrides.payloadConflict ?? false,
    delivery: overrides.delivery,
    resumed: overrides.resumed,
  };
}

async function sendFromComposer(text: string): Promise<ComposerInputElement> {
  const textarea = composerInput(dock);
  await typeText(textarea, text);
  await settle();
  await act(async () => {
    dock.querySelector<HTMLButtonElement>(
      '[aria-label="Send message"], [aria-label="Queue prompt"], [aria-label="Send into this turn"]',
    )?.click();
  });
  await settle();
  return textarea;
}

it('toasts a queued mailbox receipt and clears the draft once the send settles', async () => {
  harness.sendAgentMessage.mockResolvedValue(mailboxReceipt({ delivery: 'queued' }));
  await renderWorkspace({ forest: testForest('completed') });
  await settle();
  const textarea = await sendFromComposer('next step');
  expect(harness.sendAgentMessage).toHaveBeenCalledWith('session', 'child', 'next step', [
    { type: 'text', text: 'next step' },
  ], expect.any(String), undefined);
  // A queued message reads as informational, not as a fresh delivery.
  expect(harness.pushToast).toHaveBeenCalledWith({
    tone: 'info',
    text: translate('en', 'agentMessage.pending'),
  });
  expect(textarea.value).toBe('');
});

it('marks a delivered mailbox receipt that resumed the agent', async () => {
  harness.sendAgentMessage.mockResolvedValue(mailboxReceipt({ delivery: 'delivered', resumed: true }));
  await renderWorkspace({ forest: testForest('completed') });
  await settle();
  await sendFromComposer('next step');
  expect(harness.pushToast).toHaveBeenCalledWith({
    tone: 'success',
    text: `${translate('en', 'agentMessage.delivered')} · ${translate('en', 'subagent.event.resumed')}`,
  });
});

it('presents a deduplicated receipt as already accepted, not as a fresh delivery', async () => {
  // The mailbox already held an equivalent message, so a queued delivery state
  // must not leak through as this send having queued a new prompt.
  harness.sendAgentMessage.mockResolvedValue(mailboxReceipt({ delivery: 'queued', deduplicated: true }));
  await renderWorkspace({ forest: testForest('completed') });
  await settle();
  const textarea = await sendFromComposer('next step');
  expect(harness.pushToast).toHaveBeenCalledWith({
    tone: 'info',
    text: translate('en', 'agentMessage.deduplicated'),
  });
  expect(harness.pushToast).not.toHaveBeenCalledWith({
    tone: 'info',
    text: translate('en', 'agentMessage.pending'),
  });
  expect(textarea.value).toBe('');
});

it('fails closed on a payload conflict and keeps the draft instead of reading as delivered', async () => {
  harness.sendAgentMessage.mockResolvedValue(
    mailboxReceipt({ delivery: 'delivered', payloadConflict: true }),
  );
  await renderWorkspace({ forest: testForest('completed') });
  await settle();
  const textarea = await sendFromComposer('next step');
  // The current text was not accepted: report it, never claim a delivery, and
  // never clear the draft.
  expect(harness.pushToast).not.toHaveBeenCalled();
  expect(textarea.value).toBe('next step');
  expect(dock.textContent).toContain(translate('en', 'agentMessage.payloadConflict'));
  const conflictedKey = harness.sendAgentMessage.mock.calls[0]?.[4];
  await clickComposerSend();
  expect(harness.sendAgentMessage.mock.calls[1]?.[4]).toBe(conflictedKey);
  expect(textarea.value).toBe('next step');
});

it('sends a native child without faking a mailbox receipt', async () => {
  // A native child keeps the prompt route; the composer must not invent a
  // queued/delivered receipt for a delivery it cannot observe.
  harness.sendAgentMessage.mockResolvedValue(null);
  await renderWorkspace({ forest: testForest('completed') });
  await settle();
  const textarea = await sendFromComposer('next step');
  expect(harness.sendAgentMessage).toHaveBeenCalledWith('session', 'child', 'next step', [
    { type: 'text', text: 'next step' },
  ], expect.any(String), undefined);
  expect(harness.pushToast).not.toHaveBeenCalled();
  expect(textarea.value).toBe('');
});

it('keeps the draft and raises no receipt when the mailbox send rejects', async () => {
  harness.sendAgentMessage.mockRejectedValue(new Error('mailbox unavailable'));
  await renderWorkspace({ forest: testForest('completed') });
  await settle();
  const textarea = await sendFromComposer('next step');
  expect(harness.pushToast).not.toHaveBeenCalled();
  // The rejected send never reached the clear step, so the draft survives.
  expect(textarea.value).toBe('next step');
});

it('throws a definitive 40001 child rejection instead of showing an unknown outcome, retaining attachments', async () => {
  harness.sendAgentMessage.mockRejectedValue(new NativeChildPromptSendError(new ApiError({
    code: 40001,
    msg: 'prompt.rejected',
    data: null,
  })));
  harness.host = { kind: 'browser', pickFiles: async () => [{
    name: 'shot.png', size: 1, type: 'image/png',
    read: async () => new File(['x'], 'shot.png', { type: 'image/png' }),
  }] };
  await renderWorkspace({ forest: testForest('completed') });
  await settle();
  const textarea = composerInput(dock);
  await typeText(textarea, 'inspect');
  await clickAttach();
  await settle();
  expect(dock.querySelector('[data-attachment-chips]')).not.toBeNull();
  await clickComposerSend();
  expect(textarea.value).toBe('inspect');
  expect(dock.querySelector('[data-attachment-chips]')).not.toBeNull();
  expect(dock.querySelector('[role="alert"]')?.textContent).toContain('prompt.rejected');
  expect(dock.textContent).not.toContain(translate('en', 'agentMessage.promptOutcomeUnknown'));
  expect(dock.textContent).not.toContain(translate('en', 'agentMessage.attachmentOutcomeUnknown'));
});

it('keeps a 50001 child rejection in the unknown-outcome recovery path', async () => {
  harness.sendAgentMessage.mockRejectedValue(new NativeChildPromptSendError(new ApiError({
    code: 50001,
    msg: 'server.internal_error',
    data: null,
  })));
  await renderWorkspace({ forest: testForest('completed') });
  await settle();
  const textarea = await sendFromComposer('next step');
  expect(textarea.value).toBe('next step');
  expect(dock.querySelector('[role="alert"]')?.textContent).toBe(translate('en', 'agentMessage.promptOutcomeUnknown'));
});

it('activates a child skill with its target, payload, switch dependency, and stable retry key', async () => {
  harness.listSessionSkills.mockResolvedValue({ skills: [{
    name: 'review', description: 'Review the current diff', path: '/skills/review/SKILL.md', source: 'project',
  }] });
  harness.listAgentModelSwitches.mockResolvedValue([pendingSwitch('skill-operation', 0)]);
  harness.host = { kind: 'browser', pickFiles: async () => [{
    name: 'shot.png', size: 1, type: 'image/png',
    read: async () => new File(['x'], 'shot.png', { type: 'image/png' }),
  }] };
  harness.activateSkill.mockRejectedValueOnce(new Error('activation unavailable')).mockResolvedValueOnce({});
  await renderWorkspace({ forest: testForest('completed') });
  await settle();
  const textarea = composerInput(dock);
  await typeText(textarea, '/review --fix');
  await clickAttach();
  await settle();
  expect(dock.querySelector('[data-attachment-chips]')).not.toBeNull();
  await clickComposerSend();

  expect(harness.sendAgentMessage).not.toHaveBeenCalled();
  expect(harness.activateSkill).toHaveBeenCalledTimes(1);
  const firstBody = harness.activateSkill.mock.calls[0]?.[2] as Record<string, unknown>;
  expect(harness.activateSkill.mock.calls[0]?.slice(0, 2)).toEqual(['session', 'review']);
  expect(firstBody).toMatchObject({
    args: '--fix',
    agent_id: 'child',
    user_input: '/review --fix',
    after_model_switch: 'skill-operation',
    prompt_id: expect.any(String),
  });
  expect(firstBody['attachments']).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'image' })]));
  expect(textarea.value).toBe('/review --fix');

  await clickComposerSend();
  expect(harness.activateSkill).toHaveBeenCalledTimes(2);
  const secondBody = harness.activateSkill.mock.calls[1]?.[2];
  expect(harness.activateSkill.mock.calls[1]?.slice(0, 2)).toEqual(['session', 'review']);
  expect(secondBody).toEqual(firstBody);
  expect(harness.activateSkill.mock.calls[1]?.[2]?.agent_id).not.toBe('main');
  expect(textarea.value).toBe('');
  expect(dock.querySelector('[data-attachment-chips]')).toBeNull();
});

it('forwards inline skills on a native child prompt and skips skill activation on an external child', async () => {
  harness.listSessionSkills.mockResolvedValue({
    skills: [{ name: 'review', description: 'Review the current diff', path: '/skills/review/SKILL.md', source: 'project' }],
  });
  harness.sendAgentMessage.mockResolvedValue(null);
  await renderWorkspace({ forest: testForest('completed', false, { executorId: 'native' }) });
  for (let index = 0; index < 4; index += 1) await settle();
  await sendFromComposer('Check the diff with /review please');
  expect(harness.activateSkill).not.toHaveBeenCalled();
  expect(harness.sendAgentMessage).toHaveBeenCalledWith(
    'session',
    'child',
    'Check the diff with /review please',
    [{ type: 'text', text: 'Check the diff with /review please' }],
    expect.any(String),
    undefined,
    undefined,
    [{ name: 'review' }],
  );

  // External child sends plain text without activating Kiki skills
  harness.sendAgentMessage.mockClear();
  await renderWorkspace({ forest: testForest('completed', false, { executorId: 'example-acp', model: 'vendor/model' }) });
  for (let index = 0; index < 4; index += 1) await settle();
  await sendFromComposer('Check the diff with /review please');
  expect(harness.activateSkill).not.toHaveBeenCalled();
  expect(harness.sendAgentMessage).toHaveBeenCalledWith(
    'session',
    'child',
    'Check the diff with /review please',
    [{ type: 'text', text: 'Check the diff with /review please' }],
    expect.any(String),
    undefined,
  );
});

async function clickComposerSend() {
  await act(async () => {
    dock.querySelector<HTMLButtonElement>(
      '[aria-label="Send message"], [aria-label="Queue prompt"], [aria-label="Send into this turn"]',
    )?.click();
  });
  await settle();
}

it('reuses one pending submission after a lost response, then releases it for an independent send', async () => {
  const accepted = new Map<string, string>();
  harness.sendAgentMessage.mockImplementation(async (_session: string, _agent: string, text: string, _content: unknown, key: string) => {
    if (typeof key !== 'string' || key.length === 0) throw new Error('missing idempotency key');
    const previous = accepted.get(key);
    if (previous !== undefined) return mailboxReceipt({ delivery: 'queued', deduplicated: true });
    accepted.set(key, text); // server accepted durably before the response was lost
    if (accepted.size === 1) throw new Error('response lost after accept');
    return mailboxReceipt({ delivery: 'queued' });
  });
  await renderWorkspace();
  await settle();
  const textarea = await sendFromComposer('next step');
  expect(textarea.value).toBe('next step');
  expect(accepted.size).toBe(1);
  await clickComposerSend();
  expect(accepted.size).toBe(1);
  expect(harness.sendAgentMessage.mock.calls[1]?.[4]).toBe(harness.sendAgentMessage.mock.calls[0]?.[4]);
  expect(textarea.value).toBe('');
  expect(harness.pushToast).toHaveBeenCalledWith({ tone: 'info', text: translate('en', 'agentMessage.deduplicated') });
  await sendFromComposer('next step');
  expect(accepted.size).toBe(2);
  expect(harness.sendAgentMessage.mock.calls[2]?.[4]).not.toBe(harness.sendAgentMessage.mock.calls[0]?.[4]);
});

it('replays a lost native prompt response under the same key without a mailbox delivery toast', async () => {
  const accepted = new Map<string, string>();
  harness.sendAgentMessage.mockImplementation(async (_session: string, _agent: string, text: string, _content: unknown, key: string) => {
    const previous = accepted.get(key);
    if (previous !== undefined) {
      if (previous !== text) throw new NativeChildPromptConflictError(new Error('prompt.id_conflict'));
      return null; // Replay of the native prompt receipt, not a mailbox receipt.
    }
    accepted.set(key, text);
    throw new NativeChildPromptSendError(new Error('response lost after native prompt acceptance'));
  });
  await renderWorkspace();
  await settle();
  const textarea = await sendFromComposer('next step');
  expect(textarea.value).toBe('next step');
  expect(dock.querySelector('[role="alert"]')?.textContent).toBe(translate('en', 'agentMessage.promptOutcomeUnknown'));
  await clickComposerSend();
  expect(accepted.size).toBe(1);
  expect(harness.sendAgentMessage.mock.calls[1]?.[4]).toBe(harness.sendAgentMessage.mock.calls[0]?.[4]);
  expect(textarea.value).toBe('');
  expect(dock.querySelector('[role="alert"]')).toBeNull();
  expect(harness.pushToast).not.toHaveBeenCalled();
  await sendFromComposer('independent step');
  expect(harness.sendAgentMessage.mock.calls[2]?.[4]).not.toBe(harness.sendAgentMessage.mock.calls[0]?.[4]);
});

it('keeps an ambiguous native conflict pending until an explicit edited send uses a new key', async () => {
  harness.sendAgentMessage.mockRejectedValueOnce(new NativeChildPromptConflictError(new Error('prompt.id_conflict')))
    .mockRejectedValueOnce(new NativeChildPromptConflictError(new Error('accepted without replayable receipt')))
    .mockResolvedValueOnce(null);
  await renderWorkspace();
  await settle();
  const textarea = await sendFromComposer('next step');
  const firstKey = harness.sendAgentMessage.mock.calls[0]?.[4];
  expect(textarea.value).toBe('next step');
  expect(dock.textContent).toContain(translate('en', 'agentMessage.promptOutcomeUnknown'));
  await clickComposerSend();
  expect(harness.sendAgentMessage.mock.calls[1]?.[4]).toBe(firstKey);
  expect(textarea.value).toBe('next step');
  await typeText(textarea, 'different step');
  await clickComposerSend();
  expect(harness.sendAgentMessage.mock.calls[2]?.[4]).not.toBe(firstKey);
  expect(textarea.value).toBe('');
  expect(harness.pushToast).not.toHaveBeenCalled();
});

it('retains attached draft on unknown native outcome and does not disguise an external rejection', async () => {
  harness.sendAgentMessage.mockRejectedValueOnce(new Error('response lost after attachment acceptance'))
    .mockRejectedValueOnce(new ExternalAgentAttachmentUnsupportedError());
  harness.host = { kind: 'browser', pickFiles: async () => [{
    name: 'shot.png', size: 1, type: 'image/png',
    read: async () => new File(['x'], 'shot.png', { type: 'image/png' }),
  }] };
  await renderWorkspace();
  await settle();
  const textarea = composerInput(dock);
  await typeText(textarea, 'inspect');
  await clickAttach();
  await settle();
  expect(dock.querySelector('[data-attachment-chips]')).not.toBeNull();
  await clickComposerSend();
  const firstKey = harness.sendAgentMessage.mock.calls[0]?.[4];
  expect(textarea.value).toBe('inspect');
  expect(dock.textContent).toContain(translate('en', 'agentMessage.attachmentOutcomeUnknown'));
  expect(harness.pushToast).not.toHaveBeenCalled();
  await clickComposerSend();
  expect(harness.sendAgentMessage.mock.calls[1]?.[4]).toBe(firstKey);
  expect(dock.textContent).toContain('External agent messages support text only');
  expect(dock.textContent).not.toContain(translate('en', 'agentMessage.attachmentOutcomeUnknown'));
});

it('starts a new submission after an edit, even when undo restores the original text', async () => {
  harness.sendAgentMessage.mockRejectedValue(new Error('response lost'));
  await renderWorkspace();
  await settle();
  const textarea = await sendFromComposer('next step');
  const firstKey = harness.sendAgentMessage.mock.calls[0]?.[4];
  await typeText(textarea, 'revised');
  await sendFromComposer('next step');
  expect(harness.sendAgentMessage.mock.calls[1]?.[4]).not.toBe(firstKey);
  await sendFromComposer('new step');
  expect(harness.sendAgentMessage.mock.calls[2]?.[4]).not.toBe(harness.sendAgentMessage.mock.calls[1]?.[4]);
});

it('isolates pending submissions across connection, session, and target switches', async () => {
  harness.sendAgentMessage.mockRejectedValue(new Error('response lost'));
  await renderWorkspace();
  await settle();
  await sendFromComposer('next step');
  const firstKey = harness.sendAgentMessage.mock.calls[0]?.[4];
  harness.scopeId = 'direct:two';
  await renderWorkspace();
  expect(composerInput(dock).value).toBe('');
  await sendFromComposer('next step');
  const secondKey = harness.sendAgentMessage.mock.calls[1]?.[4];
  expect(secondKey).not.toBe(firstKey);
  await renderWorkspace({ target: { sessionId: 'other-session', agentId: 'child' } });
  expect(composerInput(dock).value).toBe('');
  await sendFromComposer('next step');
  const thirdKey = harness.sendAgentMessage.mock.calls[2]?.[4];
  expect(thirdKey).not.toBe(secondKey);
  const main = testForest().roots[0]!;
  const other: AgentTreeNode = { ...testForest().byId['child']!, agentId: 'other', name: 'other' };
  await renderWorkspace({ target: { sessionId: 'other-session', agentId: 'other' }, forest: {
    roots: [main], byId: { ...testForest().byId, other },
  } });
  expect(composerInput(dock).value).toBe('');
  await sendFromComposer('next step');
  expect(harness.sendAgentMessage.mock.calls[3]?.[4]).not.toBe(thirdKey);
  expect(harness.sendAgentMessage.mock.calls[3]?.slice(0, 2)).toEqual(['other-session', 'other']);
});

it('changes the pending submission key when attachment payload changes', async () => {
  harness.sendAgentMessage.mockRejectedValue(new Error('response lost'));
  harness.host = { kind: 'browser', pickFiles: async () => [{
    name: 'shot.png', size: 1, type: 'image/png',
    read: async () => new File(['x'], 'shot.png', { type: 'image/png' }),
  }] };
  await renderWorkspace();
  await settle();
  await sendFromComposer('next step');
  const firstKey = harness.sendAgentMessage.mock.calls[0]?.[4];
  await clickAttach();
  await settle();
  expect(dock.querySelector('[data-attachment-chips]')).not.toBeNull();
  await clickComposerSend();
  expect(harness.sendAgentMessage.mock.calls[1]?.[4]).not.toBe(firstKey);
  expect(harness.sendAgentMessage.mock.calls[1]?.[3]).toEqual(expect.arrayContaining([
    expect.objectContaining({ type: 'image' }),
  ]));
});

it('does not let an old target receipt erase the target draft restored in a new owner', async () => {
  let resolveSend!: (value: null) => void;
  harness.sendAgentMessage.mockImplementation(() => new Promise((resolve) => { resolveSend = resolve; }));
  await renderWorkspace();
  await sendFromComposer('A pending');
  await renderWorkspace({ target: { sessionId: 'other-session', agentId: 'child' } });
  await renderWorkspace();
  const textarea = composerInput(dock);
  expect(textarea.value).toBe('A pending');
  await typeText(textarea, 'A newer draft');
  await act(async () => { resolveSend(null); });
  await renderWorkspace({ target: { sessionId: 'other-session', agentId: 'child' } });
  await renderWorkspace();
  expect(composerInput(dock).value).toBe('A newer draft');
});

it('does not erase an edited draft when the in-flight receipt finally arrives', async () => {
  let resolveSend: (receipt: ReturnType<typeof mailboxReceipt>) => void = () => undefined;
  harness.sendAgentMessage.mockImplementation(() => new Promise((resolve) => { resolveSend = resolve; }));
  await renderWorkspace();
  await settle();
  const textarea = composerInput(dock);
  await typeText(textarea, 'next step');
  await clickComposerSend();
  expect(harness.sendAgentMessage).toHaveBeenCalledTimes(1);
  await typeText(textarea, 'edited while sending');
  await act(async () => { resolveSend(mailboxReceipt({ delivery: 'queued' })); });
  await settle();
  expect(textarea.value).toBe('edited while sending');
  expect(harness.pushToast).not.toHaveBeenCalled();
});

it.each([false, true])('updates a mounted child tree and composer after send and settlement (preview=%s)', async (preview) => {
  harness.sendAgentMessage.mockResolvedValue({});
  const listeners = new Set<() => void>();
  let sessionState = { ...createViewState('session'), loaded: true };
  let childState = { ...createViewState('session'), loaded: true };
  let forest = testForest('completed');
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  };
  const controller = {
    subscribe,
    subscribeAgent: (_agentId: string, listener: () => void) => subscribe(listener),
    getState: () => sessionState,
    getAgentState: () => childState,
    getForest: () => forest,
    retainHistoryRead: () => () => {},
    retainHistoryPreview: () => () => {},
  } as unknown as SessionController;
  function MountedWorkspace() {
    const state = useSyncExternalStore(subscribe, () => sessionState);
    return <>
      <AgentTreeView forest={forest} selectedAgentId="child" onOpen={vi.fn()} />
      <AgentWorkspace
        target={{ sessionId: 'session', agentId: 'child' }}
        controller={controller} sessionState={state} forest={forest}
        navigation={{ openAgent: vi.fn(), openAgentRoute: vi.fn(), openSession: vi.fn() }}
        railOpen={false} railIsOverlay={preview} onToggleRail={vi.fn()} onCloseRail={vi.fn()}
        onCancelTask={vi.fn()} onStopAgentTask={vi.fn().mockResolvedValue(undefined)}
        inheritMediaPreview={preview} showBreadcrumb={!preview} showPreviewToggle={!preview}
        slots={preview ? { header, dock, rail: null, heroFooter: null, footer: null, preview: null } : undefined}
      />
    </>;
  }
  await act(async () => root.render(
    <QueryClientProvider client={queries}><I18nProvider><MemoryRouter>
      <MountedWorkspace />
    </MemoryRouter></I18nProvider></QueryClientProvider>,
  ));
  await settle();
  const textarea = composerInput(dock);
  const statusText = () => container.querySelector('[data-agent-id="child"]')?.textContent;
  expect(statusText()).toContain(translate('en', 'subagent.status.completed'));
  expect(dock.querySelector('[aria-label="Stop this turn"]')).toBeNull();
  await typeText(textarea, 'continue');
  await act(async () => { dock.querySelector<HTMLButtonElement>('[aria-label="Send message"]')?.click(); });
  expect(harness.sendAgentMessage).toHaveBeenCalledWith('session', 'child', 'continue', [{ type: 'text', text: 'continue' }], expect.any(String), undefined);
  const publishStatus = async (status: 'background' | 'completed') => {
    const busy = status === 'background';
    await act(async () => {
      forest = testForest(status, busy);
      childState = { ...childState, busy };
      sessionState = { ...sessionState, tasks: [{
        id: 'new-run-task', session_id: 'session', kind: 'subagent', status: busy ? 'running' : 'completed',
        description: 'Follow-up', agent_id: 'child', created_at: '2026-01-01T00:00:00Z', started_at: '2026-01-01T00:00:00Z',
      }] };
      for (const listener of listeners) listener();
    });
    await settle();
  };
  for (const status of ['background', 'completed'] as const) {
    const busy = status === 'background';
    await publishStatus(status);
    expect(statusText()).toContain(translate('en', `subagent.status.${status}`));
    expect(container.querySelector('[data-agent-id="child"] .status-dot-busy') !== null).toBe(busy);
    expect(dock.querySelector('[aria-label="Stop this turn"]') !== null).toBe(busy);
    expect(dock.querySelector('[data-composer-input][contenteditable]')).toBe(textarea);
    expect(textarea.disabled).toBe(false);
    expect(header.querySelector('h1')?.textContent).toBe('General');
  }
});

it.each([
  { name: 'idle', status: 'completed' as const, busy: false, promptStatus: 'running' as const },
  { name: 'running', status: 'running' as const, busy: true, promptStatus: 'queued' as const },
])('shows a message sent to a $name child on its timeline until the projection owns it', async ({ status, busy, promptStatus }) => {
  let resolveSend!: (value: null) => void;
  harness.sendAgentMessage.mockImplementation(() => new Promise((resolve) => { resolveSend = resolve; }));
  const listeners = new Set<() => void>();
  let childState = { ...createViewState('session'), loaded: true, transcriptReady: true, busy };
  const controller = {
    subscribeAgent: (_agentId: string, listener: () => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getAgentState: () => childState,
    getForest: () => testForest(status, busy),
    retainHistoryRead: () => () => {},
    retainHistoryPreview: () => () => {},
  } as unknown as SessionController;
  await renderWorkspace({ forest: testForest(status, busy), controller, sessionState: { ...createViewState('session'), loaded: true } });
  await settle();
  const timeline = () => container.querySelector<HTMLElement>('[data-timeline-agent="child"]')!;
  const userRows = () => [...timeline().querySelectorAll<HTMLElement>('[data-timeline-user="message for the child"]')];
  expect(timeline().dataset['timelineQueued']).toBe('shown');
  await typeText(composerInput(dock), 'message for the child');
  await act(async () => {
    dock.querySelector<HTMLButtonElement>(busy ? '[aria-label="Queue prompt"]' : '[aria-label="Send message"]')?.click();
  });
  await settle();
  expect(userRows()).toHaveLength(1);
  expect(userRows()[0]!.dataset['timelineOptimistic']).toBe('sending');
  const promptId = harness.sendAgentMessage.mock.calls[0]![4] as string;

  await act(async () => { resolveSend(null); });
  await settle();
  expect(userRows()).toHaveLength(1);
  expect(userRows()[0]!.dataset['timelineOptimistic']).toBeUndefined();

  await act(async () => {
    childState = { ...childState, blocks: [{ kind: 'user', id: promptId, promptId, userMessageId: promptId,
      text: 'message for the child', createdAt: '2026-01-01T00:00:00Z', promptStatus }] };
    for (const listener of listeners) listener();
  });
  await settle();
  expect(userRows()).toHaveLength(1);
  expect(userRows()[0]!.dataset['timelineOptimistic']).toBeUndefined();
});

it('skips getAgentExecutor and hands cold branch admission and resync to the controller', async () => {
  const branchForest = testForest('completed', false, { isBranch: true });
  const coldSessionState = {
    ...createViewState('session'),
    loaded: true,
    cursor: { seq: 0, epoch: 'cold:session' },
  };
  const controller = Object.assign(
    controllerStub({
      forest: branchForest,
      agentStates: { child: { ...createViewState('session'), loaded: true, transcriptReady: true } },
    }),
    { sendPrompt: harness.sendPrompt },
  );
  await renderWorkspace({ forest: branchForest, controller, sessionState: coldSessionState });
  await settle();

  expect(harness.getAgentExecutor).not.toHaveBeenCalled();
  expect(composerInput(dock).disabled).toBe(false);

  await typeText(composerInput(dock), 'branch follow-up');
  await clickComposerSend();
  await settle();

  expect(harness.sendPrompt).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'child', text: 'branch follow-up' }));
  const row = container.querySelector<HTMLElement>('[data-timeline-user="branch follow-up"]');
  expect(row).not.toBeNull();
  expect(row!.dataset['timelineOptimistic']).toBeUndefined();
});

it('drops the child send echo when the server rejects the message, and keeps an unknown outcome marked', async () => {
  harness.sendAgentMessage.mockRejectedValueOnce(new NativeChildPromptSendError(new ApiError({ code: 40001, msg: 'prompt.rejected', data: null })));
  await renderWorkspace({ forest: testForest('completed') });
  await settle();
  const textarea = composerInput(dock);
  await typeText(textarea, 'rejected message');
  await clickComposerSend();
  expect(container.querySelector('[data-timeline-user="rejected message"]')).toBeNull();
  expect(textarea.value).toBe('rejected message');

  harness.sendAgentMessage.mockRejectedValueOnce(new NativeChildPromptSendError(new ApiError({ code: 50001, msg: 'internal', data: null })));
  await typeText(textarea, 'unknown outcome');
  await clickComposerSend();
  expect(container.querySelector<HTMLElement>('[data-timeline-user="unknown outcome"]')!.dataset['timelineOptimistic']).toBe('offline');
});

it.each(['completed', 'cancelled', 'failed'] as const)(
  'keeps terminal %s composer sendable and model-switchable',
  async (status) => {
    harness.sendAgentMessage.mockResolvedValue({});
    harness.setAgentModel.mockResolvedValue(undefined);
    await renderWorkspace({ forest: testForest(status) });
    await settle();
    const textarea = composerInput(dock);
    expect(textarea.disabled).toBe(false);
    expect(dock.querySelector<HTMLButtonElement>('#composer-model-select')?.disabled).toBe(false);
    expect((await attachmentButton()).disabled).toBe(false);
    await typeText(textarea, 'wake up');
    await settle();
    const sendButton = dock.querySelector<HTMLButtonElement>('[aria-label="Send message"]');
    expect(sendButton?.disabled).toBe(false);
    await act(async () => { sendButton?.click(); });
    expect(harness.sendAgentMessage).toHaveBeenCalledWith('session', 'child', 'wake up', [
      { type: 'text', text: 'wake up' },
    ], expect.any(String), undefined);
    const modelSelect = dock.querySelector<HTMLButtonElement>('#composer-model-select')!;
    await act(async () => { modelSelect.click(); });
    await act(async () => {
      dock.querySelector<HTMLButtonElement>('[role="option"][data-option-value="fixture/other"]')?.click();
    });
    expect(harness.setAgentModel).toHaveBeenCalledWith('session', 'child', 'fixture/other');
    // A closed child owns no running task, so the stop control stays unmounted.
    expect(dock.querySelector('[aria-label="Stop this turn"]')).toBeNull();
  },
);

it('toasts a failed model change and leaves the live model selected', async () => {
  harness.setAgentModel.mockRejectedValue(new Error('agent restore failed'));
  await renderWorkspace({ forest: testForest('completed') });
  await settle();
  const modelSelect = dock.querySelector<HTMLButtonElement>('#composer-model-select')!;
  const before = modelSelect.textContent;
  await act(async () => { modelSelect.click(); });
  await act(async () => {
    dock.querySelector<HTMLButtonElement>('[role="option"][data-option-value="fixture/other"]')?.click();
  });
  await settle();
  expect(harness.setAgentModel).toHaveBeenCalledWith('session', 'child', 'fixture/other');
  expect(harness.pushToast).toHaveBeenCalledWith({
    tone: 'error',
    text: translate('en', 'subagent.modelChangeFailed', { detail: 'agent restore failed' }),
  });
  // The trigger reads the live agent, so a rejected pick must not read as applied.
  expect(dock.querySelector<HTMLButtonElement>('#composer-model-select')!.textContent).toBe(before);
});

/** The effort ladder of the fixture model, used by the effort-pick tests. */
const EFFORT_CATALOG = {
  items: [
    {
      id: 'fixture/kiki-pro',
      provider_id: 'fixture',
      remote_id: 'kiki-pro',
      support_efforts: ['low', 'medium', 'high'],
      default_effort: 'medium',
    },
  ],
};

it.each([
  { effort: 'high', defaultEffort: 'high', supportEfforts: undefined },
  { effort: 'low', defaultEffort: undefined, supportEfforts: undefined },
  { effort: 'on', defaultEffort: 'on', supportEfforts: ['off', 'on'] },
  { effort: 'off', defaultEffort: undefined, supportEfforts: ['low', 'high'] },
])('shows effective child effort $effort without a spurious warning or backend rewrite', async ({ effort, defaultEffort, supportEfforts }) => {
  harness.listModels.mockResolvedValue({ items: [{ id: 'fixture/kiki-pro', provider_id: 'fixture', remote_id: 'kiki-pro',
    capabilities: ['thinking'], support_efforts: supportEfforts, default_effort: defaultEffort }] });
  await renderWorkspace({ forest: testForest('running', true, { model: 'fixture/kiki-pro', thinkingEffort: effort }) });
  await settle();
  expect(header.querySelector('[data-agent-effort]')).toBeNull();
  expect(dock.textContent).not.toContain('unavailable for this model');
  expect(dock.querySelector('[data-selection-diagnostic]')).toBeNull();
  await typeText(composerInput(dock), 'continue');
  expect(dock.querySelector<HTMLButtonElement>('[aria-label="Queue prompt"]')?.disabled).toBe(false);
  expect(harness.setAgentEffort).not.toHaveBeenCalled();
  expect(harness.setAgentModel).not.toHaveBeenCalled();
});

it('preserves an invalid saved on binding and offers explicit recovery rather than rewriting it', async () => {
  harness.listModels.mockResolvedValue(EFFORT_CATALOG);
  await renderWorkspace({ forest: testForest('running', true, { model: 'fixture/kiki-pro', thinkingEffort: 'on' }) });
  await settle();
  expect(header.querySelector('[data-agent-effort]')).toBeNull();
  expect(dock.textContent).toContain('Effort “on” is unavailable for this model');
  expect(dock.textContent).toContain('Use model default effort');
  expect(harness.setAgentEffort).not.toHaveBeenCalled();
  expect(harness.setAgentModel).not.toHaveBeenCalled();
});

it('does not invent a default recovery effort when the child model has none', async () => {
  harness.listModels.mockResolvedValue({ items: [{ ...EFFORT_CATALOG.items[0], default_effort: undefined }] });
  await renderWorkspace({ forest: testForest('running', true, { model: 'fixture/kiki-pro', thinkingEffort: 'on' }) });
  await settle();
  expect(dock.textContent).toContain('Effort “on” is unavailable for this model');
  expect(dock.textContent).not.toContain('Use model default effort');
  expect(harness.setAgentEffort).not.toHaveBeenCalled();
});

it('applies a picked thinking effort through the agent facade and refreshes the agent read', async () => {
  harness.listModels.mockResolvedValue(EFFORT_CATALOG);
  harness.setAgentEffort.mockResolvedValue(undefined);
  const invalidate = vi.spyOn(queries, 'invalidateQueries');
  // The node carries a bare alias; the ladder must come from the catalog row it
  // resolves to (`fixture/kiki-pro`), not from a name match on the raw value.
  await renderWorkspace({
    forest: testForest('running', true, { model: 'kiki-pro', thinkingEffort: 'medium' }),
  });
  await settle();
  await act(async () => {
    dock.querySelector<HTMLButtonElement>('#composer-model-select')!.click();
  });
  const high = dock.querySelector<HTMLButtonElement>('[data-effort="high"]');
  expect(high).not.toBeNull();
  await act(async () => { high?.click(); });
  await settle();
  expect(harness.switchAgentModel).toHaveBeenCalledWith('session', 'child', expect.objectContaining({ model: 'kiki-pro', thinking: 'high', mode: 'direct', intent: 'setting' }));
  expect(invalidate).toHaveBeenCalledWith({
    queryKey: ['agentCapabilities', { session_id: 'session', agent_id: 'child' }],
  });
});

it.each(['completed', 'cancelled', 'failed'] as const)('keeps effort and auto-compact available for a resumable %s subagent', async (status) => {
  harness.listModels.mockResolvedValue(EFFORT_CATALOG);
  await renderWorkspace({
    forest: testForest(status, false, { model: 'kiki-pro', thinkingEffort: 'medium' }),
  });
  await settle();
  expect(harness.getAutoCompact).toHaveBeenCalledWith('session', 'child', true);
  const modelSelect = dock.querySelector<HTMLButtonElement>('#composer-model-select')!;
  expect(modelSelect.disabled).toBe(false);
  await act(async () => { modelSelect.click(); });
  expect(dock.querySelector('[role="option"][data-option-value="fixture/kiki-pro"]')).not.toBeNull();
  const high = dock.querySelector<HTMLButtonElement>('[data-effort="high"]');
  expect(high).not.toBeNull();
  await act(async () => { high!.click(); });
  expect(harness.switchAgentModel).toHaveBeenCalledWith('session', 'child', expect.objectContaining({ thinking: 'high', intent: 'setting' }));
});

it('toasts a failed effort change and leaves the live effort selected', async () => {
  harness.listModels.mockResolvedValue(EFFORT_CATALOG);
  harness.switchAgentModel.mockRejectedValue(new Error('agent restore failed'));
  await renderWorkspace({
    forest: testForest('running', true, { model: 'kiki-pro', thinkingEffort: 'medium' }),
  });
  await settle();
  await act(async () => {
    dock.querySelector<HTMLButtonElement>('#composer-model-select')!.click();
  });
  await act(async () => {
    dock.querySelector<HTMLButtonElement>('[data-effort="high"]')?.click();
  });
  await settle();
  expect(harness.switchAgentModel).toHaveBeenCalledWith('session', 'child', expect.objectContaining({ model: 'kiki-pro', thinking: 'high', mode: 'direct' }));
  expect(harness.pushToast).toHaveBeenCalledWith({
    tone: 'error',
    text: translate('en', 'subagent.effortChangeFailed', { detail: 'agent restore failed' }),
  });
  // The ladder reads the live agent, so a rejected pick must not read as applied.
  expect(dock.querySelector<HTMLButtonElement>('[data-effort="medium"]')?.getAttribute('aria-checked')).toBe('true');
  expect(dock.querySelector<HTMLButtonElement>('[data-effort="high"]')?.getAttribute('aria-checked')).toBe('false');
});

it('toasts a rejected stop and stays retryable; a pending stop double-click fires once and recovers', async () => {
  let rejectStop: (error: Error) => void = () => undefined;
  harness.stopAgentTask.mockImplementation(
    () => new Promise<void>((_resolve, reject) => { rejectStop = reject; }),
  );
  await renderWorkspace({
    forest: testForest('running', true),
    sessionState: {
      ...createViewState('session'),
      loaded: true,
      tasks: [{ id: 'task-1', kind: 'subagent', status: 'running', agent_id: 'child' }] as never,
    },
  });
  await settle();
  // The stop control keeps one stable element across the pending state, but
  // its label flips to "stopping" while the request is in flight.
  const abort = () =>
    dock.querySelector<HTMLButtonElement>(
      '[aria-label="Stop this turn"], [aria-label="Stopping…"]',
    )!;
  expect(abort()).not.toBeNull();
  // Both clicks land in the same batch: the second must not fan out another
  // cancel even before React commits the pending state between the events.
  await act(async () => {
    abort().click();
    abort().click();
  });
  expect(harness.stopAgentTask).toHaveBeenCalledTimes(1);
  expect(harness.stopAgentTask).toHaveBeenCalledWith('session', 'main', 'task-1');
  expect(abort().disabled).toBe(true);
  expect(abort().getAttribute('aria-label')).toBe(translate('en', 'tasks.stopping'));
  expect(harness.pushToast).not.toHaveBeenCalled();
  // The stop rejects: the failure surfaces as an error toast, never as success,
  // and the guard clears so the user can retry.
  await act(async () => { rejectStop(new Error('stop unavailable')); });
  await settle();
  expect(harness.pushToast).toHaveBeenCalledWith({
    tone: 'error',
    text: translate('en', 'sv.stopTaskFailed', { detail: 'stop unavailable' }),
  });
  expect(abort().disabled).toBe(false);
  // Retry: a fresh request goes out and settles cleanly this time.
  harness.stopAgentTask.mockResolvedValue(undefined);
  await act(async () => { abort().click(); });
  await settle();
  expect(harness.stopAgentTask).toHaveBeenCalledTimes(2);
  expect(abort().disabled).toBe(false);
  expect(harness.pushToast).toHaveBeenCalledTimes(1);
});

it('recovers the stop control after a successful stop pending round trip', async () => {
  let resolveStop: () => void = () => undefined;
  harness.stopAgentTask.mockImplementation(
    () => new Promise<void>((resolve) => { resolveStop = resolve; }),
  );
  await renderWorkspace({
    forest: testForest('running', true),
    sessionState: {
      ...createViewState('session'),
      loaded: true,
      tasks: [{ id: 'task-1', kind: 'subagent', status: 'running', agent_id: 'child' }] as never,
    },
  });
  await settle();
  const abort = () =>
    dock.querySelector<HTMLButtonElement>(
      '[aria-label="Stop this turn"], [aria-label="Stopping…"]',
    )!;
  await act(async () => { abort().click(); });
  expect(abort().disabled).toBe(true);
  await act(async () => { resolveStop(); });
  await settle();
  expect(harness.stopAgentTask).toHaveBeenCalledTimes(1);
  expect(abort().disabled).toBe(false);
  expect(harness.pushToast).not.toHaveBeenCalled();
});

it('stops a nested subagent task through its parent agent scope', async () => {
  const forest = nestedForest();
  // The dispatch task for B lives on A's task service; the session snapshot
  // carries none of it.
  const parentState = {
    ...createViewState('session'),
    loaded: true,
    tasks: [{ id: 'spawn-b', kind: 'subagent', status: 'running', agent_id: 'agent-b' }] as never,
  };
  harness.stopAgentTask.mockResolvedValue(undefined);
  await renderWorkspace({
    target: { sessionId: 'session', agentId: 'agent-b' },
    forest,
    controller: controllerStub({
      forest,
      agentStates: {
        'agent-a': parentState,
        'agent-b': { ...createViewState('session'), loaded: true },
      },
    }),
    sessionState: { ...createViewState('session'), loaded: true },
  });
  await settle();
  const abort = dock.querySelector<HTMLButtonElement>('[aria-label="Stop this turn"]');
  expect(abort).not.toBeNull();
  await act(async () => { abort?.click(); });
  expect(harness.stopAgentTask).toHaveBeenCalledWith('session', 'agent-a', 'spawn-b');
});

it('disables composer, model, and attach when the forest does not know the agent', async () => {
  await renderWorkspace({ forest: forestWithoutChild() });
  await settle();
  const textarea = composerInput(dock);
  expect(textarea.disabled).toBe(true);
  expect(textarea.placeholder).toBe(translate('en', 'subagent.composerUnavailable'));
  expect(dock.querySelector<HTMLButtonElement>('#composer-model-select')).toBeNull();
  expect(dock.querySelector('[data-composer-engine-model]')).not.toBeNull();
  expect((await attachmentButton()).disabled).toBe(true);
  expect(dock.querySelector<HTMLButtonElement>('[aria-label="Send message"]')?.disabled).toBe(true);
  expect(harness.sendAgentMessage).not.toHaveBeenCalled();
  expect(harness.setAgentModel).not.toHaveBeenCalled();
  // The effort ladder rides the same gate: an unreachable agent offers no pick
  // and never reaches the effort switch.
  expect(dock.querySelector('[data-effort]')).toBeNull();
  expect(harness.setAgentEffort).not.toHaveBeenCalled();
});

it('drops picker results that resolve after the agent leaves the forest', async () => {
  let resolvePicker: (files: Array<{ name: string; size: number; type: string; read(): Promise<File> }>) => void = () => undefined;
  const pickFiles = vi.fn(() => new Promise<Array<{ name: string; size: number; type: string; read(): Promise<File> }>>((resolve) => {
    resolvePicker = resolve;
  }));
  harness.host = { kind: 'browser', pickFiles };
  await renderWorkspace({ forest: testForest('running', true) });
  await settle();
  const attachButton = await attachmentButton();
  expect(attachButton.disabled).toBe(false);
  await act(async () => { attachButton.click(); });
  expect(pickFiles).toHaveBeenCalledTimes(1);
  // The agent drops out of the forest while the picker is still open.
  await renderWorkspace({ forest: forestWithoutChild() });
  await settle();
  expect((await attachmentButton()).disabled).toBe(true);
  const file = new File(['x'], 'shot.png', { type: 'image/png' });
  resolvePicker([{ name: 'shot.png', size: 1, type: 'image/png', read: async () => file }]);
  await settle();
  expect(dock.querySelector('[data-attachment-chips]')).toBeNull();
});

it('keeps the preview-tab composer disabled for an agent the forest does not know', async () => {
  const previewHeader = document.createElement('div');
  const previewDock = document.createElement('div');
  document.body.append(previewHeader, previewDock);
  try {
    await renderWorkspace({
      forest: forestWithoutChild(),
      slots: {
        header: previewHeader,
        dock: previewDock,
        heroFooter: null,
        footer: null,
        rail: null,
        preview: null,
      },
      inheritMediaPreview: true,
      showPreviewToggle: false,
      showBreadcrumb: false,
    });
    await settle();
    expect(composerInput(previewDock).disabled).toBe(true);
    expect(previewDock.querySelector<HTMLButtonElement>('#composer-model-select')).toBeNull();
    expect(previewDock.querySelector('[data-composer-engine-model]')).not.toBeNull();
  } finally {
    previewHeader.remove();
    previewDock.remove();
  }
});

const EMPTY_AGENT_STATE = {
  ...createViewState(''),
  loaded: true,
  transcriptReady: true,
  historyCoverageKind: 'full' as const,
};

it('mounts no annotation tray over the child dock — sent notes fold into the message bubble', async () => {
  const forest = testForest('completed');
  const blocks = [
    { id: 'a1', kind: 'assistant', text: 'The cursor pages older turns in batches of twenty.' },
    { id: 'u2', kind: 'user', text: `${buildAnnotationsPrefix([{ quote: 'batches of twenty', comment: 'match the cap' }])}ok?` },
  ] as unknown as ReturnType<typeof createViewState>['blocks'];
  await renderWorkspace({
    forest,
    controller: controllerStub({ forest, agentStates: { child: { ...createViewState('session'), loaded: true, blocks } } }),
  });
  await settle();
  // The "N notes already in this conversation" line is gone for good; the
  // note rides its own message (the transcript renders the bubble).
  expect(dock.querySelector('[data-annotation-tray-toggle]')).toBeNull();
  expect(container.querySelector('[data-annotation-tray]')).toBeNull();
});

/**
 * Minimal live-controller seat for the per-agent snapshots the workspace reads:
 * the child's live view state, the session forest, and the PARENT's task list
 * (a nested dispatch task is registered on its parent's task service, which is
 * the same per-agent view state the rail renders).
 */
function controllerStub(input: {
  forest: AgentForest;
  agentStates: Record<string, ReturnType<typeof createViewState>>;
}): SessionController {
  return {
    subscribeAgent: () => () => {},
    getState: () => input.agentStates['main'] ?? EMPTY_AGENT_STATE,
    getAgentState: (agentId: string) => input.agentStates[agentId] ?? EMPTY_AGENT_STATE,
    getForest: () => input.forest,
    contentRefsFor: () => [],
    sendPrompt: harness.sendPrompt,
    retainHistoryRead: () => () => {},
    retainHistoryPreview: () => () => {},
  } as unknown as SessionController;
}

/** main → A → B, all running: B's task is owned by A, not by the session. */
function nestedForest(): AgentForest {
  const main: AgentTreeNode = {
    agentId: 'main', name: 'main', label: 'Main', status: 'running', busy: true,
    toolCallCount: 0, childIds: ['agent-a'],
  };
  const a: AgentTreeNode = {
    agentId: 'agent-a', parentAgentId: 'main', name: 'A', label: 'A', status: 'running', busy: true,
    toolCallCount: 0, childIds: ['agent-b'],
  };
  const b: AgentTreeNode = {
    agentId: 'agent-b', parentAgentId: 'agent-a', name: 'B', label: 'B', status: 'running', busy: true,
    toolCallCount: 0, childIds: [],
  };
  return { roots: [main], byId: { main, 'agent-a': a, 'agent-b': b } };
}

function forestWithoutChild(): AgentForest {
  const main: AgentTreeNode = {
    agentId: 'main', name: 'main', label: 'Main', status: 'completed', busy: false,
    toolCallCount: 0, childIds: [],
  };
  return { roots: [main], byId: { main } };
}

function testForest(
  status: AgentTreeNode['status'] = 'completed',
  busy = false,
  child: Partial<AgentTreeNode> = {},
): AgentForest {
  const main: AgentTreeNode = {
    agentId: 'main', name: 'main', label: 'Main', status: 'completed', busy: false,
    toolCallCount: 0, childIds: ['child'],
  };
  const childNode: AgentTreeNode = {
    agentId: 'child', parentAgentId: 'main', name: 'general', label: 'General',
    model: 'fixture/kiki-pro',
    status, busy, toolCallCount: 0, childIds: [],
    ...child,
  };
  return { roots: [main], byId: { main, child: childNode } };
}

function externalModelCatalog(executor = 'example-acp', state: 'ready' | 'partial' | 'unknown' = 'ready', unsupported = false) {
  return {
    executor_id: executor, source: 'cli_probe', provenance: 'read_only_cli_probe',
    revision: 'fixture', apply_state: 'ready', observed_at: Date.now(),
    effective: {
      models: { state, values: ['gemini-3.8-flash-medium', 'vendor/other'] },
      thinking_levels: { state: 'ready', values: ['medium', 'high'] },
      context: { state: 'unknown' },
      controls: {
        model_switch: { applicability: unsupported ? 'unsupported' : 'fresh_binding', apply_state: unsupported ? 'unsupported' : 'applied' },
        thinking_switch: { applicability: 'fresh_binding', apply_state: 'applied' },
        manual_compact: { applicability: 'unsupported', apply_state: 'unsupported' },
      },
    },
  };
}

it('replies with a known external binding before the presentation profile arrives after 3 seconds', async () => {
  let presentationReady = false;
  harness.readCapabilities.mockImplementation(() => new Promise((resolve) => {
    setTimeout(() => { presentationReady = true; resolve({ profile: { name: 'general', restrict_models_to_menu: true, model_menu: [] } }); }, 3000);
  }));
  harness.sendAgentMessage.mockResolvedValue({});
  await renderWorkspace({ forest: testForest('running', true, { executorId: 'example-acp', executorProtocol: 'acp-v1', model: 'gemini-3.8-flash-medium' }) });
  await settle();
  expect(harness.getAgentExecutor).not.toHaveBeenCalled();
  expect(harness.getExecutorModels).toHaveBeenCalledWith('example-acp');
  expect(dock.querySelector('[data-selection-diagnostic]')).toBeNull();
  await typeText(composerInput(dock), 'continue on the bound executor');
  const send = dock.querySelector<HTMLButtonElement>('[aria-label="Queue prompt"]')!;
  expect(send.disabled).toBe(false);
  await act(async () => { send.click(); });
  await settle();
  expect(harness.sendAgentMessage).toHaveBeenCalledWith('session', 'child', 'continue on the bound executor', expect.any(Array), expect.any(String), undefined);
  expect(presentationReady).toBe(false);
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 3000)); });
  expect(presentationReady).toBe(true);
  await settle();
  expect(dock.querySelector('[data-selection-diagnostic]')).toBeNull();
});

it('lists and switches raw models and efforts from the actual external executor, not native aliases', async () => {
  harness.listModels.mockResolvedValue({ items: [{ id: 'native/gemini-3.8-flash-medium', remote_id: 'gemini-3.8-flash-medium', provider_id: 'native', display_name: 'Native display' }] });
  await renderWorkspace({ forest: testForest('running', true, { executorId: 'example-acp', model: 'gemini-3.8-flash-medium', thinkingEffort: 'medium' }) });
  await settle();
  const pick = dock.querySelector<HTMLButtonElement>('#composer-model-select')!;
  expect(pick.textContent).toContain('gemini-3.8-flash-medium');
  expect(pick.textContent).not.toContain('Native display');
  expect(pick.title).toContain('example-acp');
  await act(async () => { pick.click(); });
  expect(Array.from(dock.querySelectorAll<HTMLElement>('[role="option"]')).map((row) => row.dataset['optionValue'])).toEqual(['gemini-3.8-flash-medium', 'vendor/other']);
  expect(dock.querySelector('[data-model-configure]')).toBeNull();
  await act(async () => { dock.querySelector<HTMLButtonElement>('[data-option-value="vendor/other"]')!.click(); });
  expect(harness.setAgentModel).toHaveBeenCalledWith('session', 'child', 'vendor/other');
  await act(async () => { pick.click(); });
  expect(Array.from(dock.querySelectorAll<HTMLElement>('[data-effort]')).map((row) => row.dataset['effort'])).toEqual(['', 'medium', 'high']);
  await act(async () => { dock.querySelector<HTMLButtonElement>('[data-effort="high"]')!.click(); });
  expect(harness.setAgentEffort).toHaveBeenCalledWith('session', 'child', 'high');
  expect(dock.querySelector('[data-binding-setting="next_message"]')?.textContent).toContain('Applies from the next message');
  expect(dock.querySelectorAll('[data-binding-setting]')).toHaveLength(1);
  expect(harness.switchAgentModel).not.toHaveBeenCalled();
});

it.each(['unknown', 'partial', 'failed', 'unsupported'] as const)('keeps %s external catalogs sendable without native replacement choices', async (kind) => {
  if (kind === 'failed') harness.getExecutorModels.mockRejectedValue(new Error('executor directory unavailable'));
  else harness.getExecutorModels.mockResolvedValue(externalModelCatalog('example-acp', kind === 'partial' ? 'partial' : kind === 'unknown' ? 'unknown' : 'ready', kind === 'unsupported'));
  await renderWorkspace({ forest: testForest('completed', false, { executorId: 'example-acp', model: 'vendor/unlisted' }) });
  await settle();
  await typeText(composerInput(dock), 'resume');
  expect(dock.querySelector<HTMLButtonElement>('[aria-label="Send message"]')!.disabled).toBe(false);
  expect(dock.querySelector('[data-selection-diagnostic]')).toBeNull();
  const pick = dock.querySelector<HTMLButtonElement>('#composer-model-select');
  if (kind === 'partial') {
    await act(async () => { pick!.click(); });
    expect(dock.querySelector('[data-option-value="vendor/unlisted"]')).not.toBeNull();
    expect(dock.querySelector('[data-option-value="fixture/kiki-pro"]')).toBeNull();
  } else {
    expect(pick).toBeNull();
    expect(dock.querySelector('[data-composer-engine-model]')?.textContent).toContain('vendor/unlisted');
  }
});

it('blocks a truly invalid native model and effort while external identities remain independent', async () => {
  await renderWorkspace({ forest: testForest('completed', false, { executorId: 'native', model: 'vendor/missing' }) });
  await settle();
  await typeText(composerInput(dock), 'resume');
  expect(dock.querySelector<HTMLButtonElement>('[aria-label="Send message"]')!.disabled).toBe(true);
  expect(dock.querySelector('[data-selection-diagnostic]')?.textContent).toContain('vendor/missing');
});

it('waits for the real child binding and offers retry on failure instead of assuming native', async () => {
  harness.getAgentExecutor.mockRejectedValue(new Error('binding read failed'));
  await renderWorkspace();
  await settle();
  expect(composerInput(dock).disabled).toBe(true);
  expect(dock.querySelector('[data-selection-diagnostic]')).toBeNull();
  harness.getAgentExecutor.mockResolvedValue('example-acp');
  await act(async () => { Array.from(dock.querySelectorAll('button')).find((button) => button.textContent === 'Retry')!.click(); });
  await settle();
  expect(composerInput(dock).disabled).toBe(false);
  expect(harness.getExecutorModels).toHaveBeenCalledWith('example-acp');
});

it('does not carry an external catalog across executor or connection scope changes', async () => {
  harness.getExecutorModels.mockImplementation((id: string) => Promise.resolve({ ...externalModelCatalog(id), effective: { ...externalModelCatalog(id).effective, models: { state: 'ready', values: [`${harness.scopeId}/${id}`] } } }));
  await renderWorkspace({ forest: testForest('completed', false, { executorId: 'example-acp', model: 'raw/current' }) });
  await settle();
  await act(async () => { dock.querySelector<HTMLButtonElement>('#composer-model-select')!.click(); });
  expect(dock.querySelector('[data-option-value="direct:one/example-acp"]')).not.toBeNull();
  await renderWorkspace({ forest: testForest('completed', false, { executorId: 'other-acp', model: 'raw/other' }) });
  await settle();
  expect(dock.querySelector('[data-option-value="direct:one/example-acp"]')).toBeNull();
  harness.scopeId = 'direct:two';
  await renderWorkspace({ forest: testForest('completed', false, { executorId: 'other-acp', model: 'raw/other' }) });
  await settle();
  const pick = dock.querySelector<HTMLButtonElement>('#composer-model-select')!;
  if (dock.querySelector('[role="option"]') === null) await act(async () => { pick.click(); });
  expect(dock.querySelector('[data-option-value="direct:two/other-acp"]')).not.toBeNull();
  expect(dock.querySelector('[data-option-value="direct:one/other-acp"]')).toBeNull();
});

function renderWorkspace(overrides: Partial<ComponentProps<typeof AgentWorkspace>> = {}) {
  const previewRef = createRef<MediaPreviewApi>();
  return act(async () => root.render(
    <QueryClientProvider client={queries}>
      <I18nProvider>
        <MemoryRouter>
          <AgentWorkspace
          target={{ sessionId: 'session', agentId: 'child' }}
          controller={null}
          sessionState={{ ...createViewState('session'), loaded: true }}
          forest={testForest()}
          navigation={{ openAgent: vi.fn(), openAgentRoute: vi.fn(), openSession: vi.fn() }}
          railOpen={false}
          railIsOverlay={false}
          onToggleRail={vi.fn()}
          onCloseRail={vi.fn()}
          onCancelTask={vi.fn()}
          onStopAgentTask={vi.fn().mockResolvedValue(undefined)}
          previewApiRef={previewRef}
          {...overrides}
        />
        </MemoryRouter>
      </I18nProvider>
    </QueryClientProvider>,
  ));
}

it('routes a branch inspector to the focused owner, nested card and actionable subtree', async () => {
  harness.mountRealRail = true;
  const forest = nestedForest();
  const branch = { ...forest.byId['agent-a']!, isBranch: true, branchBaseMessageId: 'base', branchBaseTurnId: 3 };
  const child = { ...forest.byId['agent-b']!, childIds: ['D'] };
  const family = { ...forest, byId: { ...forest.byId, 'agent-a': branch, 'agent-b': child,
    D: { ...child, agentId: 'D', parentAgentId: 'agent-b', label: 'Grandchild', childIds: [], busy: false, status: 'completed' as const },
    B2: { ...branch, agentId: 'B2', label: 'Sibling', childIds: [] },
  } };
  const question = (originAgentId: string) => ({
    id: `question-q-${originAgentId}`, kind: 'question' as const, originAgentId, outcome: undefined,
    request: { session_id: 'session', created_at: '2026-01-01T00:00:00.000Z', question_id: `q-${originAgentId}`, questions: [] },
  });
  const ready = { ...createViewState('session'), loaded: true, transcriptReady: true };
  const controller = Object.assign(controllerStub({ forest: family, agentStates: {
    'agent-a': { ...ready, blocks: [question('agent-a')] },
    'agent-b': { ...ready, blocks: [{ id: 'subagent-D', kind: 'subagent', subagentId: 'D', parentAgentId: 'agent-b',
      parentToolCallId: 'tool', name: 'Grandchild', status: 'completed', description: 'Inspect D', summary: 'D result from C1',
      error: undefined, model: undefined, thinkingEffort: undefined, startedAt: undefined, endedAt: undefined, toolCallCount: 0, transcript: [] }] },
    D: { ...ready, blocks: [question('D')], tasks: [{ id: 'd-task', kind: 'bash', session_id: 'session', status: 'running', description: 'D only', created_at: '2026-01-01T00:00:00.000Z' }] },
  } }), { retainAgentView: vi.fn(), releaseAgentView: vi.fn() });
  const rail = document.createElement('div');
  const cancel = vi.fn();
  let visit: ReturnType<typeof readTimelineVisitLocator>;
  function CaptureVisit() {
    visit = readTimelineVisitLocator(useLocation().state);
    return null;
  }
  const render = (focus?: string) => act(async () => root.render(
    <QueryClientProvider client={queries}><I18nProvider><MemoryRouter initialEntries={['/s/session/agent/agent-a']}>
      <CaptureVisit />
      <AgentWorkspace target={{ sessionId: 'session', agentId: 'agent-a' }} controller={controller} forest={family}
        sessionState={{ ...ready, blocks: [{ kind: 'user', id: 'user-base', userMessageId: 'base', text: 'Start', createdAt: '2026-01-01T00:00:00.000Z' }, question('agent-a'), question('D'), question('B2')] }}
        navigation={{ openAgent: vi.fn(), openAgentRoute: vi.fn(), openSession: vi.fn() }}
        slots={{ header, dock, rail, heroFooter: null, footer: null, preview: null }} focusedAgentId={focus}
        railOpen railIsOverlay={false} onToggleRail={vi.fn()} onCloseRail={vi.fn()} onCancelTask={cancel} onStopAgentTask={vi.fn()} />
    </MemoryRouter></I18nProvider></QueryClientProvider>,
  ));
  const click = (selector: string) => act(async () => { rail.querySelector<HTMLButtonElement>(selector)!.click(); });
  await render();
  expect(rail.querySelectorAll('[data-needs-you-item]')).toHaveLength(2);
  expect(rail.querySelector('[data-needs-you-item="q-B2"]')).toBeNull();
  await click('[data-inspector-review="q-D"]');
  expect(visit).toMatchObject({ agentId: 'D', target: { kind: 'interaction', id: 'q-D' } });
  await click('[data-rail-locate]');
  expect(visit).toMatchObject({ agentId: 'main', target: { kind: 'block', blockId: 'user-base' } });
  await render('D');
  expect(rail.querySelector('[data-inspector-agent="D"]')).not.toBeNull();
  expect(rail.textContent).toContain('D result from C1');
  expect(rail.querySelectorAll('[data-needs-you-item]')).toHaveLength(1);
  await click('[data-task-open="d-task"] + button');
  expect(cancel).toHaveBeenCalledWith('d-task', 'D');
  await click('[data-rail-locate]');
  expect(visit).toMatchObject({ agentId: 'agent-b', target: { kind: 'subagent', agentId: 'D' } });
  const lease = controller.retainAgentView.mock.calls.find(([, id, grade]) => id === 'D' && grade === 'turn');
  expect(lease).toBeDefined();
  await render();
  expect(controller.releaseAgentView).toHaveBeenCalledWith(lease![0]);
  expect(rail.querySelector('[data-inspector-agent="agent-a"]')).not.toBeNull();
});

it('passes the session shell to a loaded child rail without replacing the child usage', async () => {
  const forest = testForest();
  const child = { ...createViewState('session'), loaded: true, transcriptReady: true,
    usage: { total: { inputOther: 100, output: 20, inputCacheRead: 30, inputCacheCreation: 10 } } };
  const session = { id: 'session', workspace_id: 'example-workspace', metadata: { cwd: 'E:/example' } } as NonNullable<typeof child.session>;
  const railSlot = document.createElement('div');
  await renderWorkspace({ controller: controllerStub({ forest, agentStates: { child } }), forest, railOpen: true,
    slots: { header, dock, rail: railSlot, heroFooter: null, footer: null, preview: null },
    sessionState: { ...createViewState('session'), loaded: true, session } });
  const rail = harness.railState!;
  expect(rail.session).toBe(session);
  expect(rail.session?.workspace_id).toBe('example-workspace');
  expect(rail.session?.metadata.cwd).toBe('E:/example');
  expect(rail.loaded).toBe(true);
  expect(rail.usage).toEqual(child.usage);
});

it('releases per-agent transcript observation while an embedded tab is hidden', async () => {
  const release = vi.fn();
  const subscribeAgent = vi.fn(() => release);
  const controller = Object.assign(
    controllerStub({ forest: testForest(), agentStates: {} }),
    { subscribeAgent },
  );
  await renderWorkspace({ controller, transcriptVisible: true });
  expect(subscribeAgent).toHaveBeenCalledWith('child', expect.any(Function));
  expect(release).not.toHaveBeenCalled();

  await renderWorkspace({ controller, transcriptVisible: false });
  expect(release).toHaveBeenCalledTimes(1);
  expect(subscribeAgent).toHaveBeenCalledTimes(1);

  await renderWorkspace({ controller, transcriptVisible: true });
  expect(subscribeAgent).toHaveBeenCalledTimes(2);
});

it('does not re-render the child timeline while its composer is typed into', async () => {
  const child = { ...createViewState('session'), loaded: true, blocks: [{ id: 'u1', kind: 'user', text: 'start' }] as never };
  await renderWorkspace({ controller: controllerStub({ forest: testForest(), agentStates: { child } }) });
  await settle();
  const rendered = harness.transcriptRenders;
  expect(rendered).toBeGreaterThan(0);
  await typeText(composerInput(dock), 'a');
  await typeText(composerInput(dock), 'ab');
  await settle();
  expect(composerInput(dock).value).toBe('ab');
  expect(harness.transcriptRenders).toBe(rendered);
});

it('mounts the owned media preview provider with the shared api ref by default', async () => {
  const previewRef = createRef<MediaPreviewApi>();
  const onToggleRail = vi.fn();
  await renderWorkspace({ previewApiRef: previewRef, onToggleRail });
  await settle();

  expect(harness.mediaProviderProps.length).toBeGreaterThan(0);
  expect(harness.mediaProviderProps[0]?.apiRef).toBe(previewRef);
  expect(header.querySelector('[data-preview-toggle-probe]')).not.toBeNull();
  // The shared rail's open-rail entry rides the workspace header while the
  // rail is collapsed, so a closed rail is reopenable from the agent page too.
  const toggle = header.querySelector<HTMLButtonElement>('[data-agent-rail-toggle]');
  expect(toggle).not.toBeNull();
  expect(toggle?.getAttribute('aria-expanded')).toBe('false');
  await act(async () => { toggle?.click(); });
  expect(onToggleRail).toHaveBeenCalledTimes(1);
});

it('renders no rail hide button once the rail is expanded', async () => {
  // The expanded rail keeps its own collapse affordances; this header carries
  // no "hide panel" button (the deleted view-level toggle).
  await renderWorkspace({ railOpen: true, onToggleRail: vi.fn() });
  await settle();

  expect(header.querySelector('[data-agent-rail-toggle]')).toBeNull();
  expect(header.textContent).not.toContain('← Back to session');
});

it('keeps the rail reopenable on the agent page after a closed rail (wide-screen route state)', async () => {
  // Main page closes the rail, then the user enters the same session's
  // subagent route: railOpen=false survives, the agent header replaces the
  // main header, and the shared rail's own toggle must still be reachable.
  const onToggleRail = vi.fn();
  await renderWorkspace({ railOpen: false, onToggleRail });
  await settle();

  const toggle = header.querySelector<HTMLButtonElement>('[data-agent-rail-toggle]');
  expect(toggle).not.toBeNull();
  expect(toggle?.getAttribute('aria-expanded')).toBe('false');
  expect(toggle?.getAttribute('title')).toBe('Show panel');
  // The toggle acts on the shared rail (the caller's state), not a local one.
  await act(async () => { toggle?.click(); });
  expect(onToggleRail).toHaveBeenCalledTimes(1);
  // No back-to-session button and no view-level hide button: navigation lives
  // in the breadcrumb/relations row, and the toggle is the rail's own control.
  expect(header.textContent).not.toContain('← Back to session');
});

it('embeds into caller-provided slots: no shell, no owned preview provider, no panel toggle', async () => {  harness.shellEnabled = false;
  const localHeader = document.createElement('div');
  document.body.append(localHeader);
  try {
    await renderWorkspace({
      slots: {
        header: localHeader,
        dock: null,
        heroFooter: null,
        rail: null,
        footer: null,
        preview: null,
      },
      inheritMediaPreview: true,
      showPreviewToggle: false,
      previewApiRef: undefined,
    });
    await settle();

    // The header chrome portals into the provided slot even with no ambient shell.
    // The rail toggle defaults on; an embedding shell that passes
    // showRailToggle={false} (the preview tab, whose railOpen is a local
    // no-op) suppresses it.
    expect(localHeader.querySelector('[data-agent-rail-toggle]')).not.toBeNull();
    expect(header.querySelector('[data-agent-rail-toggle]')).toBeNull();
    // Ambient preview provider inherited: no owned provider, no apiRef seat.
    expect(harness.mediaProviderProps).toHaveLength(0);
    // The preview-panel toggle is suppressed where the workspace IS the panel.
    expect(localHeader.querySelector('[data-preview-toggle-probe]')).toBeNull();
  } finally {
    localHeader.remove();
  }
});

it('renders the agent’s own context meter and cumulative totals in the fullscreen dock', async () => {
  const childState = {
    ...createViewState('session'),
    loaded: true,
    contextTokens: 5_000,
    maxContextTokens: 10_000,
    usage: { total: { inputOther: 1_200, output: 340, inputCacheRead: 56, inputCacheCreation: 8 } },
  };
  // The card's cumulative block reads the canonical per-agent row, not the
  // snapshot projection: gross input counts the cache buckets separately.
  harness.readCapabilities.mockResolvedValue({
    context: 'live', owner: { profile: 'general', agent_id: 'child' }, available: true,
    profile: { name: 'general' }, targets: [], tools: [], skills: [],
    metrics: { child: {
      inputTokens: 1_264, outputTokens: 340, cacheReadTokens: 56, cacheWriteTokens: 8, totalTokens: 1_604,
      totalCostUsd: null, contextTokens: null, contextLimit: null, compactionCount: null,
      usageComplete: true, usagePartial: false, costPartial: true,
    } },
  });
  await renderWorkspace({
    controller: controllerStub({ forest: testForest(), agentStates: { child: childState } }),
  });
  await settle();

  const meter = dock.querySelector<HTMLButtonElement>('[data-context-meter]');
  expect(meter).not.toBeNull();
  // 50% exactly is the warn threshold.
  expect(meter!.dataset['contextLevel']).toBe('warn');
  expect(meter?.textContent).toContain('50');

  await act(async () => { meter!.click(); });
  const details = dock.querySelector('[data-context-details]');
  const usageCard = details?.querySelector('[data-context-usage]');
  expect(usageCard?.textContent).toContain('Agent cumulative');
  expect(usageCard?.textContent).not.toContain('Session cumulative');
  expect(usageCard?.textContent).toContain('1.20k');
  expect(usageCard?.textContent).toContain('340');
  // Per-agent projections carry no pricing: the cost row stays hidden rather
  // than reading as $0.00, and a subagent has no compact action.
  expect(usageCard?.textContent).not.toContain('Cost');
  expect(details?.querySelector('[data-context-compact]')).toBeNull();
  // The deep link still targets the owning session's usage page.
  expect(usageCard?.querySelector('[data-context-usage-link]')).not.toBeNull();
});

it('turns the agent meter red past the danger threshold and neutral below warn', async () => {
  const childState = {
    ...createViewState('session'),
    loaded: true,
    contextTokens: 8_500,
    maxContextTokens: 10_000,
  };
  await renderWorkspace({
    controller: controllerStub({ forest: testForest(), agentStates: { child: childState } }),
  });
  await settle();
  expect(dock.querySelector<HTMLElement>('[data-context-meter]')!.dataset['contextLevel']).toBe('danger');
});

it('omits the meter when the agent projection carries no context data', async () => {
  await renderWorkspace({
    controller: controllerStub({
      forest: testForest(),
      agentStates: { child: { ...createViewState('session'), loaded: true } },
    }),
  });
  await settle();
  expect(dock.querySelector('[data-composer-variant="subagent"]')).not.toBeNull();
  expect(dock.querySelector('[data-context-meter]')).toBeNull();
});

it('renders the agent context meter in the preview-tab dock slots', async () => {
  const previewHeader = document.createElement('div');
  const previewDock = document.createElement('div');
  document.body.append(previewHeader, previewDock);
  try {
    const childState = {
      ...createViewState('session'),
      loaded: true,
      contextTokens: 2_000,
      maxContextTokens: 10_000,
    };
    await renderWorkspace({
      controller: controllerStub({ forest: testForest(), agentStates: { child: childState } }),
      slots: {
        header: previewHeader,
        dock: previewDock,
        heroFooter: null,
        footer: null,
        rail: null,
        preview: null,
      },
      inheritMediaPreview: true,
      showPreviewToggle: false,
      showBreadcrumb: false,
    });
    await settle();
    const meter = previewDock.querySelector<HTMLElement>('[data-context-meter]');
    expect(meter).not.toBeNull();
    expect(meter!.dataset['contextLevel']).toBe('ok');
    expect(meter?.textContent).toContain('20');
  } finally {
    previewHeader.remove();
    previewDock.remove();
  }
});

it('hosts main in the shared timeline and chrome without child commands or another preview provider', async () => {
  const sessionState = { ...createViewState('session'), loaded: true };
  const retainHistoryRead = vi.fn(() => () => {});
  const controller = Object.assign(controllerStub({ forest: testForest(), agentStates: {} }), { retainHistoryRead });
  await renderWorkspace({
    controller,
    target: { sessionId: 'session', agentId: 'main' },
    sessionState,
    forest: testForest(),
    inheritMediaPreview: true,
    main: {
      header: <header data-main-header>Session controls</header>,
      timeline: {
        state: sessionState,
        onLoadOlder: vi.fn().mockResolvedValue(false),
        onResolveApproval: vi.fn().mockResolvedValue(undefined),
        onAnswerQuestion: vi.fn().mockResolvedValue(undefined),
        onDismissQuestion: vi.fn().mockResolvedValue(undefined),
      },
      dock: <div data-main-dock>Goal and queue</div>,
      rail: <div data-main-rail>Session details</div>,
    },
    railOpen: true,
    slots: { header, dock, rail: container, heroFooter: null, footer: null, preview: null },
  });
  expect(header.querySelector('[data-main-header]')).not.toBeNull();
  expect(container.querySelector('[data-agent-workspace-target="main"] [data-timeline-agent="main"]')).not.toBeNull();
  expect(dock.querySelector('[data-main-dock]')?.textContent).toContain('Goal and queue');
  expect(container.querySelector('[data-main-rail]')).not.toBeNull();
  expect(dock.querySelector('[data-composer-variant="subagent"]')).toBeNull();
  expect(harness.sendAgentMessage).not.toHaveBeenCalled();
  expect(harness.mediaProviderProps).toHaveLength(0);
  expect(retainHistoryRead).not.toHaveBeenCalled();
  expect(container.querySelector('[data-temporary-history-limit]')).toBeNull();
});


function pendingSwitch(operationId: string, queueIndex: number): QueuedModelSwitch {
  return { input: { operationId, model: `example/${operationId}`, mode: 'direct' }, revision: 0,
    receipt: { operationId, agentId: 'child', state: 'pending', mode: 'direct', fromModel: 'example/original', toModel: `example/${operationId}` },
    originalBinding: { model: 'example/original', thinking: '' }, queueIndex };
}

it('sends after the second pending switch and freezes that execution payload across a lost native acceptance', async () => {
  const switches = [pendingSwitch('first-operation', 0), pendingSwitch('tail-operation', 2)];
  harness.listAgentModelSwitches.mockResolvedValue(switches);
  let onEvent!: (event: AgentModelSwitchEvent) => void;
  harness.subscribeAgentModelSwitches.mockImplementation((_session, _agent, listener) => {
    onEvent = listener; return { ready: Promise.resolve(), dispose: () => {} };
  });
  harness.sendAgentMessage.mockRejectedValueOnce(new NativeChildPromptSendError(new Error('response lost'))).mockResolvedValueOnce(null);
  await renderWorkspace({ forest: testForest('completed') }); await settle();
  const textarea = composerInput(dock);
  await typeText(textarea, 'continue on the target');
  await act(async () => { dock.querySelector<HTMLButtonElement>('[aria-label="Send message"]')?.click(); });
  const firstCall = harness.sendAgentMessage.mock.calls[0];
  expect(firstCall).toEqual(['session', 'child', 'continue on the target', [{ type: 'text', text: 'continue on the target' }], expect.any(String), 'tail-operation']);
  expect(textarea.value).toBe('continue on the target');
  await act(async () => { onEvent({ kind: 'queued', entry: pendingSwitch('later-operation', 3), queueIndex: 3 }); });
  await act(async () => { dock.querySelector<HTMLButtonElement>('[aria-label="Send message"]')?.click(); });
  expect(harness.sendAgentMessage.mock.calls[1]).toEqual(firstCall);
  expect(textarea.value).toBe('');
});

it.each(['native', 'external'])(
  'queues busy plain sends behind a pending switch and forwards afterModelSwitch on explicit Send now for %s', async (executor) => {
    harness.listAgentModelSwitches.mockResolvedValue([pendingSwitch('tail-operation', 2)]);
    harness.isNativeAgent.mockResolvedValue(executor === 'native');
    harness.sendAgentMessage.mockResolvedValue(executor === 'native' ? null : mailboxReceipt({ delivery: 'queued' }));
    const sendPromptNow = vi.fn().mockResolvedValue({ promptId: 'p', outcome: 'steered' });
    const forest = testForest('running', true, executor === 'native' ? {} : { executorId: 'example-acp', model: 'gemini-3.8-flash-medium' });
    const controller = Object.assign(controllerStub({ forest, agentStates: {} }), { sendPromptNow });
    await renderWorkspace({ forest, controller }); await settle();
    const textarea = composerInput(dock);
    await typeText(textarea, 'queue after switch');
    expect(dock.querySelector('[aria-label="Queue prompt"]')).not.toBeNull();
    expect(dock.querySelector('[aria-label="Send into this turn"]')).toBeNull();
    await clickComposerSend();
    expect(sendPromptNow).not.toHaveBeenCalled();
    expect(harness.sendAgentMessage).toHaveBeenCalledWith(
      'session', 'child', 'queue after switch', [{ type: 'text', text: 'queue after switch' }], expect.any(String), 'tail-operation',
    );

    harness.sendAgentMessage.mockClear();
    await typeText(textarea, 'send on current binding');
    await sendNowFromComposer();
    await settle();
    expect(sendPromptNow).toHaveBeenCalledWith({
      agentId: 'child',
      text: 'send on current binding',
      content: [{ type: 'text', text: 'send on current binding' }],
      afterModelSwitch: 'tail-operation',
    });
    expect(harness.sendAgentMessage).not.toHaveBeenCalled();
  },
);

it('renews the child context from its own menu, on the panel opened for fresh', async () => {
  const forest = testForest('completed');
  const blocks = [{ id: 'a1', kind: 'assistant', text: 'First pass done.' }] as unknown as ReturnType<typeof createViewState>['blocks'];
  await renderWorkspace({
    forest,
    controller: controllerStub({ forest, agentStates: { child: { ...createViewState('session'), loaded: true, blocks } } }),
  });
  await settle();
  const trigger = header.querySelector<HTMLButtonElement>('[data-agent-actions] button');
  expect(trigger).not.toBeNull();
  await act(async () => { trigger?.click(); });
  const item = document.body.querySelector<HTMLButtonElement>('[data-agent-fresh-context]');
  expect(item?.textContent).toBe(translate('en', 'modelSwitch.menuFreshContext'));
  await act(async () => { item?.click(); });
  // Same model, so only the two context-renewing modes: no direct row, fresh
  // already selected, and the panel renames itself.
  expect(document.body.querySelector('[data-model-switch-mode="direct"]')).toBeNull();
  expect(document.body.querySelector('[data-model-switch-mode="fresh"]')?.getAttribute('aria-checked')).toBe('true');
  expect(document.body.querySelector('[data-model-switch-mode="compact"]')).not.toBeNull();
  expect(document.body.textContent).toContain(translate('en', 'modelSwitch.dialog.titleSameModel'));
});

it('closes the child switch dialog immediately on a preparing compact receipt and keeps the dialog open on synchronous failed receipts', async () => {
  const forest = testForest('completed', false, { model: 'fixture/kiki-pro' });
  const blocks = [{ id: 'a1', kind: 'assistant', text: 'First pass done.' }] as unknown as ReturnType<typeof createViewState>['blocks'];
  let switches: QueuedModelSwitch[] = [];
  let onSwitchEvent: ((event: AgentModelSwitchEvent) => void) | undefined;
  harness.listAgentModelSwitches.mockImplementation(async () => switches);
  harness.subscribeAgentModelSwitches.mockImplementation((_session, _agent, listener) => {
    onSwitchEvent = listener;
    return { ready: Promise.resolve(), dispose: () => { onSwitchEvent = undefined; } };
  });
  harness.sendAgentMessage.mockResolvedValue(null);

  await renderWorkspace({
    forest,
    controller: controllerStub({ forest, agentStates: { child: { ...createViewState('session'), loaded: true, blocks } } }),
  });
  await settle();

  await act(async () => { dock.querySelector<HTMLButtonElement>('#composer-model-select')!.click(); });
  await act(async () => {
    dock.querySelector<HTMLButtonElement>('[role="option"][data-option-value="fixture/other"]')?.click();
  });
  await settle();
  expect(document.body.querySelector('[role="alertdialog"]')).not.toBeNull();

  harness.switchAgentModel.mockImplementationOnce(async (_sessionId, agentId, input) => ({
    operationId: input.operationId,
    agentId,
    state: 'failed',
    fromModel: 'fixture/kiki-pro',
    toModel: input.model,
    mode: input.mode,
    error: { code: 'CONTEXT_OVERFLOW', message: 'target context budget exceeded', retryable: false },
  }));
  await act(async () => { document.body.querySelector<HTMLButtonElement>('[data-model-switch-mode="compact"]')?.click(); });
  const confirmButton = () => [...document.body.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')]
    .find((button) => button.textContent?.trim() === translate('en', 'modelSwitch.dialog.confirm'));
  await act(async () => { confirmButton()?.click(); });
  await settle();
  expect(harness.pushToast).toHaveBeenCalledWith({
    tone: 'error',
    text: translate('en', 'modelSwitch.submitFailed', { detail: 'target context budget exceeded' }),
  });
  expect(document.body.querySelector('[role="alertdialog"]')).not.toBeNull();

  harness.pushToast.mockClear();
  harness.switchAgentModel.mockImplementationOnce(async (_sessionId, agentId, input) => {
    const receipt = {
      operationId: input.operationId,
      agentId,
      state: 'preparing' as const,
      fromModel: 'fixture/kiki-pro',
      toModel: input.model,
      mode: input.mode,
    };
    switches = [{
      input,
      receipt,
      revision: 0,
      originalBinding: { model: 'fixture/kiki-pro', thinking: '' },
      queueIndex: 0,
    }];
    return receipt;
  });
  await act(async () => { confirmButton()?.click(); });
  await settle();
  expect(document.body.querySelector('[role="alertdialog"]')).toBeNull();
  expect(harness.pushToast).not.toHaveBeenCalled();
  expect(dock.querySelector('[data-model-switch-pending="compact"]')?.textContent).toContain('fixture/other');

  const operationId = switches[0]!.input.operationId;
  await typeText(composerInput(dock), 'follow up after compact');
  await act(async () => { dock.querySelector<HTMLButtonElement>('[aria-label="Send message"]')?.click(); });
  await settle();
  expect(harness.sendAgentMessage).toHaveBeenCalledWith(
    'session',
    'child',
    'follow up after compact',
    [{ type: 'text', text: 'follow up after compact' }],
    expect.any(String),
    operationId,
  );

  const completedReceipt = {
    operationId,
    agentId: 'child',
    state: 'completed' as const,
    fromModel: 'fixture/kiki-pro',
    toModel: 'fixture/other',
    mode: 'compact' as const,
    binding: { model: 'fixture/other', thinking: '' },
    summaryGenerated: true,
  };
  switches = [{ ...switches[0]!, receipt: completedReceipt, queueIndex: -1 }];
  await act(async () => { onSwitchEvent?.({ kind: 'status', operationId, receipt: completedReceipt }); });
  await settle();
  expect(dock.querySelector('[data-model-switch-pending]')).toBeNull();
});

it('opens a child as its own thread from the header menu', async () => {
  harness.promoteAvailable = true;
  harness.promoteAgent.mockResolvedValue({ id: 'promoted-thread' });
  await renderWorkspace({ controller: controllerStub({ forest: testForest(), agentStates: {} }) });
  await settle();
  const trigger = header.querySelector<HTMLButtonElement>('[data-agent-actions] button');
  expect(trigger).not.toBeNull();
  await act(async () => { trigger?.click(); });
  const item = document.body.querySelector<HTMLButtonElement>('[data-agent-promote]');
  expect(item?.textContent).toBe(translate('en', 'agent.promote'));
  expect(document.body.querySelector('[data-agent-fresh-context]')).toBeNull();
  await act(async () => { item?.click(); });
  expect(harness.promoteAgent).toHaveBeenCalledExactlyOnceWith('session', 'child', {
    creation_id: expect.stringMatching(/^[0-9a-f-]{36}$/),
  });
});

it.each(['menu-to-rail', 'rail-to-menu'] as const)(
  'shares one promotion flight and pending state across header menu and rail (%s)',
  async (order) => {
    harness.promoteAvailable = true;
    harness.mountRealRail = true;
    let resolvePromote!: (session: { id: string }) => void;
    harness.promoteAgent.mockImplementation(
      () => new Promise<{ id: string }>((resolve) => { resolvePromote = resolve; }),
    );
    const railSlot = document.createElement('div');
    document.body.append(railSlot);
    const navigations: string[] = [];
    function LocationProbe() {
      const location = useLocation();
      const fullPath = `${location.pathname}${location.search}`;
      if (navigations.at(-1) !== fullPath) navigations.push(fullPath);
      return null;
    }
    const forest = testForest();
    const childState = { ...createViewState('session'), loaded: true, transcriptReady: true };
    const controller = controllerStub({ forest, agentStates: { child: childState } });
    try {
      await act(async () => root.render(
        <QueryClientProvider client={queries}>
          <I18nProvider>
            <MemoryRouter initialEntries={['/s/session/agent/child']}>
              <LocationProbe />
              <AgentWorkspace
                target={{ sessionId: 'session', agentId: 'child' }}
                controller={controller}
                sessionState={{ ...createViewState('session'), loaded: true }}
                forest={forest}
                navigation={{ openAgent: vi.fn(), openAgentRoute: vi.fn(), openSession: vi.fn() }}
                railOpen
                railIsOverlay={false}
                onToggleRail={vi.fn()}
                onCloseRail={vi.fn()}
                onCancelTask={vi.fn()}
                onStopAgentTask={vi.fn().mockResolvedValue(undefined)}
                slots={{ header, dock, rail: railSlot, heroFooter: null, footer: null, preview: null }}
                previewApiRef={createRef<MediaPreviewApi>()}
              />
            </MemoryRouter>
          </I18nProvider>
        </QueryClientProvider>,
      ));
      await settle();

      const openMenu = async () => {
        const trigger = header.querySelector<HTMLButtonElement>('[data-agent-actions] button');
        expect(trigger).not.toBeNull();
        if (trigger?.getAttribute('aria-expanded') !== 'true') {
          await act(async () => { trigger?.click(); });
        }
        const item = header.querySelector<HTMLButtonElement>('[data-agent-promote]');
        expect(item).not.toBeNull();
        return item!;
      };
      const railButton = () => {
        const button = railSlot.querySelector<HTMLButtonElement>('[data-rail-promote]');
        expect(button).not.toBeNull();
        return button!;
      };

      expect(railButton().disabled).toBe(false);
      expect(railButton().textContent).toBe(translate('en', 'agent.promote'));

      if (order === 'menu-to-rail') {
        const menuItem = await openMenu();
        expect(menuItem.disabled).toBe(false);
        expect(menuItem.textContent).toBe(translate('en', 'agent.promote'));
        await act(async () => { menuItem.click(); });

        expect(railButton().disabled).toBe(true);
        expect(railButton().textContent).toBe(translate('en', 'agent.promotePending'));
        await act(async () => { railButton().click(); });
        const pendingMenuItem = await openMenu();
        expect(pendingMenuItem.disabled).toBe(true);
        expect(pendingMenuItem.textContent).toBe(translate('en', 'agent.promotePending'));
        await act(async () => { pendingMenuItem.click(); });
      } else {
        await act(async () => { railButton().click(); });

        expect(railButton().disabled).toBe(true);
        expect(railButton().textContent).toBe(translate('en', 'agent.promotePending'));
        const pendingMenuItem = await openMenu();
        expect(pendingMenuItem.disabled).toBe(true);
        expect(pendingMenuItem.textContent).toBe(translate('en', 'agent.promotePending'));
        await act(async () => {
          pendingMenuItem.click();
          railButton().click();
        });
      }

      expect(harness.promoteAgent).toHaveBeenCalledExactlyOnceWith('session', 'child', {
        creation_id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      });
      expect(navigations).toEqual(['/s/session/agent/child']);

      await act(async () => { resolvePromote({ id: 'promoted-thread' }); });
      await settle();

      expect(harness.promoteAgent).toHaveBeenCalledTimes(1);
      expect(navigations).toEqual(['/s/session/agent/child', '/s/promoted-thread']);
      expect(railButton().disabled).toBe(false);
      expect(railButton().textContent).toBe(translate('en', 'agent.promote'));
      const settledMenuItem = await openMenu();
      expect(settledMenuItem.disabled).toBe(false);
      expect(settledMenuItem.textContent).toBe(translate('en', 'agent.promote'));
    } finally {
      railSlot.remove();
    }
  },
);

it('clears the shared promotion pending state across both entries after a failure so retry works', async () => {
  harness.promoteAvailable = true;
  harness.mountRealRail = true;
  let rejectPromote!: (error: Error) => void;
  harness.promoteAgent.mockImplementationOnce(
    () => new Promise<never>((_resolve, reject) => { rejectPromote = reject; }),
  );
  const railSlot = document.createElement('div');
  document.body.append(railSlot);
  const forest = testForest();
  const childState = { ...createViewState('session'), loaded: true, transcriptReady: true };
  try {
    await renderWorkspace({
      controller: controllerStub({ forest, agentStates: { child: childState } }),
      forest,
      railOpen: true,
      slots: { header, dock, rail: railSlot, heroFooter: null, footer: null, preview: null },
    });
    await settle();

    const railButton = () => railSlot.querySelector<HTMLButtonElement>('[data-rail-promote]')!;
    await act(async () => { railButton().click(); });
    expect(railButton().disabled).toBe(true);
    await act(async () => { header.querySelector<HTMLButtonElement>('[data-agent-actions] button')?.click(); });
    expect(header.querySelector<HTMLButtonElement>('[data-agent-promote]')?.disabled).toBe(true);

    const promoteError = new Error('disk full');
    await act(async () => { rejectPromote(promoteError); });
    await settle();

    expect(harness.promoteAgent).toHaveBeenCalledTimes(1);
    expect(harness.pushToast).toHaveBeenCalledExactlyOnceWith({
      tone: 'error',
      error: promoteError,
      text: translate('en', 'agent.promoteFailed', { detail: 'disk full' }),
    });
    expect(railButton().disabled).toBe(false);
    expect(header.querySelector<HTMLButtonElement>('[data-agent-promote]')?.disabled).toBe(false);
  } finally {
    railSlot.remove();
  }
});

it('keeps no child menu when the child has no conversation to renew and promotion is unavailable', async () => {
  await renderWorkspace({ controller: controllerStub({ forest: testForest(), agentStates: {} }) });
  await settle();
  expect(header.querySelector('[data-agent-actions]')).toBeNull();
});


it('keeps child A text and attachments through real A/B/A routes without sending them to B', async () => {
  harness.sendAgentMessage.mockResolvedValue(null);
  harness.host = { kind: 'browser', pickFiles: async () => [{
    name: 'a.png', size: 1, type: 'image/png',
    read: async () => new File(['x'], 'a.png', { type: 'image/png' }),
  }] };
  const other: AgentTreeNode = { ...testForest().byId['child']!, agentId: 'other', name: 'other' };
  const forest = { ...testForest(), byId: { ...testForest().byId, other } };
  function RoutedWorkspace() {
    const { agentId } = useParams();
    return <AgentWorkspace
      target={{ sessionId: 'session', agentId: agentId! }} controller={null}
      sessionState={{ ...createViewState('session'), loaded: true }} forest={forest}
      navigation={{ openAgent: vi.fn(), openAgentRoute: vi.fn(), openSession: vi.fn() }}
      railOpen={false} railIsOverlay={false} onToggleRail={vi.fn()} onCloseRail={vi.fn()}
      onCancelTask={vi.fn()} onStopAgentTask={vi.fn()}
    />;
  }
  function RoutedHarness() {
    const navigate = useNavigate();
    return <>
      <button data-child-a onClick={() => { void navigate('/s/session/agent/child'); }}>A</button>
      <button data-child-b onClick={() => { void navigate('/s/session/agent/other'); }}>B</button>
      <Routes><Route path="/s/:sessionId/agent/:agentId" element={<RoutedWorkspace />} /></Routes>
    </>;
  }
  await act(async () => root.render(<QueryClientProvider client={queries}><I18nProvider>
    <MemoryRouter initialEntries={['/s/session/agent/child']}><RoutedHarness /></MemoryRouter>
  </I18nProvider></QueryClientProvider>));
  await settle();
  await typeText(composerInput(dock), 'DRAFT FOR A');
  await clickAttach();
  await settle();
  expect(dock.querySelector('[data-attachment-chips]')).not.toBeNull();
  await act(async () => { container.querySelector<HTMLButtonElement>('[data-child-b]')!.click(); });
  await settle();
  expect(composerInput(dock).value).toBe('');
  expect(dock.querySelector('[data-attachment-chips]')).toBeNull();
  await sendFromComposer('MESSAGE FOR B');
  expect(harness.sendAgentMessage.mock.calls[0]?.slice(0, 4)).toEqual([
    'session', 'other', 'MESSAGE FOR B', [{ type: 'text', text: 'MESSAGE FOR B' }],
  ]);
  await act(async () => { container.querySelector<HTMLButtonElement>('[data-child-a]')!.click(); });
  await settle();
  expect(composerInput(dock).value).toBe('DRAFT FOR A');
  expect(dock.querySelector('[data-attachment-chips] img')?.getAttribute('alt')).toBe('a.png');
  await clickComposerSend();
  expect(harness.sendAgentMessage.mock.calls[1]?.slice(0, 3)).toEqual(['session', 'child', 'DRAFT FOR A']);
  expect(harness.sendAgentMessage.mock.calls[1]?.[3]).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'image' })]));
});

it('falls back to main agent as parent when subagent is missing from forest', () => {
  const forest = forestWithoutChild();
  const related = relatedAgentNodes(forest, 'missing-child');
  expect(related.parent?.agentId).toBe('main');
  expect(related.siblings).toEqual([]);
  expect(related.children).toEqual([]);
});

it('retains delta view on mount and releases on unmount for deep-linked child agent', async () => {
  const retainAgentView = vi.fn();
  const releaseAgentView = vi.fn();
  const updateAgentView = vi.fn();
  const controller = Object.assign(
    controllerStub({ forest: testForest(), agentStates: {} }),
    { retainAgentView, releaseAgentView, updateAgentView },
  );
  await renderWorkspace({ controller, transcriptVisible: true });
  expect(retainAgentView).toHaveBeenCalledWith(expect.stringMatching(/^workspace:session:child:/), 'child', 'delta');
  const viewId = retainAgentView.mock.calls[0]?.[0] as string;

  await renderWorkspace({ controller, transcriptVisible: false });
  expect(updateAgentView).toHaveBeenLastCalledWith(viewId, 'off');
  expect(retainAgentView).toHaveBeenCalledTimes(1);
  expect(releaseAgentView).not.toHaveBeenCalled();

  await act(async () => { root.unmount(); });
  expect(releaseAgentView).toHaveBeenCalledWith(viewId);
});

it('holds a nested parent at turn for its task list while the workspace is visible', async () => {
  const retainAgentView = vi.fn();
  const releaseAgentView = vi.fn();
  const forest = nestedForest();
  const controller = Object.assign(
    controllerStub({ forest, agentStates: {} }),
    { retainAgentView, releaseAgentView, updateAgentView: vi.fn() },
  );
  await renderWorkspace({ controller, forest, target: { sessionId: 'session', agentId: 'agent-b' } });
  expect(retainAgentView).toHaveBeenCalledWith(expect.stringMatching(/:parent$/), 'agent-a', 'turn');
  const parentViewId = retainAgentView.mock.calls.find(([, agentId]) => agentId === 'agent-a')?.[0] as string;

  await renderWorkspace({ controller, forest, target: { sessionId: 'session', agentId: 'agent-b' }, transcriptVisible: false });
  expect(releaseAgentView).toHaveBeenCalledWith(parentViewId);
});

it('opens a persisted body when the recent forest omits its agent, but keeps the body as the continuation evidence', async () => {
  const legacyState = {
    ...createViewState('session'),
    loaded: true,
    transcriptReady: true,
    model: 'legacy/model',
    historyCoverageKind: 'full' as const,
    blocks: [{ kind: 'user', id: 'legacy-user', text: 'saved history' }] as never,
  };
  const forest = forestWithoutChild();
  const controller = controllerStub({ forest, agentStates: { child: legacyState } });
  await renderWorkspace({ controller, forest });
  await settle();

  expect(container.querySelector<HTMLElement>('[data-timeline-agent="child"]')!.dataset['timelineBlocks']).toBe('1');
  expect(composerInput(dock).disabled).toBe(false);
  expect(agentContinuationAvailable({ controller, node: undefined, subagent: undefined, state: legacyState })).toBe(true);
});

it('settles a loaded partial empty target as unavailable and never enables continuation', async () => {
  const main = forestWithoutChild().byId['main']!;
  const unknown: AgentTreeNode = {
    agentId: 'child', parentAgentId: 'main', name: 'child', label: 'child', status: 'unknown',
    busy: false, toolCallCount: 0, childIds: [],
  };
  const forest: AgentForest = { roots: [main], byId: { main: { ...main, childIds: ['child'] }, child: unknown } };
  const unknownState = {
    ...createViewState('session'),
    loaded: true,
    transcriptReady: true,
    historyCoverageKind: 'unknown' as const,
  };
  const controller = controllerStub({ forest, agentStates: { child: unknownState } });
  await renderWorkspace({ controller, forest });
  await settle();

  expect(agentContinuationAvailable({ controller, node: unknown, subagent: undefined, state: unknownState })).toBe(false);
  expect(composerInput(dock).disabled).toBe(true);
  expect(container.querySelector<HTMLElement>('[data-timeline-error]')!.dataset['timelineError']).toContain('Name not registered');
  expect(harness.getAgentExecutor).not.toHaveBeenCalled();
  await typeText(composerInput(dock), 'must not send');
  await act(async () => { dock.querySelector<HTMLButtonElement>('[aria-label="Send message"]')?.click(); });
  expect(harness.sendAgentMessage).not.toHaveBeenCalled();
});


it('enables continuation immediately for a known child before its initial transcript reset arrives', async () => {
  const forest = testForest('running', true, { executorId: 'native' });
  const unreadyState = {
    ...createViewState('session'),
    loaded: true,
    transcriptReady: false,
    historyCoverageKind: 'unknown' as const,
  };
  const controller = Object.assign(
    controllerStub({ forest, agentStates: { child: unreadyState } }),
    { retainAgentView: vi.fn(), releaseAgentView: vi.fn(), updateAgentView: vi.fn() },
  );
  await renderWorkspace({ controller, forest });
  await settle();

  expect(agentContinuationAvailable({ controller, node: forest.byId['child'], subagent: undefined, state: unreadyState })).toBe(true);
  expect(composerInput(dock).disabled).toBe(false);
  expect(harness.getAgentExecutor).not.toHaveBeenCalled();

  const unknownNode: AgentTreeNode = {
    agentId: 'child', parentAgentId: 'main', name: 'child', label: 'child', status: 'unknown',
    busy: false, toolCallCount: 0, childIds: [],
  };
  expect(agentContinuationAvailable({ controller, node: unknownNode, subagent: undefined, state: unreadyState })).toBe(false);
});

it('keeps a known legacy child editable when its executor metadata is absent', async () => {
  harness.getAgentExecutor.mockResolvedValue(undefined);
  await renderWorkspace({ forest: testForest('completed', false) });
  await settle();
  expect(harness.getAgentExecutor).toHaveBeenCalledWith('child');
  expect(queries.getQueryState(['agentExecutor', 'direct:one', 'session', 'child'])?.status).toBe('success');
  expect(composerInput(dock).disabled).toBe(false);
  expect(dock.textContent).not.toContain('data is undefined');
});

it('keeps a failed legacy executor read retryable without choosing a native executor', async () => {
  harness.getAgentExecutor.mockRejectedValue(new Error('executor metadata unavailable'));
  await renderWorkspace({ forest: testForest('completed', false) });
  await settle();
  expect(composerInput(dock).disabled).toBe(true);
  expect(dock.textContent).toContain('executor metadata unavailable');
  expect(dock.querySelector('button')?.textContent).toBe(translate('en', 'common.retry'));
});

async function clickRuntimeControl(selector: string) {
  const button = dock.querySelector<HTMLButtonElement>(selector);
  expect(button, selector).not.toBeNull();
  await act(async () => button!.click());
}

it('updates only the selected child permission and displays its effective ceiling', async () => {
  harness.getPermission.mockResolvedValue('manual');
  await renderWorkspace({ forest: testForest('running', true) });
  await settle();
  await clickRuntimeControl('button[aria-label^="Approvals"]');
  await clickRuntimeControl('[data-permission-mode="yolo"]');
  expect(harness.agent).toHaveBeenCalledWith('child');
  expect(harness.setPermission).toHaveBeenCalledWith('yolo', { broadcast: false });
  expect(dock.querySelector('button[aria-label^="Approvals"]')?.textContent).toContain('Ask every time');
  expect(harness.sendAgentMessage).not.toHaveBeenCalled();
});

it('hides child runtime mode controls when an external executor owns them', async () => {
  await renderWorkspace({ forest: testForest('running', true, { executorId: 'example-acp', model: 'vendor/model' }) });
  await settle();
  expect(dock.querySelector('[data-runtime-modes-external]')?.textContent).toBe(translate('en', 'subagent.runtimeModesExternal'));
  expect(dock.querySelector('button[aria-label="Approvals"]')).toBeNull();
  await clickRuntimeControl('[data-add-menu-trigger]');
  expect(dock.querySelector('[data-add-menu-mode]')).toBeNull();
  expect(harness.setPermission).not.toHaveBeenCalled();
  expect(harness.enterPlan).not.toHaveBeenCalled();
});

it('enters and exits child plan mode live and restores a failed choice', async () => {
  await renderWorkspace({ forest: testForest('running', true) });
  await settle();
  await clickRuntimeControl('[data-add-menu-trigger]');
  await clickRuntimeControl('[data-add-menu-mode]');
  await clickRuntimeControl('[data-mode-switch="plan"]');
  expect(harness.enterPlan).toHaveBeenCalledOnce();
  expect(dock.querySelector('[data-mode-switch="plan"]')?.getAttribute('aria-checked')).toBe('true');
  harness.exitPlan.mockRejectedValueOnce(new Error('child mode write failed'));
  await clickRuntimeControl('[data-mode-switch="normal"]');
  expect(dock.querySelector('[data-mode-switch="plan"]')?.getAttribute('aria-checked')).toBe('true');
  expect(harness.pushToast).toHaveBeenCalledWith(expect.objectContaining({ tone: 'error', text: expect.stringContaining('child mode write failed') }));
  await clickRuntimeControl('[data-mode-switch="normal"]');
  expect(dock.querySelector('[data-mode-switch="normal"]')?.getAttribute('aria-checked')).toBe('true');
});

it.each(['main', 'child'] as const)(
  'wires loadOlder, approvals, questions, cancelQueued, and pendingInteractionCount identically for %s via useAgentTimeline',
  async (agentId) => {
    const loadOlderMessages = vi.fn().mockResolvedValue(true);
    const resolveApproval = vi.fn().mockResolvedValue(undefined);
    const answerQuestion = vi.fn().mockResolvedValue(undefined);
    const dismissQuestion = vi.fn().mockResolvedValue(undefined);
    const abortPrompt = vi.fn().mockRejectedValueOnce(new Error('queue locked'));
    const retainAgentView = vi.fn();
    const releaseAgentView = vi.fn();
    const blocks = [
      { kind: 'approval', id: 'app-pending', resolution: undefined },
      { kind: 'approval', id: 'app-settled', resolution: 'approved' },
      { kind: 'question', id: 'q-pending', outcome: undefined },
      { kind: 'question', id: 'q-settled', outcome: 'answered' },
    ] as unknown as ReturnType<typeof createViewState>['blocks'];
    const agentState = {
      ...createViewState('session'),
      loaded: true,
      transcriptReady: true,
      blocks,
    };
    const forest = testForest();
    const controller = Object.assign(
      controllerStub({ forest, agentStates: { [agentId]: agentState } }),
      {
        sessionId: 'session',
        loadOlderMessages,
        resolveApproval,
        answerQuestion,
        dismissQuestion,
        abortPrompt,
        retainAgentView,
        releaseAgentView,
      },
    );

    let captured!: ReturnType<typeof useAgentTimeline>;
    function Probe() {
      captured = useAgentTimeline(controller, agentId, {
        visible: true,
        sessionId: 'session',
        sessionState: agentState,
        forest,
      });
      return null;
    }

    await act(async () => root.render(
      <QueryClientProvider client={queries}>
        <I18nProvider>
          <MemoryRouter>
            <Probe />
          </MemoryRouter>
        </I18nProvider>
      </QueryClientProvider>,
    ));
    await settle();

    expect(captured.pendingInteractionCount).toBe(2);
    if (agentId === 'main') {
      expect(retainAgentView).not.toHaveBeenCalled();
    } else {
      expect(retainAgentView).toHaveBeenCalledWith(expect.stringMatching(/^workspace:session:child:/), 'child', 'delta');
      expect(captured.actions.jumpToSpawn).toBeTypeOf('function');
    }
    if (agentId === 'main') {
      expect(captured.actions.jumpToSpawn).toBeUndefined();
    }

    const signal = new AbortController().signal;
    await expect(captured.actions.loadOlder(signal)).resolves.toBe(true);
    expect(loadOlderMessages).toHaveBeenCalledWith(agentId, signal);

    await captured.actions.resolveApproval('app-pending', 'approved', 'session', 'opt-1');
    expect(resolveApproval).toHaveBeenCalledWith('app-pending', 'approved', 'session', 'opt-1', undefined);

    await captured.actions.answerQuestion('q-pending', { q1: { kind: 'single', option_id: 'yes' } });
    expect(answerQuestion).toHaveBeenCalledWith('q-pending', { q1: { kind: 'single', option_id: 'yes' } });

    await captured.actions.dismissQuestion('q-pending');
    expect(dismissQuestion).toHaveBeenCalledWith('q-pending');

    await captured.actions.cancelQueued('prompt-1');
    if (agentId === 'main') {
      expect(abortPrompt).toHaveBeenCalledWith('prompt-1');
    } else {
      expect(abortPrompt).toHaveBeenCalledWith('prompt-1', 'child');
    }
    expect(harness.pushToast).toHaveBeenCalledWith({
      tone: 'error',
      text: translate('en', 'sv.cancelQueuedFailed', { detail: 'queue locked' }),
    });
  },
);

it('reveals the latest message when sending from a subagent page starts or joins a turn now, and stays in place when queued', async () => {
  const located: TimelineTarget[] = [];
  const sessionId = 'session-reveal-subagent';
  const unregister = registerTimelineLocator(sessionId, 'child', {
    isVisible: () => true,
    locate: async (target) => {
      located.push(target);
      return { status: 'found' };
    },
  });
  try {
    // 1. Idle child: plain send starts the turn now -> reveals latest
    harness.sendAgentMessage.mockResolvedValue(null);
    const idleForest = testForest('completed', false);
    await renderWorkspace({
      target: { sessionId, agentId: 'child' },
      forest: idleForest,
      controller: controllerStub({
        forest: idleForest,
        agentStates: { child: { ...createViewState(sessionId), loaded: true, transcriptReady: true, busy: false } },
      }),
    });
    await settle();
    expect(located).toEqual([]);
    await typeText(composerInput(dock), 'start turn while scrolled up');
    await act(async () => { dock.querySelector<HTMLButtonElement>('[aria-label="Send message"]')?.click(); });
    await settle();
    expect(located).toEqual([{ kind: 'latest' }]);

    // 2. Busy child with a pending switch: plain send queues behind the switch -> leaves reader in place
    located.length = 0;
    harness.listAgentModelSwitches.mockResolvedValue([pendingSwitch('tail-operation', 1)]);
    const busyForest = testForest('running', true);
    const sendPromptNow = vi.fn().mockResolvedValue({ promptId: 'steered-1', outcome: 'steered' });
    const busyController = Object.assign(
      controllerStub({
        forest: busyForest,
        agentStates: { child: { ...createViewState(sessionId), loaded: true, transcriptReady: true, busy: true } },
      }),
      { sendPromptNow },
    );
    await renderWorkspace({ target: { sessionId, agentId: 'child' }, forest: busyForest, controller: busyController });
    await settle();
    await typeText(composerInput(dock), 'queued behind switch');
    await act(async () => { dock.querySelector<HTMLButtonElement>('[aria-label="Queue prompt"]')?.click(); });
    await settle();
    expect(located).toEqual([]);

    // 3. Explicit Send now on the busy child joins the turn now -> reveals latest
    await typeText(composerInput(dock), 'join turn now');
    await sendNowFromComposer();
    await settle();
    expect(sendPromptNow).toHaveBeenCalledOnce();
    expect(located).toEqual([{ kind: 'latest' }]);
  } finally {
    unregister();
  }
});

it('does not re-render the main timeline while its composer is typed into', async () => {
  const mainState = {
    ...createViewState('session'),
    loaded: true,
    transcriptReady: true,
    blocks: [{ id: 'u1', kind: 'user', text: 'start' }] as never,
  };
  const forest = testForest();
  const controller = Object.assign(
    controllerStub({ forest, agentStates: { main: mainState } }),
    { sessionId: 'session' },
  );
  const stableOpenAgent = vi.fn();
  const disabledCatalogMode = { mode: 'disabled' as const };
  function MainSurfaceHarness() {
    const [draft, setDraft] = useState('');
    const { state, actions } = useAgentTimeline(controller, 'main', { visible: true, sessionId: 'session' });
    const timelineState = useMemo(() => ({ ...state, blocks: state.blocks }), [state]);
    const handleCancelQueuedChips = useMemo(() => (promptId: string) => { void actions.cancelQueued(promptId); }, [actions.cancelQueued]);
    return (
      <>
        <AgentWorkspace
          target={{ sessionId: 'session', agentId: 'main' }}
          controller={controller}
          sessionState={state}
          forest={forest}
          navigation={{ openAgent: stableOpenAgent, openAgentRoute: vi.fn(), openSession: vi.fn() }}
          railOpen={false}
          railIsOverlay={false}
          onToggleRail={vi.fn()}
          onCloseRail={vi.fn()}
          onCancelTask={vi.fn()}
          onStopAgentTask={vi.fn().mockResolvedValue(undefined)}
          inheritMediaPreview
          slots={{ header, dock: null, rail: null, heroFooter: null, footer: null, preview: null }}
          main={{
            header: <header data-main-header />,
            timeline: {
              state: timelineState,
              onLoadOlder: actions.loadOlder,
              onResolveApproval: actions.resolveApproval,
              onAnswerQuestion: actions.answerQuestion,
              onDismissQuestion: actions.dismissQuestion,
              onCancelQueued: handleCancelQueuedChips,
              onRetryLoad: actions.retryLoad,
              forest,
              onOpenAgent: stableOpenAgent,
            },
            dock: null,
            rail: null,
          }}
        />
        <div>
          <Composer
            busy={false}
            disabled={false}
            value={draft}
            onChange={setDraft}
            model="fixture/kiki-pro"
            defaultModel="fixture/kiki-pro"
            serverDefaultModel="fixture/kiki-pro"
            modelSource="session"
            permissionMode="manual"
            planMode={false}
            efforts={undefined}
            effort={undefined}
            sessionId="session"
            agentProfileCatalogMode={disabledCatalogMode}
            attachments={[]}
            onChangeAttachments={vi.fn()}
            onChangeModel={vi.fn()}
            onChangePermissionMode={vi.fn()}
            onChangePlanMode={vi.fn()}
            onChangeEffort={vi.fn()}
            onSend={vi.fn()}
          />
        </div>
      </>
    );
  }

  harness.transcriptRenders = 0;
  await act(async () => root.render(
    <QueryClientProvider client={queries}>
      <I18nProvider>
        <MemoryRouter>
          <MainSurfaceHarness />
        </MemoryRouter>
      </I18nProvider>
    </QueryClientProvider>,
  ));
  await settle();
  const rendered = harness.transcriptRenders;
  expect(rendered).toBeGreaterThan(0);
  await typeText(composerInput(container), 'a');
  await typeText(composerInput(container), 'ab');
  await settle();
  expect(composerInput(container).value).toBe('ab');
  expect(harness.transcriptRenders).toBe(rendered);
});

const MODEL_SWITCH_CATALOG: readonly ModelSwitchCatalogItem[] = [
  {
    id: 'fixture/kiki-pro',
    provider_id: 'fixture',
    remote_id: 'kiki-pro',
    support_efforts: ['low', 'medium', 'high'],
    default_effort: 'medium',
  },
  {
    id: 'fixture/other',
    provider_id: 'fixture',
    remote_id: 'other',
    support_efforts: ['low', 'medium', 'high'],
    default_effort: 'low',
  },
];

it('useModelSwitchFlow handles confirm vs straight switch by rule, revision-guarded edit, failed receipt, remember failure, and cancel/recover errors', async () => {
  const switchesList: QueuedModelSwitch[] = [
    {
      input: { operationId: 'op-edit', model: 'fixture/other', mode: 'direct', thinking: 'medium' },
      revision: 7,
      receipt: {
        operationId: 'op-edit',
        agentId: 'main',
        state: 'pending',
        mode: 'direct',
        fromModel: 'fixture/kiki-pro',
        toModel: 'fixture/other',
      },
      originalBinding: { model: 'fixture/kiki-pro', thinking: 'medium' },
      queueIndex: 0,
    },
  ];
  const refresh = vi.fn();
  const switchesHandle = {
    switches: switchesList,
    active: switchesList[0],
    setting: undefined,
    dependency: switchesList[0],
    loading: false,
    error: undefined,
    refresh,
  };
  const switchClient: ModelSwitchFlowClient = {
    switchAgentModel: vi.fn().mockImplementation(async (_s, _a, input) => ({
      operationId: input.operationId,
      agentId: 'main',
      state: 'pending',
      mode: input.mode,
      fromModel: 'fixture/kiki-pro',
      toModel: input.model,
    })),
    updateAgentModelSwitch: vi.fn().mockImplementation(async (_s, _a, input) => ({
      operationId: input.operationId,
      agentId: 'main',
      state: 'pending',
      mode: input.mode,
      fromModel: 'fixture/kiki-pro',
      toModel: input.model,
    })),
    cancelAgentModelSwitch: vi.fn().mockRejectedValue(new Error('already preparing')),
    recoverAgentModelSwitch: vi.fn().mockRejectedValue(new Error('recovery denied')),
    getConfig: vi.fn().mockResolvedValue({}),
    patchConfig: vi.fn().mockRejectedValue(new Error('disk read-only')),
  };

  let flow!: UseModelSwitchFlowResult;
  function FlowProbe({ rawConfig }: { rawConfig?: Parameters<typeof useModelSwitchFlow>[0]['rawConfigModelSwitch'] }) {
    flow = useModelSwitchFlow({
      client: switchClient,
      sessionId: 'session-flow',
      agentId: 'main',
      catalogItems: MODEL_SWITCH_CATALOG,
      currentModel: 'fixture/kiki-pro',
      carriedThinking: 'high',
      switches: switchesHandle,
      rawConfigModelSwitch: rawConfig,
    });
    return null;
  }

  // 1. Confirm rule opens dialog instead of submitting straight away
  await act(async () => root.render(
    <QueryClientProvider client={queries}>
      <I18nProvider>
        <FlowProbe rawConfig={{
          default_mode: 'direct',
          confirm: true,
          rules: [{ id: 'rule-ask', enabled: true, mode: 'compact', confirm: true, to_models: ['fixture/other'] }],
        }} />
      </I18nProvider>
    </QueryClientProvider>,
  ));
  await settle();
  await act(async () => { await flow.open('fixture/other'); });
  expect(switchClient.switchAgentModel).not.toHaveBeenCalled();
  expect(flow.dialog).toEqual({
    fromModel: 'fixture/kiki-pro',
    toModel: 'fixture/other',
    initialMode: 'compact',
    matchedRuleId: 'rule-ask',
  });

  // 2. Non-confirm rule switches straight away without opening dialog
  await act(async () => { flow.setDialog(undefined); });
  await act(async () => root.render(
    <QueryClientProvider client={queries}>
      <I18nProvider>
        <FlowProbe rawConfig={{
          default_mode: 'direct',
          confirm: true,
          rules: [{ id: 'rule-auto', enabled: true, mode: 'fresh', confirm: false, to_models: ['fixture/other'] }],
        }} />
      </I18nProvider>
    </QueryClientProvider>,
  ));
  await settle();
  await act(async () => { await flow.open('fixture/other'); });
  expect(flow.dialog).toBeUndefined();
  expect(switchClient.switchAgentModel).toHaveBeenCalledWith(
    'session-flow',
    'main',
    expect.objectContaining({
      model: 'fixture/other',
      mode: 'fresh',
      thinking: 'high',
      selectedFromModel: 'fixture/kiki-pro',
    }),
  );

  // 3. Edit a pending switch with its revision
  await act(async () => { flow.noticeActions.edit?.('op-edit'); });
  expect(flow.dialog).toEqual({
    fromModel: 'fixture/kiki-pro',
    toModel: 'fixture/other',
    initialMode: 'direct',
    editingOperationId: 'op-edit',
    editingRevision: 7,
  });
  await act(async () => {
    await flow.submit({
      fromModel: 'fixture/kiki-pro',
      toModel: 'fixture/other',
      mode: 'compact',
      remember: false,
      effort: 'low',
      editingOperationId: 'op-edit',
      editingRevision: 7,
    });
  });
  expect(switchClient.updateAgentModelSwitch).toHaveBeenCalledWith(
    'session-flow',
    'main',
    {
      operationId: 'op-edit',
      model: 'fixture/other',
      mode: 'compact',
      thinking: 'low',
      selectedFromModel: 'fixture/kiki-pro',
    },
    7,
  );
  expect(flow.dialog).toBeUndefined();

  // 4. Failed receipt keeps dialog open and toasts submitFailed
  vi.mocked(switchClient.switchAgentModel).mockResolvedValueOnce({
    operationId: 'op-fail',
    agentId: 'main',
    state: 'failed',
    mode: 'direct',
    fromModel: 'fixture/kiki-pro',
    toModel: 'fixture/other',
    error: { code: 'REJECTED', message: 'model denied by policy' },
  });
  await act(async () => {
    flow.setDialog({ fromModel: 'fixture/kiki-pro', toModel: 'fixture/other', initialMode: 'direct' });
  });
  harness.pushToast.mockClear();
  await act(async () => {
    await flow.submit({
      fromModel: 'fixture/kiki-pro',
      toModel: 'fixture/other',
      mode: 'direct',
      remember: false,
    });
  });
  expect(flow.dialog).toBeDefined();
  expect(harness.pushToast).toHaveBeenCalledWith({
    tone: 'error',
    text: translate('en', 'modelSwitch.submitFailed', { detail: 'model denied by policy' }),
  });

  // 5. Remember with failing patchConfig keeps accepted switch, writes only rules, and toasts prefsSaveFailed
  harness.pushToast.mockClear();
  refresh.mockClear();
  await act(async () => {
    await flow.submit({
      fromModel: 'fixture/kiki-pro',
      toModel: 'fixture/other',
      mode: 'compact',
      remember: true,
    });
  });
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(flow.dialog).toBeUndefined();
  expect(switchClient.patchConfig).toHaveBeenCalledWith({
    model_switch: {
      rules: [expect.objectContaining({ id: 'rule-auto', mode: 'compact', confirm: false })],
    },
  });
  expect(harness.pushToast).toHaveBeenCalledWith({
    tone: 'error',
    text: translate('en', 'modelSwitch.prefsSaveFailed', { detail: 'disk read-only' }),
  });

  // 6. Cancel and recover failures report their respective toasts
  harness.pushToast.mockClear();
  await act(async () => { flow.noticeActions.cancel?.('op-edit'); });
  await settle();
  expect(harness.pushToast).toHaveBeenCalledWith({
    tone: 'error',
    text: translate('en', 'modelSwitch.cancelFailed', { detail: 'already preparing' }),
  });

  harness.pushToast.mockClear();
  await act(async () => { flow.noticeActions.retry?.('op-edit'); });
  await settle();
  expect(harness.pushToast).toHaveBeenCalledWith({
    tone: 'error',
    text: translate('en', 'modelSwitch.recoverFailed', { detail: 'recovery denied' }),
  });
});

it('uses profile thinking default on main while subagent uses catalog default', async () => {
  const emptySwitches = {
    switches: [] as readonly QueuedModelSwitch[],
    active: undefined,
    setting: undefined,
    dependency: undefined,
    loading: false,
    error: undefined,
    refresh: vi.fn(),
  };
  const dummyClient: ModelSwitchFlowClient = {
    switchAgentModel: vi.fn(),
    updateAgentModelSwitch: vi.fn(),
    cancelAgentModelSwitch: vi.fn(),
    recoverAgentModelSwitch: vi.fn(),
    getConfig: vi.fn().mockResolvedValue({}),
    patchConfig: vi.fn().mockResolvedValue({}),
  };

  let mainFlow!: UseModelSwitchFlowResult;
  let childFlow!: UseModelSwitchFlowResult;
  function EffortComparisonProbe() {
    mainFlow = useModelSwitchFlow({
      client: dummyClient,
      sessionId: 'session',
      agentId: 'main',
      catalogItems: MODEL_SWITCH_CATALOG,
      currentModel: 'fixture/kiki-pro',
      carriedThinking: undefined,
      switches: emptySwitches,
      rawConfigModelSwitch: { default_mode: 'direct', confirm: true, rules: [] },
      profileDefaultEffort: (toModel) => (toModel === 'fixture/other' ? 'high' : undefined),
    });
    childFlow = useModelSwitchFlow({
      client: dummyClient,
      sessionId: 'session',
      agentId: 'child',
      catalogItems: MODEL_SWITCH_CATALOG,
      currentModel: 'fixture/kiki-pro',
      carriedThinking: undefined,
      switches: emptySwitches,
      rawConfigModelSwitch: { default_mode: 'direct', confirm: true, rules: [] },
    });
    return null;
  }

  await act(async () => root.render(
    <QueryClientProvider client={queries}>
      <I18nProvider>
        <EffortComparisonProbe />
      </I18nProvider>
    </QueryClientProvider>,
  ));
  await settle();
  await act(async () => {
    await mainFlow.open('fixture/other');
    await childFlow.open('fixture/other');
  });
  expect(mainFlow.dialogEffort).toEqual({
    efforts: ['low', 'medium', 'high'],
    defaultEffort: 'high',
    effort: undefined,
    adjustedFrom: undefined,
  });
  expect(childFlow.dialogEffort).toEqual({
    efforts: ['low', 'medium', 'high'],
    defaultEffort: 'low',
    effort: undefined,
    adjustedFrom: undefined,
  });
});

it('falls back to the nearest lower effort when the target declares no usable default', async () => {
  const emptySwitches = {
    switches: [] as readonly QueuedModelSwitch[],
    active: undefined,
    setting: undefined,
    dependency: undefined,
    loading: false,
    error: undefined,
    refresh: vi.fn(),
  };
  const dummyClient: ModelSwitchFlowClient = {
    switchAgentModel: vi.fn(),
    updateAgentModelSwitch: vi.fn(),
    cancelAgentModelSwitch: vi.fn(),
    recoverAgentModelSwitch: vi.fn(),
    getConfig: vi.fn().mockResolvedValue({}),
    patchConfig: vi.fn().mockResolvedValue({}),
  };
  const catalog: readonly ModelSwitchCatalogItem[] = [
    { id: 'fixture/old', provider_id: 'fixture', remote_id: 'old', support_efforts: ['low', 'high'] },
    { id: 'fixture/no-default', provider_id: 'fixture', remote_id: 'no-default', support_efforts: ['low', 'medium', 'xhigh'] },
    { id: 'fixture/declared', provider_id: 'fixture', remote_id: 'declared', support_efforts: ['low', 'medium', 'xhigh'], default_effort: 'xhigh' },
    { id: 'fixture/stale-default', provider_id: 'fixture', remote_id: 'stale-default', support_efforts: ['low', 'medium', 'xhigh'], default_effort: 'ultra' },
  ];
  let flow!: UseModelSwitchFlowResult;
  function Probe() {
    flow = useModelSwitchFlow({
      client: dummyClient,
      sessionId: 'session',
      agentId: 'main',
      catalogItems: catalog,
      currentModel: 'fixture/old',
      carriedThinking: 'high',
      switches: emptySwitches,
      rawConfigModelSwitch: { default_mode: 'direct', confirm: true, rules: [] },
      profileDefaultEffort: (toModel) => (toModel === 'fixture/stale-default' ? 'max' : undefined),
    });
    return null;
  }

  await act(async () => root.render(
    <QueryClientProvider client={queries}>
      <I18nProvider>
        <Probe />
      </I18nProvider>
    </QueryClientProvider>,
  ));
  await settle();
  await act(async () => { await flow.open('fixture/no-default'); });
  expect(flow.dialogEffort).toMatchObject({ effort: 'medium', adjustedFrom: 'high' });
  await act(async () => { await flow.open('fixture/declared'); });
  expect(flow.dialogEffort).toMatchObject({ effort: 'xhigh', adjustedFrom: 'high' });
  await act(async () => { await flow.open('fixture/stale-default'); });
  expect(flow.dialogEffort).toMatchObject({ effort: 'medium', adjustedFrom: 'high' });
});

it('inherits model and yolo permission on a branch bound to constrained profile:agent without blocking send, and aligns the branch merge bar in ConversationDockColumn', async () => {
  localStorage.setItem('kiki.locale', 'zh');
  harness.listModels.mockResolvedValue({
    items: [
      {
        id: 'fixture/kiki-pro',
        provider_id: 'fixture',
        remote_id: 'kiki-pro',
        support_efforts: ['low', 'medium', 'high'],
      },
      { id: 'fixture/other', provider_id: 'fixture', remote_id: 'other' },
    ],
  });
  harness.readCapabilities.mockResolvedValue({
    context: 'live',
    owner: { profile: 'agent', agent_id: 'agent-352' },
    available: true,
    profile: {
      name: 'agent',
      model: undefined,
      model_constraints_active: true,
      deny_models: ['fixture/other'],
      effective_model_aliases: ['fixture/kiki-pro'],
    },
    targets: [],
    tools: [],
    skills: [],
    metrics: {},
  });
  harness.sendAgentMessage.mockResolvedValue(null);

  const branchNode: AgentTreeNode = {
    agentId: 'agent-352',
    parentAgentId: 'main',
    name: 'agent',
    label: '上下文保留窗口与分支解耦设计',
    status: 'completed',
    busy: false,
    isBranch: true,
    branchSeed: 'fresh',
    executorId: 'native',
    toolCallCount: 1,
    childIds: [],
  };
  const mainNode: AgentTreeNode = {
    agentId: 'main',
    name: 'main',
    label: 'Main session',
    status: 'completed',
    busy: false,
    toolCallCount: 2,
    childIds: ['agent-352'],
  };
  const forest: AgentForest = {
    roots: [mainNode],
    byId: {
      main: mainNode,
      'agent-352': branchNode,
    },
  };

  await renderWorkspace({
    target: { sessionId: 'session', agentId: 'agent-352' },
    forest,
    sessionState: {
      ...createViewState('session'),
      loaded: true,
      model: 'fixture/kiki-pro',
      thinkingEffort: 'high',
      permissionMode: 'yolo',
    },
    controller: controllerStub({
      forest,
      agentStates: {
        'agent-352': {
          ...createViewState('session'),
          loaded: true,
          transcriptReady: true,
          blocks: [{ id: 'a-branch-1', kind: 'assistant', text: 'Branch analysis ready.' }] as unknown as ReturnType<typeof createViewState>['blocks'],
        },
      },
    }),
  });
  await settle();

  expect(dock.querySelector('[data-selection-diagnostic]')).toBeNull();
  expect(dock.querySelector('[data-model-menu-blocked]')).toBeNull();
  expect(dock.textContent).not.toContain('profile:agent');
  expect(dock.textContent).not.toContain('跟随默认：未知');
  expect(dock.textContent).toContain('kiki-pro');
  expect(dock.textContent).toContain('完全放行');
  expect(dock.querySelector('[data-composer-replying-to]')).toBeNull();

  expect(dock.querySelector('[data-branch-fold-bar]')).toBeNull();
  expect(header.querySelector('[data-branch-seam-header]')?.textContent).toBe('轻量');
  expect(header.querySelector('[data-branch-fold-action]')?.textContent).toBe('合回主线');

  await typeText(composerInput(dock), '继续补充迁移方案');
  await act(async () => {
    composerInput(dock).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  });
  await settle();
  expect(harness.sendPrompt).toHaveBeenCalledWith(expect.objectContaining({
    agentId: 'agent-352', text: '继续补充迁移方案', content: [{ type: 'text', text: '继续补充迁移方案' }], promptId: expect.any(String),
  }));
});

it.each([false, true])('keeps plugin inserts and auto-submit on the issuing branch (split=%s)', async (split) => {
  const forest = testForest('idle', false, { isBranch: true, executorId: 'native' });
  const controller = controllerStub({ forest, agentStates: { child: { ...createViewState('session'), loaded: true, transcriptReady: true } } });
  const mainKey = agentDraftKey(harness.scopeId, 'session', 'main');
  const branchKey = agentDraftKey(harness.scopeId, 'session', 'child');
  writeDraft(mainKey, 'independent main draft');
  const { submission } = beginPendingSubmissionFlight(mainKey, {
    scope: mainKey, connectionScopeId: harness.scopeId, payload: 'retry', key: 'retry-main', draftText: readDraft(mainKey),
  });
  queries.setQueryData(pluginGuiSlotsQueryKey(harness.scopeId, { sessionId: 'session' }), [{
    slot: 'status-capsule', id: 'notes', pluginId: 'example', label: { default: 'Notes' },
    action: { kind: 'insert_prompt', text: 'Review notes' },
  }, ...['insert', 'submit'].map((command) => ({
    slot: 'slash-command', id: command, command, pluginId: 'example', needsSession: true,
    description: { default: command }, argumentHint: { default: 'topic' },
    action: { kind: 'insert_prompt', text: 'Check $ARGUMENTS', submit: command === 'submit' },
  }))]);
  const sendMain = vi.fn();
  harness.sendAgentMessage.mockResolvedValue(null);
  await act(async () => root.render(
    <QueryClientProvider client={queries}><I18nProvider><MemoryRouter>
      {split ? <Composer sessionId="session" value={readDraft(mainKey)} onChange={(text) => writeDraft(mainKey, text)} busy={false} onSend={sendMain}
        agentProfileCatalogMode={{ mode: 'disabled' }} disabled={false} permissionMode="auto" planMode={false}
        model="fixture/kiki-pro" defaultModel={undefined} serverDefaultModel={undefined} modelSource="session"
        effort={undefined} efforts={undefined} attachments={[]} onChangeAttachments={vi.fn()} onChangeModel={vi.fn()}
        onChangePermissionMode={vi.fn()} onChangePlanMode={vi.fn()} onChangeEffort={vi.fn()} /> : null}
      <AgentWorkspace target={{ sessionId: 'session', agentId: 'child' }} controller={controller} forest={forest}
        sessionState={{ ...createViewState('session'), loaded: true }} inheritMediaPreview={split} embedded={split}
        navigation={{ openAgent: vi.fn(), openAgentRoute: vi.fn(), openSession: vi.fn() }}
        railOpen={false} railIsOverlay={false} onToggleRail={vi.fn()} onCloseRail={vi.fn()} onCancelTask={vi.fn()} onStopAgentTask={vi.fn()} />
    </MemoryRouter></I18nProvider></QueryClientProvider>,
  ));
  await settle();
  const submit = async (command: string) => {
    const input = composerInput(dock);
    await typeText(input, command);
    await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); });
    await settle();
  };
  const capsule = dock.querySelector<HTMLButtonElement>('[data-plugin-status-capsule]');
  if (split) expect(capsule).toBeNull();
  else {
    await act(async () => { capsule!.click(); });
    expect(composerInput(dock).value).toBe('Review notes');
  }
  await submit('/insert scope');
  expect(composerInput(dock).value).toBe('Check scope');
  expect(readDraft(branchKey)).toBe('Check scope');
  await submit('/submit destination');
  expect(harness.sendPrompt).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ agentId: 'child', text: 'Check destination', content: expect.any(Array), promptId: expect.any(String) }));
  expect(harness.sendAgentMessage).not.toHaveBeenCalled();
  expect(sendMain).not.toHaveBeenCalled();
  expect(readDraft(mainKey)).toBe('independent main draft');
  expect(readPendingSubmission(mainKey)).toEqual(submission);
});

it('does not advertise or dispatch main-only actions from the branch', async () => {
  queries.setQueryData(pluginGuiSlotsQueryKey(harness.scopeId, { sessionId: 'session' }), [{
    slot: 'slash-command', id: 'helper', command: 'goal-helper', pluginId: 'example', needsSession: true,
    description: { default: 'Another command' }, action: { kind: 'insert_prompt', text: 'Unrelated prompt', submit: true },
  }]);
  const forest = testForest('idle', false, { isBranch: true, executorId: 'native' });
  await renderWorkspace({ forest, controller: controllerStub({ forest, agentStates: {
    child: { ...createViewState('session'), loaded: true, transcriptReady: true, planMode: true },
  } }) });
  await settle();
  await typeText(composerInput(dock), '/');
  await settle();
  const menu = document.querySelector('[data-composer-menu]');
  expect(menu?.textContent).toContain('/plan');
  expect(menu?.textContent).toContain('/goal-helper');
  expect(menu?.textContent).not.toMatch(/\/(?:undo|compact|fork|goal)(?!-helper)/);
  for (const command of ['/undo', '/compact', '/fork', '/goal', '/goal keep this objective']) {
    const input = composerInput(dock);
    await typeText(input, command);
    await settle();
    if (command === '/goal') expect(document.querySelector('[data-composer-menu]')?.textContent).toContain('/goal-helper');
    await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); });
    await settle();
    expect(composerInput(dock).value).toBe(command);
    expect(readDraft(agentDraftKey(harness.scopeId, 'session', 'child'))).toBe(command);
    expect(dock.textContent).toContain(`Use ${command.split(' ')[0]} in the main conversation.`);
    expect(harness.sendAgentMessage).not.toHaveBeenCalled();
    expect(harness.exitPlan).not.toHaveBeenCalled();
  }
});

it('keeps a merged branch chat live and offers to split it into its own thread', async () => {
  harness.promoteAvailable = true;
  harness.promoteAgent.mockResolvedValue({ id: 'promoted-thread' });
  harness.sendAgentMessage.mockResolvedValue(null);
  const branchNode: AgentTreeNode = {
    agentId: 'branch-merged', parentAgentId: 'main', name: 'agent', label: 'Retry jitter check',
    status: 'completed', busy: false, isBranch: true, branchSealed: true, branchSeed: 'fresh',
    executorId: 'native', toolCallCount: 0, childIds: [],
  };
  const mainNode: AgentTreeNode = {
    agentId: 'main', name: 'main', label: 'Main session', status: 'completed', busy: false,
    toolCallCount: 0, childIds: ['branch-merged'],
  };
  const forest: AgentForest = { roots: [mainNode], byId: { main: mainNode, 'branch-merged': branchNode } };
  await renderWorkspace({
    target: { sessionId: 'session', agentId: 'branch-merged' },
    forest,
    controller: controllerStub({
      forest,
      agentStates: { 'branch-merged': { ...createViewState('session'), loaded: true, transcriptReady: true } },
    }),
  });
  await settle();

  const sealedBar = dock.querySelector('[data-branch-sealed-bar]');
  expect(sealedBar?.textContent).toContain(translate('en', 'transcript.branch.sealedContinuable'));
  expect(header.querySelector('[data-branch-fold-action]')).toBeNull();
  const textarea = composerInput(dock);
  expect(textarea.disabled).toBe(false);
  expect(textarea.placeholder).not.toBe(translate('en', 'subagent.composerUnavailable'));

  const promote = sealedBar?.querySelector<HTMLButtonElement>('[data-promote-branch-action]');
  expect(promote?.textContent).toBe(translate('en', 'transcript.branch.promote'));
  await act(async () => { promote?.click(); });
  expect(harness.promoteAgent).toHaveBeenCalledExactlyOnceWith('session', 'branch-merged', {
    creation_id: expect.stringMatching(/^[0-9a-f-]{36}$/),
  });

  await typeText(textarea, 'Pick this back up');
  await act(async () => {
    composerInput(dock).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  });
  await settle();
  expect(harness.sendPrompt).toHaveBeenCalledWith(expect.objectContaining({
    agentId: 'branch-merged', text: 'Pick this back up', content: [{ type: 'text', text: 'Pick this back up' }], promptId: expect.any(String),
  }));
  expect(dock.querySelector('[data-branch-sealed-bar]')).toBeNull();
});

it('never shows Merged dock banner while a previously merged branch is busy, restores Fold into main, and keeps Open as thread available', async () => {
  harness.promoteAvailable = true;
  const busyBranch: AgentTreeNode = {
    agentId: 'branch-continuing', parentAgentId: 'main', name: 'agent', label: 'Continuing branch',
    status: 'running', busy: true, isBranch: true, branchSealed: true, branchSeed: 'fresh',
    executorId: 'native', toolCallCount: 3, childIds: [],
  };
  const mainNode: AgentTreeNode = {
    agentId: 'main', name: 'main', label: 'Main session', status: 'running', busy: true,
    toolCallCount: 0, childIds: ['branch-continuing'],
  };
  const forest: AgentForest = { roots: [mainNode], byId: { main: mainNode, 'branch-continuing': busyBranch } };
  await renderWorkspace({
    target: { sessionId: 'session', agentId: 'branch-continuing' },
    forest,
    controller: controllerStub({
      forest,
      agentStates: { 'branch-continuing': { ...createViewState('session'), busy: true, loaded: true, transcriptReady: true } },
    }),
  });
  await settle();

  expect(dock.querySelector('[data-branch-sealed-bar]')).toBeNull();
  expect(header.querySelector('[data-branch-fold-action]')?.textContent).toBe(translate('en', 'transcript.branch.foldAction'));
  expect(header.querySelector('[data-promote-branch-action]')?.textContent).toBe(translate('en', 'transcript.branch.promote'));
  expect(header.textContent).toContain(translate('en', 'transcript.branch.previousMerged'));
});

it.each([
  { label: 'subagent', agentId: 'child', isBranch: false },
  { label: 'branch', agentId: 'branch-1', isBranch: true },
])('attaches selection-quote annotations (标注) from the timeline and serializes kiki-source blockquotes on send ($label)', async ({ agentId, isBranch }) => {
  harness.sendAgentMessage.mockResolvedValue(null);
  const childNode: AgentTreeNode = {
    agentId,
    parentAgentId: 'main',
    name: isBranch ? 'agent' : 'worker',
    label: isBranch ? 'Side branch' : 'Worker child',
    model: 'fixture/kiki-pro',
    status: 'completed',
    busy: false,
    isBranch,
    branchSeed: isBranch ? 'fresh' : undefined,
    executorId: 'native',
    toolCallCount: 0,
    childIds: [],
  };
  const mainNode: AgentTreeNode = {
    agentId: 'main',
    name: 'main',
    label: 'Main',
    status: 'completed',
    busy: false,
    toolCallCount: 0,
    childIds: [agentId],
  };
  const forest: AgentForest = {
    roots: [mainNode],
    byId: {
      main: mainNode,
      [agentId]: childNode,
    },
  };
  const assistantText = 'Keep keptMessages capped at 20k tokens with a 2k head anchor.';
  await renderWorkspace({
    target: { sessionId: 'session', agentId },
    forest,
    controller: controllerStub({
      forest,
      agentStates: {
        [agentId]: {
          ...createViewState('session'),
          loaded: true,
          transcriptReady: true,
          model: 'fixture/kiki-pro',
          permissionMode: 'yolo',
          blocks: [{ id: 'msg-quote-1', kind: 'assistant', text: assistantText }] as unknown as ReturnType<typeof createViewState>['blocks'],
        },
      },
    }),
  });
  await settle();

  const quoteNode = container.querySelector<HTMLElement>('[data-quote-source="msg-quote-1"]');
  expect(quoteNode).not.toBeNull();
  const textNode = quoteNode!.firstChild!;
  const range = document.createRange();
  range.setStart(textNode, 5);
  range.setEnd(textNode, 17);
  range.getBoundingClientRect = () => ({
    x: 120, y: 180, width: 96, height: 20, top: 180, left: 120, right: 216, bottom: 200, toJSON: () => ({}),
  });
  const selection = window.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);

  await act(async () => {
    document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  });
  const annotateBtn = container.querySelector<HTMLButtonElement>('[data-selection-annotate-action]');
  expect(annotateBtn).not.toBeNull();
  await act(async () => { annotateBtn!.click(); });

  const commentInput = container.querySelector<HTMLInputElement | HTMLTextAreaElement>('[data-selection-annotate-input]');
  expect(commentInput).not.toBeNull();
  await act(async () => {
    const proto = commentInput instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!;
    setter.call(commentInput, 'Raise cap to 32k?');
    commentInput!.dispatchEvent(new Event('input', { bubbles: true }));
    commentInput!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  });
  await settle();

  expect(dock.textContent).toContain('1 note');

  await typeText(composerInput(dock), 'Check token trade-offs.');
  await settle();
  const sendButton = dock.querySelector<HTMLButtonElement>('[aria-label="Send message"]');
  expect(sendButton?.disabled).toBe(false);
  await act(async () => {
    sendButton!.click();
  });
  await settle();

  expect(isBranch ? harness.sendPrompt : harness.sendAgentMessage).toHaveBeenCalledTimes(1);
  const sentText = isBranch ? harness.sendPrompt.mock.calls[0]![0].text : harness.sendAgentMessage.mock.calls[0]![2];
  expect(sentText).toContain('<!-- kiki-source:');
  expect(sentText).toContain('> keptMessages');
  expect(sentText).toContain('Comment: Raise cap to 32k?');
  expect(sentText).toContain('Check token trade-offs.');
  expect(dock.textContent).not.toContain('1 note');
});

it('reuses pending submission key across A -> B -> A target switch and reconciles late ACKs while unmounted', async () => {
  harness.sendAgentMessage.mockRejectedValueOnce(new Error('transient network loss'))
    .mockResolvedValueOnce(null);
  await renderWorkspace();
  await settle();
  await sendFromComposer('retry across switch');
  const firstKey = harness.sendAgentMessage.mock.calls[0]?.[4];
  expect(typeof firstKey).toBe('string');

  await renderWorkspace({ target: { sessionId: 'other-session', agentId: 'child' } });
  await renderWorkspace();
  expect(composerInput(dock).value).toBe('retry across switch');

  await clickComposerSend();
  expect(harness.sendAgentMessage).toHaveBeenCalledTimes(2);
  expect(harness.sendAgentMessage.mock.calls[1]?.[4]).toBe(firstKey);
  expect(composerInput(dock).value).toBe('');

  let resolveLateAck!: (value: null) => void;
  harness.sendAgentMessage.mockImplementationOnce(() => new Promise((resolve) => { resolveLateAck = resolve; }));
  await sendFromComposer('settle while unmounted');
  expect(composerInput(dock).value).toBe('settle while unmounted');

  await renderWorkspace({ target: { sessionId: 'other-session', agentId: 'child' } });
  await act(async () => { resolveLateAck(null); });
  await renderWorkspace();
  expect(composerInput(dock).value).toBe('');
});

it('guards handleFoldBranch against clobbering edited drafts or navigating away after target switch', async () => {
  const branchNode: AgentTreeNode = {
    agentId: 'branch-fold-1',
    parentAgentId: 'main',
    name: 'agent',
    label: 'Branch fold test',
    status: 'idle',
    busy: false,
    isBranch: true,
    branchSeed: 'fresh',
    toolCallCount: 1,
    childIds: [],
  };
  const mainNode: AgentTreeNode = {
    ...testForest().roots[0]!,
    childIds: ['branch-fold-1'],
  };
  const forest: AgentForest = {
    roots: [mainNode],
    byId: { ...testForest().byId, main: mainNode, 'branch-fold-1': branchNode },
  };
  let resolveFold!: (value: { sealed: boolean }) => void;
  harness.foldBranch.mockImplementationOnce(() => new Promise((resolve) => { resolveFold = resolve; }));
  const openSession = vi.fn();
  let resolveResync!: () => void;
  const resync = vi.fn(() => new Promise<void>((resolve) => { resolveResync = resolve; }));
  const branchController = Object.assign(
    controllerStub({
      forest,
      agentStates: {
        'branch-fold-1': {
          ...createViewState('session'),
          loaded: true,
          transcriptReady: true,
          blocks: [{ id: 'b-1', kind: 'assistant', text: 'Ready to fold.' }] as unknown as ReturnType<typeof createViewState>['blocks'],
        },
      },
    }),
    { resync },
  );

  await renderWorkspace({
    target: { sessionId: 'session', agentId: 'branch-fold-1' },
    forest,
    controller: branchController,
    navigation: { openAgent: vi.fn(), openAgentRoute: vi.fn(), openSession },
  });
  await settle();

  const textarea = composerInput(dock);
  await typeText(textarea, 'unsent follow-up draft');
  const foldBtn = header.querySelector<HTMLButtonElement>('[data-branch-fold-action]')!;
  expect(foldBtn).not.toBeNull();
  await act(async () => { foldBtn.click(); });
  // Never hijack unsent chat draft text as the merge summary.
  expect(harness.foldBranch).toHaveBeenCalledWith('session', {
    branch_id: 'branch-fold-1',
    summary: undefined,
    done: true,
  });

  await act(async () => { resolveFold({ sealed: true }); });
  expect(textarea.value).toBe('unsent follow-up draft');

  await renderWorkspace({
    target: { sessionId: 'other-session', agentId: 'child' },
    navigation: { openAgent: vi.fn(), openAgentRoute: vi.fn(), openSession },
  });
  await act(async () => { resolveResync(); });
  await settle();
  expect(openSession).not.toHaveBeenCalled();
});

it('clears untrimmed trailing-whitespace drafts on send settlement and keeps a target-scoped in-flight latch across A -> B -> A remounts', async () => {
  harness.sendAgentMessage.mockResolvedValueOnce(null);
  await renderWorkspace();
  await settle();

  const trailingTextarea = await sendFromComposer('send this\n');
  expect(harness.sendAgentMessage).toHaveBeenCalledWith(
    'session',
    'child',
    'send this',
    [{ type: 'text', text: 'send this' }],
    expect.any(String),
    undefined,
  );
  expect(trailingTextarea.value).toBe('');

  harness.sendAgentMessage.mockClear();
  let resolveAttachmentSend!: (value: null) => void;
  harness.sendAgentMessage.mockImplementationOnce(
    () => new Promise((resolve) => { resolveAttachmentSend = resolve; }),
  );
  harness.host = {
    kind: 'browser',
    pickFiles: async () => [{
      name: 'diagram.png',
      size: 1,
      type: 'image/png',
      read: async () => new File(['x'], 'diagram.png', { type: 'image/png' }),
    }],
  };

  await renderWorkspace();
  await settle();
  await clickAttach();
  await settle();
  expect(dock.querySelector('[data-attachment-chips]')).not.toBeNull();

  await clickComposerSend();
  expect(harness.sendAgentMessage).toHaveBeenCalledTimes(1);

  await renderWorkspace({ target: { sessionId: 'other-session', agentId: 'child' } });
  await settle();
  const otherTextarea = composerInput(dock);
  await typeText(otherTextarea, 'other target can send');
  const otherSendButton = dock.querySelector<HTMLButtonElement>(
    '[aria-label="Send message"], [aria-label="Queue prompt"], [aria-label="Send into this turn"]',
  )!;
  expect(otherSendButton.disabled).toBe(false);

  await renderWorkspace();
  await settle();
  expect(dock.querySelector('[data-attachment-chips]')).not.toBeNull();
  const remountedSendButton = dock.querySelector<HTMLButtonElement>(
    '[aria-label="Send message"], [aria-label="Queue prompt"], [aria-label="Send into this turn"]',
  )!;
  expect(remountedSendButton.disabled).toBe(true);
  await clickComposerSend();
  expect(harness.sendAgentMessage).toHaveBeenCalledTimes(1);

  await act(async () => {
    resolveAttachmentSend(null);
  });
  await settle();
  expect(dock.querySelector('[data-attachment-chips]')).toBeNull();
  expect(composerInput(dock).value).toBe('');
});

it('provides MessageViewContext to child workspaces and isolates InteractionPlacementContext when embedded alongside main', async () => {
  const sessionState = {
    ...createViewState('session'),
    session: {
      id: 'session',
      title: 'Persona chat',
      delivery: 'message',
      agent_config: {
        persona: { id: 'p-1', name: 'Nia' },
      },
      metadata: {},
    },
  } as unknown as ReturnType<typeof createViewState>;

  const outerPlacement = { inTray: true, onReview: vi.fn(), pendingItems: [] };
  const forest = testForest();
  const controller = controllerStub({ forest, agentStates: {} });
  let observedOuterInTray: boolean | undefined;
  function OuterProbe() {
    observedOuterInTray = useInteractionPlacement().inTray;
    return null;
  }

  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={['/s/session']}>
        <QueryClientProvider client={queries}>
          <I18nProvider>
            <InteractionPlacementContext.Provider value={outerPlacement}>
              <OuterProbe />
              <AgentWorkspace
                target={{ sessionId: 'session', agentId: 'child' }}
                controller={controller}
                sessionState={sessionState}
                forest={testForest()}
                navigation={{ openAgent: vi.fn(), openAgentRoute: vi.fn(), openSession: vi.fn() }}
                railOpen={false}
                railIsOverlay={false}
                onToggleRail={vi.fn()}
                onCloseRail={vi.fn()}
                onCancelTask={vi.fn()}
                onStopAgentTask={vi.fn(async () => {})}
                inheritMediaPreview
              />
            </InteractionPlacementContext.Provider>
          </I18nProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );
  });
  await settle();

  expect(observedOuterInTray).toBe(true);
  const timeline = container.querySelector<HTMLElement>('[data-timeline-agent="child"]')!;
  expect(timeline).not.toBeNull();
  expect(timeline.dataset['interactionInTray']).toBe('false');
  expect(timeline.dataset['messageViewSession']).toBe('session');
  expect(timeline.dataset['messageViewPersona']).toBe('Nia');
  expect(timeline.dataset['messageViewInternal']).toBe('true');
});

it('wires onOpenSettings in the child ModelSwitchDialog so users can jump to model-switch defaults', async () => {
  harness.listModels.mockResolvedValue({
    items: [
      { id: 'prov/m-old', remote_id: 'm-old', provider_id: 'prov', display_name: 'Model Old', support_efforts: ['low', 'high'] },
      { id: 'prov/m-new', remote_id: 'm-new', provider_id: 'prov', display_name: 'Model New', support_efforts: ['low', 'high'] },
    ],
  });
  harness.getConfig.mockResolvedValue({ model_switch: { default_mode: 'direct', rules: [] } });

  const childState = {
    ...createViewState('session'),
    loaded: true,
    transcriptReady: true,
    model: 'prov/m-old',
    blocks: [{ id: 'b-1', kind: 'assistant', text: 'Existing turn.' }] as unknown as ReturnType<typeof createViewState>['blocks'],
  };
  const forest = testForest();
  const controller = controllerStub({
    forest,
    agentStates: { child: childState },
  });
  let currentPath = '';
  function LocationProbe() {
    const loc = useLocation();
    currentPath = `${loc.pathname}${loc.search}${loc.hash}`;
    return null;
  }

  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={['/s/session/a/child']}>
        <QueryClientProvider client={queries}>
          <I18nProvider>
            <LocationProbe />
            <AgentWorkspace
              target={{ sessionId: 'session', agentId: 'child' }}
              controller={controller}
              sessionState={createViewState('session')}
              forest={testForest()}
              navigation={{ openAgent: vi.fn(), openAgentRoute: vi.fn(), openSession: vi.fn() }}
              railOpen={false}
              railIsOverlay={false}
              onToggleRail={vi.fn()}
              onCloseRail={vi.fn()}
              onCancelTask={vi.fn()}
              onStopAgentTask={vi.fn(async () => {})}
            />
          </I18nProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );
  });
  await settle();

  const actionsTrigger = header.querySelector<HTMLButtonElement>('[data-agent-actions] button')!;
  expect(actionsTrigger).not.toBeNull();
  await act(async () => { actionsTrigger.click(); });
  const freshContextBtn = header.querySelector<HTMLButtonElement>('[data-agent-fresh-context]')!;
  expect(freshContextBtn).not.toBeNull();
  await act(async () => { freshContextBtn.click(); });
  await settle();

  const settingsBtn = document.body.querySelector<HTMLButtonElement>('[data-model-switch-open-settings]');
  expect(settingsBtn).not.toBeNull();
  await act(async () => { settingsBtn!.click(); });
  await settle();

  expect(currentPath).toContain('/settings/ai');
  expect(currentPath).toContain('st-card-model-switch');
});

it('resolves authoritative branch identity for agent-<N> deep-links outside forest.byId and multi-page tails without flashing profile:agent restriction', async () => {
  harness.listModels.mockResolvedValue({
    items: [
      { id: 'prov/m-main', remote_id: 'm-main', provider_id: 'prov', display_name: 'Model Main', support_efforts: ['low', 'high'] },
    ],
  });
  let resolveCaps!: (value: unknown) => void;
  harness.readCapabilities.mockImplementation(() => new Promise((resolve) => { resolveCaps = resolve; }));

  const emptyForest: AgentForest = {
    roots: [],
    byId: {},
  };
  harness.mountRealRail = true;
  const rail = document.createElement('div');
  const tailOnlyBranchState = {
    ...createViewState('session'),
    loaded: true,
    transcriptReady: true,
    model: 'prov/m-main',
    // Page-2 tail turns only: no byte-0 `branchBase` notice block present.
    blocks: [
      { id: 'u-21', kind: 'user', text: 'Follow up on turn 21' },
      { id: 'a-21', kind: 'assistant', text: 'Page 2 tail answer.' },
    ] as unknown as ReturnType<typeof createViewState>['blocks'],
  };
  const controller = controllerStub({
    forest: emptyForest,
    agentStates: { 'agent-425': tailOnlyBranchState },
  });

  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={['/s/session/agent/agent-425']}>
        <QueryClientProvider client={queries}>
          <I18nProvider>
            <AgentWorkspace
              target={{ sessionId: 'session', agentId: 'agent-425' }}
              controller={controller}
              sessionState={createViewState('session')}
              forest={emptyForest}
              navigation={{ openAgent: vi.fn(), openAgentRoute: vi.fn(), openSession: vi.fn() }}
              slots={{ header, dock, rail, heroFooter: null, footer: null, preview: null }}
              locateSpawnInMenu
              railOpen
              railIsOverlay={false}
              onToggleRail={vi.fn()}
              onCloseRail={vi.fn()}
              onCancelTask={vi.fn()}
              onStopAgentTask={vi.fn(async () => {})}
            />
          </I18nProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );
  });
  await settle();

  // While capabilitiesQuery is still pending and selectedNode is absent from forest.byId,
  // Composer must NOT prematurely enforce restrict_models_to_menu ("sub") / profile:agent error.
  expect(dock.querySelector('[data-selection-diagnostic]')).toBeNull();

  await act(async () => {
    resolveCaps({
      context: 'live',
      live: false,
      owner: {
        agent_id: 'agent-425',
        profile: 'agent',
        parent_agent_id: 'main',
        is_branch: true,
        branch_seed: 'compact',
        branch_sealed: false,
        tools_locked: false,
        branch_title: 'Investigate auth',
      },
      available: true,
      targets: [],
      profile: {
        name: 'agent',
        model: 'prov/m-main',
        restrict_models_to_menu: false,
      },
    });
  });
  await settle();
  await settle();

  // Authoritative capabilities metadata restores full branch UI & main delegation position.
  expect(dock.querySelector('[data-branch-fold-bar]')).toBeNull();
  expect(header.querySelector('[data-branch-fold-action]')?.textContent).toBe('Fold into main');
  expect(header.querySelector('[data-branch-seam-header]')?.textContent).toBe('Compact');
  expect(dock.querySelector('[data-selection-diagnostic]')).toBeNull();
  expect(header.textContent).toContain('Investigate auth');
  expect(rail.querySelector('[data-inspector-agent="agent-425"]')).not.toBeNull();
  expect(rail.querySelector('[data-rail-locate]')).toBeNull();
  await act(async () => { header.querySelector<HTMLButtonElement>('[data-agent-actions] > button')!.click(); });
  expect(header.querySelector('[data-agent-actions] [role="menu"]')).not.toBeNull();
  expect(header.querySelector('[data-agent-locate-spawn]')).toBeNull();
});

it('virtualizes AgentFamilyPopover on 10,000 siblings with bounded DOM rows and merges remote searchSubagents hits', async () => {
  configureSubagentScale({ searchDebounceMs: 10, searchResultLimit: 32 });
  try {
    const byId: Record<string, AgentTreeNode> = {};
    const childIds: string[] = [];
    for (let i = 0; i < 10_000; i += 1) {
      const id = `subagent_${String(i).padStart(5, '0')}`;
      childIds.push(id);
      byId[id] = {
        agentId: id,
        parentAgentId: 'main',
        name: id,
        label: `Worker ${String(i).padStart(5, '0')}`,
        status: i === 1 ? 'running' : 'completed',
        busy: i === 1,
        toolCallCount: 1,
        childIds: [],
      };
    }
    byId['main'] = {
      agentId: 'main',
      name: 'main',
      label: 'Main',
      status: 'running',
      busy: true,
      toolCallCount: 0,
      childIds,
    };
    const forest: AgentForest = { byId, roots: [byId['main']!] };
    const opened: string[] = [];
    const remoteSearch = vi.fn(async () => [
      {
        agentId: 'subagent_remote_archive',
        parentAgentId: 'main',
        name: 'subagent_remote_archive',
        label: 'Archived Worker 99999',
        status: 'completed' as const,
        busy: false,
        toolCallCount: 2,
        childIds: [],
      },
    ]);

    root = createRoot(container);
    const startMs = performance.now();
    await act(async () => {
      root!.render(
        <I18nProvider>
          <AgentFamilyPopover
            forest={forest}
            currentAgentId="subagent_00000"
            name="Worker 00000"
            showBreadcrumb
            open
            onOpen={(id) => { opened.push(id); }}
            onSearchSubagents={remoteSearch}
          />
        </I18nProvider>,
      );
    });
    expect(performance.now() - startMs).toBeLessThan(2_000);

    const popover = document.body.querySelector('[data-agent-family-popover]')!;
    expect(popover).not.toBeNull();
    expect(popover.querySelectorAll('[data-agent-id]').length).toBeGreaterThan(0);
    expect(popover.querySelectorAll('[data-agent-id]').length).toBeLessThanOrEqual(60);
    expect(popover.querySelector('[data-family-section="siblings"]')?.textContent).toContain('9999');

    const input = popover.querySelector<HTMLInputElement>('[data-agent-family-search]')!;
    expect(input).not.toBeNull();
    const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      nativeSetter.call(input, 'remote_archive');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      await new Promise((resolve) => { window.setTimeout(resolve, 40); });
    });

    expect(remoteSearch).toHaveBeenCalledTimes(1);
    const remoteBtn = popover.querySelector<HTMLButtonElement>('[data-agent-id="subagent_remote_archive"]');
    expect(remoteBtn).not.toBeNull();
    await act(async () => { remoteBtn?.click(); });
    expect(opened).toEqual(['subagent_remote_archive']);
  } finally {
    configureSubagentScale(null);
  }
});

it('opens a historical subagent cleanly when it is absent from a bounded forest window', async () => {
  const mainNode: AgentTreeNode = {
    agentId: 'main',
    name: 'main',
    label: 'Main',
    status: 'idle',
    busy: false,
    toolCallCount: 0,
    childIds: ['subagent_recent'],
  };
  const recentNode: AgentTreeNode = {
    agentId: 'subagent_recent',
    parentAgentId: 'main',
    name: 'subagent_recent',
    label: 'Recent Worker',
    status: 'completed',
    busy: false,
    toolCallCount: 1,
    childIds: [],
  };
  const onlyRecentForest: AgentForest = {
    byId: {
      main: mainNode,
      subagent_recent: recentNode,
    },
    roots: [mainNode],
  };

  const sessionState = {
    ...createViewState('session'),
    loaded: true,
    transcriptReady: true,
    agentCounts: {
      total: 10_001,
      subagents: 10_000,
      completed: 10_000,
      failed: 0,
      cancelled: 0,
      active: 0,
      unknown: 0,
    },
    blocks: [
      {
        kind: 'subagent' as const,
        id: 'card-agent-12',
        turnId: 't1',
        subagentId: 'agent-12',
        parentAgentId: 'main',
        parentToolCallId: 'call-12',
        name: 'Historic Auditor',
        label: 'Historic Auditor',
        status: 'completed' as const,
        description: 'Audited legacy schema',
        model: undefined,
        thinkingEffort: undefined,
        summary: undefined,
        error: undefined,
        startedAt: undefined,
        endedAt: undefined,
        toolCallCount: 3,
        transcript: [],
      },
    ],
  };

  const controller = controllerStub({
    forest: onlyRecentForest,
    agentStates: {
      'agent-12': {
        ...createViewState('session'),
        loaded: true,
        transcriptReady: true,
        busy: false,
      },
    },
  });

  await renderWorkspace({
    target: { sessionId: 'session', agentId: 'agent-12' },
    forest: onlyRecentForest,
    controller,
    sessionState,
  });
  await settle();

  expect(header.textContent).toContain('Historic Auditor');
  expect(header.textContent).not.toContain('unknown');
});

it('does not render duplicate user bubbles when WS delivers an attachment send before HTTP settles', async () => {
  let resolveSend!: (value: null) => void;
  harness.sendAgentMessage.mockImplementation(() => new Promise((resolve) => { resolveSend = resolve; }));
  harness.host = { kind: 'browser', pickFiles: async () => [{
    name: 'shot.png', size: 1, type: 'image/png',
    read: async () => new File(['x'], 'shot.png', { type: 'image/png' }),
  }] };
  const listeners = new Set<() => void>();
  let childState = { ...createViewState('session'), loaded: true, transcriptReady: true, busy: false };
  const controller = {
    subscribeAgent: (_agentId: string, listener: () => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getAgentState: () => childState,
    getForest: () => testForest('completed', false),
    retainHistoryRead: () => () => {},
    retainHistoryPreview: () => () => {},
  } as unknown as SessionController;
  await renderWorkspace({ forest: testForest('completed', false), controller, sessionState: { ...createViewState('session'), loaded: true } });
  await settle();

  await typeText(composerInput(dock), 'inspect screenshot');
  await clickAttach();
  await settle();
  await act(async () => {
    dock.querySelector<HTMLButtonElement>('[aria-label="Send message"]')?.click();
  });
  await settle();

  await act(async () => {
    childState = {
      ...childState,
      blocks: [{
        kind: 'user',
        id: 'server-assigned-attachment-prompt-id',
        promptId: 'server-assigned-attachment-prompt-id',
        userMessageId: 'server-assigned-attachment-prompt-id',
        text: 'inspect screenshot',
        createdAt: '2026-01-01T00:00:00Z',
        promptStatus: 'running',
      }],
    };
    for (const listener of listeners) listener();
  });
  await settle();

  const timeline = container.querySelector('[data-timeline-agent="child"]')!;
  expect(timeline.querySelectorAll('[data-timeline-user="inspect screenshot"]')).toHaveLength(1);

  await act(async () => { resolveSend(null); });
  await settle();
  expect(timeline.querySelectorAll('[data-timeline-user="inspect screenshot"]')).toHaveLength(1);
});

it('useModelSwitchFlow exposes optimistic pendingSetting during direct switches, skips redundant refresh on completed idle switches, and rolls back on failure', async () => {
  const refresh = vi.fn();
  const switchesHandle = {
    switches: [] as readonly QueuedModelSwitch[],
    active: undefined,
    setting: undefined,
    dependency: undefined,
    loading: false,
    error: undefined,
    refresh,
  };
  let resolveSwitch!: (receipt: {
    operationId: string;
    agentId: string;
    state: 'completed' | 'failed';
    mode: 'direct';
    fromModel: string;
    toModel: string;
  }) => void;
  let rejectSwitch!: (error: Error) => void;
  const switchClient: ModelSwitchFlowClient = {
    switchAgentModel: vi.fn().mockImplementation(
      () => new Promise((resolve, reject) => {
        resolveSwitch = resolve;
        rejectSwitch = reject;
      }),
    ),
    updateAgentModelSwitch: vi.fn(),
    cancelAgentModelSwitch: vi.fn(),
    recoverAgentModelSwitch: vi.fn(),
    getConfig: vi.fn().mockResolvedValue({}),
    patchConfig: vi.fn().mockResolvedValue({}),
  };

  let flow!: UseModelSwitchFlowResult;
  function Probe({ model, thinking }: { model: string; thinking: string | undefined }) {
    flow = useModelSwitchFlow({
      client: switchClient,
      sessionId: 'session-opt',
      agentId: 'main',
      catalogItems: MODEL_SWITCH_CATALOG,
      currentModel: model,
      carriedThinking: thinking,
      switches: switchesHandle,
      rawConfigModelSwitch: { default_mode: 'direct', confirm: false, rules: [] },
    });
    return null;
  }

  await act(async () => root.render(
    <QueryClientProvider client={queries}>
      <I18nProvider>
        <Probe model="fixture/kiki-pro" thinking="medium" />
      </I18nProvider>
    </QueryClientProvider>,
  ));
  await settle();
  expect(flow.pendingSetting).toBeUndefined();

  let pendingPromise!: Promise<boolean>;
  await act(async () => {
    pendingPromise = flow.applyEffortSetting('fixture/kiki-pro', 'high');
  });
  expect(flow.pendingSetting).toEqual({ model: 'fixture/kiki-pro', thinking: 'high' });

  await act(async () => {
    resolveSwitch({
      operationId: 'op-done',
      agentId: 'main',
      state: 'completed',
      mode: 'direct',
      fromModel: 'fixture/kiki-pro',
      toModel: 'fixture/kiki-pro',
    });
    expect(await pendingPromise).toBe(true);
  });
  expect(refresh).not.toHaveBeenCalled();

  await act(async () => root.render(
    <QueryClientProvider client={queries}>
      <I18nProvider>
        <Probe model="fixture/kiki-pro" thinking="high" />
      </I18nProvider>
    </QueryClientProvider>,
  ));
  await settle();
  expect(flow.pendingSetting).toBeUndefined();

  harness.pushToast.mockClear();
  let failedPromise!: Promise<boolean>;
  await act(async () => {
    failedPromise = flow.applyEffortSetting('fixture/kiki-pro', 'low');
  });
  expect(flow.pendingSetting).toEqual({ model: 'fixture/kiki-pro', thinking: 'low' });

  await act(async () => {
    rejectSwitch(new Error('backend offline'));
    expect(await failedPromise).toBe(false);
  });
  expect(flow.pendingSetting).toBeUndefined();
  expect(harness.pushToast).toHaveBeenCalledWith({
    tone: 'error',
    text: translate('en', 'subagent.effortChangeFailed', { detail: 'backend offline' }),
  });
});

it('useModelSwitchFlow validates effort against loaded catalog metadata without blocking unknown models, marks keepOriginal dismissed, and guards double-click recovery', async () => {
  const refresh = vi.fn();
  const switchesHandle = {
    switches: [] as readonly QueuedModelSwitch[],
    active: undefined,
    setting: undefined,
    dependency: undefined,
    loading: false,
    error: undefined,
    refresh,
  };
  let resolveRecover!: () => void;
  const switchClient: ModelSwitchFlowClient = {
    switchAgentModel: vi.fn().mockResolvedValue({
      operationId: 'op-ok',
      agentId: 'main',
      state: 'completed',
      mode: 'direct',
      fromModel: 'fixture/kiki-pro',
      toModel: 'custom/unlisted-model',
    }),
    updateAgentModelSwitch: vi.fn(),
    cancelAgentModelSwitch: vi.fn(),
    recoverAgentModelSwitch: vi.fn().mockImplementation(
      () => new Promise<void>((resolve) => { resolveRecover = resolve; }),
    ),
    getConfig: vi.fn().mockResolvedValue({}),
    patchConfig: vi.fn().mockResolvedValue({}),
  };

  let flow!: UseModelSwitchFlowResult;
  function Probe() {
    flow = useModelSwitchFlow({
      client: switchClient,
      sessionId: 'session-validate',
      agentId: 'main',
      catalogItems: MODEL_SWITCH_CATALOG,
      currentModel: 'fixture/kiki-pro',
      carriedThinking: 'high',
      switches: switchesHandle,
      rawConfigModelSwitch: { default_mode: 'direct', confirm: false, rules: [] },
    });
    return null;
  }

  await act(async () => root.render(
    <QueryClientProvider client={queries}>
      <I18nProvider>
        <Probe />
      </I18nProvider>
    </QueryClientProvider>,
  ));
  await settle();
  harness.pushToast.mockClear();

  // Unsupported effort for a loaded catalog model fails locally with a toast and never posts.
  let blocked!: boolean;
  await act(async () => {
    blocked = await flow.applyEffortSetting('fixture/kiki-pro', 'max');
  });
  expect(blocked).toBe(false);
  expect(switchClient.switchAgentModel).not.toHaveBeenCalled();
  expect(harness.pushToast).toHaveBeenCalledWith(expect.objectContaining({
    tone: 'error',
    text: expect.stringContaining('max'),
  }));

  // Unknown models absent from the catalog are NOT blocked.
  let allowedUnknown!: boolean;
  await act(async () => {
    allowedUnknown = await flow.applyEffortSetting('custom/unlisted-model', 'max');
  });
  expect(allowedUnknown).toBe(true);
  expect(switchClient.switchAgentModel).toHaveBeenCalledTimes(1);

  // Rapid double-click on keepOriginal sends only one recover request and marks operation dismissed on success.
  expect(flow.isOperationDismissed('op-failed')).toBe(false);
  await act(async () => {
    flow.noticeActions.keepOriginal?.('op-failed');
    flow.noticeActions.keepOriginal?.('op-failed');
  });
  expect(switchClient.recoverAgentModelSwitch).toHaveBeenCalledTimes(1);
  await act(async () => {
    resolveRecover();
    await Promise.resolve();
  });
  await settle();
  expect(flow.isOperationDismissed('op-failed')).toBe(true);
});


it.each([false, true])('queues Enter and cycles Plan only on the branch composer (embedded=%s)', async (embedded) => {
  const forest = testForest('running', true, { isBranch: true, executorId: 'native' });
  const sendPromptNow = vi.fn().mockResolvedValue({ outcome: 'accepted', promptId: 'now' });
  const controller = Object.assign(controllerStub({ forest, agentStates: { child: {
    ...createViewState('session'), loaded: true, transcriptReady: true, busy: true,
  } } }), { sendPromptNow });
  await renderWorkspace({ forest, controller, embedded, inheritMediaPreview: embedded });
  await settle();
  const input = composerInput(dock);
  const key = async (key: string, options: KeyboardEventInit = {}) => {
    await act(async () => { input.focus(); input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options })); });
    await settle();
  };
  await key('M', { ctrlKey: true, shiftKey: true });
  expect(harness.enterPlan).toHaveBeenCalledOnce();
  expect(harness.agent).toHaveBeenCalledWith('child');
  await typeText(input, 'Check release notes');
  await key('Enter');
  expect(harness.sendPrompt).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    agentId: 'child', text: 'Check release notes', appendTiming: 'agent_idle', promptId: expect.any(String),
  }));
  expect(harness.sendAgentMessage).not.toHaveBeenCalled();
  expect(sendPromptNow).not.toHaveBeenCalled();
  await typeText(input, 'Prioritize the Windows fix');
  await key('Enter', { ctrlKey: true });
  expect(sendPromptNow).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    agentId: 'child', text: 'Prioritize the Windows fix', promptId: expect.any(String),
  }));
  expect(container.querySelector('[data-timeline-queued="hidden"]')).not.toBeNull();
  expect(container.querySelector('[data-interaction-in-tray]')?.getAttribute('data-interaction-in-tray')).toBe(String(!embedded));
});

it('edits the branch queue in shared order, survives window blur, and releases its hold on tab hide while staying mounted', async () => {
  const forest = testForest('running', true, { isBranch: true, executorId: 'native' });
  harness.listAgentModelSwitches.mockResolvedValue([pendingSwitch('switch', 0)]);
  const holdQueued = vi.fn().mockResolvedValue(true);
  const replaceQueued = vi.fn().mockResolvedValue(undefined);
  const moveQueued = vi.fn().mockResolvedValue(undefined);
  const setQueuedTiming = vi.fn().mockResolvedValue(undefined);
  const state = {
    ...createViewState('session'), loaded: true, transcriptReady: true, busy: true,
    queuedPromptIds: ['p1', 'p2'],
    queuedPromptMeta: Object.fromEntries(['p1', '\u0000model-switch:switch', 'p2'].map((id, queuePosition) => [id, {
      queuePosition, appendTiming: 'agent_idle' as const, content: [{ type: 'text' as const, text: `body-${id}` }],
    }])),
  };
  const controller = Object.assign(controllerStub({ forest, agentStates: { child: state } }), {
    holdQueued, replaceQueued, moveQueued, setQueuedTiming,
    beginContentRead: () => ({ release: vi.fn(), retry: vi.fn() }),
  });
  const props = { forest, controller, embedded: true, inheritMediaPreview: true };
  await renderWorkspace(props);
  await settle();
  const click = async (selector: string) => {
    await act(async () => { document.querySelector<HTMLButtonElement>(selector)!.click(); });
    await settle();
  };
  if (!dock.querySelector('[data-header-toggle="queue"][data-open]')) await click('[data-header-toggle="queue"]');
  const rows = Array.from(dock.querySelectorAll<HTMLElement>('[data-queue-item], [data-queue-model-switch]'));
  expect(rows.map(row => row.dataset['queueItem'] ?? row.dataset['queueModelSwitch'])).toEqual(['p1', 'switch', 'p2']);
  await act(async () => { rows[0]!.querySelector('[aria-label="Reorder this queued prompt"]')!
    .dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })); });
  expect(moveQueued).toHaveBeenCalledWith('p1', 1, 'child');
  await click('[data-timing-picker="p1"]');
  await click('[data-select-panel] [data-timing="tasks_done"]');
  expect(setQueuedTiming).toHaveBeenCalledWith('p1', 'tasks_done', 'child');
  const edit = '[data-queue-item="p1"] [aria-label="Edit queued prompt"]';
  await click(edit);
  expect(holdQueued).toHaveBeenCalledWith('p1', true, 'child', expect.any(String));
  const firstHoldOwner = holdQueued.mock.calls.at(-1)?.[3] as string;
  expect(firstHoldOwner.length).toBeGreaterThan(0);
  await typeText(composerInput(dock), 'revised');
  await act(async () => { composerInput(dock).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
  await settle();
  expect(replaceQueued).toHaveBeenCalledWith('p1', 'revised', [], undefined, 'child', undefined);
  expect(holdQueued).toHaveBeenLastCalledWith('p1', false, 'child', firstHoldOwner);
  await click(edit);
  const secondHoldOwner = holdQueued.mock.calls.at(-1)?.[3] as string;
  expect(secondHoldOwner.length).toBeGreaterThan(0);
  expect(secondHoldOwner).not.toBe(firstHoldOwner);
  await typeText(composerInput(dock), 'keep across blur');
  const holdCallsBeforeBlur = holdQueued.mock.calls.length;
  await act(async () => { window.dispatchEvent(new Event('blur')); });
  expect(holdQueued).toHaveBeenCalledTimes(holdCallsBeforeBlur);
  expect(composerInput(dock).value).toBe('keep across blur');
  await renderWorkspace({ ...props, transcriptVisible: false });
  await settle();
  expect(holdQueued).toHaveBeenLastCalledWith('p1', false, 'child', secondHoldOwner);
  expect(dock.querySelector('[data-composer-input]')).not.toBeNull();
});

it('wires branch rewrites and failed-turn retry to the branch agent without fork', async () => {
  const forest = testForest('idle', false, { isBranch: true, executorId: 'native' });
  const hash = 'a'.repeat(64);
  const inherited: UserBlock = { kind: 'user', id: 'inherited', text: 'inherited', userMessageId: 'message-inherited', turnId: 'inherited', createdAt: '2026-01-01T00:00:00Z' };
  const original: UserBlock = { kind: 'user', id: 'own', text: 'own', userMessageId: 'message-own', turnId: 'own', sourceOrigin: { kind: 'user' }, createdAt: '2026-01-01T00:00:00Z', media: [{ kind: 'image', mime: 'image/png', blobHash: hash }] };
  const reply: AssistantBlock = { kind: 'assistant', id: 'reply-own', text: 'answer', messageId: 'response-own', turnId: 'own', streaming: false, createdAt: undefined };
  const editMessage = vi.fn().mockResolvedValue(undefined);
  const regenerateMessage = vi.fn().mockResolvedValue(undefined);
  const controller = Object.assign(controllerStub({ forest, agentStates: { child: {
    ...createViewState('session'), loaded: true, transcriptReady: true,
    blocks: [
      inherited,
      { kind: 'notice', id: 'base', text: 'Branch', tone: 'neutral', branchBase: { seedMode: 'verbatim', sourceAgentId: 'main', inheritedMessages: 1 } },
      original,
      reply,
    ],
  } } }), { editMessage, regenerateMessage });
  await renderWorkspace({ forest, controller });
  await settle();
  const actions = harness.transcript!.rowActions!;
  expect(actions.onFork).toBeUndefined();
  expect(actions.canRewrite!(inherited)).toBe(false);
  await actions.onEditMessage(inherited, 'forbidden');
  harness.transcript!.onRetryFailedTurn!(inherited);
  expect(editMessage).not.toHaveBeenCalled();
  expect(regenerateMessage).not.toHaveBeenCalled();
  harness.readMedia.mockRejectedValue(new Error('HTTP 413'));
  const attachments = await actions.loadEditAttachments!(original, new AbortController().signal);
  expect(harness.readMedia).toHaveBeenCalledWith('session', `blobref:child:${hash}`, expect.objectContaining({ mediaType: 'image/png' }));
  await actions.onEditMessage(original, 'still attached', attachments, undefined, { seq: 9, epoch: 'epoch-branch' });
  expect(editMessage).toHaveBeenCalledExactlyOnceWith('message-own', expect.objectContaining({
    agentId: 'child',
    expectedCursor: { seq: 9, epoch: 'epoch-branch' },
    content: expect.arrayContaining([expect.objectContaining({ type: 'image', source: { kind: 'url', url: `blobref:image/png;${hash}` } })]),
  }));
  actions.onRegenerate(reply);
  await settle();
  expect(regenerateMessage).toHaveBeenCalledExactlyOnceWith('response-own', { agentId: 'child' });
  harness.transcript!.onRetryFailedTurn!(original);
  expect(regenerateMessage).toHaveBeenLastCalledWith('message-own', { agentId: 'child' });
  expect(harness.sendPrompt).not.toHaveBeenCalled();
  expect(harness.sendAgentMessage).not.toHaveBeenCalled();
});

function queuedBranch() {
  const forest = testForest('running', true, { isBranch: true, executorId: 'native' });
  const body = 'hello world '.repeat(1000);
  const image = { type: 'image', name: 'shot.png', source: { kind: 'url', url: 'https://example.test/shot.png' } } as const;
  const state = {
    ...createViewState('session'), loaded: true, transcriptReady: true, busy: true,
    queuedPromptIds: ['p1'], queuedPromptMeta: { p1: { appendTiming: 'agent_idle' as const,
      content: [{ type: 'text' as const, text: body.slice(0, 1022) }, image] } },
  };
  const controller = Object.assign(controllerStub({ forest, agentStates: { child: state } }), {
    beginContentRead: () => ({ release: vi.fn(), retry: vi.fn() }),
  });
  return { body, image, forest, controller };
}

async function clickQueued(selector: string) {
  if (!dock.querySelector('[data-header-toggle="queue"][data-open]')) {
    await act(async () => { dock.querySelector<HTMLButtonElement>('[data-header-toggle="queue"]')!.click(); });
  }
  await act(async () => { dock.querySelector<HTMLButtonElement>(`[data-queue-item="p1"] ${selector}`)!.click(); });
  await settle();
}

it.each(['complete', 'failed', 'unmounted', 'replaced'])('removes a queued image only after the complete branch prompt is read and matches identity (%s)', async outcome => {
  const { body, image, controller, forest } = queuedBranch();
  const read = Promise.withResolvers<readonly import('@kiki/protocol').MessageContent[]>();
  const readQueuedPromptContent = vi.fn(() => read.promise);
  const replaceQueued = vi.fn().mockResolvedValue(undefined);
  Object.assign(controller, { replaceQueued, readQueuedPromptContent, isContentRange: () => false, contentRefsFor: () => [{ source: { kind: 'prompt', id: 'p1' },
    revision: 'r1', path: ['content', 0, 'text'], kind: 'text', offset: 1022, total: body.length }] });
  const props = { controller, forest, embedded: true };
  await renderWorkspace(props);
  await settle();
  await clickQueued('[aria-label="Remove shot.png"]');
  expect(replaceQueued.mock.calls.map(call => call[1].length)).toEqual([]);
  expect(readQueuedPromptContent).toHaveBeenCalledWith('p1', expect.any(AbortSignal), 'child');
  if (outcome === 'unmounted') await act(async () => { root.unmount(); });
  await act(async () => {
    if (outcome === 'failed') read.reject(new Error('unavailable'));
    else if (outcome === 'replaced') read.resolve([{ type: 'text', text: body }, { type: 'image', name: 'fresh.png', source: { kind: 'url', url: 'https://example.test/fresh.png' } }]);
    else read.resolve([{ type: 'text', text: body }, image]);
  });
  if (outcome === 'complete') expect(replaceQueued).toHaveBeenCalledExactlyOnceWith('p1', body, [], undefined, 'child', undefined);
  else expect(replaceQueued).not.toHaveBeenCalled();
});

it('forwards expectedRevision on branch queue edit save and quick attachment delete, and preserves draft on conflict (Q1/Q2)', async () => {
  const forest = testForest('running', true, { isBranch: true, executorId: 'native' });
  const image = { type: 'image', name: 'branch-shot.png', source: { kind: 'url', url: 'https://example.test/branch-shot.png' } } as const;
  const content: readonly import('@kiki/protocol').MessageContent[] = [{ type: 'text', text: 'branch queued' }, image];
  let liveRevision = 5;
  const holdQueued = vi.fn().mockResolvedValue(true);
  const replaceQueued = vi.fn(async (...args: unknown[]) => {
    const expectedRevision = args[5] as number | undefined;
    if (expectedRevision !== liveRevision) throw new Error('Queued prompt revision mismatch');
    liveRevision += 1;
  });
  const readQueuedPromptContent = vi.fn(async () => content);
  const state = {
    ...createViewState('session'),
    loaded: true,
    transcriptReady: true,
    busy: true,
    queuedPromptIds: ['p1'],
    queuedPromptMeta: {
      p1: { appendTiming: 'agent_idle' as const, revision: 5, content: [...content] },
    },
  };
  const controller = Object.assign(controllerStub({ forest, agentStates: { child: state } }), {
    holdQueued,
    replaceQueued,
    readQueuedPromptContent,
    beginContentRead: () => ({ release: vi.fn(), retry: vi.fn() }),
  });
  await renderWorkspace({ controller, forest, embedded: true });
  await settle();

  // Quick attachment delete on branch passes agentId='child' and expectedRevision=5.
  await clickQueued('[aria-label="Remove branch-shot.png"]');
  expect(replaceQueued).toHaveBeenNthCalledWith(1, 'p1', 'branch queued', [], undefined, 'child', 5);

  // Concurrent revision bump before save rejects stale branch edit (expectedRevision=5) and preserves draft.
  await clickQueued('[aria-label="Edit queued prompt"]');
  const holdOwner = holdQueued.mock.calls.at(-1)?.[3] as string;
  expect(holdQueued).toHaveBeenLastCalledWith('p1', true, 'child', holdOwner);
  expect(typeof holdOwner).toBe('string');
  expect(holdOwner.length).toBeGreaterThan(0);
  await typeText(composerInput(dock), 'branch conflicted draft');
  await act(async () => { composerInput(dock).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); });
  await settle();
  expect(replaceQueued).toHaveBeenNthCalledWith(2, 'p1', 'branch conflicted draft', [image], undefined, 'child', 5);
  expect(composerInput(dock).value).toBe('branch conflicted draft');
  expect(holdQueued).toHaveBeenLastCalledWith('p1', true, 'child', holdOwner);
});

async function submitBranch(text: string) {
  const input = composerInput(dock);
  await typeText(input, text);
  await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); });
  await settle();
}

it.each(['resyncing', 'resyncFailed'])('accepts ordinary branch sends, keeps queue and rewrite surfaces mounted, and disables steer/Plan during %s', async flag => {
  const { controller, forest } = queuedBranch();
  const sendPromptNow = vi.fn();
  Object.assign(controller, { sendPromptNow });
  await renderWorkspace({ controller, forest, sessionState: { ...createViewState('session'), loaded: true, [flag]: true } });
  await settle();
  expect(container.querySelector('[data-timeline-queued="hidden"]')).not.toBeNull();
  expect(dock.querySelector('[data-header-toggle="queue"]')).not.toBeNull();
  expect(harness.transcript!.rowActions?.disabled).toBe(true);
  const input = composerInput(dock);
  await act(async () => { input.focus(); input.dispatchEvent(new KeyboardEvent('keydown', { key: 'M', ctrlKey: true, shiftKey: true, bubbles: true })); });
  await submitBranch('durable while syncing');
  expect(harness.sendPrompt).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ agentId: 'child', text: 'durable while syncing', appendTiming: 'agent_idle' }));
  expect(harness.enterPlan).not.toHaveBeenCalled();
  expect(sendPromptNow).not.toHaveBeenCalled();
  expect(dock.querySelector('[aria-label="Send now"]')).toBeNull();
});

it.each(['restoring', 'waiting_switch'] as const)('retains the branch admission and scoped cancel while %s', async admission => {
  const forest = testForest('running', true, { isBranch: true, executorId: 'native' });
  const state = { ...createViewState('session'), loaded: true, transcriptReady: true };
  const agentStates = { child: state };
  const listeners = new Set<() => void>();
  const abortPrompt = vi.fn().mockResolvedValue(undefined);
  const controller = Object.assign(controllerStub({ forest, agentStates }), {
    subscribeAgent: (_agent: string, listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    abortPrompt, refreshDurablePrompt: vi.fn().mockResolvedValue(undefined), refreshDurableIngress: vi.fn().mockResolvedValue(undefined),
  });
  harness.sendPrompt.mockResolvedValueOnce({ admission, status: 'queued' });
  await renderWorkspace({ controller, forest });
  await settle();
  await submitBranch('pending branch send');
  const promptId = harness.sendPrompt.mock.calls[0]![0].promptId;
  const item: PromptItem = { prompt_id: promptId, user_message_id: promptId, agent_id: 'child', status: 'queued', admission,
    content: [{ type: 'text', text: 'pending branch send' }], created_at: '2026-01-01T00:00:00Z',
    restore_progress: { phase: 'restore_queue', started_at: '2026-01-01T00:00:00Z', elapsed_ms: 9000 } };
  const sessionState = { ...state, durableIngress: [{ ...item, agent_id: 'main', admission: 'held' as const }, item] };
  await renderWorkspace({ controller, forest, sessionState });
  await settle();
  const row = container.querySelector('[data-timeline-user="pending branch send"]')!;
  const kind = admission === 'restoring' ? 'loading' : 'switching';
  expect(row.querySelector(`[data-admission="${kind}"]`)).not.toBeNull();
  expect(row.getAttribute('data-timeline-optimistic')).toBe('server');
  await act(async () => { row.querySelector<HTMLButtonElement>('[data-admission-cancel]')!.click(); });
  expect(abortPrompt).toHaveBeenCalledExactlyOnceWith(promptId, 'child');
  agentStates.child = { ...state, blocks: [{ kind: 'user', id: 'accepted', text: 'pending branch send', promptId, createdAt: item.created_at }] };
  await act(async () => { for (const listener of [...listeners]) listener(); });
  await settle();
  expect(container.querySelector('[data-admission]')).toBeNull();
  expect(container.querySelectorAll('[data-timeline-user="pending branch send"]')).toHaveLength(1);
});

it('inherits server default_permission_mode on a branch when parent and branch permissionMode are absent', async () => {
  harness.getConfig.mockResolvedValue({ default_permission_mode: 'yolo' });
  const forest = testForest('idle', false, { isBranch: true, executorId: 'native' });
  const controller = controllerStub({
    forest,
    agentStates: {
      child: {
        ...createViewState('session'),
        loaded: true,
        transcriptReady: true,
        permissionMode: undefined,
      },
    },
  });
  await renderWorkspace({
    forest,
    controller,
    sessionState: {
      ...createViewState('session'),
      loaded: true,
      permissionMode: undefined,
    },
  });
  await settle();
  const trigger = dock.querySelector<HTMLButtonElement>('[data-mode-select] button');
  expect(trigger?.getAttribute('data-permission-tone')).toBe('danger');
  await act(async () => { trigger!.click(); });
  await settle();
  expect(document.querySelector('[data-permission-panel] [data-permission-mode="yolo"]')?.getAttribute('aria-selected')).toBe('true');
});
