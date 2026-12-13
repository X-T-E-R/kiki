import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { getKeybindings, KeybindingsManager, setKeybindings, TUI_KEYBINDINGS, visibleWidth } from '@kiki/pi-tui';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { MessageContent, PromptItem, PromptSubmission, Session, SessionSnapshotResponse } from '@kiki/protocol';
import type { SessionViewFacade, SessionViewSignal } from '@kiki/klient/session-view';
import { filterOpsForGrade, gradeFor, type TranscriptGradeSpec, type TranscriptOpsCatchupResponse, type TranscriptResponse } from '@kiki/transcript';
import { assertSessionWritable, SendNowError, SessionController } from '@kiki/session-core/session/sessionController';
import { createViewState } from '@kiki/session-core/session/transcript/types';
import { API_CODES, ApiError } from '@kiki/session-core/transport';

import { DEFAULT_TUI_CONFIG } from '#/tui/config';
import {
  MEDIA_FILE_REF_MIN_REMAINING_MS,
  MEDIA_STAGING_TTL_SECONDS,
} from '#/tui/constant/media';
import { projectAttachmentSettlement } from '#/tui/daemon/attachment-settlement';
import type { DaemonFileAttachment } from '#/tui/daemon/attachments';
import type { ShowStatusOptions } from '#/tui/daemon/activity-status-helper';
import { buildLoadedTranscriptMarkdown, DaemonTUI } from '#/tui/daemon/daemon-tui';
import {
  buildFocusedPendingProjection,
  filterBannerOwnedBlocks,
} from '#/tui/daemon/pending-queue';
import type { DaemonProgramStatus } from '#/tui/daemon/program-status';
import type { ImageAttachmentStore } from '#/tui/utils/image-attachment-store';
import * as clipboardImage from '#/utils/clipboard/clipboard-image';

const created: DaemonTUI[] = [];
const temporaryHomes: string[] = [];

function plainText(text: string): string {
  return text.replaceAll(/\u001B\[[0-?]*[ -/]*[@-~]/g, '');
}

/** Plain text of the transcript, where command read-outs land. */
function transcriptText(tui: DaemonTUI, width = 120): string {
  return plainText(tui.state.transcriptContainer.render(width).join('\n'));
}

function freshUploadExpiry(): number {
  return Date.now() + MEDIA_STAGING_TTL_SECONDS * 1_000;
}

function uploadMeta(id: string, expiresAt: number): { id: string; expires_at: string } {
  return { id, expires_at: new Date(expiresAt).toISOString() };
}

function sessionSnapshot(sessionId: string, model: string | null = 'model-a'): SessionSnapshotResponse {
  const session = {
    id: sessionId,
    workspace_id: 'wd_fixture_000000000000',
    title: 'Fixture session',
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    busy: false,
    main_turn_active: false,
    metadata: { cwd: 'C:\\repo' },
    agent_config: { model: model === null ? '' : model },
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
  } satisfies Session;
  return {
    as_of_seq: 0,
    epoch: 'epoch-1',
    session,
    messages: { items: [], has_more: false },
    in_flight_turn: null,
    pending_approvals: [],
    pending_questions: [],
    subagents: [],
  };
}

function transcriptPage(sessionId: string): TranscriptResponse {
  return {
    session_id: sessionId,
    agent_id: 'main',
    items: [],
    has_more: false,
    tasks: [],
    interactions: [],
    attachments: [],
    todos: [],
    prompts: [],
    meta: {},
    agents: [],
    pending_interactions: [],
    coverage: { kind: 'full', hasMoreOlder: false },
  };
}

function transcriptCatchup(sessionId: string): TranscriptOpsCatchupResponse {
  return {
    session_id: sessionId,
    agent_id: 'main',
    epoch: 'epoch-1',
    batches: [],
    through_seq: 0,
    complete: true,
  };
}

function sessionView(sessionId: string, model: string | null = 'model-a'): SessionViewFacade {
  return {
    snapshot: vi.fn(async () => sessionSnapshot(sessionId, model)),
    transcript: {
      page: vi.fn(async () => transcriptPage(sessionId)),
      catchUp: vi.fn(async () => transcriptCatchup(sessionId)),
    },
    subscribe: (_input, onSignal) => {
      let closed = false;
      const ready: SessionViewSignal = {
        type: 'ready',
        generation: 0,
        currentSessionCursor: { seq: 0, epoch: 'epoch-1' },
        reconnected: false,
      };
      queueMicrotask(() => {
        if (closed) return;
        onSignal(ready);
      });
      return {
        updateSessionCursor: vi.fn(),
        setTranscriptGrades: vi.fn(),
        updateTranscriptCursor: vi.fn(),
        restart: vi.fn(),
        nudge: vi.fn(),
        close: vi.fn(() => {
          if (closed) return;
          closed = true;
          onSignal({ type: 'status', status: 'closed', generation: 0 });
        }),
      };
    },
  };
}

function driver(
  plan = false,
  sources: {
    readonly agentFiles?: readonly string[];
    readonly skillsDirs?: readonly string[];
    readonly continue?: boolean;
    readonly session?: string;
    readonly model?: string | null;
    readonly thinking?: string | null;
    readonly ephemeral?: boolean;
    readonly screenMode?: 'main' | 'alt';
  } = {},
) {
  // Submitting through the editor persists input history under KIKI_HOME;
  // keep it out of the real home directory.
  const sessionModel = sources.model === null ? null : 'model-a';
  const home = mkdtempSync(join(tmpdir(), 'kiki-tui-home-'));
  temporaryHomes.push(home);
  vi.stubEnv('KIKI_HOME', home);
  const tui = new DaemonTUI(
    { url: 'http://127.0.0.1:57580', token: 'secret' },
    {
      cliOptions: {
        session: sources.session,
        continue: sources.continue ?? false,
        yolo: false,
        auto: false,
        plan,
        model: sources.model === null ? undefined : sources.model ?? 'model-a',
        thinking: sources.thinking === null ? undefined : sources.thinking ?? 'off',
        ephemeral: sources.ephemeral,
        agentFiles: sources.agentFiles ?? [],
        skillsDirs: sources.skillsDirs ?? [],
      },
      tuiConfig:
        sources.screenMode === undefined
          ? DEFAULT_TUI_CONFIG
          : { ...DEFAULT_TUI_CONFIG, screenMode: sources.screenMode },
      version: '1.0.0',
      workDir: 'C:\\repo',
    },
  );
  created.push(tui);
  const controllerState = {
    version: 0,
    sessionId: 'session-1',
    busy: false,
    resyncing: false,
    resyncFailed: false,
    blocks: [] as Array<Record<string, unknown>>,
    durableIngress: [] as Array<Record<string, unknown>>,
    todos: [] as Array<{ title: string; status: string }>,
    activePromptId: undefined as string | undefined,
    abortableTurnId: undefined as number | undefined,
    queuedPromptIds: [] as string[],
    queuedPromptMeta: {} as Record<string, unknown>,
    turnStartedAt: undefined as number | undefined,
    tasks: [] as Array<{ kind: string; status: string }>,
    turnRetry: undefined as
      | {
          failedAttempt: number;
          maxAttempts: number;
          delayMs: number;
          errorName?: string;
          errorMessage?: string;
          statusCode?: number;
        }
      | undefined,
    resyncError: undefined as
      | { message: string; code?: number; requestId?: string; retryable: boolean }
      | undefined,
    resyncAttempt: 0,
    turnTail: undefined as { turnId: string } | undefined,
    goal: null as null | { status: 'active' | 'paused' | 'blocked' | 'complete' },
  };
  const controllerListeners = new Set<() => void>();
  const queuedPromptContents = new Map<string, readonly MessageContent[]>();
  const agentStates = new Map<string, typeof controllerState>();
  const agentListeners = new Map<string, Set<() => void>>();
  const ensureAgentState = (agentId: string) => {
    let entry = agentStates.get(agentId);
    if (entry === undefined) {
      entry = {
        ...controllerState,
        blocks: [],
        durableIngress: [],
        todos: [],
        queuedPromptIds: [],
        queuedPromptMeta: {},
        tasks: [],
      };
      agentStates.set(agentId, entry);
    }
    return entry;
  };
  const controller = {
    sessionId: 'session-1' as string,
    sendPrompt: vi.fn(async () => ({
      prompt_id: 'prompt-1',
      user_message_id: 'user-1',
      status: 'running',
      content: [{ type: 'text', text: 'prompt' }],
      created_at: '2026-01-01T00:00:00.000Z',
    })),
    sendPromptNow: vi.fn<SessionController['sendPromptNow']>(async (input) => {
      input.onAcknowledged?.();
      return { promptId: input.promptId!, outcome: 'accepted' };
    }),
    steerQueued: vi.fn<SessionController['steerQueued']>().mockResolvedValue({ outcome: 'accepted' }),
    accelerateSteer: vi.fn<SessionController['accelerateSteer']>().mockResolvedValue({ outcome: 'accepted' }),
    getPendingSteers: vi.fn<SessionController['getPendingSteers']>().mockReturnValue([]),
    abortActive: vi.fn(),
    getDurableIngress: () => controllerState.durableIngress,
    holdQueued: vi.fn<SessionController['holdQueued']>().mockResolvedValue(true),
    replaceQueued: vi.fn<SessionController['replaceQueued']>().mockResolvedValue(undefined),
    setQueuedTiming: vi.fn<SessionController['setQueuedTiming']>().mockResolvedValue(undefined),
    moveQueued: vi.fn<SessionController['moveQueued']>().mockResolvedValue(undefined),
    clearQueue: vi.fn<SessionController['clearQueue']>().mockResolvedValue({ total: 2, failed: 0 }),
    abortPrompt: vi.fn(async (promptId: string, agentId = 'main') => {
      const view = agentId === 'main' ? controllerState : ensureAgentState(agentId);
      view.queuedPromptIds = view.queuedPromptIds.filter((id) => id !== promptId);
      view.blocks = view.blocks.filter(
        (block) => !(block['kind'] === 'user' && block['promptId'] === promptId),
      );
      return true;
    }),
    readQueuedPromptContent: vi.fn(async (promptId: string) => queuedPromptContents.get(promptId)),
    close: vi.fn(),
    handleSessionRecord: vi.fn(),
    getForest: vi.fn((): { byId: Record<string, { isBranch: boolean; branchSealed?: boolean; executorId?: string }> } | undefined => undefined),
    retainAgentView: vi.fn<SessionController['retainAgentView']>(),
    releaseAgentView: vi.fn<SessionController['releaseAgentView']>(),
    getState: vi.fn(() => controllerState),
    getAgentState: vi.fn((agentId: string) => ensureAgentState(agentId)),
    getContentRevision: vi.fn(() => 0),
    contentRefsFor: vi.fn(() => []),
    beginContentRead: vi.fn(() => ({ release: vi.fn(), retry: vi.fn() })),
    isContentRange: vi.fn(() => false),
    readContentRange: vi.fn(async () => ''),
    loadTranscriptDetail: vi.fn(async () => false),
    lookupToolCall: vi.fn(async () => ({ status: 'missing' as const })),
    getToolCallDetail: vi.fn(() => undefined),
    setFocusedAgent: vi.fn(),
    subscribeAgent: vi.fn((agentId: string, listener: () => void) => {
      let set = agentListeners.get(agentId);
      if (set === undefined) {
        set = new Set();
        agentListeners.set(agentId, set);
      }
      set.add(listener);
      return () => set!.delete(listener);
    }),
    resync: vi.fn(),
    subscribe: vi.fn((listener: () => void) => {
      controllerListeners.add(listener);
      return () => controllerListeners.delete(listener);
    }),
  };
  const internal = tui as unknown as {
    controller: typeof controller;
    startupOverridesPending: boolean;
    sideControllers: Set<SessionController>;
    queueBanner: { render(width: number): string[] };
    imageAttachments: ImageAttachmentStore;
    fileAttachments: Map<number, DaemonFileAttachment>;
    attachmentSettlementLeases: Map<string, { deadlineAt: number }>;
    invalidUploadCleanups: Map<string, unknown>;
    skillCommands: Map<
      string,
      { commandName: string; name: string; description: string }
    >;
    agentProfileCommands: Map<string, string>;
    client: {
      klient: Record<string, unknown>;
      listModels: ReturnType<typeof vi.fn>;
      listSessions: ReturnType<typeof vi.fn>;
      createSession: ReturnType<typeof vi.fn>;
      createBranch: ReturnType<typeof vi.fn>;
      foldBranch: ReturnType<typeof vi.fn>;
      discardBranch: ReturnType<typeof vi.fn>;
      setBranchToolsLock: ReturnType<typeof vi.fn>;
      submitPrompt: ReturnType<typeof vi.fn>;
      listPersonas: ReturnType<typeof vi.fn>;
      getGoal: ReturnType<typeof vi.fn>;
      undoSession: ReturnType<typeof vi.fn>;
      listAgentProfiles: ReturnType<typeof vi.fn>;
      listSkills: ReturnType<typeof vi.fn>;
      activateSkill: ReturnType<typeof vi.fn>;
      setModel: ReturnType<typeof vi.fn>;
      setPermission: ReturnType<typeof vi.fn>;
      setProfile: ReturnType<typeof vi.fn>;
      setThinking: ReturnType<typeof vi.fn>;
      setPlanMode: ReturnType<typeof vi.fn>;
      setTitle: ReturnType<typeof vi.fn>;
      updateSessionProfile: ReturnType<typeof vi.fn>;
      abortPrompt: ReturnType<typeof vi.fn>;
      renewServerLease: ReturnType<typeof vi.fn>;
      updateSessionSourceOverlay: ReturnType<typeof vi.fn>;
      resolveApproval: ReturnType<typeof vi.fn>;
      resolveQuestion: ReturnType<typeof vi.fn>;
      dismissQuestion: ReturnType<typeof vi.fn>;
      close(): Promise<void>;
    };
    handleInput(text: string): Promise<void>;
    clearAttachments(): Promise<void>;
    handleClipboardPaste(): Promise<boolean>;
    ownInvalidUpload(fileId: string): Promise<void>;
    handleSlash(text: string): Promise<void>;
    handleInterrupt(kind: 'ctrl-c'): Promise<void>;
    openSession(sessionId: string): Promise<void>;
    configureExplicitSources(sessionId: string): Promise<void>;
    ensureSourceOverlayLease(): Promise<string>;
    initializeSession(): Promise<void>;
    refreshModels(): Promise<unknown>;
    renderSession(view: unknown): void;
    renderTranscript(view: unknown): void;
    renderActivityState(view: unknown): void;
    clearActivityTickTimer(): void;
    clearStatusNotice(): void;
    activityTickTimer: ReturnType<typeof setInterval> | undefined;
    activeStatusNotice: unknown;
    sourceOverlayErrorActive: boolean;
    settleAttachmentLeases(view: unknown): void;
    refreshAgentCommands(): Promise<void>;
    refreshSkillCommands(sessionId: string): Promise<void>;
    showSessionPicker(scope?: 'cwd' | 'all'): Promise<void>;
    respondApproval(block: unknown, response: unknown): Promise<void>;
    respondQuestion(block: unknown, response: unknown): Promise<void>;
    showStatus: ReturnType<typeof vi.fn<(message: string, options?: 'normal' | 'error' | ShowStatusOptions) => void>>;
  };
  internal.controller = controller;
  const addImage = internal.imageAttachments.addImage.bind(internal.imageAttachments);
  vi.spyOn(internal.imageAttachments, 'addImage').mockImplementation(
    (bytes, mime, width, height, original, fileId, fileExpiresAt) =>
      addImage(
        bytes,
        mime,
        width,
        height,
        original,
        fileId,
        fileExpiresAt ?? (fileId === undefined ? undefined : freshUploadExpiry()),
      ),
  );
  const agentFacade = {
    prompt: vi.fn(),
    promptWithSkills: vi.fn(),
    steer: vi.fn(),
    compact: vi.fn(async () => true),
    cancel: vi.fn(),
    cancelExecution: vi.fn(),
    setModel: vi.fn(async (model: string) => ({ model })),
    setEffort: vi.fn(async (effort: string) => ({ effort })),
    getPermission: vi.fn(async () => 'yolo'),
    setPermission: vi.fn(),
    getPlan: vi.fn<import('@kiki/klient').AgentHandle['getPlan']>().mockResolvedValue(null),
    enterPlan: vi.fn(),
    exitPlan: vi.fn(),
    getTasks: vi.fn<import('@kiki/klient').AgentHandle['getTasks']>().mockResolvedValue([]),
    detachTask: vi.fn<import('@kiki/klient').AgentHandle['detachTask']>(),
    stopTask: vi.fn(),
    getTaskOutput: vi.fn(async () => 'task output'),
    getUsage: vi.fn(async () => ({ total: {} })),
    getMcpServers: vi.fn(async () => []),
  };
  const sessionFacade = {
    agent: vi.fn((_id: string) => agentFacade),
    getAgentExecutor: vi.fn(async (_id: string): Promise<string | undefined> => undefined),
    fork: vi.fn(async () => ({ id: 'fork-1' })),
    agents: vi.fn(async () => ({})),
    view: sessionView('session-1', sessionModel),
  };
  const configFacade = {
    get: vi.fn(async (_key: string): Promise<string | undefined> => undefined),
    getAll: vi.fn(async () => ({})),
    replace: vi.fn(),
    replaceSections: vi.fn(),
    reload: vi.fn(),
  };
  const pluginsFacade = {
    list: vi.fn(async () => []),
    preview: vi.fn(async () => ({ id: 'fixture-source', fingerprint: 'f'.repeat(64), contributions: ['session-source:fixture'], consentRequired: true })),
    install: vi.fn(),
    setEnabled: vi.fn(),
    remove: vi.fn(),
    reload: vi.fn(),
  };
  const providerFacade = {
    listProviders: vi.fn(async () => []),
    addProvider: vi.fn(),
    removeProvider: vi.fn(),
    refreshProviders: vi.fn(),
    setDefaultModel: vi.fn(async () => ({ model: 'model-b' })),
  };
  const authFacade = {
    startLogin: vi.fn(async () => ({
      flow_id: 'flow-1',
      provider: 'example',
      status: 'authenticated',
    })),
    logout: vi.fn(async () => ({ logged_out: true, provider: 'example' })),
  };
  const filesFacade = {
    save: vi.fn(async () => ({
      id: 'file-1',
      expires_at: new Date(Date.now() + MEDIA_STAGING_TTL_SECONDS * 1_000).toISOString(),
    })),
    delete: vi.fn(async () => {}),
  };
  const flagsFacade = {
    list: vi.fn(async () => [{ id: 'example-flag', enabled: true, source: 'config' }]),
  };
  const klientClose = vi.fn();
  internal.client.klient = {
    close: klientClose,
    session: vi.fn((sessionId: string) => ({ ...sessionFacade, view: sessionView(sessionId, sessionModel) })),
    global: {
      config: configFacade,
      plugins: pluginsFacade,
      personas: { list: vi.fn(async () => []) },
      kosong: providerFacade,
      auth: authFacade,
      files: filesFacade,
      flags: flagsFacade,
    },
  };
  internal.client.listSessions = vi.fn(async () => ({ items: [], nextCursor: undefined }));
  internal.client.createSession = vi.fn(async () => ({ id: 'session-created' }));
  internal.client.listPersonas = vi.fn(async () => []);
  internal.client.getGoal = vi.fn(async () => null);
  internal.client.undoSession = vi.fn();
  internal.client.listModels = vi.fn(async () => ({
    items: [
      {
        id: 'model-b',
        provider_id: 'example',
        remote_id: 'model-b',
        display_name: 'Model B',
        max_context_size: 128_000,
      },
    ],
  }));
  internal.client.listAgentProfiles = vi.fn(async () => ({
    items: [
      {
        name: 'reviewer',
        source: 'user',
        workspace_id: 'workspace-1',
        path: 'reviewer.md',
        description: 'Review changes',
        disabled: false,
        routes: [],
      },
    ],
  }));
  internal.client.listSkills = vi.fn(async () => ({ skills: [] }));
  internal.client.activateSkill = vi.fn();
  internal.client.setModel = vi.fn(async () => ({ id: 'session-1' }));
  internal.client.setPermission = vi.fn(async () => ({ id: 'session-1' }));
  internal.client.setProfile = vi.fn(async (_sessionId, profile) => ({
    id: 'session-1',
    agent_config: { model: 'profile-model', profile },
  }));
  internal.client.setThinking = vi.fn(async () => ({ id: 'session-1' }));
  internal.client.setPlanMode = vi.fn(async () => ({ id: 'session-1' }));
  internal.client.setTitle = vi.fn(async (_sessionId, title) => ({ id: 'session-1', title }));
  internal.client.updateSessionProfile = vi.fn(async () => ({
    id: 'session-1',
    agent_config: { model: 'model-a', profile: undefined },
  }));
  internal.client.renewServerLease = vi.fn(async () => ({
    lease_id: 'lease-1',
    expires_at: Date.now() + 60_000,
  }));
  internal.client.updateSessionSourceOverlay = vi.fn(async () => ({ profiles: 0, skills: 0 }));
  internal.client.resolveApproval = vi.fn();
  internal.client.resolveQuestion = vi.fn();
  internal.client.dismissQuestion = vi.fn();
  internal.client.createBranch = vi.fn(async (_sessionId, options) => ({
    agent_id: 'branch-1',
    parent_agent_id: options?.parent_agent_id ?? 'main',
    seed: options?.seed ?? 'verbatim',
    tools_locked: options?.tools_locked ?? false,
    branch_sealed: false,
    title: options?.title,
  }));
  internal.client.foldBranch = vi.fn(async (_sessionId, options) => ({
    status: options?.summary === undefined ? 'prompted' : 'merged',
    branch_id: options?.branch_id ?? 'branch-1',
    target_agent_id: 'main',
    sealed: options?.summary !== undefined && options?.done !== false,
  }));
  internal.client.discardBranch = vi.fn(async (_sessionId, branchId) => ({
    branch_id: branchId,
    sealed: true,
  }));
  internal.client.setBranchToolsLock = vi.fn(async (_sessionId, branchId, locked) => ({
    branch_id: branchId,
    tools_locked: locked,
  }));
  internal.client.submitPrompt = vi.fn(async () => ({ status: 'accepted', turn_id: 7 }));
  internal.showStatus = vi.fn();
  return {
    tui,
    internal,
    controller,
    controllerState,
    queuedPromptContents,
    emitController: () => {
      for (const listener of controllerListeners) listener();
    },
    emitAgent: (agentId: string) => {
      const set = agentListeners.get(agentId);
      if (set !== undefined) {
        for (const listener of set) listener();
      }
    },
    ensureAgentState,
    agentFacade,
    sessionFacade,
    configFacade,
    pluginsFacade,
    providerFacade,
    authFacade,
    filesFacade,
    klientClose,
  };
}

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const tui of created.splice(0)) {
    const internal = tui as unknown as {
      clearActivityTickTimer(): void;
      clearStatusNotice(): void;
      inputHistory: Promise<unknown>;
    };
    internal.clearActivityTickTimer();
    internal.clearStatusNotice();
    tui.state.footer.dispose();
    await internal.inputHistory;
    await (tui as unknown as { client: { close(): Promise<void> } }).client.close();
  }
  for (const home of temporaryHomes.splice(0)) rmSync(home, { recursive: true, force: true });
});

describe('DaemonTUI steering and background shortcuts', () => {
  it('sends a busy draft and accelerates pending queue in submission order without routine accepted spam', async () => {
    const { tui, internal, controller, controllerState } = driver();
    controllerState.busy = true;
    controllerState.abortableTurnId = 7;
    controllerState.queuedPromptIds = ['parked'];
    let acknowledge: (() => void) | undefined;
    let resolve: ((result: Awaited<ReturnType<SessionController['sendPromptNow']>>) => void) | undefined;
    controller.sendPromptNow.mockImplementationOnce((input) => {
      acknowledge = input.onAcknowledged;
      return new Promise((done) => { resolve = done; });
    });
    tui.state.editor.setText('change direction');
    tui.state.editor.handleInput('\u0013');
    await vi.waitFor(() => expect(controller.sendPromptNow).toHaveBeenCalledOnce());
    expect(controller.sendPromptNow).toHaveBeenCalledWith(expect.objectContaining({
      text: 'change direction',
      promptId: expect.any(String),
      preemptForeground: false,
    }));
    expect(tui.state.editor.getText()).toBe('change direction');
    acknowledge!();
    expect(tui.state.editor.getText()).toBe('');
    resolve!({ promptId: 'now', outcome: 'accepted' });
    await vi.waitFor(() => expect(controller.accelerateSteer).toHaveBeenCalledExactlyOnceWith({
      promptIds: ['parked', 'now'],
      agentId: 'main',
      expectedTurnId: 7,
    }));
    expect(internal.showStatus).not.toHaveBeenCalledWith('Prompt steering: accepted.', expect.anything());
    expect(controller.sendPrompt).not.toHaveBeenCalled();
    expect(controller.steerQueued).not.toHaveBeenCalled();
  });

  it('blocks repeated Ctrl+S and Enter while send-now is pending but keeps typing enabled', async () => {
    const { tui, controller, controllerState } = driver();
    controllerState.busy = true;
    let acknowledge: (() => void) | undefined;
    let resolve: ((result: Awaited<ReturnType<SessionController['sendPromptNow']>>) => void) | undefined;
    controller.sendPromptNow.mockImplementationOnce((input) => {
      acknowledge = input.onAcknowledged;
      return new Promise((done) => { resolve = done; });
    });

    tui.state.editor.setText('change direction');
    tui.state.editor.handleInput('\u0013');
    await vi.waitFor(() => expect(controller.sendPromptNow).toHaveBeenCalledOnce());
    expect(tui.state.editor.disableSubmit).toBe(true);

    tui.state.editor.handleInput('!');
    expect(tui.state.editor.getText()).toBe('change direction!');
    tui.state.editor.handleInput('\u0013');
    tui.state.editor.handleInput('\r');
    expect(controller.sendPromptNow).toHaveBeenCalledOnce();
    expect(controller.sendPrompt).not.toHaveBeenCalled();
    expect(tui.state.editor.getText()).toBe('change direction!');

    acknowledge!();
    resolve!({ promptId: 'now', outcome: 'accepted' });
    await vi.waitFor(() => expect(tui.state.editor.disableSubmit).toBe(false));
    expect(tui.state.editor.getText()).toBe('change direction!');
  });

  it('preserves edits made while a send-now acknowledgement is in flight', async () => {
    const { tui, controller, controllerState } = driver();
    controllerState.busy = true;
    controller.sendPromptNow.mockImplementationOnce(async (input) => {
      tui.state.editor.setText('next draft');
      input.onAcknowledged?.();
      return { promptId: input.promptId!, outcome: 'steered' };
    });
    tui.state.editor.setText('send this');
    tui.state.editor.handleInput('\u0013');
    await vi.waitFor(() => expect(controller.sendPromptNow).toHaveBeenCalledOnce());
    expect(tui.state.editor.getText()).toBe('next draft');
  });

  it('steers structured media, file attachments and inline skills through the shared controller', async () => {
    const { tui, internal, controller, controllerState, agentFacade } = driver();
    controllerState.busy = true;
    internal.skillCommands.set('review', { commandName: 'review', name: 'review', description: 'Review changes' });
    const image = internal.imageAttachments.addImage(new Uint8Array([1]), 'image/png', 20, 10, undefined, 'image-upload');
    internal.fileAttachments.set(1, { id: 1, fileId: 'file-upload', expiresAt: freshUploadExpiry(), sourcePath: 'C:/fixture/input.txt', name: 'input.txt', mediaType: 'text/plain', size: 5, placeholder: '[file #1 input.txt]' });
    tui.state.editor.setText(`inspect /review ${image.placeholder} [file #1 input.txt]`);
    tui.state.editor.handleInput('\u0013');
    await vi.waitFor(() => expect(controller.sendPromptNow).toHaveBeenCalledOnce());
    const input = controller.sendPromptNow.mock.calls[0]![0];
    expect(input.skills).toEqual([{ name: 'review' }]);
    expect(input.content).toEqual([
      { type: 'text', text: 'inspect /review ' },
      { type: 'image', source: { kind: 'file', file_id: 'image-upload' } },
      { type: 'text', text: ' ' },
      { type: 'file', file_id: 'file-upload', name: 'input.txt', media_type: 'text/plain', size: 5 },
    ]);
    expect(tui.state.editor.getText()).toBe('');
    expect(internal.imageAttachments.get(image.id)).toBeUndefined();
    expect(internal.fileAttachments.has(1)).toBe(false);
    expect(internal.attachmentSettlementLeases.has(`prompt:session-1:${input.promptId}`)).toBe(true);
    expect(agentFacade.promptWithSkills).not.toHaveBeenCalled();
  });

  it('retains submitted image and file references when an edited draft keeps their placeholders', async () => {
    const { tui, internal, controller, controllerState } = driver();
    controllerState.busy = true;
    let acknowledge: (() => void) | undefined;
    let resolve: ((result: Awaited<ReturnType<SessionController['sendPromptNow']>>) => void) | undefined;
    controller.sendPromptNow.mockImplementationOnce((input) => {
      acknowledge = input.onAcknowledged;
      return new Promise((done) => { resolve = done; });
    });
    const image = internal.imageAttachments.addImage(new Uint8Array([1]), 'image/png', 20, 10, undefined, 'retained-image');
    internal.fileAttachments.set(1, { id: 1, fileId: 'retained-file', expiresAt: freshUploadExpiry(), sourcePath: 'C:/fixture/input.txt', name: 'input.txt', mediaType: 'text/plain', size: 5, placeholder: '[file #1 input.txt]' });
    const submitted = `inspect ${image.placeholder} [file #1 input.txt]`;
    const edited = `${submitted} with a comparison`;
    tui.state.editor.setText(submitted);
    tui.state.editor.handleInput('\u0013');
    await vi.waitFor(() => expect(controller.sendPromptNow).toHaveBeenCalledOnce());
    const sentContent = controller.sendPromptNow.mock.calls[0]![0].content;
    expect(sentContent).toEqual([
      { type: 'text', text: 'inspect ' },
      { type: 'image', source: { kind: 'file', file_id: 'retained-image' } },
      { type: 'text', text: ' ' },
      { type: 'file', file_id: 'retained-file', name: 'input.txt', media_type: 'text/plain', size: 5 },
    ]);

    tui.state.editor.setText(edited);
    acknowledge!();
    expect(tui.state.editor.getText()).toBe(edited);
    resolve!({ promptId: 'first-steer', outcome: 'accepted' });
    await vi.waitFor(() => expect(tui.state.editor.disableSubmit).toBe(false));
    expect(internal.imageAttachments.get(image.id)).toBeDefined();
    expect(internal.fileAttachments.has(1)).toBe(true);
    expect(internal.attachmentSettlementLeases.size).toBe(0);

    controllerState.busy = false;
    await internal.handleInput(edited);
    expect(controller.sendPrompt).toHaveBeenCalledWith(expect.objectContaining({
      text: edited,
      content: expect.arrayContaining(sentContent!),
    }));
  });

  it.each(['accepted', 'steered', 'started', 'queued'] as const)(
    'hands staged media off only after the final %s result when acknowledgement emptied the editor',
    async (outcome) => {
      const { tui, internal, controller, controllerState } = driver();
      controllerState.busy = true;
      let acknowledge: (() => void) | undefined;
      let resolve: ((result: Awaited<ReturnType<SessionController['sendPromptNow']>>) => void) | undefined;
      controller.sendPromptNow.mockImplementationOnce((input) => {
        acknowledge = input.onAcknowledged;
        return new Promise((done) => { resolve = done; });
      });
      const image = internal.imageAttachments.addImage(new Uint8Array([1]), 'image/png', 20, 10, undefined, 'handoff-after-result');
      tui.state.editor.setText(`inspect ${image.placeholder}`);
      tui.state.editor.handleInput('\u0013');
      await vi.waitFor(() => expect(controller.sendPromptNow).toHaveBeenCalledOnce());
      const promptId = controller.sendPromptNow.mock.calls[0]![0].promptId!;

      acknowledge!();
      expect(tui.state.editor.getText()).toBe('');
      expect(internal.imageAttachments.get(image.id)).toBeDefined();
      expect(internal.attachmentSettlementLeases.size).toBe(0);

      resolve!({ promptId, outcome });
      await vi.waitFor(() => expect(tui.state.editor.disableSubmit).toBe(false));
      expect(internal.imageAttachments.get(image.id)).toBeUndefined();
      expect(internal.attachmentSettlementLeases.has(`prompt:session-1:${promptId}`)).toBe(true);
    },
  );

  it.each(['restoring', 'held'] as const)(
    'keeps draft-owned staged image and file media when send-now is deferred as %s',
    async (outcome) => {
      const { tui, internal, controller, controllerState } = driver();
      controllerState.busy = true;
      controller.sendPromptNow.mockImplementationOnce(async (input) => {
        input.onAcknowledged?.();
        return { promptId: input.promptId!, outcome };
      });
      const image = internal.imageAttachments.addImage(new Uint8Array([1]), 'image/png', 20, 10, undefined, 'deferred-image');
      internal.fileAttachments.set(1, { id: 1, fileId: 'deferred-file', expiresAt: freshUploadExpiry(), sourcePath: 'C:/fixture/input.txt', name: 'input.txt', mediaType: 'text/plain', size: 5, placeholder: '[file #1 input.txt]' });
      tui.state.editor.setText(`inspect ${image.placeholder} [file #1 input.txt]`);
      tui.state.editor.handleInput('\u0013');

      await vi.waitFor(() => expect(controller.sendPromptNow).toHaveBeenCalledOnce());
      expect(internal.imageAttachments.get(image.id)).toBeDefined();
      expect(internal.fileAttachments.has(1)).toBe(true);
      expect(internal.attachmentSettlementLeases.size).toBe(0);
      if (outcome === 'restoring') {
        await vi.waitFor(() =>
          expect(internal.showStatus).toHaveBeenCalledWith(
            'Prompt is still preparing; send now skipped.',
            { transient: true },
          ),
        );
      } else {
        expect(internal.showStatus).toHaveBeenCalledWith('Prompt is on hold. Review the saved prompt before retrying.', 'error');
      }
    },
  );

  it('restores a legacy-refused send-now draft after acknowledgement when the editor is empty', async () => {
    const { tui, internal, controller, controllerState } = driver();
    controllerState.busy = true;
    controller.sendPromptNow.mockImplementationOnce(async (input) => {
      input.onAcknowledged?.();
      throw new SendNowError('refused', new Error('legacy server refused the steer'));
    });
    tui.state.editor.setText('keep this draft');
    tui.state.editor.handleInput('\u0013');

    await vi.waitFor(() => expect(internal.showStatus).toHaveBeenCalledWith('legacy server refused the steer', 'error'));
    expect(tui.state.editor.getText()).toBe('keep this draft');
    expect(tui.state.editor.disableSubmit).toBe(false);
  });

  it('leaves unknown-send uploads for TTL expiry when clearing staged attachments', async () => {
    const { tui, internal, controller, controllerState, filesFacade } = driver();
    controllerState.busy = true;
    const image = internal.imageAttachments.addImage(new Uint8Array([1]), 'image/png', 20, 10, undefined, 'unconfirmed-image');
    internal.fileAttachments.set(1, { id: 1, fileId: 'unconfirmed-file', expiresAt: freshUploadExpiry(), sourcePath: 'C:/fixture/input.txt', name: 'input.txt', mediaType: 'text/plain', size: 5, placeholder: '[file #1 input.txt]' });
    controller.sendPromptNow.mockRejectedValueOnce(new SendNowError('unknown', new Error('reply lost')));
    tui.state.editor.setText(`inspect ${image.placeholder} [file #1 input.txt]`);
    tui.state.editor.handleInput('\u0013');

    await vi.waitFor(() => expect(internal.showStatus).toHaveBeenCalledWith('Prompt delivery is unconfirmed. Check the queue before retrying.', 'error'));
    await internal.clearAttachments();

    expect(internal.imageAttachments.get(image.id)).toBeUndefined();
    expect(internal.fileAttachments.size).toBe(0);
    expect(filesFacade.delete).not.toHaveBeenCalledWith('unconfirmed-image');
    expect(filesFacade.delete).not.toHaveBeenCalledWith('unconfirmed-file');
  });

  it('keeps an unacknowledged draft and its media after a failed send', async () => {
    const { tui, internal, controller, controllerState } = driver();
    controllerState.busy = true;
    controller.sendPromptNow.mockRejectedValueOnce(new Error('send failed'));
    const image = internal.imageAttachments.addImage(new Uint8Array([1]), 'image/png', 20, 10, undefined, 'image-upload');
    const text = `inspect ${image.placeholder}`;
    tui.state.editor.setText(text);
    tui.state.editor.handleInput('\u0013');
    await vi.waitFor(() => expect(internal.showStatus).toHaveBeenCalledWith('send failed', 'error'));
    expect(tui.state.editor.getText()).toBe(text);
    expect(internal.imageAttachments.get(image.id)).toBeDefined();
    expect(tui.state.editor.disableSubmit).toBe(false);

    tui.state.editor.handleInput('\u0013');
    await vi.waitFor(() => expect(controller.sendPromptNow).toHaveBeenCalledTimes(2));
  });

  it('does not resubmit matching unconfirmed text through Ctrl+S and Enter', async () => {
    const { tui, internal, controller, controllerState } = driver();
    controllerState.busy = true;
    const text = 'possibly delivered already';
    controller.getPendingSteers.mockReturnValue([{
      promptId: 'unconfirmed-steer',
      text,
      createdAt: '2026-01-01T00:00:00.000Z',
      phase: 'unconfirmed',
    }]);
    tui.state.editor.setText(text);

    tui.state.editor.handleInput('\u0013');
    tui.state.editor.handleInput('\r');

    await vi.waitFor(() => expect(internal.showStatus).toHaveBeenCalledWith('Prompt delivery is unconfirmed. Check the queue before retrying.', 'error'));
    expect(controller.sendPromptNow).not.toHaveBeenCalled();
    expect(controller.sendPrompt).not.toHaveBeenCalled();
    expect(tui.state.editor.getText()).toBe(text);
  });

  it('does not restore an already-queued Enter Send now draft after an unknown steer failure on a real SessionController', async () => {
    const { tui, internal } = driver();
    const submitPrompt = vi.fn(async (_sid: string, body: { prompt_id?: string; content: MessageContent[] }) => ({
      prompt_id: body.prompt_id ?? 'queued-prompt-1',
      user_message_id: body.prompt_id ?? 'queued-prompt-1',
      status: 'queued' as const,
      content: body.content,
      created_at: '2026-01-01T00:00:01.000Z',
    }));
    const steerPrompt = vi.fn(async () => {
      throw new Error('steer socket dropped');
    });
    const busySnap: SessionSnapshotResponse = {
      ...sessionSnapshot('session-real'),
      session: { ...sessionSnapshot('session-real').session, busy: true, main_turn_active: true },
    };
    const transport = {
      snapshot: vi.fn(async () => busySnap),
      getAgentTranscript: vi.fn(async () => transcriptPage('session-real')),
      getTranscriptOps: vi.fn(async () => transcriptCatchup('session-real')),
      listPrompts: vi.fn(async () => ({ active: null, queued: [] })),
      submitPrompt,
      steerPrompt,
      abortPrompt: vi.fn(async () => ({ aborted: false, at_seq: 1 })),
    };
    const realView: SessionViewFacade = {
      ...sessionView('session-real'),
      snapshot: vi.fn(async () => busySnap),
    };
    const realController = new SessionController(
      transport as unknown as ConstructorParameters<typeof SessionController>[0],
      realView,
      'session-real',
    );
    try {
      await realController.open();
      await vi.waitFor(() => expect(realController.getState().busy).toBe(true));
      (internal as unknown as { controller: SessionController }).controller = realController;
      tui.state.appState.busySubmit = 'send_now';
      tui.state.editor.setText('do not send me twice');
      tui.state.editor.handleInput('\r');

      await vi.waitFor(() =>
        expect(internal.showStatus).toHaveBeenCalledWith(
          'Prompt delivery is unconfirmed. Check the queue before retrying.',
          'error',
        ),
      );
      expect(submitPrompt).toHaveBeenCalledTimes(1);
      expect(steerPrompt).toHaveBeenCalledTimes(1);
      expect(tui.state.editor.getText()).toBe('');
      expect(tui.state.editor.disableSubmit).toBe(false);

      tui.state.editor.handleInput('\r');
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(submitPrompt).toHaveBeenCalledTimes(1);
    } finally {
      realController.close();
    }
  });

  it('restores Enter Send now drafts only for refused or unacknowledged submit failures', async () => {
    const { tui, internal, controller, controllerState } = driver();
    controllerState.busy = true;
    tui.state.appState.busySubmit = 'send_now';

    controller.sendPromptNow.mockImplementationOnce(async (input) => {
      input.onAcknowledged?.();
      throw new SendNowError('refused', new Error('needs its own turn'));
    });
    tui.state.editor.setText('restore after refusal');
    tui.state.editor.handleInput('\r');
    await vi.waitFor(() => expect(internal.showStatus).toHaveBeenCalledWith('needs its own turn', 'error'));
    expect(tui.state.editor.getText()).toBe('restore after refusal');

    controller.sendPromptNow.mockRejectedValueOnce(new SendNowError('submit', new Error('bad request')));
    tui.state.editor.setText('restore after submit error');
    tui.state.editor.handleInput('\r');
    await vi.waitFor(() => expect(internal.showStatus).toHaveBeenCalledWith('bad request', 'error'));
    expect(tui.state.editor.getText()).toBe('restore after submit error');
  });

  it.each([
    { outcome: 'accepted' as const, expectedStatus: undefined },
    { outcome: 'steered' as const, expectedStatus: undefined },
    { outcome: 'started' as const, expectedStatus: undefined },
    { outcome: 'queued' as const, reason: 'executor_deferred' as const, expectedStatus: ['Prompt stayed queued (executor deferred).', { transient: true }] as const },
    { outcome: 'not_pending' as const, reason: 'prompt_no_longer_pending' as const, expectedStatus: ['Prompt is already underway.', { transient: true }] as const },
    { outcome: 'unconfirmed' as const, expectedStatus: ['Prompt delivery is unconfirmed. Check the transcript before retrying.', 'error'] as const },
    { outcome: 'failed' as const, expectedStatus: ['Prompt steering: failed.', { tone: 'error', transient: true }] as const },
    { outcome: 'cancelled' as const, expectedStatus: ['Prompt steering: cancelled.', { transient: true }] as const },
  ])('accelerates parked prompts in order and reports $outcome without routine noise', async ({ expectedStatus, ...result }) => {
    const { tui, internal, controller, controllerState } = driver();
    controllerState.busy = true;
    controllerState.abortableTurnId = 11;
    controllerState.queuedPromptIds = ['first', 'second'];
    controller.accelerateSteer.mockResolvedValueOnce(result);
    tui.state.editor.handleInput('\u0013');
    await vi.waitFor(() => expect(controller.accelerateSteer).toHaveBeenCalledExactlyOnceWith({
      promptIds: ['first', 'second'],
      agentId: 'main',
      expectedTurnId: 11,
    }));
    if (expectedStatus === undefined) {
      expect(internal.showStatus).not.toHaveBeenCalled();
    } else {
      expect(internal.showStatus).toHaveBeenCalledWith(expectedStatus[0], expectedStatus[1]);
    }
    expect(controller.sendPromptNow).not.toHaveBeenCalled();
  });

  it.each(['', '!echo hello'])('gives a transient notice when no input is steerable (%s)', async (text) => {
    const { tui, internal, controller, controllerState } = driver();
    controllerState.busy = true;
    tui.state.editor.setText(text);
    tui.state.editor.handleInput('\u0013');
    await vi.waitFor(() => expect(internal.showStatus).toHaveBeenCalledWith('No prompt to steer.', { transient: true }));
    expect(tui.state.editor.getText()).toBe(text);
    expect(controller.sendPromptNow).not.toHaveBeenCalled();
  });

  it('accelerates parked input without submitting or clearing a bash draft', async () => {
    const { tui, controller, controllerState } = driver();
    controllerState.busy = true;
    controllerState.abortableTurnId = 5;
    controllerState.queuedPromptIds = ['parked'];
    tui.state.editor.setInputMode('bash');
    tui.state.editor.setText('echo hello');
    tui.state.editor.handleInput('\u0013');
    await vi.waitFor(() => expect(controller.accelerateSteer).toHaveBeenCalledExactlyOnceWith({
      promptIds: ['parked'],
      agentId: 'main',
      expectedTurnId: 5,
    }));
    expect(tui.state.editor.getText()).toBe('echo hello');
    expect(tui.state.editor.inputMode).toBe('bash');
    expect(controller.sendPromptNow).not.toHaveBeenCalled();
  });

  it('submits ordinary idle input through the native editor submit path', async () => {
    const { tui, controller } = driver();
    tui.state.editor.setText('ordinary input');
    tui.state.editor.handleInput('\u0013');
    await vi.waitFor(() => expect(controller.sendPrompt).toHaveBeenCalledWith(expect.objectContaining({ text: 'ordinary input' })));
    expect(tui.state.editor.getText()).toBe('');
    expect(controller.sendPromptNow).not.toHaveBeenCalled();
  });

  it('keeps slash commands on their normal command path while busy', async () => {
    const { tui, controller, controllerState } = driver();
    controllerState.busy = true;
    const focus = vi.spyOn(tui.state.ui, 'setFocus');
    tui.state.editor.setText('/help');
    tui.state.editor.handleInput('\u0013');
    await vi.waitFor(() => expect(focus).toHaveBeenCalled());
    expect(controller.sendPromptNow).not.toHaveBeenCalled();
    expect(controller.sendPrompt).not.toHaveBeenCalled();
  });

  const foreground = { kind: 'process' as const, taskId: 'foreground', description: 'Task', command: 'example-command', pid: 1, exitCode: null, status: 'running' as const, detached: false, startedAt: 1, endedAt: null };

  it('moves only live foreground tasks to background using their authoritative task receipts', async () => {
    const { tui, internal, controllerState, agentFacade, sessionFacade } = driver();
    controllerState.busy = true;
    agentFacade.getTasks.mockResolvedValueOnce([
      foreground,
      { ...foreground, taskId: 'second' },
      { ...foreground, taskId: 'background', detached: true },
      { ...foreground, taskId: 'finished', status: 'completed', endedAt: 2 },
      { ...foreground, taskId: 'unknown', detached: undefined },
    ]);
    agentFacade.detachTask.mockImplementation(async (taskId) => ({ ...foreground, taskId, detached: true }));
    tui.state.editor.handleInput('\u0002');
    await vi.waitFor(() => expect(internal.showStatus).toHaveBeenCalledWith('Moved 2 foreground tasks to background.', { transient: true }));
    expect(agentFacade.getTasks).toHaveBeenCalledExactlyOnceWith({ activeOnly: true });
    expect(sessionFacade.agent).toHaveBeenCalledWith('main');
    expect(agentFacade.detachTask.mock.calls).toEqual([['foreground'], ['second']]);
  });

  it('reports pure model streaming without claiming there is a foreground task', async () => {
    const { tui, internal, controllerState, agentFacade } = driver();
    controllerState.busy = true;
    tui.state.editor.handleInput('\u0002');
    await vi.waitFor(() => expect(internal.showStatus).toHaveBeenCalledWith('No foreground task to move to background.', { transient: true }));
    expect(agentFacade.detachTask).not.toHaveBeenCalled();
  });

  it('does not claim a task that finished before detach was moved to background', async () => {
    const { tui, internal, controllerState, agentFacade } = driver();
    controllerState.busy = true;
    agentFacade.getTasks.mockResolvedValueOnce([foreground]);
    agentFacade.detachTask.mockResolvedValueOnce({ ...foreground, status: 'completed', endedAt: 2 });
    tui.state.editor.handleInput('\u0002');
    await vi.waitFor(() => expect(internal.showStatus).toHaveBeenCalledWith('No foreground task to move to background.', { transient: true }));
  });

  it('reports detach failures without a success notice', async () => {
    const { tui, internal, controllerState, agentFacade } = driver();
    controllerState.busy = true;
    agentFacade.getTasks.mockResolvedValueOnce([foreground]);
    agentFacade.detachTask.mockRejectedValueOnce(new Error('detach failed'));
    tui.state.editor.handleInput('\u0002');
    await vi.waitFor(() => expect(internal.showStatus).toHaveBeenCalledWith('detach failed', 'error'));
  });

  it('leaves Ctrl+B to the editor when idle', () => {
    const { tui, agentFacade } = driver();
    expect(tui.state.editor.onCtrlB?.()).toBe(false);
    expect(agentFacade.getTasks).not.toHaveBeenCalled();
  });
});

describe('DaemonTUI commands', () => {
  it.each([80, 60, 24])('opens readable production help at %s columns and restores the draft', async (width) => {
    const { tui, internal, controllerState } = driver();
    const focus = vi.spyOn(tui.state.ui, 'setFocus');
    vi.spyOn(tui.state.ui, 'requestRender').mockImplementation(() => {});
    vi.spyOn(tui.state.terminal, 'rows', 'get').mockReturnValue(24);
    tui.state.editor.setText('unfinished draft\n第二行');
    await internal.handleSlash('/help');
    const panel = focus.mock.lastCall?.[0];
    if (panel === undefined || panel === null) throw new Error('Help was not focused');
    expect(panel).not.toBe(tui.state.editor);
    const frames: string[] = [];
    let previous = '';
    for (let i = 0; i < 600; i++) {
      const lines = tui.state.editorContainer.render(width);
      expect(lines.every((line) => visibleWidth(line) <= width)).toBe(true);
      const frame = lines.join('\n').replaceAll(/\u001B\[[0-?]*[ -/]*[@-~]/g, '');
      if (frame === previous) break;
      previous = frame;
      frames.push(frame);
      panel.handleInput?.('\u001B[B');
    }
    for (const text of [
      '/tasks [stop|output] [task-id]', 'Browse background tasks',
      '/help (/h, /?)', 'Not available in the terminal UI',
      'Export the session as a ZIP archive; use kiki export', 'Local docs:',
      'type / in the input box', 'Ctrl+-',
      'press twice over a draft', '/stop',
      'Send now: promote pending input',
      'Steer the next queued prompt immediately',
      'Move foreground tasks to background',
    ]) expect(frames.some((frame) => frame.replaceAll(/\s+/g, ' ').includes(text)), text).toBe(true);
    controllerState.busy = true;
    (tui as unknown as { renderActivityState(view: unknown): void }).renderActivityState({
      ...controllerState, tasks: [],
    });
    expect(focus.mock.lastCall?.[0]).toBe(panel);
    panel.handleInput?.('\u001B');
    expect(focus.mock.lastCall?.[0]).toBe(tui.state.editor);
    expect(tui.state.editor.getText()).toBe('unfinished draft\n第二行');
    expect(internal.client.createSession).not.toHaveBeenCalled();
  });

  it.each(['a', 'b'])('shows connection identity and cwd without a query or local-home substitution (%s)', async (scope) => {
    const homeId = scope === 'a' ? '11111111-1111-4111-8111-111111111111' : '22222222-2222-4222-8222-222222222222';
    const connection = {
      url: `http://example-${scope}.test:57580`, token: 'private-token',
      serverId: `daemon-${scope}`,
      identity: { homeId, hostId: `host-${scope}`, protocol: 1 as const },
    };
    const tui = new DaemonTUI(connection, {
      cliOptions: { continue: false, yolo: false, auto: false, plan: false, agentFiles: [], skillsDirs: [] },
      tuiConfig: DEFAULT_TUI_CONFIG, version: '1.0.0', workDir: `C:/workspace-${scope}`,
    });
    created.push(tui);
    vi.spyOn(tui.state.ui, 'requestRender').mockImplementation(() => {});
    vi.stubEnv('KIKI_HOME', 'C:/client-only-home');
    const internal = tui as unknown as { handleSlash(text: string): Promise<void> };
    await internal.handleSlash('/status');
    const output = transcriptText(tui);
    expect(output).toContain(`Working directory: C:/workspace-${scope}`);
    expect(output).toContain(`Daemon: ${connection.url}`);
    expect(output).toContain(`Daemon ID: daemon-${scope}`);
    expect(output).toContain(`Home ID: ${homeId}`);
    expect(output).toContain(`Host ID: host-${scope}`);
    expect(output).toContain('Session: not started');
    expect(output).not.toContain('client-only-home');
    expect(output).not.toContain(connection.token);
  });

  it('renders usage before the first message without creating a session or checking auth', async () => {
    const { tui, internal, agentFacade } = driver();
    (internal as unknown as { controller?: unknown }).controller = undefined;
    const prototype = Object.getPrototypeOf(tui) as { showStatus(message: string): void };
    internal.showStatus.mockImplementation((message: string) => prototype.showStatus.call(tui, message));
    vi.spyOn(tui.state.ui, 'requestRender').mockImplementation(() => {});
    const auth = internal.client.klient['global'] as { auth: { ensureReady: ReturnType<typeof vi.fn> } };
    auth.auth.ensureReady = vi.fn();
    await internal.handleSlash('/usage');
    const output = transcriptText(tui, 80);
    expect(output).toContain('No token usage recorded yet.');
    expect(output).not.toContain('/login');
    expect(internal.client.createSession).not.toHaveBeenCalled();
    expect(auth.auth.ensureReady).not.toHaveBeenCalled();
    expect(agentFacade.getUsage).not.toHaveBeenCalled();
  });

  it('shows the active session usage rather than the empty hint', async () => {
    const { tui, internal, agentFacade } = driver();
    agentFacade.getUsage.mockResolvedValue({ total: { inputTokens: 12 } } as never);
    await internal.handleSlash('/usage');
    expect(agentFacade.getUsage).toHaveBeenCalledTimes(1);
    const output = transcriptText(tui);
    expect(output).toContain('Usage');
    expect(output).toContain('total  input 12  output 0  total 12');
    expect(output).not.toContain('"inputTokens"');
    expect(output).not.toContain('No token usage');
    expect(internal.client.createSession).not.toHaveBeenCalled();
  });

  it('propagates active session usage failures instead of presenting an empty session', async () => {
    const { internal, agentFacade } = driver();
    agentFacade.getUsage.mockRejectedValue(new Error('usage unavailable'));
    await expect(internal.handleSlash('/usage')).rejects.toThrow('usage unavailable');
    expect(internal.showStatus).not.toHaveBeenCalled();
  });

  it('marks missing connection identity unavailable instead of guessing from client home', async () => {
    const { tui, internal } = driver();
    vi.stubEnv('KIKI_HOME', 'C:/client-only-home');
    await internal.handleSlash('/status');
    expect(transcriptText(tui)).toContain('Home ID: unavailable from this connection');
    expect(transcriptText(tui)).toContain('Host ID: unavailable from this connection');
    expect(transcriptText(tui)).not.toContain('client-only-home');
    expect(internal.client.createSession).not.toHaveBeenCalled();
  });

  it('labels loaded-view exports and omits tool, media, and other blocks', () => {
    const markdown = buildLoadedTranscriptMarkdown({
      sessionId: 'session-1',
      workDir: 'C:\\repo',
      blocks: [
        { kind: 'user', text: 'question with image', media: [{ kind: 'file', fileId: 'secret-media' }] },
        { kind: 'tool', name: 'Read', output: 'secret-tool-output' },
        { kind: 'assistant', text: 'answer' },
        { kind: 'notice', text: 'secret-notice' },
      ] as never,
      tokenCount: 10,
      now: new Date('2026-01-01T00:00:00.000Z'),
    });

    expect(markdown).toContain('# Kiki Loaded Transcript View');
    expect(markdown).toContain('Includes only loaded user and assistant text');
    expect(markdown).toContain('question with image');
    expect(markdown).toContain('answer');
    expect(markdown).not.toContain('secret-media');
    expect(markdown).not.toContain('secret-tool-output');
    expect(markdown).not.toContain('secret-notice');
  });

  it('keeps a REST-selected model for subsequent prompts', async () => {
    const { tui, internal, controller, providerFacade } = driver();

    await internal.handleSlash('/model model-b');
    await internal.handleInput('hello');

    expect(internal.client.setModel).toHaveBeenCalledWith('session-1', 'model-b', 'off');
    expect(providerFacade.setDefaultModel).toHaveBeenCalledWith('model-b');
    expect(tui.state.appState.model).toBe('model-b');
    expect(controller.sendPrompt).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'hello', model: 'model-b' }),
    );
  });

  it('preserves the explicit model across /new, then carries the model selected in the TUI', async () => {
    const { internal } = driver();
    internal.startupOverridesPending = false;
    const open = vi.spyOn(internal, 'openSession').mockResolvedValue();
    await internal.handleSlash('/new');
    expect(internal.client.setModel).toHaveBeenLastCalledWith('session-created', 'model-a', undefined);
    expect(open).toHaveBeenLastCalledWith('session-created');
    await internal.handleSlash('/model model-b');
    await internal.handleSlash('/new');
    expect(internal.client.setModel).toHaveBeenLastCalledWith('session-created', 'model-b', 'off');
  });

  it('shows the new context denominator immediately and restores effort on the next compatible model', async () => {
    const { tui, internal } = driver();
    internal.client.listModels.mockResolvedValue({ items: [
      { id: 'model-a', max_context_size: 4000, support_efforts: ['low', 'high'], default_effort: 'low' },
      { id: 'model-b', max_context_size: 8000, capabilities: ['chat'] },
    ] });
    await internal.handleSlash('/thinking high');
    tui.state.appState.contextTokens = 1000;
    await internal.handleSlash('/model model-b');
    expect(internal.client.setModel).toHaveBeenLastCalledWith('session-1', 'model-b', 'off');
    expect(tui.state.appState).toMatchObject({ model: 'model-b', thinkingEffort: 'off', maxContextTokens: 8000, contextUsage: 0.125 });
    await internal.handleSlash('/model model-a');
    expect(internal.client.setModel).toHaveBeenLastCalledWith('session-1', 'model-a', 'high');
    expect(tui.state.appState).toMatchObject({ model: 'model-a', thinkingEffort: 'high', maxContextTokens: 4000, contextUsage: 0.25 });
  });

  it('uses a mandatory-thinking model default while remembering the preferred off setting', async () => {
    const { tui, internal } = driver();
    internal.client.listModels.mockResolvedValue({ items: [
      { id: 'model-a', max_context_size: 6000, support_efforts: ['low', 'high'], default_effort: 'low', effective_capabilities: ['always_thinking'] },
      { id: 'model-b', max_context_size: 8000, capabilities: ['chat'] },
    ] });
    await internal.handleSlash('/model model-a');
    expect(internal.client.setModel).toHaveBeenLastCalledWith('session-1', 'model-a', 'low');
    internal.renderSession({ ...createViewState('session-1'), model: 'model-a', maxContextTokens: 1200, contextTokens: 600 });
    expect(tui.state.appState).toMatchObject({ maxContextTokens: 1200, contextUsage: 0.5 });
    await internal.handleSlash('/model model-b');
    expect(internal.client.setModel).toHaveBeenLastCalledWith('session-1', 'model-b', 'off');
  });

  it.each(['model-a', null])('uses the target thinking default from a non-thinking or unbound %s state', async (initialModel) => {
    const { tui, internal } = driver(false, { model: initialModel, thinking: null });
    internal.client.listModels.mockResolvedValue({ items: [
      { id: 'model-a', max_context_size: 4000, capabilities: ['chat'] },
      { id: 'model-b', max_context_size: 8000, effective_capabilities: ['chat', 'thinking'], support_efforts: ['low', 'high'], default_effort: 'high' },
    ] });
    await internal.handleSlash('/model model-b');
    expect(internal.client.setModel).toHaveBeenLastCalledWith('session-1', 'model-b', 'high');
    expect(tui.state.appState.thinkingEffort).toBe('high');
    await internal.handleSlash('/model model-a');
    expect(internal.client.setModel).toHaveBeenLastCalledWith('session-1', 'model-a', 'off');
    await internal.handleSlash('/model model-b');
    expect(internal.client.setModel).toHaveBeenLastCalledWith('session-1', 'model-b', 'high');
  });

  it('preserves off observed on an optional-thinking model without a CLI effort override', async () => {
    const { internal } = driver(false, { thinking: null });
    internal.client.listModels.mockResolvedValue({ items: [
      { id: 'model-a', max_context_size: 4000, capabilities: ['chat', 'thinking'], support_efforts: ['low', 'high'], default_effort: 'high' },
      { id: 'model-b', max_context_size: 8000, capabilities: ['chat', 'thinking'], support_efforts: ['high'], default_effort: 'high' },
    ] });
    await internal.handleSlash('/model model-b');
    expect(internal.client.setModel).toHaveBeenLastCalledWith('session-1', 'model-b', 'off');
  });

  it('does not mark a saved session temporary when opened from an ephemeral invocation', async () => {
    const { tui } = driver(false, { ephemeral: true });
    const { programStatus, temporarySessionIds } = tui as unknown as { programStatus: DaemonProgramStatus; temporarySessionIds: Set<string> };
    const report = vi.spyOn(programStatus.reporter, 'update');
    temporarySessionIds.add('temporary');
    await programStatus.switchSession('temporary');
    programStatus.update({ ...createViewState('temporary'), loaded: true });
    expect(report.mock.lastCall?.[0]).toMatchObject({ ephemeral: true });
    await programStatus.switchSession('saved');
    programStatus.update({ ...createViewState('saved'), loaded: true });
    expect(report.mock.lastCall?.[0]).toMatchObject({ ephemeral: false });
    temporarySessionIds.clear();
  });

  it('does not replace an existing configured default when a model is selected', async () => {
    const { internal, configFacade, providerFacade } = driver();
    configFacade.get.mockResolvedValue('model-a');

    await internal.handleSlash('/model model-b');

    expect(configFacade.get).toHaveBeenCalledWith('defaultModel');
    expect(providerFacade.setDefaultModel).not.toHaveBeenCalled();
  });

  it('maps enabled REST models into the app-state catalog using effective metadata', async () => {
    const { tui, internal } = driver();
    internal.client.listModels.mockResolvedValue({
      items: [
        {
          id: 'model-b',
          provider_id: 'example',
          remote_id: 'remote-b',
          display_name: 'Model B',
          max_context_size: 128_000,
          enabled: true,
          capabilities: ['chat'],
          effective_capabilities: ['chat', 'tools'],
          protocol: 'openai',
          effective_protocol: 'kimi',
          support_efforts: ['off', 'high'],
          default_effort: 'high',
        },
        {
          id: 'model-c',
          provider_id: 'example',
          remote_id: 'remote-c',
          max_context_size: 64_000,
          capabilities: ['vision'],
          protocol: 'anthropic',
        },
        {
          id: 'disabled-model',
          provider_id: 'example',
          remote_id: 'disabled-remote',
          max_context_size: 32_000,
          enabled: false,
        },
      ],
    });

    await internal.refreshModels();

    expect(tui.state.appState.availableModels).toEqual({
      'model-b': {
        provider: 'example',
        model: 'remote-b',
        displayName: 'Model B',
        maxContextSize: 128_000,
        capabilities: ['chat', 'tools'],
        defaultEffort: 'high',
        supportEfforts: ['off', 'high'],
        protocol: 'kimi',
      },
      'model-c': {
        provider: 'example',
        model: 'remote-c',
        displayName: 'model-c',
        maxContextSize: 64_000,
        capabilities: ['vision'],
        defaultEffort: undefined,
        supportEfforts: undefined,
        protocol: 'anthropic',
      },
    });
  });

  it('opens model selection and preserves the draft when no model is selected', async () => {
    const { tui, internal, controller, providerFacade } = driver(false, { model: null });
    internal.client.listModels.mockResolvedValue({
      items: [
        { id: 'model-b', provider_id: 'example', remote_id: 'remote-b', max_context_size: 128_000 },
        { id: 'model-c', provider_id: 'example', remote_id: 'remote-c', max_context_size: 64_000 },
      ],
    });

    await internal.handleInput('choose a model before sending');

    expect(controller.sendPrompt).not.toHaveBeenCalled();
    expect(internal.client.setModel).not.toHaveBeenCalled();
    expect(providerFacade.setDefaultModel).not.toHaveBeenCalled();
    expect(tui.state.editor.getText()).toBe('choose a model before sending');
    expect(tui.state.editorContainer.children[0]).not.toBe(tui.state.editor);
    expect(tui.state.editorContainer.render(80).join('\n')).toContain('Select a model');
  });

  it('seeds the pinned default profile model ahead of the global default without binding it', async () => {
    const { tui, internal, configFacade, providerFacade } = driver(false, { model: null });
    internal.startupOverridesPending = false;
    configFacade.get.mockResolvedValue('model-b');
    internal.client.listModels.mockResolvedValue({
      items: [
        { id: 'model-b', provider_id: 'example', remote_id: 'remote-b', max_context_size: 128_000 },
        { id: 'model-c', provider_id: 'example', remote_id: 'remote-c', max_context_size: 64_000 },
      ],
    });
    internal.client.listAgentProfiles.mockResolvedValue({
      items: [{
        name: 'agent',
        source: 'user',
        workspace_id: 'workspace-1',
        path: 'agent.md',
        description: 'Default agent',
        disabled: false,
        routes: [],
        pinned_model_alias: 'model-c',
        thinking_effort: 'high',
        executor: 'native',
      }],
    });

    await internal.openSession('session-1');

    expect(tui.state.appState.model).toBe('model-c');
    expect(tui.state.appState.thinkingEffort).toBe('high');
    expect(internal.client.listAgentProfiles).toHaveBeenCalledTimes(2);
    expect(internal.client.listAgentProfiles).toHaveBeenNthCalledWith(1, 'wd_fixture_000000000000');
    expect(internal.client.setModel).not.toHaveBeenCalled();
    expect(providerFacade.setDefaultModel).not.toHaveBeenCalled();
    expect(configFacade.get).toHaveBeenCalledWith('defaultModel');
    await tui.close();
  });

  it('withdraws queued messages newest-first, merges them into the draft, and reports an empty queue', async () => {
    const { tui, internal, controller, controllerState, queuedPromptContents } = driver();
    controllerState.queuedPromptIds = ['queued-1', 'queued-2'];
    controllerState.blocks = [
      { kind: 'user', promptId: 'queued-1', promptStatus: 'queued' },
      { kind: 'user', promptId: 'queued-2', promptStatus: 'queued' },
    ];
    queuedPromptContents.set('queued-1', [{ type: 'text', text: 'first queued message' }]);
    queuedPromptContents.set('queued-2', [{ type: 'text', text: 'second queued message' }]);
    tui.state.editor.setText('existing draft');

    await internal.handleSlash('/unqueue');
    expect(controller.abortPrompt).toHaveBeenCalledWith('queued-2');
    expect(tui.state.editor.getText()).toBe('existing draft\n\nsecond queued message');
    expect(internal.showStatus).toHaveBeenLastCalledWith(
      'Withdrew the queued message; it is back in the input box.',
      { transient: true },
    );

    await internal.handleSlash('/unqueue');
    expect(controller.abortPrompt).toHaveBeenLastCalledWith('queued-1');
    expect(tui.state.editor.getText()).toBe('existing draft\n\nsecond queued message\n\nfirst queued message');
    await internal.handleSlash('/unqueue');
    expect(internal.showStatus).toHaveBeenLastCalledWith('Nothing is queued.', { transient: true });
  });

  it('does not restore a queued message that starts while /unqueue is withdrawing it', async () => {
    const { tui, internal, controller, controllerState, queuedPromptContents } = driver();
    controllerState.queuedPromptIds = ['queued-race'];
    controllerState.blocks = [{ kind: 'user', promptId: 'queued-race', promptStatus: 'queued' }];
    queuedPromptContents.set('queued-race', [{ type: 'text', text: 'message that started' }]);
    tui.state.editor.setText('keep this draft');
    controller.abortPrompt.mockImplementationOnce(async (promptId) => {
      controllerState.queuedPromptIds = [];
      controllerState.blocks = [{ kind: 'user', promptId, promptStatus: 'running' }];
      return false;
    });

    await internal.handleSlash('/unqueue');

    expect(controller.abortPrompt).toHaveBeenCalledWith('queued-race');
    expect(tui.state.editor.getText()).toBe('keep this draft');
    expect(internal.showStatus).toHaveBeenLastCalledWith('That message has already started.', { transient: true });
  });

  it('does not restore queued content after switching sessions while reading it', async () => {
    const { tui, internal, controller, controllerState } = driver();
    controllerState.queuedPromptIds = ['queued-old-session'];
    tui.state.editor.setText('new session draft');
    let resolveContent!: (content: readonly MessageContent[] | undefined) => void;
    controller.readQueuedPromptContent.mockReturnValueOnce(
      new Promise((resolve) => { resolveContent = resolve; }),
    );

    const pendingUnqueue = internal.handleSlash('/unqueue');
    internal.controller = { ...controller, sessionId: 'session-2' };
    resolveContent([{ type: 'text', text: 'message from previous session' }]);
    await pendingUnqueue;

    expect(controller.abortPrompt).not.toHaveBeenCalled();
    expect(tui.state.editor.getText()).toBe('new session draft');
  });

  it('preserves plan mode in startup and prompt submissions', async () => {
    const { tui, internal, controller } = driver(true);

    await internal.handleInput('hello');

    expect(tui.state.appState.planMode).toBe(true);
    expect(controller.sendPrompt).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'hello', planMode: true }),
    );
  });

  it('accepts review directly and offers it in the mounted permission selector', async () => {
    const { tui, internal } = driver();
    const focus = vi.spyOn(tui.state.ui, 'setFocus');
    vi.spyOn(tui.state.ui, 'requestRender').mockImplementation(() => {});
    await internal.handleSlash('/permission review');
    expect(internal.client.setPermission).toHaveBeenCalledWith('session-1', 'review');
    expect(tui.state.appState.permissionMode).toBe('review');
    await internal.handleSlash('/permission manual');
    tui.state.editor.setText('unfinished draft');
    await internal.handleSlash('/permission');
    const picker = focus.mock.lastCall?.[0];
    if (picker === undefined || picker === null) throw new Error('Permission picker was not focused');
    const rendered = tui.state.editorContainer.render(80).join('\n');
    expect(rendered).toContain('Approve for me');
    picker.handleInput?.('\u001B[B');
    picker.handleInput?.('\u001B[B');
    picker.handleInput?.('\r');
    await vi.waitFor(() => { expect(tui.state.appState.permissionMode).toBe('review'); });
    expect(internal.client.setPermission).toHaveBeenLastCalledWith('session-1', 'review');
    expect(focus.mock.lastCall?.[0]).toBe(tui.state.editor);
    expect(tui.state.editor.getText()).toBe('unfinished draft');
  });

  it('validates agent profiles and applies permission aliases through REST', async () => {
    const { tui, internal } = driver();

    await internal.handleSlash('/agent reviewer');
    await internal.handleSlash('/yolo');
    await internal.handleSlash('/auto');

    expect(internal.client.setProfile).toHaveBeenCalledWith('session-1', 'reviewer');
    expect(internal.client.setPermission).toHaveBeenNthCalledWith(1, 'session-1', 'yolo');
    expect(internal.client.setPermission).toHaveBeenNthCalledWith(2, 'session-1', 'auto');
    expect(tui.state.appState.agentProfile).toBe('reviewer');
    expect(tui.state.appState.permissionMode).toBe('auto');
  });

  it('lists active personas and switches by starting a new session', async () => {
    const { tui, internal } = driver();
    internal.client.listPersonas.mockResolvedValue([
      { id: 'xiao-you', name: 'Yuzu', title: 'Release', revision: '2', archived: false },
      { id: 'archived', name: 'Archived', revision: '1', archived: true },
    ]);
    const openSession = vi.fn();
    internal.openSession = openSession;

    await internal.handleSlash('/persona list');
    expect(transcriptText(tui)).toContain('xiao-you · Yuzu · Release');
    expect(transcriptText(tui)).not.toContain('Archived');

    await internal.handleSlash('/persona switch xiao-you');
    expect(internal.client.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ persona: 'xiao-you' }),
    );
    expect(openSession).toHaveBeenCalledWith('session-created');
    expect(internal.showStatus).toHaveBeenLastCalledWith('Started a new session with persona Yuzu.');
    await expect(internal.handleSlash('/persona switch archived')).rejects.toThrow(
      'Persona "archived" was not found.',
    );
  });

  it('applies plan and title session actions through REST', async () => {
    const { tui, internal } = driver();

    await internal.handleSlash('/plan');
    await internal.handleSlash('/title Release session');

    expect(internal.client.setPlanMode).toHaveBeenCalledWith('session-1', true);
    expect(internal.client.setTitle).toHaveBeenCalledWith('session-1', 'Release session');
    expect(tui.state.appState).toMatchObject({
      planMode: true,
      sessionTitle: 'Release session',
    });
  });

  it.each([
    '/plugins install --trust C:\\plugins\\local',
    '/plugins enable fixture-source',
    '/plugins disable fixture-source',
    '/plugins remove fixture-source',
  ])('refreshes the live session without a global plugin reload after %s', async (command) => {
    const { internal, controller, pluginsFacade, configFacade } = driver();
    await internal.handleSlash(command);
    expect(pluginsFacade.reload).not.toHaveBeenCalled();
    expect(configFacade.reload).not.toHaveBeenCalled();
    expect(controller.resync).toHaveBeenCalledOnce();
    expect(internal.client.listAgentProfiles).toHaveBeenCalled();
    expect(internal.client.listSkills).toHaveBeenCalledWith('session-1');
  });

  it('performs exactly one explicit global plugin reload', async () => {
    const { internal, controller, pluginsFacade } = driver();
    await internal.handleSlash('/plugins reload');
    expect(pluginsFacade.reload).toHaveBeenCalledOnce();
    expect(controller.resync).toHaveBeenCalledOnce();
  });

  it('routes daemon-backed session and management commands through real facades', async () => {
    const {
      internal,
      controller,
      agentFacade,
      sessionFacade,
      configFacade,
      pluginsFacade,
      providerFacade,
      authFacade,
    } = driver();
    const openSession = vi.fn();
    internal.openSession = openSession;
    const marketplacePath = fileURLToPath(new URL('../../../../../plugins/marketplace.json', import.meta.url));

    await internal.handleSlash('/compact keep decisions');
    await internal.handleSlash('/tasks stop task-1');
    await internal.handleSlash('/fork Review copy');
    await internal.handleSlash(`/plugins marketplace ${marketplacePath}`);
    await expect(internal.handleSlash('/plugins install C:\\plugins\\local')).rejects.toThrow('consent once');
    expect(pluginsFacade.install).not.toHaveBeenCalled();
    await internal.handleSlash('/plugins install --trust C:\\plugins\\local');
    await internal.handleSlash('/provider add example {"type":"openai_legacy","baseUrl":"https://example.test","auth":{"method":"oauth"}}');
    await internal.handleSlash('/reload');
    await internal.handleSlash('/login example');
    await internal.handleSlash('/logout example');
    await internal.handleSlash('/mcp');
    await internal.handleSlash('/goal Ship the daemon TUI');
    await internal.handleSlash('/settings thinking {"enabled":true}');
    await internal.handleSlash('/undo');

    expect(agentFacade.compact).toHaveBeenCalledWith({ instruction: 'keep decisions' });
    expect(agentFacade.stopTask).toHaveBeenCalledWith({ taskId: 'task-1' });
    expect(sessionFacade.fork).toHaveBeenCalledWith({ title: 'Review copy' });
    expect(openSession).not.toHaveBeenCalled();
    expect(internal.controller).toBe(controller);
    expect(internal.showStatus).toHaveBeenCalledWith('Session forked: fork-1');
    expect(pluginsFacade.install).toHaveBeenCalledWith({ source: 'C:\\plugins\\local', fingerprint: 'f'.repeat(64), consent: true });
    expect(pluginsFacade.preview).toHaveBeenCalledWith({ source: 'C:\\plugins\\local' });
    expect(providerFacade.addProvider).toHaveBeenCalledWith(
      'example',
      expect.objectContaining({ baseUrl: 'https://example.test' }),
    );
    expect(configFacade.reload).toHaveBeenCalled();
    expect(authFacade.startLogin).toHaveBeenCalledWith('example');
    expect(authFacade.logout).toHaveBeenCalledWith('example');
    expect(agentFacade.getMcpServers).toHaveBeenCalledOnce();
    expect(internal.client.updateSessionProfile).toHaveBeenCalledWith('session-1', {
      agent_config: { goal_objective: 'Ship the daemon TUI' },
    });
    expect(configFacade.replace).toHaveBeenCalledWith({
      domain: 'thinking',
      value: { enabled: true },
    });
    expect(internal.client.undoSession).toHaveBeenCalledWith('session-1');
    expect(controller.resync).toHaveBeenCalled();
  });

  it('opens interactive settings by default, redacts /settings json output, and rejects plaintext provider secrets', async () => {
    const { tui, internal, configFacade, providerFacade } = driver();
    const focus = vi.spyOn(tui.state.ui, 'setFocus');
    vi.spyOn(tui.state.ui, 'requestRender').mockImplementation(() => {});
    configFacade.getAll.mockResolvedValue({
      provider: {
        apiKey: 'settings-secret',
        headers: { Authorization: 'Bearer settings-token' },
      },
      nested: { enabled: true },
    });

    await internal.handleSlash('/settings');
    const dialog = focus.mock.lastCall?.[0];
    expect(dialog).toBeDefined();
    expect(dialog).not.toBe(tui.state.editor);
    const dialogFrame = tui.state.editorContainer.render(100).join('\n').replaceAll(/\u001B\[[0-?]*[ -/]*[@-~]/g, '');
    expect(dialogFrame).toContain('Settings');
    expect(dialogFrame).toContain('Busy Enter behavior');
    expect(dialogFrame).toContain('Mouse reporting');
    expect(transcriptText(tui)).not.toContain('settings-secret');
    expect(configFacade.getAll).not.toHaveBeenCalled();
    dialog?.handleInput?.('\u001B');
    expect(focus.mock.lastCall?.[0]).toBe(tui.state.editor);

    await internal.handleSlash('/settings json');
    const rendered = transcriptText(tui);
    expect(rendered).not.toContain('settings-secret');
    expect(rendered).not.toContain('settings-token');
    expect(rendered).toContain('[redacted]');
    await expect(
      internal.handleSlash('/settings provider {"apiKey":"plaintext"}'),
    ).rejects.toThrow('sensitive field');
    expect(configFacade.replace).not.toHaveBeenCalled();

    await expect(
      internal.handleSlash('/provider add unsafe {"type":"openai_legacy","auth":{"method":"api-key","apiKey":"plaintext"}}'),
    ).rejects.toThrow('environment reference');
    expect(providerFacade.addProvider).not.toHaveBeenCalled();
  });

  it('resolves provider API keys only from environment references', async () => {
    const { internal, providerFacade } = driver();
    vi.stubEnv('DAEMON_TUI_PROVIDER_KEY', 'resolved-secret');

    await internal.handleSlash('/provider add safe {"type":"openai_legacy","auth":{"method":"api-key","apiKey":"$DAEMON_TUI_PROVIDER_KEY"}}');

    expect(providerFacade.addProvider).toHaveBeenCalledWith('safe', {
      type: 'openai_legacy',
      auth: { method: 'api-key', apiKey: 'resolved-secret' },
    });
  });

  it('replaces an existing goal through cancel then create profile updates', async () => {
    const { internal, controller } = driver();
    internal.client.getGoal.mockResolvedValue({ status: 'active' });

    await internal.handleSlash('/goal replace Finish the release');

    expect(internal.client.getGoal).toHaveBeenCalledWith('session-1');
    expect(internal.client.updateSessionProfile.mock.calls).toEqual([
      ['session-1', { agent_config: { goal_control: 'cancel' } }],
      ['session-1', { agent_config: { goal_objective: 'Finish the release' } }],
    ]);
    expect(controller.handleSessionRecord).toHaveBeenCalledTimes(2);
    expect(controller.resync).toHaveBeenCalledTimes(2);
  });

  it('creates a replacement goal without cancelling when no goal exists', async () => {
    const { internal } = driver();

    await internal.handleSlash('/goal replace Finish the release');

    expect(internal.client.updateSessionProfile.mock.calls).toEqual([
      ['session-1', { agent_config: { goal_objective: 'Finish the release' } }],
    ]);
  });

  it('rejects retired /goal next commands without mutating goal state', async () => {
    const { internal } = driver();

    await expect(internal.handleSlash('/goal next Ship feature Y')).rejects.toThrow(
      '`/goal next` has been removed',
    );
    await expect(internal.handleSlash('/goal next manage')).rejects.toThrow(
      '`/goal next` has been removed',
    );

    expect(internal.client.updateSessionProfile).not.toHaveBeenCalled();
  });

  it('targets compact and standalone skills at the focused conversation', async () => {
    const { internal, sessionFacade, agentFacade } = driver();
    internal.skillCommands.set('review', { commandName: 'review', name: 'review', description: 'Inspect changes' });
    await internal.handleSlash('/agent-transcript branch-2');
    await internal.handleSlash('/compact keep details');
    expect(sessionFacade.agent).toHaveBeenCalledWith('branch-2');
    expect(agentFacade.compact).toHaveBeenCalledWith({ instruction: 'keep details' });
    expect(sessionFacade.agent).not.toHaveBeenCalledWith('main');
    await internal.handleSlash('/review staged');
    expect(internal.client.activateSkill).toHaveBeenCalledWith('session-1', 'review', 'staged', undefined, 'branch-2');
  });

  it('surfaces a rejected branch compaction without retrying main', async () => {
    const { internal, sessionFacade, agentFacade, tui } = driver();
    await internal.handleSlash('/agent-transcript cold');
    agentFacade.compact.mockRejectedValueOnce(new Error('agent not found: cold'));
    tui.state.editor.onSubmit?.('/compact');
    await vi.waitFor(() => expect(internal.showStatus).toHaveBeenCalledWith('agent not found: cold', 'error'));
    expect(sessionFacade.agent.mock.calls).toEqual([['cold']]);
    expect(agentFacade.compact).toHaveBeenCalledOnce();
  });

  it('shows the focused binding in status and the mounted model picker without offering global defaults', async () => {
    const { internal, tui, ensureAgentState, agentFacade, providerFacade } = driver();
    Object.assign(ensureAgentState('branch-2'), { model: 'model-b', thinkingEffort: 'high', permissionMode: 'review', planMode: true });
    await internal.handleSlash('/agent-transcript branch-2');
    await internal.handleSlash('/status');
    const status = transcriptText(tui);
    for (const line of ['Model: model-b', 'Thinking: high', 'Permission: review', 'Plan: on']) {
      expect(status).toContain(line);
    }
    await internal.handleSlash('/model');
    const picker = tui.state.editorContainer.children[0]!;
    const menu = plainText(picker.render(100).join('\n'));
    expect(menu).toContain('branch-2');
    expect(menu).not.toContain('Enter default');
    picker.handleInput?.('\r');
    await vi.waitFor(() => expect(agentFacade.setModel).toHaveBeenCalledWith('model-b'));
    expect(providerFacade.setDefaultModel).not.toHaveBeenCalled();
  });

  it.each(['/model', '/effort', '/permission'])('invalidates the branch %s picker when a deferred fold moves focus to main', async (command) => {
    const { internal, tui, sessionFacade, ensureAgentState, agentFacade, providerFacade } = driver();
    sessionFacade.agents.mockResolvedValue({ side: { labels: { branch: 'true' } } });
    Object.assign(ensureAgentState('side'), { model: 'model-b', thinkingEffort: 'off', permissionMode: 'manual' });
    const fold = Promise.withResolvers<{ status: 'merged'; sealed: true }>();
    internal.client.foldBranch.mockReturnValueOnce(fold.promise);
    await internal.handleSlash('/agent-transcript side');
    const merging = internal.handleSlash('/merge summary');
    await vi.waitFor(() => expect(internal.client.foldBranch).toHaveBeenCalledOnce());
    await internal.handleSlash(command);
    const picker = tui.state.editorContainer.children[0]!;
    expect(picker).not.toBe(tui.state.editor);
    fold.resolve({ status: 'merged', sealed: true });
    await merging;
    expect(internal.controller.setFocusedAgent).toHaveBeenLastCalledWith('main');
    picker.handleInput?.('\r');
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(tui.state.editorContainer.children[0]).toBe(tui.state.editor);
    for (const write of [internal.client.setModel, internal.client.setThinking, internal.client.setPermission,
      providerFacade.setDefaultModel, agentFacade.setModel, agentFacade.setEffort, agentFacade.setPermission]) {
      expect(write).not.toHaveBeenCalled();
    }
  });

  it.each(['/auto', '/yolo', '/permission review'])('reports the effective parent ceiling after %s', async (command) => {
    const { internal, agentFacade } = driver();
    agentFacade.getPermission.mockResolvedValue('manual');
    await internal.handleSlash('/agent-transcript side');
    await internal.handleSlash(command);
    expect(agentFacade.setPermission).toHaveBeenCalledWith(command.split(/[/ ]/).at(-1), { broadcast: false });
    expect(agentFacade.getPermission.mock.invocationCallOrder.at(-1)).toBeGreaterThan(agentFacade.setPermission.mock.invocationCallOrder[0]!);
    expect(internal.showStatus).toHaveBeenLastCalledWith(expect.stringMatching(/side: permission manual.*parent/i), { transient: true });
  });

  it('changes only branch bindings and toggles against the branch, not the main footer', async () => {
    const { internal, tui, sessionFacade, agentFacade, providerFacade, controller } = driver();
    const main = { ...tui.state.appState };
    await internal.handleSlash('/agent-transcript branch-2');
    await internal.handleSlash('/model model-b');
    await internal.handleSlash('/effort high');
    await internal.handleSlash('/permission review');
    await internal.handleSlash('/yolo');
    agentFacade.getPlan.mockResolvedValueOnce({ id: 'plan', path: '/plan', content: '' });
    await internal.handleSlash('/plan');
    await internal.handleSlash('/plan');
    expect(sessionFacade.agent).toHaveBeenCalledWith('branch-2');
    expect(sessionFacade.agent).not.toHaveBeenCalledWith('main');
    expect(agentFacade.setModel).toHaveBeenCalledWith('model-b');
    expect(agentFacade.setEffort).toHaveBeenCalledWith('high');
    expect(agentFacade.setPermission.mock.calls).toEqual([['review', { broadcast: false }], ['manual', { broadcast: false }]]);
    expect(agentFacade.exitPlan).toHaveBeenCalledOnce();
    expect(agentFacade.enterPlan).toHaveBeenCalledOnce();
    expect(agentFacade.exitPlan).toHaveBeenCalledBefore(agentFacade.enterPlan);
    for (const update of [internal.client.setModel, internal.client.setThinking, internal.client.setPermission,
      internal.client.setPlanMode, providerFacade.setDefaultModel, controller.handleSessionRecord]) {
      expect(update).not.toHaveBeenCalled();
    }
    await internal.handleSlash('/branch main');
    expect(tui.state.appState).toMatchObject({ model: main.model, thinkingEffort: main.thinkingEffort,
      permissionMode: main.permissionMode, planMode: main.planMode });
  });

  it.each(['/merge', '/fold'])('%s rejects ordinary and sealed agents, including cold rows, but accepts an open branch', async (command) => {
    const { internal, controller, sessionFacade } = driver();
    controller.getForest.mockReturnValue({ byId: { child: { isBranch: false }, sealed: { isBranch: true, branchSealed: true } } });
    sessionFacade.agents.mockResolvedValue({
      cold: { labels: { branch: 'true' } },
      closed: { labels: { branch: 'true', branchSealed: 'true' } },
    });
    for (const id of ['child', 'sealed', 'closed']) {
      await internal.handleSlash(`/agent-transcript ${id}`);
      await expect(internal.handleSlash(command)).rejects.toThrow(id === 'child' ? /not a branch/i : /sealed|already merged/i);
    }
    expect(internal.client.foldBranch).not.toHaveBeenCalled();
    await internal.handleSlash('/agent-transcript cold');
    await internal.handleSlash(`${command} summary`);
    expect(internal.client.foldBranch).toHaveBeenCalledWith('session-1', { branch_id: 'cold', summary: 'summary', done: true });
  });

  it('uses current roster branch flags over a stale forest for both focused and automatic merges', async () => {
    const { internal, controller, sessionFacade } = driver();
    controller.getForest.mockReturnValue({ byId: {
      revived: { isBranch: true, branchSealed: true },
      sealed: { isBranch: true },
      child: { isBranch: true },
    } });
    sessionFacade.agents.mockResolvedValue({
      revived: { labels: { branch: 'true' } },
      sealed: { labels: { branch: 'true', branchSealed: 'true' } },
      child: {},
    });
    await internal.handleSlash('/agent-transcript sealed');
    await expect(internal.handleSlash('/fold')).rejects.toThrow(/sealed/);
    await internal.handleSlash('/agent-transcript child');
    await expect(internal.handleSlash('/merge')).rejects.toThrow(/not a branch/);
    await internal.handleSlash('/agent-transcript revived');
    await internal.handleSlash('/merge');
    await internal.handleSlash('/branch main');
    await internal.handleSlash('/fold');
    expect(internal.client.foldBranch.mock.calls.map(([, body]) => body.branch_id)).toEqual(['revived', 'revived']);
  });

  async function gradedSession() {
    const { internal, tui, agentFacade, sessionFacade, filesFacade } = driver();
    let grades: TranscriptGradeSpec = {};
    let current!: (event: SessionViewSignal) => void;
    const view = sessionFacade.view;
    const subscribe = view.subscribe;
    view.subscribe = vi.fn<SessionViewFacade['subscribe']>((input, listener) => {
      current = listener;
      grades = input.transcriptGrades ?? {};
      return { ...subscribe(input, listener), setTranscriptGrades: (next) => { grades = next; } };
    });
    internal.client.klient['session'] = () => sessionFacade;
    Object.assign(internal.client, { listDurableIngress: async () => ({ ingress: [] }) });
    internal.startupOverridesPending = false;
    await internal.openSession('session-1');
    agentFacade.prompt.mockResolvedValue({ turn_id: 7 });
    return { internal, tui, agentFacade, sessionFacade, filesFacade, signal: (event: SessionViewSignal) => { current(event); },
      grade: (id: string) => gradeFor(grades, id) };
  }

  it('receives branch queue slots and shell-only ingress through the real controller', async () => {
    const { internal, tui, signal, sessionFacade } = await gradedSession();
    sessionFacade.agents.mockResolvedValue({ side: { labels: { branch: 'true' } } });
    await internal.handleSlash('/agent-transcript side');
    const queued = (promptId: string, queuePosition: number) => ({
      promptId, queuePosition, userMessageId: `m-${promptId}`, status: 'queued' as const,
      createdAt: '2026-01-01T00:00:00Z', content: [{ type: 'text' as const, text: promptId }],
    });
    signal({ type: 'transcript', generation: 0, event: {
      session_id: 'session-1', agent_id: 'side', type: 'transcript.reset', grade: 'delta',
      coverage: { kind: 'full', hasMoreOlder: false }, cursor: { epoch: 'epoch-1', seq: 1 },
      snapshot: {
        items: [], tasks: [], interactions: [], attachments: [], todos: [],
        prompts: [queued('before', 0), queued('after', 2)], meta: { modelSwitchQueuePositions: { op: 1 } },
      },
    } });
    const banner = () => plainText(internal.queueBanner.render(80).join('\n'));
    await vi.waitFor(() => { expect(banner()).toMatch(/before\n.*Model switch.*op\n.*after/u); });
    const receipt = {
      prompt_id: 'cold', user_message_id: 'm-cold', status: 'queued', created_at: '2026-01-01T00:00:00Z',
      content: [{ type: 'text', text: 'restored branch message' }],
    };
    internal.client.submitPrompt.mockResolvedValueOnce({ ...receipt, admission: 'restoring' });
    await internal.handleSlash('/queue restored branch message');
    expect(internal.client.submitPrompt).toHaveBeenCalledWith('session-1', expect.objectContaining({
      agent_id: 'side', delivery_mode: 'queue', prompt_id: expect.any(String),
    }));
    expect(banner()).toContain('restored branch message');
    internal.client.submitPrompt.mockResolvedValueOnce({ ...receipt, admission: 'held' });
    await internal.handleSlash('/queue restored branch message');
    expect(banner()).not.toContain('restored branch message');
    expect(transcriptText(tui)).toContain('restored branch message');
    await internal.handleSlash('/branch main');
    expect(transcriptText(tui)).not.toContain('restored branch message');
  });

  async function durableMedia(mode: 'Enter' | 'Ctrl+S' | 'queue' | 'main', admission: 'restoring' | 'held') {
    const { internal, tui, signal, grade, sessionFacade, filesFacade } = await gradedSession();
    const { controller } = internal;
    if (!(controller instanceof SessionController)) throw new Error('Expected a live controller');
    const agentId = mode === 'main' ? 'main' : 'side';
    if (agentId === 'side') {
      sessionFacade.agents.mockResolvedValue({ side: { labels: { branch: 'true' } } });
      await internal.handleSlash('/agent-transcript side');
      signal({ type: 'transcript', generation: 0, event: {
        type: 'transcript.reset', session_id: 'session-1', agent_id: 'side', grade: 'delta',
        coverage: { kind: 'full', hasMoreOlder: false }, cursor: { epoch: 'epoch-1', seq: 1 },
        snapshot: {
          items: [{ kind: 'turn', turnId: 't1', ordinal: 1, state: 'running', origin: { kind: 'user' }, steps: [] }],
          tasks: [], interactions: [], attachments: [], todos: [], prompts: [], meta: {},
        },
      } });
      await vi.waitFor(() => { expect(controller.getAgentState('side').busy).toBe(true); });
    }
    let receipt: PromptItem;
    const submitPrompt = vi.fn(async (_sessionId: string, body: PromptSubmission) => {
      receipt = {
        prompt_id: body.prompt_id!, user_message_id: body.prompt_id!, agent_id: body.agent_id, admission,
        status: 'queued', created_at: '2026-01-01T00:00:03Z', content: body.content,
      };
      return receipt;
    });
    Object.assign(internal.client, {
      submitPrompt, getDurableIngress: async () => receipt, listDurableIngress: async () => ({ ingress: [receipt] }),
    });
    const image = internal.imageAttachments.addImage(new Uint8Array(1024 * 1024), 'image/png', 1024, 1024, undefined, 'image-upload');
    internal.fileAttachments.set(1, { id: 1, fileId: 'file-upload', expiresAt: freshUploadExpiry(), sourcePath: 'input.txt',
      name: 'input.txt', mediaType: 'text/plain', size: 5, placeholder: '[file #1 input.txt]' });
    if (mode === 'queue') tui.state.appState.busySubmit = 'queue';
    tui.state.editor.setText(`inspect ${image.placeholder} [file #1 input.txt]`);
    tui.state.editor.handleInput(mode === 'Ctrl+S' ? '\u0013' : '\r');
    await vi.waitFor(() => { expect(controller.getDurableIngress()[0]).toMatchObject({ admission }); });
    const body = submitPrompt.mock.calls[0]![1];
    expect(body.admission).toBe('durable');
    expect(body.agent_id ?? 'main').toBe(agentId);
    expect(body.delivery_mode ?? 'queue').toBe(mode === 'main' || mode === 'queue' ? 'queue' : 'steer');
    expect(tui.state.editor.getText()).toBe('');
    const stored = internal.imageAttachments.get(image.id);
    expect(stored?.kind === 'image' ? stored.bytes.byteLength : 0).toBe(0);
    expect(internal.imageAttachments.size()).toBe(0);
    expect(internal.fileAttachments.size).toBe(0);
    const promptId = body.prompt_id!;
    const key = agentId === 'main' ? `prompt:session-1:${promptId}` : JSON.stringify(['session-1', agentId, promptId]);
    expect(internal.attachmentSettlementLeases.get(key)).toMatchObject({ agentId, promptId, settled: false });
    if (agentId === 'side') {
      await internal.handleSlash('/branch main');
      expect(grade('side')).toBe('delta');
    }
    expect(filesFacade.delete).not.toHaveBeenCalled();
    const publish = async (change: Partial<PromptItem>) => {
      receipt = { ...receipt, ...change };
      await controller.refreshDurableIngress();
      expect(controller.getDurableIngress()).toContainEqual(receipt);
    };
    const expectReleased = async () => {
      await vi.waitFor(() => { expect(internal.attachmentSettlementLeases.size).toBe(0); });
      expect(filesFacade.delete.mock.calls).toEqual([['image-upload'], ['file-upload']]);
      expect(grade('side')).toBe('off');
      await tui.stop();
    };
    return { controller, signal, filesFacade, promptId, publish, expectReleased };
  }

  it('hands durable media from busy Enter to the branch until its canonical steer completes', async () => {
    const { controller, signal, filesFacade, promptId, publish, expectReleased } = await durableMedia('Enter', 'restoring');
    await publish({ admission: 'admitted', status: 'running', delivery_state: 'steered' });
    expect(controller.getPendingSteers('side')[0]?.phase).toBe('waiting');
    expect(filesFacade.delete).not.toHaveBeenCalled();
    signal({ type: 'transcript', generation: 0, event: {
      type: 'transcript.ops', session_id: 'session-1', agent_id: 'side', cursor: { epoch: 'epoch-1', seq: 2 }, through_seq: 2,
      ops: [
        { op: 'prompt.upsert', prompt: { promptId, userMessageId: promptId, status: 'completed', createdAt: '2026-01-01T00:00:03Z',
          finishedAt: '2026-01-01T00:00:04Z', steeredAt: '2026-01-01T00:00:04Z' } },
        { op: 'step.upsert', turnId: 't1', step: { kind: 'step', stepId: 't1.1', turnId: 't1', ordinal: 1, state: 'running' } },
        { op: 'frame.upsert', turnId: 't1', stepId: 't1.1', frame: { kind: 'text', frameId: promptId, role: 'user', text: 'inspect',
          origin: { kind: 'user' }, part: { partId: promptId, messageId: promptId, revision: 0, provenance: { source: 'engine' } } } },
      ],
    } });
    await vi.waitFor(() => {
      expect(controller.getAgentState('side').blocks).toContainEqual(expect.objectContaining({ kind: 'user', turnId: 't1', userMessageId: promptId }));
    });
    await expectReleased();
  });

  it.each(['Enter', 'Ctrl+S', 'queue'] as const)('settles held durable media on branch-only cancellation after %s', async (mode) => {
    const { filesFacade, publish, expectReleased } = await durableMedia(mode, 'held');
    await publish({ agent_id: undefined, admission: 'cancelled' });
    expect(filesFacade.delete).not.toHaveBeenCalled();
    await publish({ agent_id: 'side', admission: 'cancelled' });
    await expectReleased();
  });

  it('settles ordinary main durable media on a delivery failure without a transcript block', async () => {
    const { publish, expectReleased } = await durableMedia('main', 'restoring');
    await publish({ admission: 'admitted', delivery_state: 'failed' });
    await expectReleased();
  });

  it('streams /btw through the real controller at delta grade and releases only the side view at turn end', async () => {
    const { internal, tui, signal, grade, sessionFacade } = await gradedSession();
    await internal.handleSlash('/agent-transcript parent');
    const done = internal.handleSlash('/btw check this');
    await vi.waitFor(() => expect(grade('branch-1')).toBe('delta'));
    expect(grade('parent')).toBe('delta');
    internal.client.createBranch.mockResolvedValueOnce({ agent_id: 'second' });
    const second = internal.handleSlash('/btw one more');
    await vi.waitFor(() => expect(grade('second')).toBe('delta'));
    await internal.handleInput('continue on the parent');
    expect(sessionFacade.view.subscribe).toHaveBeenCalledTimes(2);
    expect(grade('branch-1')).toBe('delta');
    expect(grade('second')).toBe('delta');
    expect(transcriptText(tui)).not.toContain('disconnected');
    const ids = { session_id: 'session-1', agent_id: 'branch-1' };
    const turn = { kind: 'turn', turnId: 't7', ordinal: 7, origin: { kind: 'user' } } as const;
    const step = { kind: 'step', stepId: 't7.1', turnId: 't7', ordinal: 1 } as const;
    signal({ type: 'transcript', generation: 0, event: {
      ...ids, type: 'transcript.reset', grade: 'delta', coverage: { kind: 'full', hasMoreOlder: false },
      cursor: { epoch: 'epoch-1', seq: 1 }, snapshot: {
        items: [{ ...turn, state: 'running', steps: [{ ...step, state: 'running', frames: [
          { kind: 'text', role: 'assistant', text: 'Side', frameId: 'reply' },
        ] }] }], tasks: [], interactions: [], attachments: [], todos: [], prompts: [], meta: {},
      },
    } });
    signal({ type: 'transcript', generation: 0, event: {
      ...ids, type: 'transcript.ops', cursor: { epoch: 'epoch-1', seq: 2 }, through_seq: 2,
      ops: filterOpsForGrade(grade('branch-1'), [{ op: 'append', offset: 4, text: ' answer',
        target: { type: 'frame', turnId: 't7', stepId: 't7.1', frameId: 'reply' } }]),
    } });
    await vi.waitFor(() => expect(transcriptText(tui)).toContain('Side answer'));
    signal({ type: 'transcript', generation: 0, event: {
      ...ids, type: 'transcript.ops', cursor: { epoch: 'epoch-1', seq: 3 }, through_seq: 3,
      ops: [{ op: 'step.upsert', turnId: 't7', step: { ...step, state: 'completed' } },
        { op: 'turn.upsert', turn: { ...turn, state: 'completed', endedAt: '2026-01-01T00:01:00Z' } }],
    } });
    await done;
    expect(transcriptText(tui)).toContain('Side answer');
    expect(grade('branch-1')).toBe('off');
    expect(grade('parent')).toBe('delta');
    expect(grade('second')).toBe('delta');
    signal({ type: 'status', status: 'closed', generation: 0, detail: 'Connection lost' });
    await second;
    expect(grade('second')).toBe('off');
    expect(transcriptText(tui)).toContain('Connection lost');
    await tui.stop();
  });

  it('drops /btw demand on session-view disconnect without waiting for a terminal frame', async () => {
    const { internal, tui, signal, grade } = await gradedSession();
    const done = internal.handleSlash('/btw disconnected');
    await vi.waitFor(() => expect(grade('branch-1')).toBe('delta'));
    signal({ type: 'status', status: 'closed', detail: 'Socket closed', generation: 0 });
    await done;
    expect(grade('branch-1')).toBe('off');
    expect(transcriptText(tui)).toContain('Socket closed');
    await tui.stop();
  });

  it('refuses /btw after a nonrecoverable protocol error and releases active questions', async () => {
    const { internal, tui, signal, grade } = await gradedSession();
    const release = vi.spyOn(internal.controller, 'releaseAgentView');
    const started = internal.handleSlash('/btw active');
    await vi.waitFor(() => expect(grade('branch-1')).toBe('delta'));
    signal({ type: 'protocolError', generation: 0, recoverable: false, detail: 'Invalid view' });
    await started;
    expect(release).toHaveBeenCalledOnce();
    expect(transcriptText(tui)).toContain('Invalid view');
    tui.state.editor.onSubmit?.('/btw unavailable');
    await vi.waitFor(() => expect(internal.showStatus).toHaveBeenCalledWith(expect.stringContaining('Invalid view'), 'error'));
    expect(internal.client.createBranch).toHaveBeenCalledOnce();
    await tui.stop();
  });

  it('ends /btw on a terminal shell resync failure without a child error', async () => {
    const { internal, tui, grade, sessionFacade } = await gradedSession();
    await internal.handleSlash('/agent-transcript parent');
    const done = internal.handleSlash('/btw active');
    await vi.waitFor(() => expect(grade('branch-1')).toBe('delta'));
    vi.mocked(sessionFacade.view.snapshot).mockRejectedValueOnce(new ApiError({ code: 404, msg: 'Session removed', data: null }));
    await internal.handleInput('trigger resync');
    await vi.waitFor(() => expect(grade('branch-1')).toBe('off'));
    await done;
    expect(transcriptText(tui)).toContain('Session removed');
    await tui.stop();
  });

  it.each(['native', 'external'])('aborts the actual %s /btw executor without a hydrated forest', async (executor) => {
    const { internal, tui, grade, sessionFacade, agentFacade } = await gradedSession();
    sessionFacade.getAgentExecutor.mockResolvedValue(executor);
    const done = internal.handleSlash('/btw active');
    await vi.waitFor(() => expect(grade('branch-1')).toBe('delta'));
    if (executor === 'native') await internal.handleSlash('/stop');
    else tui.state.editor.onEscape?.();
    await done;
    const external = executor !== 'native';
    await vi.waitFor(() => expect(external ? agentFacade.cancelExecution : agentFacade.cancel).toHaveBeenCalledOnce());
    expect(external ? agentFacade.cancel : agentFacade.cancelExecution).not.toHaveBeenCalled();
    expect(sessionFacade.agent).toHaveBeenLastCalledWith('branch-1');
    expect(grade('branch-1')).toBe('off');
    await tui.stop();
  });

  it.each(['error', 'stop', 'switch', 'close'])('releases the /btw view on %s even with a pending launch', async (exit) => {
    const { internal, tui, agentFacade, controller } = driver();
    const launch = Promise.withResolvers<{ turn_id: number }>();
    agentFacade.prompt.mockReturnValue(launch.promise);
    const done = internal.handleSlash('/btw question');
    await vi.waitFor(() => expect(agentFacade.prompt).toHaveBeenCalledOnce());
    const view = controller.retainAgentView.mock.calls[0]?.[0];
    expect(view).toBeTruthy();
    if (exit === 'error') {
      launch.reject(new Error('Launch failed'));
      await expect(done).rejects.toThrow('Launch failed');
    } else {
      if (exit === 'switch') await internal.openSession('session-2');
      if (exit === 'close') await tui.stop();
      if (exit === 'stop') {
        await internal.handleSlash('/stop');
        expect(agentFacade.cancel).toHaveBeenCalledOnce();
        expect(controller.abortActive).not.toHaveBeenCalled();
      }
      await done;
      launch.resolve({ turn_id: 7 });
    }
    expect(controller.releaseAgentView.mock.calls).toEqual([[view]]);
  });

  it.each([undefined, null])('reports an error when /btw branch prompt returns %s without forking a top-level session', async (result) => {
    const { internal, agentFacade, sessionFacade } = driver();
    agentFacade.prompt.mockResolvedValue(result as never);

    await internal.handleSlash('/btw check this');

    expect(internal.client.createBranch).toHaveBeenCalledWith('session-1', {
      parent_agent_id: 'main',
      seed: 'verbatim',
      tools_locked: true,
      title: 'btw · check this',
    });
    expect(sessionFacade.fork).not.toHaveBeenCalled();
    expect(internal.showStatus).toHaveBeenCalledWith('Side branch branch-1 did not start.', 'error');
    expect(internal.sideControllers).toHaveLength(0);
    expect(internal.controller.releaseAgentView).toHaveBeenCalledWith(internal.controller.retainAgentView.mock.calls[0]?.[0]);
  });

  it('opens an interactive /branch, routes editor input to that branch, and folds back via /merge', async () => {
    const { internal, controller, sessionFacade } = driver();

    sessionFacade.agents.mockResolvedValue({ 'branch-1': { labels: { branch: 'true' } } });
    controller.getForest.mockReturnValue({ byId: { 'branch-1': { isBranch: true } } });
    await internal.handleSlash('/branch inspect build');

    expect(internal.client.createBranch).toHaveBeenCalledWith('session-1', {
      parent_agent_id: 'main',
      seed: 'fresh',
      tools_locked: false,
      title: 'inspect build',
      task: 'inspect build',
    });
    expect(controller.setFocusedAgent).toHaveBeenCalledWith('branch-1');

    await internal.handleInput('follow-up on branch');
    expect(controller.sendPrompt).toHaveBeenCalledWith(expect.objectContaining({
      agentId: 'branch-1', text: 'follow-up on branch',
    }));
    expect(internal.client.submitPrompt).not.toHaveBeenCalled();

    await internal.handleSlash('/merge concise takeaway');
    expect(internal.client.foldBranch).toHaveBeenCalledWith('session-1', {
      branch_id: 'branch-1',
      summary: 'concise takeaway',
      done: true,
    });
    expect(controller.setFocusedAgent).toHaveBeenLastCalledWith('main');
    expect(internal.showStatus).toHaveBeenLastCalledWith('Merged branch-1 into main.');
  });

  it('steers ordinary input into an active goal', async () => {
    const { internal, controller, controllerState, agentFacade } = driver();
    controllerState.goal = { status: 'active' };

    await internal.handleInput('Use the focused regression test');

    expect(agentFacade.steer).toHaveBeenCalledWith({
      input: [{ type: 'text', text: 'Use the focused regression test' }],
    });
    expect(controller.sendPrompt).not.toHaveBeenCalled();
    expect(controller.resync).toHaveBeenCalledOnce();
  });

  it('keeps active-goal media until the steered turn settles', async () => {
    const { internal, controllerState, agentFacade, filesFacade } = driver();
    controllerState.goal = { status: 'active' };
    agentFacade.steer.mockResolvedValue({ turn_id: 42 });
    const image = internal.imageAttachments.addImage(
      new Uint8Array([1, 2, 3]),
      'image/png',
      1,
      1,
      undefined,
      'steer-image-upload',
    );

    await internal.handleInput(`steer ${image.placeholder}`);
    expect(filesFacade.delete).not.toHaveBeenCalled();

    controllerState.turnTail = { turnId: '42' };
    internal.settleAttachmentLeases(controllerState);
    await vi.waitFor(() => {
      expect(filesFacade.delete).toHaveBeenCalledWith('steer-image-upload');
    });
  });

  it.each([undefined, null])(
    'retains steered media to bounded expiry when the launch result is %s',
    async (result) => {
      const { internal, controller, controllerState, agentFacade, filesFacade } = driver();
      controllerState.goal = { status: 'active' };
      agentFacade.steer.mockResolvedValue(result as never);
      const image = internal.imageAttachments.addImage(
        new Uint8Array([1, 2, 3]),
        'image/png',
        1,
        1,
        undefined,
        'unidentified-steer-upload',
      );

      await internal.handleInput(`steer ${image.placeholder}`);

      expect(controller.resync).toHaveBeenCalledOnce();
      expect(internal.imageAttachments.get(image.id)).toBeUndefined();
      expect(filesFacade.delete).not.toHaveBeenCalledWith('unidentified-steer-upload');
    },
  );

  it('records server upload expiry for pasted images and videos', async () => {
    const { internal, filesFacade } = driver();
    const readClipboardMedia = vi.spyOn(clipboardImage, 'readClipboardMedia');
    const imageExpiry = Date.now() + 10 * 60_000;
    const videoExpiry = Date.now() + 20 * 60_000;
    const imageBytes = new Uint8Array(
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        'base64',
      ),
    );
    readClipboardMedia.mockResolvedValueOnce({
      kind: 'image',
      bytes: imageBytes,
      mimeType: 'image/png',
    });
    filesFacade.save.mockResolvedValueOnce(uploadMeta('pasted-image-upload', imageExpiry));

    try {
      await internal.handleClipboardPaste();
      await internal.imageAttachments.get(1)?.pending;
      expect(internal.imageAttachments.get(1)?.fileExpiresAt).toBe(imageExpiry);

      readClipboardMedia.mockResolvedValueOnce({
        kind: 'video',
        mimeType: 'video/mp4',
        filename: 'sample.mp4',
        sourcePath: resolve(process.cwd(), 'package.json'),
      });
      filesFacade.save.mockResolvedValueOnce(uploadMeta('pasted-video-upload', videoExpiry));
      await internal.handleClipboardPaste();
      await internal.imageAttachments.get(2)?.pending;
      expect(internal.imageAttachments.get(2)?.fileExpiresAt).toBe(videoExpiry);
    } finally {
      readClipboardMedia.mockRestore();
    }
  });

  it('deduplicates concurrent cleanup ownership for the same invalid upload id', async () => {
    const { internal, filesFacade } = driver();
    let resolveDelete!: () => void;
    filesFacade.delete.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        resolveDelete = resolve;
      }),
    );

    const first = internal.ownInvalidUpload('shared-invalid-upload');
    const second = internal.ownInvalidUpload('shared-invalid-upload');
    expect(filesFacade.delete).toHaveBeenCalledOnce();
    expect(internal.invalidUploadCleanups.size).toBe(1);

    resolveDelete();
    await Promise.all([first, second]);
    expect(internal.invalidUploadCleanups.size).toBe(0);
  });

  it('owns and retries expiry-less initial image cleanup until deletion succeeds', async () => {
    vi.useFakeTimers();
    const { internal, filesFacade } = driver();
    const readClipboardMedia = vi.spyOn(clipboardImage, 'readClipboardMedia');
    readClipboardMedia.mockResolvedValueOnce({
      kind: 'image',
      bytes: new Uint8Array(
        Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
          'base64',
        ),
      ),
      mimeType: 'image/png',
    });
    filesFacade.save.mockResolvedValueOnce({ id: 'expiry-less-image' } as never);
    filesFacade.delete.mockRejectedValueOnce(new Error('delete failed'));

    try {
      await internal.handleClipboardPaste();
      await internal.imageAttachments.get(1)?.pending;
      expect(internal.invalidUploadCleanups.has('expiry-less-image')).toBe(true);
      expect(filesFacade.delete).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(250);
      expect(filesFacade.delete).toHaveBeenCalledTimes(2);
      expect(internal.invalidUploadCleanups.has('expiry-less-image')).toBe(false);
    } finally {
      readClipboardMedia.mockRestore();
      vi.useRealTimers();
    }
  });

  it('owns and retries expiry-less initial video cleanup until deletion succeeds', async () => {
    vi.useFakeTimers();
    const { internal, filesFacade } = driver();
    const readClipboardMedia = vi.spyOn(clipboardImage, 'readClipboardMedia');
    readClipboardMedia.mockResolvedValueOnce({
      kind: 'video',
      mimeType: 'video/mp4',
      filename: 'sample.mp4',
      sourcePath: resolve(process.cwd(), 'package.json'),
    });
    filesFacade.save.mockResolvedValueOnce({ id: 'expiry-less-video' } as never);
    filesFacade.delete.mockRejectedValueOnce(new Error('delete failed'));

    try {
      await internal.handleClipboardPaste();
      await internal.imageAttachments.get(1)?.pending;
      expect(internal.invalidUploadCleanups.has('expiry-less-video')).toBe(true);

      await vi.advanceTimersByTimeAsync(250);
      expect(filesFacade.delete).toHaveBeenCalledTimes(2);
      expect(internal.invalidUploadCleanups.has('expiry-less-video')).toBe(false);
    } finally {
      readClipboardMedia.mockRestore();
      vi.useRealTimers();
    }
  });

  it('owns and retries expiry-less ordinary file cleanup until deletion succeeds', async () => {
    vi.useFakeTimers();
    try {
      const { internal, filesFacade } = driver();
      filesFacade.save.mockResolvedValueOnce({ id: 'expiry-less-file' } as never);
      filesFacade.delete.mockRejectedValueOnce(new Error('delete failed'));

      await expect(
        internal.handleSlash(`/attach ${resolve(process.cwd(), 'package.json')}`),
      ).rejects.toThrow('Attachment upload did not include an expiry');
      expect(internal.invalidUploadCleanups.has('expiry-less-file')).toBe(true);

      await vi.advanceTimersByTimeAsync(250);
      expect(filesFacade.delete).toHaveBeenCalledTimes(2);
      expect(internal.invalidUploadCleanups.has('expiry-less-file')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries persistent invalid-upload cleanup during dispose and reports failure', async () => {
    const { tui, internal, filesFacade, klientClose } = driver();
    filesFacade.save.mockResolvedValueOnce({ id: 'persistent-invalid-upload' } as never);
    filesFacade.delete.mockRejectedValue(new Error('delete unavailable'));

    await expect(
      internal.handleSlash(`/attach ${resolve(process.cwd(), 'package.json')}`),
    ).rejects.toThrow('Attachment upload did not include an expiry');
    expect(internal.invalidUploadCleanups.has('persistent-invalid-upload')).toBe(true);

    await expect(tui.close()).rejects.toThrow('Failed to clean up invalid attachment uploads');

    expect(filesFacade.delete).toHaveBeenCalledTimes(2);
    expect(internal.invalidUploadCleanups.has('persistent-invalid-upload')).toBe(true);
    expect(klientClose).toHaveBeenCalledOnce();
  });

  it('uploads local files and sends real file content parts', async () => {
    const { tui, internal, controller, controllerState, filesFacade } = driver();
    const path = resolve(process.cwd(), 'package.json');
    const uploadExpiry = freshUploadExpiry();
    filesFacade.save.mockResolvedValueOnce(uploadMeta('file-1', uploadExpiry));

    await internal.handleSlash(`/attach ${path}`);
    expect(internal.fileAttachments.get(1)?.expiresAt).toBe(uploadExpiry);
    const draft = tui.state.editor.getText();
    await internal.handleInput(`inspect ${draft}`);

    expect(filesFacade.save).toHaveBeenCalledWith(
      expect.objectContaining({
        filename: 'package.json',
        mimeType: 'application/json',
        expiresInSec: MEDIA_STAGING_TTL_SECONDS,
      }),
    );
    expect(draft).toContain('[file #1 package.json]');
    expect(controller.sendPrompt).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.arrayContaining([
          expect.objectContaining({ type: 'file', file_id: 'file-1', name: 'package.json' }),
        ]),
      }),
    );
    expect(filesFacade.delete).not.toHaveBeenCalledWith('file-1');

    controllerState.blocks = [{ kind: 'user', promptId: 'prompt-1' }];
    internal.settleAttachmentLeases(controllerState);
    await vi.waitFor(() => {
      expect(filesFacade.delete).toHaveBeenCalledWith('file-1');
    });
  });

  it('refreshes an expired file from its retained source path', async () => {
    const { tui, internal, controller, filesFacade } = driver();
    const path = resolve(process.cwd(), 'package.json');
    await internal.handleSlash(`/attach ${path}`);
    const attachment = internal.fileAttachments.get(1)!;
    attachment.expiresAt = Date.now() - 1;
    const refreshedExpiry = Date.now() + 20 * 60_000;
    filesFacade.save.mockResolvedValueOnce(uploadMeta('fresh-file-upload', refreshedExpiry));

    await internal.handleInput(`inspect ${tui.state.editor.getText()}`);

    expect(controller.sendPrompt).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.arrayContaining([
          expect.objectContaining({ type: 'file', file_id: 'fresh-file-upload' }),
        ]),
      }),
    );
    expect(filesFacade.delete).toHaveBeenCalledWith('file-1');
    expect([...internal.attachmentSettlementLeases.values()][0]?.deadlineAt).toBe(refreshedExpiry);
  });

  it('retains an expired image draft after refresh failure and retries with a new upload', async () => {
    const { internal, controller, filesFacade } = driver();
    const image = internal.imageAttachments.addImage(
      new Uint8Array([1, 2, 3]),
      'image/png',
      1,
      1,
      undefined,
      'expired-image-upload',
      Date.now() - 1,
    );
    filesFacade.save.mockRejectedValueOnce(new Error('refresh unavailable'));

    await expect(internal.handleInput(`inspect ${image.placeholder}`)).rejects.toThrow(
      'Attachment refresh failed',
    );
    expect(controller.sendPrompt).not.toHaveBeenCalled();
    expect(internal.imageAttachments.get(image.id)).toBe(image);
    expect(image.fileId).toBeUndefined();

    const refreshedExpiry = Date.now() + 10 * 60_000;
    filesFacade.save.mockResolvedValueOnce(uploadMeta('fresh-image-upload', refreshedExpiry));
    await internal.handleInput(`inspect ${image.placeholder}`);

    expect(controller.sendPrompt).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.arrayContaining([
          { type: 'image', source: { kind: 'file', file_id: 'fresh-image-upload' } },
        ]),
      }),
    );
    expect(controller.sendPrompt).not.toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.arrayContaining([
          { type: 'image', source: { kind: 'file', file_id: 'expired-image-upload' } },
        ]),
      }),
    );
    expect([...internal.attachmentSettlementLeases.values()][0]?.deadlineAt).toBe(refreshedExpiry);
  });

  it('keeps ownership when refresh cleanup initially fails, then retries deletion', async () => {
    vi.useFakeTimers();
    try {
      const { internal, controller, filesFacade } = driver();
      const image = internal.imageAttachments.addImage(
        new Uint8Array([1, 2, 3]),
        'image/png',
        1,
        1,
        undefined,
        'expired-image-upload',
        Date.now() - 1,
      );
      filesFacade.save.mockResolvedValueOnce({ id: 'expiry-less-refresh' } as never);
      filesFacade.delete.mockRejectedValueOnce(new Error('delete failed'));

      await expect(internal.handleInput(`inspect ${image.placeholder}`)).rejects.toThrow(
        'The refreshed upload did not include an expiry',
      );
      expect(controller.sendPrompt).not.toHaveBeenCalled();
      expect(internal.invalidUploadCleanups.has('expiry-less-refresh')).toBe(true);

      await vi.advanceTimersByTimeAsync(250);
      expect(filesFacade.delete).toHaveBeenCalledTimes(2);
      expect(internal.invalidUploadCleanups.has('expiry-less-refresh')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('refreshes an expired video from its retained source path', async () => {
    const { internal, controller, filesFacade } = driver();
    const sourcePath = resolve(process.cwd(), 'package.json');
    const video = internal.imageAttachments.addVideo('video/mp4', sourcePath, 'sample.mp4');
    video.fileId = 'expired-video-upload';
    video.fileExpiresAt = Date.now() - 1;
    const refreshedExpiry = Date.now() + 15 * 60_000;
    filesFacade.save.mockResolvedValueOnce(uploadMeta('fresh-video-upload', refreshedExpiry));

    await internal.handleInput(`inspect ${video.placeholder}`);

    expect(filesFacade.save).toHaveBeenCalledWith(
      expect.objectContaining({ filename: 'sample.mp4', mimeType: 'video/mp4' }),
    );
    expect(controller.sendPrompt).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.arrayContaining([
          { type: 'video', source: { kind: 'file', file_id: 'fresh-video-upload' } },
        ]),
      }),
    );
    expect(filesFacade.delete).toHaveBeenCalledWith('expired-video-upload');
    expect([...internal.attachmentSettlementLeases.values()][0]?.deadlineAt).toBe(refreshedExpiry);
  });

  it('caps a multi-attachment settlement at the earliest real upload expiry', async () => {
    const { internal } = driver();
    const earliestExpiry = Date.now() + 5 * 60_000;
    const laterExpiry = Date.now() + 10 * 60_000;
    const first = internal.imageAttachments.addImage(
      new Uint8Array([1]),
      'image/png',
      1,
      1,
      undefined,
      'first-image-upload',
      earliestExpiry,
    );
    const second = internal.imageAttachments.addImage(
      new Uint8Array([2]),
      'image/png',
      1,
      1,
      undefined,
      'second-image-upload',
      laterExpiry,
    );

    await internal.handleInput(`compare ${first.placeholder} ${second.placeholder}`);

    expect([...internal.attachmentSettlementLeases.values()][0]?.deadlineAt).toBe(earliestExpiry);
  });

  it('keeps uploaded media until the accepted prompt settles', async () => {
    const { internal, controller, controllerState, filesFacade } = driver();
    const image = internal.imageAttachments.addImage(
      new Uint8Array([1, 2, 3]),
      'image/png',
      1,
      1,
      undefined,
      'image-upload-1',
    );
    controller.sendPrompt.mockImplementation(async () => {
      controllerState.activePromptId = 'prompt-image';
      controllerState.blocks = [{
        kind: 'user',
        promptId: 'prompt-image',
        promptStatus: 'running',
      }];
      return {
        prompt_id: 'prompt-image',
        user_message_id: 'user-image',
        status: 'running',
        content: [{ type: 'text', text: 'inspect image' }],
        created_at: '2026-01-01T00:00:00.000Z',
      };
    });

    await internal.handleInput(`inspect ${image.placeholder}`);
    expect(filesFacade.delete).not.toHaveBeenCalled();

    controllerState.version += 1;
    controllerState.activePromptId = undefined;
    controllerState.blocks = [{ kind: 'user', promptId: 'prompt-image' }];
    internal.settleAttachmentLeases(controllerState);

    await vi.waitFor(() => {
      expect(filesFacade.delete).toHaveBeenCalledWith('image-upload-1');
    });
  });

  it('retries settled media deletion with bounded backoff during normal runtime', async () => {
    vi.useFakeTimers();
    try {
      const { internal, controller, controllerState, filesFacade } = driver();
      filesFacade.delete
        .mockRejectedValueOnce(new Error('delete failed once'))
        .mockRejectedValueOnce(new Error('delete failed twice'))
        .mockResolvedValueOnce(undefined);
      const image = internal.imageAttachments.addImage(
        new Uint8Array([1, 2, 3]),
        'image/png',
        1,
        1,
        undefined,
        'retry-image-upload',
      );
      controller.sendPrompt.mockResolvedValue({
        prompt_id: 'retry-image-prompt',
        user_message_id: 'retry-image-user',
        status: 'running',
        content: [{ type: 'text', text: 'inspect image' }],
        created_at: '2026-01-01T00:00:00.000Z',
      });

      await internal.handleInput(`inspect ${image.placeholder}`);
      controllerState.blocks = [{ kind: 'user', promptId: 'retry-image-prompt' }];
      internal.settleAttachmentLeases(controllerState);
      await Promise.resolve();
      await Promise.resolve();
      expect(filesFacade.delete).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(249);
      expect(filesFacade.delete).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(filesFacade.delete).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(499);
      expect(filesFacade.delete).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(filesFacade.delete).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps tracking media settlement after switching sessions', async () => {
    const { internal, controller, controllerState, emitController, filesFacade } = driver();
    const image = internal.imageAttachments.addImage(
      new Uint8Array([1, 2, 3]),
      'image/png',
      1,
      1,
      undefined,
      'switched-image-upload',
    );
    controller.sendPrompt.mockImplementation(async () => {
      controllerState.activePromptId = 'switched-image-prompt';
      return {
        prompt_id: 'switched-image-prompt',
        user_message_id: 'switched-image-user',
        status: 'running',
        content: [{ type: 'text', text: 'inspect image' }],
        created_at: '2026-01-01T00:00:00.000Z',
      };
    });

    await internal.handleInput(`inspect ${image.placeholder}`);
    internal.startupOverridesPending = false;
    await internal.openSession('session-2');
    expect(controller.close).not.toHaveBeenCalled();

    controllerState.version += 1;
    controllerState.activePromptId = undefined;
    emitController();
    expect(filesFacade.delete).not.toHaveBeenCalled();
    expect(controller.close).not.toHaveBeenCalled();

    controllerState.blocks = [{ kind: 'user', promptId: 'switched-image-prompt' }];
    emitController();
    await vi.waitFor(() => {
      expect(filesFacade.delete).toHaveBeenCalledWith('switched-image-upload');
    });
    expect(controller.close).toHaveBeenCalledOnce();
  });

  it('closes a retained settlement controller at the media TTL when no terminal arrives', async () => {
    vi.useFakeTimers();
    try {
      const { internal, controller, controllerState, filesFacade } = driver();
      const image = internal.imageAttachments.addImage(
        new Uint8Array([1, 2, 3]),
        'image/png',
        1,
        1,
        undefined,
        'never-settled-image-upload',
      );
      controller.sendPrompt.mockImplementation(async () => {
        controllerState.activePromptId = 'never-settled-prompt';
        return {
          prompt_id: 'never-settled-prompt',
          user_message_id: 'never-settled-user',
          status: 'running',
          content: [{ type: 'text', text: 'inspect image' }],
          created_at: '2026-01-01T00:00:00.000Z',
        };
      });

      await internal.handleInput(`inspect ${image.placeholder}`);
      internal.startupOverridesPending = false;
      await internal.openSession('session-2');
      await vi.advanceTimersByTimeAsync(MEDIA_STAGING_TTL_SECONDS * 1_000);

      expect(controller.close).toHaveBeenCalledOnce();
      expect(internal.sideControllers.has(controller as never)).toBe(false);
      expect(filesFacade.delete).not.toHaveBeenCalledWith('never-settled-image-upload');
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not delete media handed to an active prompt when the TUI closes', async () => {
    const { tui, internal, controller, controllerState, filesFacade } = driver();
    const image = internal.imageAttachments.addImage(
      new Uint8Array([1, 2, 3]),
      'image/png',
      1,
      1,
      undefined,
      'active-image-upload',
    );
    controller.sendPrompt.mockImplementation(async () => {
      controllerState.activePromptId = 'active-image-prompt';
      controllerState.blocks = [{
        kind: 'user',
        promptId: 'active-image-prompt',
        promptStatus: 'running',
      }];
      return {
        prompt_id: 'active-image-prompt',
        user_message_id: 'active-image-user',
        status: 'running',
        content: [{ type: 'text', text: 'inspect image' }],
        created_at: '2026-01-01T00:00:00.000Z',
      };
    });

    await internal.handleInput(`inspect ${image.placeholder}`);
    await tui.close();

    expect(filesFacade.delete).not.toHaveBeenCalledWith('active-image-upload');
  });

  it('puts a draft back when sending fails, but not once the daemon accepted it', async () => {
    const { tui, internal, controller } = driver();
    const editor = tui.state.editor;
    controller.sendPrompt.mockRejectedValueOnce(new Error('fetch failed'));
    editor.setText('a long instruction that took a minute to write');
    editor.handleInput('\r');
    await vi.waitFor(() => expect(internal.showStatus).toHaveBeenCalledWith('fetch failed', 'error'));
    expect(editor.getText()).toBe('a long instruction that took a minute to write');

    // Accepted by the daemon, then a follow-up resync failed: restoring the
    // draft here would invite a duplicate send.
    const image = internal.imageAttachments.addImage(Buffer.from('image'), 'image/png', 2, 2, undefined, 'file-image');
    controller.resync.mockRejectedValueOnce(new Error('resync offline'));
    editor.setText(`look ${image.placeholder}`);
    editor.handleInput('\r');
    await vi.waitFor(() => expect(internal.showStatus).toHaveBeenCalledWith('resync offline', 'error'));
    expect(controller.sendPrompt).toHaveBeenCalledTimes(2);
    expect(editor.getText()).toBe('');
  });

  it('retains staged attachments after a failed send so the draft can retry', async () => {
    const { tui, internal, controller, filesFacade } = driver();
    const path = resolve(process.cwd(), 'package.json');
    controller.sendPrompt.mockRejectedValue(new Error('send failed'));

    await internal.handleSlash(`/attach ${path}`);
    const draft = tui.state.editor.getText();
    await expect(internal.handleInput(`inspect ${draft}`)).rejects.toThrow('send failed');

    expect(filesFacade.delete).not.toHaveBeenCalled();
  });

  it('aborts an active prompt instead of exiting on Ctrl-C', async () => {
    const { internal, controller, controllerState } = driver();
    controllerState.busy = true;

    await internal.handleInterrupt('ctrl-c');

    expect(controller.abortActive).toHaveBeenCalledOnce();
  });

  it('restores interrupted prompt text into drafts and avoids overwriting a shell command', async () => {
    const { tui, internal } = driver();
    internal.startupOverridesPending = false;
    const abortPrompt = vi.spyOn(internal.client, 'abortPrompt').mockResolvedValue({ aborted: true, at_seq: 2 } as never);
    await internal.openSession('session-1');
    const controller = internal.controller as unknown as SessionController;
    const editor = tui.state.editor;
    let seq = 0;
    const interrupt = async (promptId: string, text: string) => {
      seq += 1;
      const turnId = `turn-${promptId}`;
      const userMessageId = `user-${promptId}`;
      controller.handleTranscript({
        type: 'transcript.reset',
        session_id: 'session-1',
        agent_id: 'main',
        snapshot: {
          items: [{
            kind: 'turn',
            turnId,
            ordinal: seq,
            state: 'running',
            origin: { kind: 'user', payload: { promptId, userMessageId } },
            prompt: text,
            startedAt: '2026-01-01T00:00:00.000Z',
            steps: [{ kind: 'step', stepId: `${turnId}.1`, turnId, ordinal: 1, state: 'running', frames: [] }],
          }],
          tasks: [],
          interactions: [],
          attachments: [],
          todos: [],
          prompts: [{
            promptId,
            status: 'running',
            userMessageId,
            content: [{ type: 'text', text }],
            createdAt: '2026-01-01T00:00:00.000Z',
          }],
          meta: { activity: 'turn' },
          hasMoreOlder: false,
        },
        grade: 'delta',
        coverage: { kind: 'full', hasMoreOlder: false },
        cursor: { seq, epoch: 'epoch-1' },
      } as never);
      await controller.abortActive();
    };

    editor.setText('');
    await interrupt('prompt-empty', 'interrupted with no draft');
    expect(editor.getText()).toBe('interrupted with no draft');
    expect(internal.showStatus).toHaveBeenLastCalledWith('Your message is back in the input box.', { transient: true });

    editor.setText('keep my follow-up');
    await interrupt('prompt-merge', 'interrupted prompt');
    expect(editor.getText()).toBe('keep my follow-up\n\ninterrupted prompt');

    const largePaste = Array.from({ length: 15 }, (_, index) => `large pasted line ${String(index + 1)}`).join('\n');
    editor.setText('');
    editor.handleInput(`\u001B[200~${largePaste}\u001B[201~`);
    expect(editor.getText()).toMatch(/\[paste #\d+/);
    await interrupt('prompt-paste', 'interrupted after the paste');
    expect(editor.getText()).toContain('[paste #');
    expect(editor.getExpandedText()).toBe(`${largePaste}\n\ninterrupted after the paste`);

    editor.setInputMode('bash');
    editor.setText('');
    await interrupt('prompt-shell-empty', 'restore into prompt mode');
    expect(editor.inputMode).toBe('prompt');
    expect(editor.getText()).toBe('restore into prompt mode');

    editor.setInputMode('bash');
    editor.setText('echo keep this');
    await interrupt('prompt-shell-draft', 'do not overwrite shell input');
    expect(editor.inputMode).toBe('bash');
    expect(editor.getText()).toBe('echo keep this');
    expect(internal.showStatus).toHaveBeenLastCalledWith(
      'Your message was not put back; press ↑ to recall it.',
      { transient: true },
    );
    expect(abortPrompt).toHaveBeenCalledTimes(5);
    await tui.close();
  });

  describe('Esc, Ctrl-C and Ctrl-D typed into the input box', () => {
    const ESC = '\u001B';
    const CTRL_C = '\u0003';
    const CTRL_D = '\u0004';
    const UP = '\u001B[A';

    function keys() {
      const setup = driver();
      const stop = vi.spyOn(setup.tui, 'stop').mockResolvedValue(undefined);
      vi.spyOn(setup.tui.state.ui, 'requestRender').mockImplementation(() => {});
      const editor = setup.tui.state.editor;
      return { ...setup, stop, editor, hint: () => setup.tui.state.footer.getTransientHint() };
    }

    it('interrupts a running turn at once when the input box is empty', () => {
      const { controller, controllerState, editor } = keys();
      controllerState.busy = true;
      editor.handleInput(ESC);
      expect(controller.abortActive).toHaveBeenCalledOnce();
    });

    it('asks for a second Esc before interrupting over a draft, and keeps the draft', () => {
      const { controller, controllerState, editor, hint } = keys();
      controllerState.busy = true;
      editor.setText('half typed draft');

      editor.handleInput(ESC);
      expect(controller.abortActive).not.toHaveBeenCalled();
      expect(hint()).toBe('Press Esc again to interrupt');

      editor.handleInput(ESC);
      expect(controller.abortActive).toHaveBeenCalledOnce();
      expect(editor.getText()).toBe('half typed draft');
      expect(hint()).toBeNull();
    });

    it('disarms the pending interrupt on any other key', () => {
      const { controller, controllerState, editor, hint } = keys();
      controllerState.busy = true;
      editor.setText('draft');
      editor.handleInput(ESC);
      editor.handleInput('x');
      expect(hint()).toBeNull();
      editor.handleInput(ESC);
      expect(controller.abortActive).not.toHaveBeenCalled();
      expect(editor.getText()).toBe('draftx');
    });

    it('does nothing on Esc while idle', () => {
      const { controller, editor, hint } = keys();
      editor.setText('draft');
      editor.handleInput(ESC);
      editor.handleInput(ESC);
      expect(controller.abortActive).not.toHaveBeenCalled();
      expect(editor.getText()).toBe('draft');
      expect(hint()).toBeNull();
    });

    it('leaves history browsing with Esc and restores the earlier draft instead of interrupting', () => {
      const { controller, controllerState, editor } = keys();
      editor.addToHistory('older prompt');
      controllerState.busy = true;
      editor.setText('my draft');
      editor.handleInput(UP);
      editor.handleInput(UP);
      expect(editor.getText()).toBe('older prompt');
      editor.handleInput(ESC);
      expect(editor.getText()).toBe('my draft');
      expect(controller.abortActive).not.toHaveBeenCalled();
    });

    it('clears a draft with Ctrl-C without arming exit, then exits on two presses over an empty input', () => {
      const { controller, editor, stop, hint } = keys();
      editor.setText('draft');
      editor.handleInput(CTRL_C);
      expect(editor.getText()).toBe('');
      expect(hint()).toBe('Ctrl+- to restore');
      editor.handleInput(CTRL_C);
      expect(hint()).toBe('Press Ctrl+C again to exit');
      expect(stop).not.toHaveBeenCalled();
      editor.handleInput(CTRL_C);
      expect(stop).toHaveBeenCalledOnce();
      expect(controller.abortActive).not.toHaveBeenCalled();
    });

    it('clears a draft and then interrupts with Ctrl-C while a turn runs', () => {
      const { controller, controllerState, editor, stop } = keys();
      controllerState.busy = true;
      editor.setText('draft');
      editor.handleInput(CTRL_C);
      expect(editor.getText()).toBe('');
      expect(controller.abortActive).not.toHaveBeenCalled();
      editor.handleInput(CTRL_C);
      expect(controller.abortActive).toHaveBeenCalledOnce();
      expect(stop).not.toHaveBeenCalled();
    });

    it('exits on two Ctrl-D presses over an empty input even while a turn runs', () => {
      const { controllerState, editor, stop, hint } = keys();
      controllerState.busy = true;
      editor.setText('ab');
      editor.handleInput('\u0001');
      editor.handleInput(CTRL_D);
      expect(editor.getText()).toBe('b');
      editor.setText('');
      editor.handleInput(CTRL_D);
      expect(hint()).toBe('Press Ctrl+D again to exit');
      expect(stop).not.toHaveBeenCalled();
      editor.handleInput(CTRL_D);
      expect(stop).toHaveBeenCalledOnce();
    });

    it('closes the session picker on Ctrl-C when a session is open, and exits only from the startup picker', async () => {
      const open = keys();
      await open.internal.showSessionPicker();
      open.tui.state.editorContainer.children[0]!.handleInput?.(CTRL_C);
      expect(open.stop).not.toHaveBeenCalled();
      expect(open.tui.state.editorContainer.children[0]).toBe(open.editor);

      const startup = keys();
      (startup.internal as unknown as { controller: undefined }).controller = undefined;
      await startup.internal.showSessionPicker();
      startup.tui.state.editorContainer.children[0]!.handleInput?.(CTRL_C);
      expect(startup.stop).toHaveBeenCalledOnce();
    });
  });

  it('always stops the UI when daemon close fails', async () => {
    const { tui, klientClose } = driver();
    klientClose.mockRejectedValue(new Error('close failed'));
    const stop = vi.spyOn(tui.state.ui, 'stop');

    await expect(tui.close()).rejects.toThrow('close failed');
    klientClose.mockResolvedValue(undefined);

    expect(stop).toHaveBeenCalledOnce();
  });

  it('advances the footer tip at session and turn boundaries, not typing or repeated redraws', async () => {
    const { tui, internal } = driver();
    internal.startupOverridesPending = false;
    const advanceTip = vi.fn();
    Object.assign(tui.state.footer, { advanceTip });
    await internal.openSession('session-2');
    expect(advanceTip).toHaveBeenCalledOnce();
    const view = createViewState('session-2');
    internal.renderSession({ ...view, busy: true });
    tui.state.editor.handleInput('x');
    internal.renderSession({ ...view, busy: true });
    expect(advanceTip).toHaveBeenCalledOnce();
    internal.renderSession(view);
    internal.renderSession(view);
    expect(advanceTip).toHaveBeenCalledTimes(2);
  });

  it('projects retry, todo, task, and context state into TUI chrome', () => {
    const { tui, internal } = driver();
    internal.renderSession({
      sessionId: 'session-1',
      session: undefined,
      blocks: [],
      model: 'model-a',
      profile: undefined,
      permissionMode: 'manual',
      planMode: false,
      thinkingEffort: 'off',
      contextTokens: 10,
      maxContextTokens: 100,
      busy: true,
      turnRetry: {
        failedAttempt: 1,
        maxAttempts: 3,
        delayMs: 4_000,
        errorName: 'APIStatusError',
        errorMessage: 'Upstream gateway timeout',
        statusCode: 504,
      },
      todos: Array.from({ length: 6 }, (_, index) => ({
        title: `Todo ${String(index)}`,
        status: index === 0 ? 'in_progress' : 'pending',
      })),
      tasks: [
        { kind: 'bash', status: 'running' },
        { kind: 'subagent', status: 'running' },
      ],
      resyncing: false,
      resyncFailed: false,
      resyncAttempt: 0,
      goal: null,
    });

    expect(tui.state.appState.contextUsage).toBe(0.1);
    expect(tui.state.appState.stepRetry).toMatchObject({
      nextAttempt: 2,
      maxAttempts: 3,
      delayMs: 4_000,
      errorName: 'APIStatusError',
      errorMessage: 'Upstream gateway timeout',
      statusCode: 504,
    });
    expect(tui.state.todoPanel.hasOverflow()).toBe(true);
    expect(tui.state.editor.onToggleTodoExpand?.()).toBe(true);
    expect(internal.showStatus).toHaveBeenCalledWith(
      expect.stringContaining('Retrying (2/3) · APIStatusError · in 4s'),
      expect.objectContaining({
        tone: 'normal',
        source: 'activity',
        activity: expect.objectContaining({
          lead: 'Retrying (2/3) · APIStatusError · in 4s',
          tone: 'warning',
          subline: '504 · Upstream gateway timeout',
        }),
      }),
    );
    expect(tui.state.footer.render(120).join('\n')).toContain('task');
  });

  it('binds image paste, todo expansion, and history without hijacking editor undo', () => {
    const { tui } = driver();

    expect(tui.state.editor.onPasteImage).toBeTypeOf('function');
    expect(tui.state.editor.onToggleTodoExpand).toBeTypeOf('function');
    expect(tui.state.editor.onUndo).toBeUndefined();
    expect(tui.state.editor.onRecall).toBeTypeOf('function');
    expect(tui.state.editor.onTextPaste).toBeTypeOf('function');
  });

  it('recalls submitted input with Up and reloads it for the same working directory', async () => {
    const first = driver();
    const shell = vi.fn(async () => {});
    (first.internal.client as unknown as { runShellCommand: typeof shell }).runShellCommand = shell;
    const editor = first.tui.state.editor;
    // setText instead of per-key typing: a burst of synthetic keystrokes would
    // trip paste-burst detection and turn Enter into a newline.
    const submit = (text: string) => {
      if (text.startsWith('!')) editor.handleInput('!');
      editor.setText(text.replace(/^!/u, ''));
      editor.handleInput('\r');
    };
    submit('first prompt');
    submit('!ls -la');
    submit('second prompt');
    await vi.waitFor(() => expect(first.controller.sendPrompt).toHaveBeenCalledTimes(2));
    expect(shell).toHaveBeenCalledOnce();
    await (first.tui as unknown as { inputHistory: Promise<unknown> }).inputHistory;

    editor.handleInput('\u001B[A');
    expect(editor.getText()).toBe('second prompt');
    editor.handleInput('\u001B[A');
    expect(editor.getText()).toBe('first prompt');
    editor.handleInput('\u001B[B');
    editor.handleInput('\u001B[B');
    expect(editor.getText()).toBe('');

    const home = process.env['KIKI_HOME'];
    const second = driver();
    vi.stubEnv('KIKI_HOME', home);
    await (second.tui as unknown as { loadInputHistory(): Promise<unknown> }).loadInputHistory();
    const reloaded = second.tui.state.editor;
    reloaded.handleInput('\u001B[A');
    expect(reloaded.getText()).toBe('second prompt');
    reloaded.handleInput('\u001B[B');
    reloaded.handleInput('!');
    reloaded.handleInput('\u001B[A');
    expect(reloaded.inputMode).toBe('bash');
    expect(reloaded.getText()).toBe('ls -la');
  });

  it.each([false, true])('restores a Ctrl-C-cleared draft with native undo (busy=%s), leaving /undo explicit', async (busy) => {
    const { tui, internal, controller, controllerState } = driver();
    controllerState.busy = busy;
    const editor = tui.state.editor;
    const draft = 'Keep my unfinished draft\nincluding this line';
    editor.setText(draft);

    editor.handleInput('\u0003');
    expect(editor.getText()).toBe('');
    expect(tui.state.footer.getTransientHint()).toBe('Ctrl+- to restore');
    expect(controller.abortActive).not.toHaveBeenCalled();
    editor.handleInput('\u001F');
    expect(editor.getText()).toBe(draft);
    expect(tui.state.footer.getTransientHint()).toBeNull();
    expect(internal.client.undoSession).not.toHaveBeenCalled();
    expect(controller.resync).not.toHaveBeenCalled();

    await internal.handleSlash('/undo');
    expect(internal.client.undoSession).toHaveBeenCalledExactlyOnceWith('session-1');
    expect(controller.resync).toHaveBeenCalledExactlyOnceWith({ rewrite: true });
    expect(editor.getText()).toBe(draft);
  });

  it('preserves native custom undo and other editor bindings without a session fallback', () => {
    const original = getKeybindings();
    setKeybindings(new KeybindingsManager(TUI_KEYBINDINGS, {
      'tui.editor.undo': 'ctrl+z',
      'tui.editor.deleteToLineStart': 'ctrl+-',
    }));
    try {
      const { tui, internal } = driver();
      const editor = tui.state.editor;
      editor.setText('Custom draft');
      editor.setText('');
      editor.handleInput('\u001A');
      expect(editor.getText()).toBe('Custom draft');
      editor.handleInput('\u001F');
      expect(editor.getText()).toBe('');
      editor.handleInput('\u001A');
      expect(editor.getText()).toBe('Custom draft');
      expect(internal.client.undoSession).not.toHaveBeenCalled();
    } finally {
      setKeybindings(original);
    }
  });

  it('normalizes aliases, runs experiments, and rejects unknown slash input', async () => {
    const { tui, internal, controller, configFacade } = driver();
    const focus = vi.spyOn(tui.state.ui, 'setFocus');
    vi.spyOn(tui.state.ui, 'requestRender').mockImplementation(() => {});

    await internal.handleSlash('/thinking high');
    await internal.handleSlash('/h');
    const help = focus.mock.lastCall?.[0];
    if (help === undefined || help === null) throw new Error('Help was not focused');
    expect(help).not.toBe(tui.state.editor);
    expect(tui.state.editorContainer.render(80).join('\n')).toContain('Sessions & history');
    help.handleInput?.('\u001B');
    expect(focus.mock.lastCall?.[0]).toBe(tui.state.editor);
    await internal.handleSlash('/config');
    const configDialog = focus.mock.lastCall?.[0];
    expect(configDialog).toBeDefined();
    expect(configDialog).not.toBe(tui.state.editor);
    expect(tui.state.editorContainer.render(90).join('\n')).toContain('Busy Enter behavior');
    configDialog?.handleInput?.('\u001B');
    expect(focus.mock.lastCall?.[0]).toBe(tui.state.editor);
    await internal.handleSlash('/config json');
    await internal.handleSlash('/experimental');
    await internal.handleSlash('/custom value');

    expect(internal.client.setThinking).toHaveBeenCalledWith('session-1', 'high');
    expect(tui.state.appState.thinkingEffort).toBe('high');
    expect(configFacade.getAll).toHaveBeenCalledOnce();
    expect(tui.state.editorContainer.render(90).join('\n')).toContain('example-flag');
    expect(internal.showStatus).toHaveBeenCalledWith(
      'Unknown command: /custom',
      'error',
    );
    expect(controller.sendPrompt).not.toHaveBeenCalled();
  });

  it('matches mixed-case catalog slashes without collapsing argument whitespace', async () => {
    const { internal, controller } = driver();
    internal.client.listSkills.mockResolvedValue({
      skills: [
        {
          name: 'ReviewSkill',
          description: 'Review changes',
          source: 'user',
        },
      ],
    });
    internal.client.listAgentProfiles.mockResolvedValue({
      items: [
        {
          name: 'Reviewer',
          source: 'user',
          workspace_id: 'workspace-1',
          path: 'reviewer.md',
          description: 'Review changes',
          disabled: false,
          routes: [],
        },
      ],
    });
    await internal.refreshSkillCommands('session-1');
    await internal.refreshAgentCommands();

    expect(internal.skillCommands.get('reviewskill')).toMatchObject({
      commandName: 'ReviewSkill',
      name: 'ReviewSkill',
    });
    expect(internal.agentProfileCommands.get('reviewer')).toBe('Reviewer');

    await internal.handleSlash('/skill:ReviewSkill   staged  \t changes   ');
    await internal.handleSlash('/REVIEWER   inspect  \t tests   ');

    expect(internal.client.activateSkill).toHaveBeenCalledWith(
      'session-1',
      'ReviewSkill',
      'staged  \t changes',
      undefined,
      'main',
    );
    expect(controller.sendPrompt).toHaveBeenCalledWith({
      text: 'inspect  \t tests',
      profile: 'Reviewer',
      model: undefined,
      thinking: undefined,
      permissionMode: 'manual',
      planMode: false,
    });
  });

  it('sends command attachments once and retains the failed command draft for retry', async () => {
    const { tui, internal } = driver();
    internal.client.listSkills.mockResolvedValue({ skills: [{
      name: 'brainstorm', description: 'Discuss options', path: '/workspace/.kiki/commands/brainstorm.md',
      source: 'project', prompt_command: true, argument_hint: '<topic>',
    }] });
    await internal.refreshSkillCommands('session-1');
    const image = internal.imageAttachments.addImage(Buffer.from('image'), 'image/png', 2, 2, undefined, 'file-image');
    const text = `/brainstorm menu ${image.placeholder}`;
    internal.client.activateSkill.mockRejectedValueOnce(new Error('Command unavailable'));
    tui.state.editor.onSubmit?.(text);
    await vi.waitFor(() => expect(internal.showStatus).toHaveBeenCalledWith('Command unavailable', 'error'));
    expect(tui.state.editor.getText()).toBe(text);
    expect(internal.imageAttachments.get(image.id)).toBeDefined();
    internal.client.activateSkill.mockResolvedValueOnce({ activated: true, skill_name: 'brainstorm' });
    await internal.handleSlash(text);
    expect(internal.client.activateSkill).toHaveBeenLastCalledWith('session-1', 'brainstorm', 'menu ', [{
      type: 'image', source: { kind: 'file', file_id: 'file-image' },
    }], 'main');
    expect(internal.imageAttachments.get(image.id)).toBeUndefined();
    expect(internal.client.setPlanMode).not.toHaveBeenCalled();
  });

  it('submits inline skills through the bundled prompt contract', async () => {
    const { internal, controller, agentFacade } = driver();
    internal.skillCommands.set('skill:reviewskill', {
      commandName: 'skill:ReviewSkill',
      name: 'ReviewSkill',
      description: 'Review changes',
    });

    await internal.handleInput('Please /skill:ReviewSkill inspect this change');

    expect(agentFacade.promptWithSkills).toHaveBeenCalledWith({
      input: [{ type: 'text', text: 'Please /skill:ReviewSkill inspect this change' }],
      skills: [{ name: 'ReviewSkill' }],
    });
    expect(controller.sendPrompt).not.toHaveBeenCalled();
    expect(controller.resync).toHaveBeenCalledOnce();
  });

  it('refreshes a near-expiry image before submitting a queued inline-skill prompt', async () => {
    const { internal, agentFacade, filesFacade } = driver();
    internal.skillCommands.set('skill:reviewskill', {
      commandName: 'skill:ReviewSkill',
      name: 'ReviewSkill',
      description: 'Review changes',
    });
    agentFacade.promptWithSkills.mockResolvedValue({
      prompt_id: 'queued-skill-prompt',
      created_at: '2026-01-01T00:00:00.000Z',
      state: 'queued',
    });
    const uploadTime = Date.now();
    const oldExpiry = uploadTime + MEDIA_STAGING_TTL_SECONDS * 1_000;
    const image = internal.imageAttachments.addImage(
      new Uint8Array([1, 2, 3]),
      'image/png',
      1,
      1,
      undefined,
      'aging-image-upload',
      oldExpiry,
    );
    const submitTime = oldExpiry - MEDIA_FILE_REF_MIN_REMAINING_MS;
    const refreshedExpiry = submitTime + MEDIA_STAGING_TTL_SECONDS * 1_000;
    const now = vi.spyOn(Date, 'now').mockReturnValue(submitTime);
    filesFacade.save.mockResolvedValueOnce(uploadMeta('queued-fresh-image', refreshedExpiry));

    try {
      await internal.handleInput(`Please /skill:ReviewSkill inspect ${image.placeholder}`);
    } finally {
      now.mockRestore();
    }

    expect(agentFacade.promptWithSkills).toHaveBeenCalledWith({
      input: expect.arrayContaining([
        { type: 'image_url', imageUrl: { url: 'kimi-file://queued-fresh-image' } },
      ]),
      skills: [{ name: 'ReviewSkill' }],
    });
    expect(filesFacade.delete).toHaveBeenCalledWith('aging-image-upload');
    expect([...internal.attachmentSettlementLeases.values()][0]?.deadlineAt).toBe(refreshedExpiry);
  });

  it('keeps queued inline-skill media through a failed resync until terminal projection', async () => {
    const { internal, controller, controllerState, agentFacade, filesFacade } = driver();
    controller.resync.mockImplementationOnce(async () => {
      controllerState.resyncFailed = true;
      throw new Error('resync failed');
    });
    internal.skillCommands.set('skill:reviewskill', {
      commandName: 'skill:ReviewSkill',
      name: 'ReviewSkill',
      description: 'Review changes',
    });
    agentFacade.promptWithSkills.mockResolvedValue({
      prompt_id: 'skill-prompt',
      created_at: '2026-01-01T00:00:00.000Z',
      state: 'queued',
    });
    const image = internal.imageAttachments.addImage(
      new Uint8Array([1, 2, 3]),
      'image/png',
      1,
      1,
      undefined,
      'skill-image-upload',
    );

    await expect(
      internal.handleInput(`Please /skill:ReviewSkill inspect ${image.placeholder}`),
    ).rejects.toThrow('resync failed');
    expect(filesFacade.delete).not.toHaveBeenCalled();

    controllerState.version += 1;
    internal.settleAttachmentLeases(controllerState);
    expect(filesFacade.delete).not.toHaveBeenCalled();

    controllerState.resyncFailed = false;
    internal.settleAttachmentLeases(controllerState);
    expect(filesFacade.delete).not.toHaveBeenCalled();

    controllerState.blocks = [{ kind: 'user', promptId: 'skill-prompt' }];
    internal.settleAttachmentLeases(controllerState);
    await vi.waitFor(() => {
      expect(filesFacade.delete).toHaveBeenCalledWith('skill-image-upload');
    });
  });

  it.each(['running', 'blocked'] as const)(
    'keeps %s inline-skill media until an explicit terminal prompt projection',
    async (state) => {
      const { internal, controllerState, agentFacade, filesFacade } = driver();
      internal.skillCommands.set('skill:reviewskill', {
        commandName: 'skill:ReviewSkill',
        name: 'ReviewSkill',
        description: 'Review changes',
      });
      agentFacade.promptWithSkills.mockResolvedValue({
        prompt_id: 'skill-prompt',
        created_at: '2026-01-01T00:00:00.000Z',
        state,
      });
      controllerState.blocks = [{ kind: 'user', promptId: 'skill-prompt', promptStatus: state }];
      const image = internal.imageAttachments.addImage(
        new Uint8Array([1, 2, 3]),
        'image/png',
        1,
        1,
        undefined,
        `${state}-skill-image-upload`,
      );

      await internal.handleInput(`Please /skill:ReviewSkill inspect ${image.placeholder}`);
      internal.settleAttachmentLeases(controllerState);
      expect(filesFacade.delete).not.toHaveBeenCalled();

      controllerState.resyncing = true;
      controllerState.blocks = [{ kind: 'user', promptId: 'skill-prompt' }];
      internal.settleAttachmentLeases(controllerState);
      expect(filesFacade.delete).not.toHaveBeenCalled();

      controllerState.resyncing = false;
      internal.settleAttachmentLeases(controllerState);
      await vi.waitFor(() => {
        expect(filesFacade.delete).toHaveBeenCalledWith(`${state}-skill-image-upload`);
      });
    },
  );

  it('registers and releases explicit sources as a client-owned session overlay', async () => {
    const { tui, internal } = driver(false, {
      skillsDirs: ['skills'],
      agentFiles: ['reviewer.md'],
    });

    await internal.configureExplicitSources('session-created');
    await tui.close();

    expect(internal.client.renewServerLease).toHaveBeenCalledWith(undefined);
    expect(internal.client.updateSessionSourceOverlay.mock.calls).toEqual([
      [
        'session-created',
        {
          lease_id: 'lease-1',
          agent_files: ['reviewer.md'],
          skill_dirs: ['skills'],
        },
      ],
      [
        'session-created',
        {
          lease_id: 'lease-1',
          agent_files: [],
          skill_dirs: [],
        },
      ],
    ]);
  });

  it('keeps a failed source release attached so close retries it', async () => {
    const { tui, internal } = driver(false, { skillsDirs: ['skills'] });
    internal.client.updateSessionSourceOverlay
      .mockResolvedValueOnce({ profiles: 0, skills: 1 })
      .mockRejectedValueOnce(new Error('release failed'))
      .mockResolvedValueOnce({ profiles: 0, skills: 0 });

    await internal.configureExplicitSources('session-one');
    await expect(internal.configureExplicitSources('session-two')).rejects.toThrow('release failed');
    await tui.close();

    expect(internal.client.updateSessionSourceOverlay.mock.calls.slice(1)).toEqual([
      ['session-one', { lease_id: 'lease-1', agent_files: [], skill_dirs: [] }],
      ['session-one', { lease_id: 'lease-1', agent_files: [], skill_dirs: [] }],
    ]);
  });

  it('reattaches explicit sources when an expired lease is replaced', async () => {
    const { internal } = driver(false, {
      skillsDirs: ['skills'],
      agentFiles: ['reviewer.md'],
    });
    await internal.configureExplicitSources('session-one');
    internal.client.renewServerLease.mockResolvedValueOnce({
      lease_id: 'lease-2',
      expires_at: Date.now() + 60_000,
    });

    await internal.ensureSourceOverlayLease();

    expect(internal.client.updateSessionSourceOverlay).toHaveBeenLastCalledWith('session-one', {
      lease_id: 'lease-2',
      agent_files: ['reviewer.md'],
      skill_dirs: ['skills'],
    });
  });

  it('retries a failed reattach against the same replacement lease', async () => {
    const { internal } = driver(false, {
      skillsDirs: ['skills'],
      agentFiles: ['reviewer.md'],
    });
    await internal.configureExplicitSources('session-one');
    internal.client.renewServerLease
      .mockResolvedValueOnce({ lease_id: 'lease-2', expires_at: Date.now() + 60_000 })
      .mockResolvedValueOnce({ lease_id: 'lease-2', expires_at: Date.now() + 60_000 });
    internal.client.updateSessionSourceOverlay
      .mockRejectedValueOnce(new Error('reattach failed'))
      .mockResolvedValueOnce({ profiles: 1, skills: 1 });

    await expect(internal.ensureSourceOverlayLease()).rejects.toThrow('reattach failed');
    await internal.ensureSourceOverlayLease();

    expect(internal.client.renewServerLease.mock.calls.slice(-2)).toEqual([
      ['lease-1'],
      ['lease-2'],
    ]);
    expect(internal.client.updateSessionSourceOverlay).toHaveBeenLastCalledWith('session-one', {
      lease_id: 'lease-2',
      agent_files: ['reviewer.md'],
      skill_dirs: ['skills'],
    });
  });

  it('pages continue lookup until the current workspace is found', async () => {
    const { internal } = driver(false, { continue: true });
    const openSession = vi.fn();
    internal.openSession = openSession;
    internal.client.listSessions
      .mockResolvedValueOnce({
        items: [{ id: 'other', cwd: 'C:\\other' }],
        nextCursor: 'other',
      })
      .mockResolvedValueOnce({
        items: [{ id: 'match', cwd: 'C:\\repo' }],
        nextCursor: undefined,
      });

    await internal.initializeSession();

    expect(internal.client.listSessions).toHaveBeenNthCalledWith(1, 50, undefined);
    expect(internal.client.listSessions).toHaveBeenNthCalledWith(2, 50, 'other');
    expect(openSession).toHaveBeenCalledWith('match');
    expect(internal.client.createSession).not.toHaveBeenCalled();
  });

  it('automatically pages the cwd session picker until a matching row is found', async () => {
    const { internal } = driver();
    internal.client.listSessions
      .mockResolvedValueOnce({
        items: [{ id: 'other', cwd: 'C:\\other' }],
        nextCursor: 'other',
      })
      .mockResolvedValueOnce({
        items: [{ id: 'match', cwd: 'C:\\repo' }],
        nextCursor: undefined,
      });

    await internal.showSessionPicker('cwd');

    expect(internal.client.listSessions).toHaveBeenNthCalledWith(1, 50);
    expect(internal.client.listSessions).toHaveBeenNthCalledWith(2, 50, 'other');
  });

  it('holds an approval behind a dialog the user opened and arms it before keys can answer', async () => {
    vi.useFakeTimers();
    try {
      const { tui, internal, controllerState } = driver();
      vi.spyOn(tui.state.ui, 'requestRender').mockImplementation(() => {});
      const sync = internal as unknown as { syncInteractionBlocks(blocks: unknown[]): void };
      const focused = () => tui.state.editorContainer.children[0]!;
      const approval = {
        kind: 'approval',
        id: 'approval-1',
        request: {
          approval_id: 'approval-1',
          session_id: 'session-1',
          tool_call_id: 'tool-1',
          tool_name: 'Bash',
          action: 'run command',
          tool_input_display: { kind: 'generic' },
          created_at: '2026-01-01T00:00:00.000Z',
          expires_at: '2026-01-01T00:01:00.000Z',
        },
        resolution: undefined,
      };

      await internal.handleSlash('/permission');
      const picker = focused();
      controllerState.busy = true;
      controllerState.blocks = [approval];
      sync.syncInteractionBlocks(controllerState.blocks);
      internal.renderActivityState(controllerState);
      expect(focused()).toBe(picker);
      expect(internal.showStatus).toHaveBeenLastCalledWith(
        'Waiting for your approval · Esc to close this dialog and review',
        expect.objectContaining({ source: 'activity' }),
      );

      // ↓ Enter still belong to the picker; the approval appears once it closes.
      picker.handleInput?.('\u001B[B');
      picker.handleInput?.('\r');
      await vi.waitFor(() => expect(internal.client.setPermission).toHaveBeenCalledOnce());
      expect(internal.client.resolveApproval).not.toHaveBeenCalled();
      const panel = focused();
      expect(panel).not.toBe(picker);
      expect(panel).not.toBe(tui.state.editor);

      // Keys that arrive right after mount (the tail of what the user was
      // typing) cannot answer it; once nothing arrived for the window, they can.
      panel.handleInput?.('2');
      panel.handleInput?.('\r');
      expect(internal.client.resolveApproval).not.toHaveBeenCalled();
      vi.advanceTimersByTime(500);
      panel.handleInput?.('1');
      await vi.waitFor(() => expect(internal.client.resolveApproval).toHaveBeenCalledOnce());
      expect(internal.client.resolveApproval).toHaveBeenCalledWith(
        'session-1',
        'approval-1',
        expect.objectContaining({ decision: 'approved', scope: undefined }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('opens an approval preview, returns to the same choice, and restores the editor if settled elsewhere', () => {
    vi.useFakeTimers();
    try {
      const { tui, internal } = driver();
      vi.spyOn(tui.state.ui, 'requestRender').mockImplementation(() => {});
      vi.spyOn(tui.state.terminal, 'rows', 'get').mockReturnValue(24);
      const oldText = Array.from({ length: 30 }, (_, index) => `original-line-${String(index + 1)}`).join('\n');
      const newText = Array.from({ length: 30 }, (_, index) => `preview-line-${String(index + 1)}`).join('\n');
      const approval = {
        kind: 'approval',
        id: 'approval-preview',
        request: {
          approval_id: 'approval-preview',
          session_id: 'session-1',
          tool_call_id: 'tool-preview',
          tool_name: 'Edit',
          action: 'edit file',
          tool_input_display: { kind: 'generic', detail: { file_path: 'example.txt', old_string: oldText, new_string: newText } },
          created_at: '2026-01-01T00:00:00.000Z',
          expires_at: '2026-01-01T00:01:00.000Z',
        },
        resolution: undefined,
      };
      const sync = (blocks: readonly unknown[]) => {
        (internal as unknown as { syncInteractionBlocks(blocks: readonly unknown[]): void }).syncInteractionBlocks(blocks);
      };
      const mounted = () => tui.state.editorContainer.children[0];
      tui.state.editorContainer.addChild(tui.state.editor);
      tui.state.ui.setFocus(tui.state.editor);
      sync([approval]);
      const panel = mounted();
      if (panel?.handleInput === undefined) throw new Error('Approval panel was not focused');
      const panelOutput = () => plainText(tui.state.editorContainer.render(80).join('\n'));
      const initialPanel = panelOutput();
      expect(initialPanel).toContain('Ctrl+E preview');
      expect(initialPanel).toContain('(Ctrl+E to preview)');
      expect(initialPanel).not.toContain('preview-line-30');

      vi.advanceTimersByTime(500);
      panel.handleInput('\u001B[B');
      const selectedPanel = panelOutput();
      panel.handleInput('\u0005');
      let viewer = mounted();
      if (viewer?.handleInput === undefined || viewer === panel) throw new Error('Approval preview was not focused');
      for (let index = 0; index < 50; index++) viewer.handleInput('\u001B[B');
      expect(panelOutput()).toContain('preview-line-30');
      expect(internal.client.resolveApproval).not.toHaveBeenCalled();

      viewer.handleInput('\u001B');
      expect(mounted()).toBe(panel);
      expect(panelOutput()).toBe(selectedPanel);
      expect(internal.client.resolveApproval).not.toHaveBeenCalled();

      panel.handleInput('\u0005');
      viewer = mounted();
      if (viewer?.handleInput === undefined || viewer === panel) throw new Error('Approval preview was not reopened');
      sync([]);
      expect(mounted()).toBe(tui.state.editor);
      expect(panelOutput()).not.toContain('preview-line-30');
      expect(internal.client.resolveApproval).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('loads canonical approval details and can recover after a failed request', async () => {
    const { tui, internal, sessionFacade } = driver();
    vi.spyOn(tui.state.ui, 'requestRender').mockImplementation(() => {});
    const list = vi.fn()
      .mockRejectedValueOnce(new Error('Connection interrupted.'))
      .mockResolvedValueOnce([{
        id: 'approval-canonical',
        toolName: 'Edit',
        action: 'edit file',
        display: { kind: 'generic', detail: { path: 'example.txt', old_string: 'old', new_string: 'new' } },
      }]);
    internal.client.klient['session'] = vi.fn(() => ({ ...sessionFacade, approvals: { list } }));
    const approval = {
      kind: 'approval',
      id: 'approval-canonical',
      request: { approval_id: 'approval-canonical', tool_name: 'tool', action: 'Approve the action' },
      resolution: undefined,
    };
    const sync = () => (internal as unknown as {
      syncInteractionBlocks(blocks: readonly unknown[]): void;
    }).syncInteractionBlocks([approval]);
    tui.state.editorContainer.addChild(tui.state.editor);
    sync();
    await vi.waitFor(() => expect(internal.showStatus).toHaveBeenCalledWith(
      'Could not load approval: Connection interrupted. Run /reload to retry.', 'error',
    ));
    expect(tui.state.editorContainer.children[0]).toBe(tui.state.editor);
    expect(internal.client.resolveApproval).not.toHaveBeenCalled();
    sync();
    await vi.waitFor(() => expect(tui.state.editorContainer.children[0]).not.toBe(tui.state.editor));
    const output = plainText(tui.state.editorContainer.render(80).join('\n'));
    expect(output).toContain('example.txt');
    expect(output).toContain('Ctrl+E preview');
    expect(list).toHaveBeenCalledTimes(2);
    expect(internal.client.resolveApproval).not.toHaveBeenCalled();
  });

  it('toggles transcript output from both the approval panel and question dialog', () => {
    const { tui, internal, controllerState } = driver();
    const tool = {
      kind: 'tool',
      id: 'tool-output',
      toolCallId: 'tool-output',
      name: 'Read',
      argsText: '{"path":"example.txt"}',
      args: { path: 'example.txt' },
      display: undefined,
      description: undefined,
      status: 'done',
      output: 'expanded-tool-output',
      isError: false,
      durationMs: 1,
      progressText: undefined,
      turnId: 'turn-1',
    };
    controllerState.blocks = [tool];
    internal.renderTranscript({ blocks: [tool], busy: false, tasks: [] });
    expect(transcriptText(tui)).not.toContain('expanded-tool-output');
    const approval = {
      kind: 'approval',
      id: 'approval-toggle',
      request: {
        approval_id: 'approval-toggle',
        session_id: 'session-1',
        tool_call_id: 'tool-toggle',
        tool_name: 'Bash',
        action: 'run command',
        tool_input_display: { kind: 'generic' },
        created_at: '2026-01-01T00:00:00.000Z',
        expires_at: '2026-01-01T00:01:00.000Z',
      },
      resolution: undefined,
    };
    const question = {
      kind: 'question',
      id: 'question-toggle',
      request: {
        question_id: 'question-toggle',
        session_id: 'session-1',
        questions: [{ id: 'q1', question: 'Choose?', options: [{ id: 'a', label: 'A' }] }],
        created_at: '2026-01-01T00:00:00.000Z',
      },
      outcome: undefined,
    };
    const sync = (blocks: readonly unknown[]) => {
      (internal as unknown as { syncInteractionBlocks(blocks: readonly unknown[]): void }).syncInteractionBlocks(blocks);
    };
    const mounted = () => tui.state.editorContainer.children[0];

    tui.state.editorContainer.addChild(tui.state.editor);
    tui.state.ui.setFocus(tui.state.editor);
    sync([approval]);
    const approvalPanel = mounted();
    if (approvalPanel?.handleInput === undefined) throw new Error('Approval panel was not focused');
    approvalPanel.handleInput('\u000F');
    expect(tui.state.toolOutputExpanded).toBe(true);
    expect(transcriptText(tui)).toContain('expanded-tool-output');

    sync([]);
    sync([question]);
    const questionDialog = mounted();
    if (questionDialog?.handleInput === undefined) throw new Error('Question dialog was not focused');
    questionDialog.handleInput('\u000F');
    expect(tui.state.toolOutputExpanded).toBe(false);
    expect(transcriptText(tui)).not.toContain('expanded-tool-output');
  });

  it('keeps interaction response failures inside the TUI', async () => {
    const { internal, controller } = driver();
    const approval = {
      kind: 'approval',
      id: 'approval-1',
      request: {
        approval_id: 'approval-1',
        session_id: 'session-1',
        tool_call_id: 'tool-1',
        tool_name: 'Bash',
        action: 'run command',
        tool_input_display: { kind: 'generic' },
        created_at: '2026-01-01T00:00:00.000Z',
        expires_at: '2026-01-01T00:01:00.000Z',
      },
      resolution: undefined,
    };
    const question = {
      kind: 'question',
      id: 'question-1',
      request: {
        question_id: 'question-1',
        session_id: 'session-1',
        questions: [
          {
            id: 'q1',
            question: 'Choose?',
            options: [
              { id: 'a', label: 'A' },
              { id: 'b', label: 'B' },
            ],
          },
        ],
        created_at: '2026-01-01T00:00:00.000Z',
      },
      outcome: undefined,
    };
    internal.client.resolveApproval
      .mockRejectedValueOnce(new Error('offline'))
      .mockRejectedValueOnce(
        new ApiError({
          code: API_CODES.APPROVAL_ALREADY_RESOLVED,
          msg: 'already resolved',
          data: null,
        }),
      );
    internal.client.resolveQuestion.mockRejectedValueOnce(
      new ApiError({
        code: API_CODES.QUESTION_EXPIRED,
        msg: 'expired',
        data: null,
      }),
    );
    controller.resync.mockRejectedValueOnce(new Error('resync offline')).mockResolvedValueOnce(undefined);

    await expect(
      internal.respondApproval(approval, { response: 'approved' }),
    ).resolves.toBeUndefined();
    await expect(
      internal.respondApproval(approval, { response: 'approved' }),
    ).resolves.toBeUndefined();
    await expect(
      internal.respondQuestion(question, { answers: ['A'], method: 'enter' }),
    ).resolves.toBeUndefined();

    expect(internal.showStatus).toHaveBeenCalledWith('offline', 'error');
    expect(internal.showStatus).toHaveBeenCalledWith('resync offline', 'error');
    expect(controller.resync).toHaveBeenCalledTimes(2);
  });

  it('resyncs past an interaction the session already dropped', async () => {
    const { internal, controller } = driver();
    const approval = {
      kind: 'approval',
      id: 'approval-gone',
      request: {
        approval_id: 'approval-gone',
        session_id: 'session-1',
        tool_call_id: 'tool-1',
        tool_name: 'Bash',
        action: 'run command',
        tool_input_display: { kind: 'generic' },
        created_at: '2026-01-01T00:00:00.000Z',
        expires_at: '2026-01-01T00:01:00.000Z',
      },
      resolution: undefined,
    };
    const question = {
      kind: 'question',
      id: 'question-gone',
      request: {
        question_id: 'question-gone',
        session_id: 'session-1',
        questions: [
          { id: 'q1', question: 'Choose?', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] },
        ],
        created_at: '2026-01-01T00:00:00.000Z',
      },
      outcome: undefined,
    };
    // A turn that ended already cancelled these requests; answering now answers "not found".
    internal.client.resolveApproval.mockRejectedValueOnce(
      new ApiError({ code: API_CODES.APPROVAL_NOT_FOUND, msg: 'approval not found', data: null }),
    );
    internal.client.resolveQuestion.mockRejectedValueOnce(
      new ApiError({ code: API_CODES.QUESTION_NOT_FOUND, msg: 'question not found', data: null }),
    );

    await expect(internal.respondApproval(approval, { response: 'approved' })).resolves.toBeUndefined();
    await expect(internal.respondQuestion(question, { answers: ['A'], method: 'enter' })).resolves.toBeUndefined();

    expect(internal.showStatus).not.toHaveBeenCalled();
    expect(controller.resync).toHaveBeenCalledTimes(2);
  });

  describe('TUI activity and status presentation (TUI01/02 & AF1/AF2/AF3/AF4)', () => {
    it('clears activityContainer when transitioning from busy to idle without leaving a completed tag', () => {
      const { tui, internal, controllerState } = driver();
      const prototype = Object.getPrototypeOf(tui) as {
        showStatus(message: string, options?: 'normal' | 'error' | ShowStatusOptions): void;
      };
      internal.showStatus.mockImplementation(
        (message: string, options?: 'normal' | 'error' | ShowStatusOptions) => {
          prototype.showStatus.call(tui, message, options);
        },
      );
      vi.spyOn(tui.state.ui, 'requestRender').mockImplementation(() => {});

      // Set busy state
      controllerState.busy = true;
      internal.renderActivityState(controllerState);
      expect(tui.state.activityContainer.render(80).join('\n')).toContain('Working…');

      // Transition to idle
      controllerState.busy = false;
      internal.renderActivityState(controllerState);
      expect(tui.state.activityContainer.render(80).join('\n').trim()).toBe('');
    });

    it('renders pure Working… when turnStartedAt is cold or unknown', () => {
      const { tui, internal, controllerState } = driver();
      const prototype = Object.getPrototypeOf(tui) as {
        showStatus(message: string, options?: 'normal' | 'error' | ShowStatusOptions): void;
      };
      internal.showStatus.mockImplementation(
        (message: string, options?: 'normal' | 'error' | ShowStatusOptions) => {
          prototype.showStatus.call(tui, message, options);
        },
      );
      vi.spyOn(tui.state.ui, 'requestRender').mockImplementation(() => {});

      controllerState.busy = true;
      controllerState.turnStartedAt = undefined;
      internal.renderActivityState(controllerState);
      expect(tui.state.activityContainer.render(80).join('\n')).toContain('Working…');
      expect(tui.state.activityContainer.render(80).join('\n')).not.toContain('waited');
    });

    it('renders Window 1 waited suffix driven by real 1s tick timer and hands off to Window 2 on first agent response', async () => {
      vi.useFakeTimers();
      try {
        const { tui, internal, controllerState } = driver();
        const prototype = Object.getPrototypeOf(tui) as {
          showStatus(message: string, options?: 'normal' | 'error' | ShowStatusOptions): void;
        };
        internal.showStatus.mockImplementation(
          (message: string, options?: 'normal' | 'error' | ShowStatusOptions) => {
            prototype.showStatus.call(tui, message, options);
          },
        );
        vi.spyOn(tui.state.ui, 'requestRender').mockImplementation(() => {});

        const now = 1_700_000_000_000;
        vi.setSystemTime(now);

        controllerState.busy = true;
        controllerState.turnStartedAt = now;
        controllerState.blocks = [{ kind: 'user', id: 'u1', text: 'prompt', createdAt: new Date(now).toISOString() }];
        internal.renderActivityState(controllerState);
        expect(tui.state.activityContainer.render(80).join('\n')).toContain('Working 0s · Esc to interrupt');

        // The clock runs from the first second, driven by the 1s interval tick
        vi.advanceTimersByTime(2_000);
        expect(tui.state.activityContainer.render(80).join('\n')).toContain('Working 2s');
        vi.advanceTimersByTime(16_000);
        expect(tui.state.activityContainer.render(80).join('\n')).toContain('Working 18s · Esc to interrupt');

        // A narrow terminal keeps the state on one line and drops the hint
        const narrowWaited = tui.state.activityContainer.render(24);
        expect(narrowWaited.filter((line) => line.trim() !== '')).toHaveLength(1);
        expect(narrowWaited.join('\n')).toContain('Working 18s');

        // Agent first response arrives at t = 18s
        const firstResponseTime = now + 18_000;
        controllerState.blocks = [
          ...controllerState.blocks,
          {
            kind: 'assistant',
            id: 'a1',
            text: 'Here is the answer',
            streaming: false,
            createdAt: new Date(firstResponseTime).toISOString(),
          },
        ];

        // Trigger update with first agent response
        internal.renderActivityState(controllerState);

        // Advance 5 seconds in Window 2 via real tick
        vi.advanceTimersByTime(5_000);
        expect(tui.state.activityContainer.render(80).join('\n')).toContain('Working 23s · last response 5s ago · Esc to interrupt');

        // At 50 columns the interrupt hint outlasts the last-response detail
        const phone = tui.state.activityContainer.render(50).join('\n');
        expect(phone).toContain('Working 23s · Esc to interrupt');
        expect(phone).not.toContain('last response');

        // Switch session resets tracker and clears tick timer
        await internal.openSession('session-2');
        expect(internal.activityTickTimer).toBeUndefined();
      } finally {
        vi.useRealTimers();
      }
    });

    it('renders pure Working… when turnStartedAt is in the future due to clock skew', () => {
      vi.useFakeTimers();
      try {
        const { tui, internal, controllerState } = driver();
        const prototype = Object.getPrototypeOf(tui) as {
          showStatus(message: string, options?: 'normal' | 'error' | ShowStatusOptions): void;
        };
        internal.showStatus.mockImplementation(
          (message: string, options?: 'normal' | 'error' | ShowStatusOptions) => {
            prototype.showStatus.call(tui, message, options);
          },
        );
        vi.spyOn(tui.state.ui, 'requestRender').mockImplementation(() => {});

        const now = 1_700_000_000_000;
        vi.setSystemTime(now);

        controllerState.busy = true;
        controllerState.blocks = [
          { kind: 'user', id: 'old-u', text: 'old', createdAt: new Date(now - 60_000).toISOString() },
          { kind: 'assistant', id: 'old-a', text: 'old answer', streaming: false, createdAt: new Date(now - 59_000).toISOString() },
        ];
        for (const start of [undefined, now + 180_000]) {
          controllerState.turnStartedAt = start;
          internal.renderActivityState(controllerState);
          vi.advanceTimersByTime(60_000);
          expect(tui.state.activityContainer.render(80).join('\n')).toContain('Working…');
          expect(tui.state.activityContainer.render(80).join('\n')).not.toMatch(/waited|last response/);
          expect(internal.activityTickTimer).toBeUndefined();
        }
      } finally {
        vi.useRealTimers();
      }
    });

    it('transient notice restores activity after TTL, while non-transient status remains sticky', () => {
      vi.useFakeTimers();
      try {
        const { tui, internal, controllerState } = driver();
        const prototype = Object.getPrototypeOf(tui) as {
          showStatus(message: string, options?: 'normal' | 'error' | ShowStatusOptions): void;
        };
        internal.showStatus.mockImplementation(
          (message: string, options?: 'normal' | 'error' | ShowStatusOptions) => {
            prototype.showStatus.call(tui, message, options);
          },
        );
        vi.spyOn(tui.state.ui, 'requestRender').mockImplementation(() => {});

        controllerState.busy = true;
        internal.renderActivityState(controllerState);
        expect(tui.state.activityContainer.render(80).join('\n')).toContain('Working…');

        // Transient action receipt
        internal.showStatus('Copied the last assistant message.', { transient: true });
        expect(tui.state.activityContainer.render(80).join('\n')).toContain('Copied the last assistant message.');

        // Re-rendering activity does not wipe transient message before TTL
        internal.renderActivityState(controllerState);
        expect(tui.state.activityContainer.render(80).join('\n')).toContain('Copied the last assistant message.');

        // After TTL passes, activity is restored
        vi.advanceTimersByTime(3_000);
        expect(tui.state.activityContainer.render(80).join('\n')).toContain('Working…');

        // Non-transient status (e.g. export path or web address)
        internal.showStatus('C:/export/result.md');
        expect(tui.state.activityContainer.render(80).join('\n')).toContain('C:/export/result.md');

        // Even after time passes, non-transient status stays sticky and is not cleared by TTL
        vi.advanceTimersByTime(10_000);
        internal.renderActivityState(controllerState);
        expect(tui.state.activityContainer.render(80).join('\n')).toContain('C:/export/result.md');
      } finally {
        vi.useRealTimers();
      }
    });

    it('resyncFailed has highest priority and cannot be overwritten by showStatus until resync succeeds', () => {
      const { tui, internal, controllerState } = driver();
      const prototype = Object.getPrototypeOf(tui) as {
        showStatus(message: string, options?: 'normal' | 'error' | ShowStatusOptions): void;
      };
      internal.showStatus.mockImplementation(
        (message: string, options?: 'normal' | 'error' | ShowStatusOptions) => {
          prototype.showStatus.call(tui, message, options);
        },
      );
      vi.spyOn(tui.state.ui, 'requestRender').mockImplementation(() => {});

      // Sticky message in place
      internal.showStatus('C:/export/result.md');
      expect(tui.state.activityContainer.render(80).join('\n')).toContain('C:/export/result.md');

      // resyncFailed activates
      controllerState.resyncFailed = true;
      internal.renderActivityState(controllerState);
      const output = tui.state.activityContainer.render(80).join('\n');
      expect(output).toContain('Session resync failed. Run /reload to retry.');

      // Also verify 24 column wrap retains /reload
      const narrow = tui.state.activityContainer.render(24).join('\n');
      expect(narrow).toContain('/reload');

      // Attempting to show status while resyncFailed is active is blocked
      internal.showStatus('Another notice while resync failed');
      expect(tui.state.activityContainer.render(80).join('\n')).toContain('Session resync failed. Run /reload to retry.');

      // When resync succeeds, normal activity state is restored
      controllerState.resyncFailed = false;
      controllerState.busy = true;
      internal.renderActivityState(controllerState);
      expect(tui.state.activityContainer.render(80).join('\n')).toContain('Working…');
    });

    it('clears source overlay error notice upon self-recovery without deleting unrelated notices', async () => {
      const { tui, internal } = driver();
      const prototype = Object.getPrototypeOf(tui) as {
        showStatus(message: string, options?: 'normal' | 'error' | ShowStatusOptions): void;
      };
      internal.showStatus.mockImplementation(
        (message: string, options?: 'normal' | 'error' | ShowStatusOptions) => {
          prototype.showStatus.call(tui, message, options);
        },
      );
      vi.spyOn(tui.state.ui, 'requestRender').mockImplementation(() => {});

      // 1. Simulate lease heartbeat failure
      internal.sourceOverlayErrorActive = true;
      internal.showStatus('Source overlay lease renewal failed: connection reset', {
        tone: 'error',
        source: 'source-overlay',
      });
      expect(tui.state.activityContainer.render(80).join('\n')).toContain('Source overlay lease renewal failed');

      // 2. An unrelated export result replaces the notice
      internal.showStatus('C:/export/result.md');
      expect(tui.state.activityContainer.render(80).join('\n')).toContain('C:/export/result.md');

      // 3. Now ensureSourceOverlayLease succeeds while unrelated notice is active
      internal.client.renewServerLease.mockResolvedValueOnce({
        lease_id: 'lease-recovered',
        expires_at: Date.now() + 60_000,
      });

      await internal.ensureSourceOverlayLease();
      expect(internal.sourceOverlayErrorActive).toBe(false);
      expect(tui.state.activityContainer.render(80).join('\n')).toContain('C:/export/result.md');
      internal.sourceOverlayErrorActive = true;
      internal.showStatus('Attachment upload failed', 'error');
      await internal.ensureSourceOverlayLease();
      expect(tui.state.activityContainer.render(80).join('\n')).toContain('Attachment upload failed');

      // 4. Now if lease renewal fails again and recovers with source-overlay notice intact
      internal.sourceOverlayErrorActive = true;
      internal.showStatus('Source overlay lease renewal failed: timeout', {
        tone: 'error',
        source: 'source-overlay',
      });
      expect(tui.state.activityContainer.render(80).join('\n')).toContain('Source overlay lease renewal failed: timeout');

      internal.client.renewServerLease.mockResolvedValueOnce({
        lease_id: 'lease-recovered-2',
        expires_at: Date.now() + 60_000,
      });
      await internal.ensureSourceOverlayLease();
      expect(internal.sourceOverlayErrorActive).toBe(false);
      expect(tui.state.activityContainer.render(80).join('\n')).not.toContain('Source overlay lease renewal failed');
    });

    it('clears timer and status notice on openSession and dispose', async () => {
      const { tui, internal } = driver();
      const prototype = Object.getPrototypeOf(tui) as {
        showStatus(message: string, options?: 'normal' | 'error' | ShowStatusOptions): void;
      };
      internal.showStatus.mockImplementation(
        (message: string, options?: 'normal' | 'error' | ShowStatusOptions) => {
          prototype.showStatus.call(tui, message, options);
        },
      );
      vi.spyOn(tui.state.ui, 'requestRender').mockImplementation(() => {});

      internal.showStatus('Copied the last assistant message.', { transient: true });
      expect(internal.activeStatusNotice).toBeDefined();

      // Switch session clears notice and timer
      await internal.openSession('session-new');
      expect(internal.activeStatusNotice).toBeUndefined();

      // Re-set notice and test dispose
      internal.showStatus('Copied the last assistant message.', { transient: true });
      expect(internal.activeStatusNotice).toBeDefined();

      await tui.close();
      expect(internal.activeStatusNotice).toBeUndefined();
      expect(internal.activityTickTimer).toBeUndefined();
    });

    it('projects current-turn history, streaming and queued changes through the production ticker', async () => {
      vi.useFakeTimers();
      const { tui, internal, controllerState } = driver();
      internal.showStatus.mockImplementation(Object.getPrototypeOf(tui).showStatus.bind(tui));
      vi.spyOn(tui.state.ui, 'requestRender').mockImplementation(() => {});
      const now = 1_700_000_000_000;
      vi.setSystemTime(now);
      const frame = () => tui.state.activityContainer.render(80).join('\n');
      try {
        controllerState.busy = true;
        controllerState.turnStartedAt = now;
        controllerState.blocks = [
          { kind: 'user', id: 'old-u', text: 'old', createdAt: new Date(now - 60_000).toISOString() },
          { kind: 'assistant', id: 'old-a', text: 'old answer', streaming: false, createdAt: new Date(now - 59_000).toISOString() },
          { kind: 'user', id: 'new-u', text: 'new', createdAt: new Date(now).toISOString() },
        ];
        internal.renderActivityState(controllerState);
        vi.advanceTimersByTime(2_999);
        expect(frame()).toContain('Working 2s');
        vi.advanceTimersByTime(1);
        expect(frame()).toContain('Working 3s');
        controllerState.tasks = [{ kind: 'bash', status: 'running' }, { kind: 'subagent', status: 'running' }];
        vi.advanceTimersByTime(15_000);
        expect(frame()).toContain('Working 18s · 2 tasks running · Esc to interrupt');
        const narrow = tui.state.activityContainer.render(24);
        expect(narrow.every((line) => visibleWidth(line) <= 24)).toBe(true);
        expect(narrow.join(' ')).toContain('Working 18s');

        const answer = { kind: 'assistant', id: 'new-a', text: 'Hello', streaming: true, createdAt: new Date(now + 18_000).toISOString() };
        controllerState.blocks.push(answer);
        vi.advanceTimersByTime(1_000);
        expect(frame()).toContain('last response 1s ago');
        expect(frame()).not.toContain('waited');
        answer.text = 'Hello world';
        vi.advanceTimersByTime(1_000);
        expect(frame()).toContain('last response 0s ago');
        controllerState.queuedPromptIds = ['queued-p'];
        controllerState.blocks.push({ kind: 'user', id: 'queued-u', promptId: 'queued-p', text: 'next', createdAt: new Date().toISOString() });
        vi.advanceTimersByTime(5_000);
        expect(frame()).toContain('last response 5s ago');
        expect(tui.state.activityContainer.render(120).join('\n').replaceAll(/\s+/g, ' ')).not.toContain('Ctrl+S steer queued');
        controllerState.blocks.push({ kind: 'tool', id: 'tool-1', status: 'running', progressText: '10%', startedAt: Date.now() });
        vi.advanceTimersByTime(1_000);
        expect(frame()).toContain('last response 0s ago');
        controllerState.blocks.at(-1)!['progressText'] = '90%';
        vi.advanceTimersByTime(1_000);
        expect(frame()).toContain('last response 0s ago');

        controllerState.busy = false;
        internal.renderActivityState(controllerState);
        expect(frame().trim()).toBe('');
        expect(internal.activityTickTimer).toBeUndefined();
        controllerState.busy = true;
        controllerState.turnStartedAt = Date.now();
        controllerState.blocks = [{ kind: 'user', id: 'untimed-u', text: 'run' }];
        internal.renderActivityState(controllerState);
        vi.advanceTimersByTime(3_000);
        expect(frame()).toContain('Working 3s');
        controllerState.blocks.push({ kind: 'subagent', id: 'untimed-sa', status: 'running', toolCallCount: 0 });
        vi.advanceTimersByTime(1_000);
        expect(frame()).toContain('Working 4s · 2 tasks running');
        expect(frame()).not.toContain('last response');
        const closing = tui.close();
        await vi.advanceTimersByTimeAsync(1_000);
        await closing;
        expect(internal.activityTickTimer).toBeUndefined();
      } finally {
        internal.clearActivityTickTimer();
        internal.clearStatusNotice();
        vi.useRealTimers();
      }
    });

    it('keeps notices readable on ticks but yields to new work and recovery, including direct resync failures', () => {
      vi.useFakeTimers();
      const { tui, internal, controllerState } = driver();
      internal.showStatus.mockImplementation(Object.getPrototypeOf(tui).showStatus.bind(tui));
      vi.spyOn(tui.state.ui, 'requestRender').mockImplementation(() => {});
      vi.setSystemTime(1_700_000_000_000);
      const frame = () => tui.state.activityContainer.render(80).join('\n');
      try {
        internal.showStatus('https://example.test/result');
        internal.renderActivityState(controllerState);
        expect(frame()).toContain('https://example.test/result');
        controllerState.busy = true;
        controllerState.turnStartedAt = Date.now();
        internal.renderActivityState(controllerState);
        expect(frame()).toContain('Working 0s');
        internal.showStatus('Export: C:/export/result.md');
        vi.advanceTimersByTime(4_000);
        expect(frame()).toContain('C:/export/result.md');
        internal.showStatus('Upload failed', 'error');
        vi.advanceTimersByTime(1_000);
        expect(frame()).toContain('Upload failed');
        controllerState.turnRetry = {
          failedAttempt: 4,
          maxAttempts: 5,
          delayMs: 400,
          errorName: 'APIConnectionError',
          errorMessage: '\u001B]52;c;bad\u0007Stream closed with error code NGHTTP2_ENHANCE_YOUR_CALM',
        };
        vi.advanceTimersByTime(1_000);
        const retryFrame = frame();
        expect(retryFrame).toContain('Retrying (5/5) · APIConnectionError · in 1s');
        expect(retryFrame).toContain('Stream closed with error code NGHTTP2_ENHANCE_YOUR_CALM');
        expect(retryFrame).not.toContain('\u001B]52;');
        controllerState.turnRetry = {
          failedAttempt: 1,
          maxAttempts: 5,
          delayMs: 4_000,
          errorName: 'APIStatusError',
          errorMessage: 'Upstream gateway timeout',
          statusCode: 504,
        };
        internal.renderActivityState(controllerState);
        const statusRetryFrame = frame();
        expect(statusRetryFrame).toContain('Retrying (2/5) · APIStatusError · in 4s');
        expect(statusRetryFrame).toContain('504 · Upstream gateway timeout');
        expect(internal.activityTickTimer).toBeUndefined();
        controllerState.resyncing = true;
        internal.renderActivityState(controllerState);
        expect(frame()).toContain('Resyncing session');
        controllerState.resyncFailed = true;
        controllerState.resyncError = {
          message: 'Session was not found',
          code: 40401,
          requestId: 'req-99',
          retryable: false,
        };
        internal.showStatus('Must not hide /reload');
        const resyncFrame1 = frame();
        expect(resyncFrame1).toContain('Session resync failed: Session was not found (code=40401, requestId=req-99).');
        expect(resyncFrame1).toContain('Run /reload to retry.');
        internal.showStatus('Another error', 'error');
        const resyncFrame2 = frame();
        expect(resyncFrame2).toContain('Session resync failed: Session was not found (code=40401, requestId=req-99).');
        expect(resyncFrame2).toContain('Run /reload to retry.');
      } finally {
        internal.clearActivityTickTimer();
        internal.clearStatusNotice();
        vi.useRealTimers();
      }
    });
  });

  describe('busy_submit, steering shortcuts, SGR mouse routing, and clean panels', () => {
    it('steers on plain Enter by default when busy while Alt+Enter and /queue queue for the next turn', async () => {
      const { tui, internal, controller, controllerState } = driver();
      controllerState.busy = true;

      // Default busySubmit === 'send_now': plain Enter steers immediately.
      tui.state.editor.setText('steer into active turn');
      tui.state.editor.handleInput('\r');
      await vi.waitFor(() =>
        expect(controller.sendPromptNow).toHaveBeenCalledWith(
          expect.objectContaining({ text: 'steer into active turn' }),
        ),
      );
      expect(controller.sendPrompt).not.toHaveBeenCalled();

      // Alt+Enter explicitly queues even when busySubmit === 'send_now'.
      tui.state.editor.setText('queue for next turn');
      tui.state.editor.handleInput('\u001B\r');
      await vi.waitFor(() =>
        expect(controller.sendPrompt).toHaveBeenCalledWith(
          expect.objectContaining({ text: 'queue for next turn' }),
        ),
      );
      expect(tui.state.editor.getText()).toBe('');

      // /queue <prompt> also queues explicitly.
      await internal.handleSlash('/queue follow up after turn');
      expect(controller.sendPrompt).toHaveBeenLastCalledWith(
        expect.objectContaining({ text: 'follow up after turn' }),
      );
    });

    it('queues on plain Enter when busy_submit is queue, while Ctrl+Enter and Ctrl+S always steer immediately', async () => {
      const { tui, controller, controllerState } = driver();
      controllerState.busy = true;
      tui.state.appState.busySubmit = 'queue';

      // Plain Enter queues when busySubmit === 'queue'.
      tui.state.editor.setText('queued via enter');
      tui.state.editor.handleInput('\r');
      await vi.waitFor(() =>
        expect(controller.sendPrompt).toHaveBeenCalledWith(
          expect.objectContaining({ text: 'queued via enter' }),
        ),
      );
      expect(controller.sendPromptNow).not.toHaveBeenCalled();

      // Ctrl+Enter (CSI-u `\x1b[13;5u`) ALWAYS steers immediately.
      tui.state.editor.setText('steered via ctrl-enter csi-u');
      tui.state.editor.handleInput('\u001B[13;5u');
      await vi.waitFor(() =>
        expect(controller.sendPromptNow).toHaveBeenCalledWith(
          expect.objectContaining({ text: 'steered via ctrl-enter csi-u' }),
        ),
      );
      expect(tui.state.editor.getText()).toBe('');

      // Ctrl+Enter (modifyOtherKeys `\x1b[27;5;13~`) ALSO steers immediately.
      tui.state.editor.setText('steered via ctrl-enter modifyOtherKeys');
      tui.state.editor.handleInput('\u001B[27;5;13~');
      await vi.waitFor(() =>
        expect(controller.sendPromptNow).toHaveBeenCalledWith(
          expect.objectContaining({ text: 'steered via ctrl-enter modifyOtherKeys' }),
        ),
      );
      expect(tui.state.editor.getText()).toBe('');

      // Ctrl+S (`\x13`) ALSO steers immediately.
      tui.state.editor.setText('steered via ctrl-s');
      tui.state.editor.handleInput('\u0013');
      await vi.waitFor(() =>
        expect(controller.sendPromptNow).toHaveBeenCalledWith(
          expect.objectContaining({ text: 'steered via ctrl-s' }),
        ),
      );
      expect(tui.state.editor.getText()).toBe('');
    });

    it('accelerates pending prompts with Ctrl+Enter, Ctrl+S, and Alt+S when the input box is empty', async () => {
      const { tui, controller, controllerState } = driver();
      controllerState.busy = true;
      controllerState.abortableTurnId = 9;

      controllerState.queuedPromptIds = ['queued-1', 'queued-2'];
      tui.state.editor.setText('');
      tui.state.editor.handleInput('\u001B[13;5u');
      await vi.waitFor(() =>
        expect(controller.accelerateSteer).toHaveBeenCalledWith({
          promptIds: ['queued-1', 'queued-2'],
          agentId: 'main',
          expectedTurnId: 9,
        }),
      );

      controllerState.queuedPromptIds = ['queued-2'];
      tui.state.editor.handleInput('\u0013');
      await vi.waitFor(() =>
        expect(controller.accelerateSteer).toHaveBeenCalledWith({
          promptIds: ['queued-2'],
          agentId: 'main',
          expectedTurnId: 9,
        }),
      );

      controllerState.queuedPromptIds = ['queued-3'];
      tui.state.editor.handleInput('\u001Bs');
      await vi.waitFor(() =>
        expect(controller.accelerateSteer).toHaveBeenCalledWith({
          promptIds: ['queued-3'],
          agentId: 'main',
          expectedTurnId: 9,
        }),
      );
    });

    it('renders /goal status as a formatted panel without raw JSON and handles empty goals cleanly', async () => {
      const { tui, internal } = driver();
      internal.client.getGoal.mockResolvedValueOnce(null);
      await internal.handleSlash('/goal');
      expect(transcriptText(tui)).toContain('No active goal. Start one with /goal <objective>.');

      internal.client.getGoal.mockResolvedValueOnce({
        id: 'goal-1',
        status: 'active',
        objective: 'Ship responsive TUI mouse and steering UX',
        completionCriterion: 'All Vitest suites pass with zero raw JSON walls',
        turnsUsed: 4,
        tokensUsed: 48_200,
        wallClockMs: 125_000,
        budget: {
          turnBudget: 12,
          tokenBudget: null,
          wallClockBudgetMs: null,
        },
      });
      await internal.handleSlash('/goal');
      const output = transcriptText(tui, 100);
      expect(output).toContain('Goal · active');
      expect(output).toContain('Ship responsive TUI mouse and steering UX');
      expect(output).toContain('✓ All Vitest suites pass with zero raw JSON walls');
      expect(output).toContain('after 12 turns (4/12)');
      expect(output).not.toContain('"completionCriterion"');
    });

    it('curates bare / autocomplete, hides disabled commands, and fuzzy-matches skills and agents with badges', async () => {
      const { tui, internal } = driver();
      internal.client.listSkills.mockResolvedValue({
        skills: [
          {
            name: 'visual-brief',
            description: 'Create visual briefings',
            source: 'user',
          },
        ],
      });
      await internal.refreshSkillCommands('session-1');
      await internal.refreshAgentCommands();

      const provider = (tui.state.editor as unknown as {
        autocompleteProvider: {
          getSuggestions(
            lines: string[],
            cursorLine: number,
            cursorCol: number,
            options: { signal: AbortSignal; force?: boolean },
          ): Promise<{ items: Array<{ value: string; label: string; description?: string }> } | null>;
        };
      }).autocompleteProvider;
      const ac = new AbortController();

      // Bare `/` returns curated primary workflow commands and excludes disabled commands.
      const bare = await provider.getSuggestions(['/'], 0, 1, { signal: ac.signal });
      expect(bare).not.toBeNull();
      expect(bare!.items.length).toBeGreaterThanOrEqual(15);
      expect(bare!.items.length).toBeLessThanOrEqual(20);
      const bareValues = bare!.items.map((item) => item.value);
      expect(bareValues).toContain('model');
      expect(bareValues).toContain('settings');
      expect(bareValues).not.toContain('add-dir');
      expect(bareValues).not.toContain('export-md');
      expect(bareValues).not.toContain('skill:visual-brief');

      // Typing `/<query>` fuzzy-matches skills and agent profiles with kind badges.
      const skillMatch = await provider.getSuggestions(['/visual'], 0, 7, { signal: ac.signal });
      expect(
        skillMatch?.items.some(
          (item) => item.value === 'visual-brief' && item.description?.includes('[skill]'),
        ),
      ).toBe(true);

      const agentMatch = await provider.getSuggestions(['/review'], 0, 7, { signal: ac.signal });
      expect(agentMatch?.items.some((item) => item.value === 'reviewer' && item.description?.includes('[agent]'))).toBe(true);

      // Explicitly typing a disabled command still intercepts with a clear explanation.
      await internal.handleSlash('/add-dir C:/extra');
      expect(internal.showStatus).toHaveBeenCalledWith(
        expect.stringContaining('/add-dir is not available in the terminal UI'),
        'error',
      );
    });

    it('routes SGR mouse clicks and wheel across transcript blocks, footer pills, settings, and protected approvals, and toggles mouse reporting', async () => {
      vi.useFakeTimers();
      try {
        const { tui, internal, controllerState } = driver(false, { screenMode: 'alt' });
        const writes: string[] = [];
        let inputHandler: ((data: string) => void) | undefined;
        const clickAt = (col: number, row: number): void => {
          inputHandler?.(`\u001B[<0;${String(col)};${String(row)}M`);
          inputHandler?.(`\u001B[<0;${String(col)};${String(row)}m`);
        };
        vi.spyOn(tui.state.terminal, 'columns', 'get').mockReturnValue(100);
        vi.spyOn(tui.state.terminal, 'rows', 'get').mockReturnValue(45);
        vi.spyOn(tui.state.terminal, 'start').mockImplementation((onInput) => {
          inputHandler = onInput;
        });
        vi.spyOn(tui.state.terminal, 'stop').mockImplementation(() => {
          inputHandler = undefined;
        });
        vi.spyOn(tui.state.terminal, 'write').mockImplementation((chunk: string) => {
          writes.push(chunk);
        });

        tui.state.editorContainer.addChild(tui.state.editor);
        tui.state.ui.setFocus(tui.state.editor);
        (internal as unknown as { mountFooter(): void }).mountFooter();
        tui.state.ui.start();

        // Fullscreen alt mode enables SGR button-event mouse reporting (`?1000h?1002h?1006h`).
        expect(writes.join('')).toContain('\u001B[?1000h\u001B[?1002h\u001B[?1006h');

        // Render transcript with multi-line Thinking + Bash ToolCall blocks.
        controllerState.blocks = [
          {
            kind: 'thinking',
            id: 'think-1',
            text: Array.from({ length: 10 }, (_, idx) => `Reasoning step ${String(idx + 1)}`).join('\n'),
            streaming: false,
          },
          {
            kind: 'tool',
            id: 'tool-1',
            toolCallId: 'call-1',
            name: 'Bash',
            args: { command: 'pnpm test' },
            argsText: '{"command":"pnpm test"}',
            status: 'done',
            output: Array.from({ length: 20 }, (_, idx) => `output line ${String(idx + 1)}`).join('\n'),
          },
        ];
        internal.renderSession(controllerState);
        tui.state.ui.renderNow(true);

        const strip = (s: string) => s.replaceAll(/\u001B\[[0-?]*[ -/]*[@-~]/g, '').replaceAll(/\u001B\]8;;.*?\u0007/g, '');
        const getFrameLines = () => {
          const ui = tui.state.ui as unknown as {
            previousScreen?: readonly string[];
            captureRenderState?: () => { previousLines: string[]; previousViewportTop: number };
          };
          if (Array.isArray(ui.previousScreen)) {
            return ui.previousScreen.map(strip);
          }
          const state = ui.captureRenderState!();
          const all = state.previousLines.map(strip);
          return all.length > 45 ? all.slice(state.previousViewportTop) : all;
        };

        let lines = getFrameLines();
        const thinkingRow = lines.findIndex((line) => line.includes('Reasoning step 1'));
        expect(thinkingRow).toBeGreaterThanOrEqual(0);
        expect(lines.some((line) => line.includes('Reasoning step 9'))).toBe(false);
        expect(tui.state.toolOutputExpanded).toBe(false);

        // Stationary left-click Thinking header row (1-indexed SGR col=5, row=thinkingRow+1) expands ONLY that block!
        clickAt(5, thinkingRow + 1);
        tui.state.ui.renderNow();
        lines = getFrameLines();
        expect(lines.some((line) => line.includes('Reasoning step 9'))).toBe(true);
        expect(lines.some((line) => line.includes('output line 18'))).toBe(false);
        expect(tui.state.toolOutputExpanded).toBe(false);

        // Global Ctrl+O (`\x0f`) expands both ToolCall and Thinking blocks together.
        inputHandler?.('\u000F');
        tui.state.ui.renderNow();
        lines = getFrameLines();
        expect(tui.state.toolOutputExpanded).toBe(true);
        expect(lines.some((line) => line.includes('output line 18'))).toBe(true);

        // Left-clicking the model pill in the Footer opens the `/model` TabbedModelSelector.
        const footerRow = lines.findIndex((line) => line.includes('model-a'));
        expect(footerRow).toBeGreaterThanOrEqual(0);
        const modelCol = lines[footerRow]!.indexOf('model-a') + 2; // 1-indexed inside `model-a`
        clickAt(modelCol, footerRow + 1);
        await vi.waitFor(() =>
          expect(tui.state.editorContainer.render(100).join('\n')).toContain('Model'),
        );
        expect(tui.state.ui.getFocusedComponent()).not.toBe(tui.state.editor);

        // Outside click above the picker dismisses ModelSelector back to editor.
        clickAt(2, 1);
        expect(tui.state.ui.getFocusedComponent()).toBe(tui.state.editor);

        // Open `/settings` dialog, click `Busy Enter behavior` to toggle to `Queue`, then outside-click to close.
        await internal.handleSlash('/settings');
        tui.state.ui.renderNow();
        lines = getFrameLines();
        const busySettingRow = lines.findIndex((line) => line.includes('Busy Enter behavior'));
        expect(busySettingRow).toBeGreaterThanOrEqual(0);
        expect(tui.state.appState.busySubmit).toBe('send_now');
        clickAt(6, busySettingRow + 1);
        expect(tui.state.appState.busySubmit).toBe('queue');

        // Wheel down inside `/settings` moves selection without closing.
        inputHandler?.(`\u001B[<65;6;${String(busySettingRow + 1)}M`);
        expect(tui.state.ui.getFocusedComponent()).not.toBe(tui.state.editor);

        // Outside click dismisses `/settings`.
        clickAt(2, 1);
        expect(tui.state.ui.getFocusedComponent()).toBe(tui.state.editor);

        // Mount an ApprovalPanel and verify outside click does NOT accidentally dismiss it,
        // while clicking an option after arming resolves the approval.
        const sync = internal as unknown as { syncInteractionBlocks(blocks: unknown[]): void };
        controllerState.busy = true;
        controllerState.blocks = [
          {
            kind: 'approval',
            id: 'approval-mouse',
            request: {
              approval_id: 'approval-mouse',
              session_id: 'session-1',
              tool_call_id: 'tool-mouse',
              tool_name: 'Bash',
              action: 'run command',
              tool_input_display: { kind: 'generic' },
              created_at: '2026-01-01T00:00:00.000Z',
              expires_at: '2026-01-01T00:01:00.000Z',
            },
            resolution: undefined,
          },
        ];
        sync.syncInteractionBlocks(controllerState.blocks);
        tui.state.ui.renderNow();
        const approvalPanel = tui.state.ui.getFocusedComponent();
        expect(approvalPanel).not.toBe(tui.state.editor);

        // Outside click on row 1 must NOT dismiss ApprovalPanel!
        clickAt(2, 1);
        expect(tui.state.ui.getFocusedComponent()).toBe(approvalPanel);
        expect(internal.client.resolveApproval).not.toHaveBeenCalled();

        // Advance past arming window and click option 1 inside ApprovalPanel.
        vi.advanceTimersByTime(500);
        tui.state.ui.renderNow();
        lines = getFrameLines();
        const approveRow = lines.findIndex((line) => line.includes('1. Approve once'));
        expect(approveRow).toBeGreaterThanOrEqual(0);
        clickAt(6, approveRow + 1);
        await vi.waitFor(() =>
          expect(internal.client.resolveApproval).toHaveBeenCalledWith(
            'session-1',
            'approval-mouse',
            expect.objectContaining({ decision: 'approved' }),
          ),
        );

        // Toggle mouse reporting off via Alt+M (`\x1bm`), verifying escape sequence & status, then back on via `/mouse on`.
        writes.length = 0;
        inputHandler?.('\u001Bm');
        expect(tui.state.appState.mouse).toBe(false);
        expect(writes.join('')).toContain('\u001B[?1006l');
        expect(writes.join('')).toContain('\u001B[?1000l');
        expect(internal.showStatus).toHaveBeenCalledWith(
          'Mouse reporting off — drag to select text',
          { transient: true },
        );

        writes.length = 0;
        await internal.handleSlash('/mouse on');
        expect(tui.state.appState.mouse).toBe(true);
        expect(writes.join('')).toContain('\u001B[?1000h\u001B[?1002h\u001B[?1006h');
        expect(internal.showStatus).toHaveBeenCalledWith(
          'Mouse reporting on',
          { transient: true },
        );

        tui.state.ui.stop({ preserveScreen: true });
      } finally {
        vi.useRealTimers();
      }
    });
  });
});

it('reports a definite send-now authentication failure from the busy Enter path', async () => {
  const { tui, controller, controllerState } = driver();
  const status = (tui as unknown as { programStatus: { requireAuth(message: string | undefined): void } }).programStatus;
  const requireAuth = vi.spyOn(status, 'requireAuth');
  controllerState.busy = true;
  controller.sendPromptNow.mockRejectedValueOnce(new SendNowError('submit', new ApiError({ code: 40111, msg: 'Sign in required', data: null })));
  tui.state.editor.onSubmit?.('Continue');
  await vi.waitFor(() => expect(requireAuth).toHaveBeenCalledWith('Sign in required (code 40111)'));
});

it('steers the focused child agent when child is busy even if main is idle', async () => {
  const { tui, controller, controllerState } = driver();
  controllerState.busy = false;
  controller.getAgentState.mockReturnValue({ ...controllerState, busy: true });
  controller.getPendingSteers.mockReturnValue([]);
  controller.sendPromptNow.mockResolvedValue({ promptId: 'steer-1', outcome: 'steered' });
  (tui as unknown as { focusedAgentId: string }).focusedAgentId = 'branch-1';

  tui.state.editor.onSubmit?.('Focus here');
  await vi.waitFor(() =>
    expect(controller.sendPromptNow).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: 'branch-1', text: 'Focus here' }),
    ),
  );
  expect(controller.getPendingSteers).toHaveBeenCalledWith('branch-1');
});

it('ignores stale skill command responses after switching sessions', async () => {
  const { tui } = driver();
  const internal = tui as unknown as {
    client: { listSkills: ReturnType<typeof vi.fn> };
    controller: { sessionId: string };
    skillCommands: Map<string, unknown>;
    refreshSkillCommands(sessionId: string): Promise<void>;
  };
  let resolveSkills!: (value: { skills: Array<{ name: string; description: string }> }) => void;
  internal.client.listSkills.mockReturnValueOnce(
    new Promise((resolve) => {
      resolveSkills = resolve;
    }),
  );

  const pending = internal.refreshSkillCommands('session-1');
  internal.controller = { ...internal.controller, sessionId: 'session-2' };
  resolveSkills({ skills: [{ name: 'stale-skill', description: 'from old session' }] });
  await pending;

  expect(internal.skillCommands.has('stale-skill')).toBe(false);
});

it('retries failed tool detail lookups and clears requested task details on target switch', async () => {
  const { DaemonContentContinuationManager } = await import('#/tui/daemon/content-continuation');
  const manager = new DaemonContentContinuationManager();
  const lookupToolCall = vi
    .fn()
    .mockRejectedValueOnce(new Error('transient network error'))
    .mockResolvedValue({ status: 'found' });
  const loadTranscriptDetail = vi
    .fn()
    .mockRejectedValueOnce(new Error('transient detail error'))
    .mockResolvedValue(true);
  const fakeController = {
    beginContentRead: vi.fn(() => ({ release: vi.fn(), retry: vi.fn() })),
    contentRefsFor: vi.fn(() => []),
    isContentRange: vi.fn(() => false),
    readContentRange: vi.fn(async () => ''),
    loadTranscriptDetail,
    lookupToolCall,
    getToolCallDetail: vi.fn(() => undefined),
    getContentRevision: vi.fn(() => 0),
  };

  manager.setTarget(fakeController, 'main');
  manager.setExpanded(true);
  const blocks = [
    {
      kind: 'tool',
      id: 'b1',
      toolCallId: 'tc-1',
      name: 'Read',
      status: 'done',
      input: {},
    },
    {
      kind: 'shell',
      id: 'b2',
      commandId: 'sh-1',
      command: 'echo hi',
      done: true,
      outputDetail: { agentId: 'main', taskId: 'task-1' },
    },
  ] as unknown as Parameters<typeof manager.syncBlocks>[0];

  manager.syncBlocks(blocks);
  await vi.waitFor(() => expect(lookupToolCall).toHaveBeenCalledTimes(2));
  await vi.waitFor(() => expect(loadTranscriptDetail).toHaveBeenCalledTimes(1));

  // Failed non-abort calls release their dedup keys so the next sync retries them.
  manager.syncBlocks(blocks);
  await vi.waitFor(() => expect(lookupToolCall).toHaveBeenCalledTimes(3));
  await vi.waitFor(() => expect(loadTranscriptDetail).toHaveBeenCalledTimes(2));
});

it('aborts openSession when dispose runs during switchSession without leaking a controller', async () => {
  const { tui } = driver();
  const internal = tui as unknown as {
    controller: unknown;
    programStatus: { switchSession: ReturnType<typeof vi.fn> };
    openSession(sessionId: string): Promise<void>;
    dispose(): Promise<void>;
  };
  let resolveSwitch!: () => void;
  internal.programStatus.switchSession = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        resolveSwitch = resolve;
      }),
  );

  const pendingOpen = internal.openSession('session-after-dispose');
  await internal.dispose();
  resolveSwitch();
  await pendingOpen;

  expect(internal.controller).toBeUndefined();
});

it('closes an in-flight controller cleanly if a superseding openSession rejects during switchSession', async () => {
  const { tui } = driver();
  const internal = tui as unknown as {
    controller: { sessionId: string; close: () => void } | undefined;
    client: {
      klient: {
        session: (id: string) => {
          view: SessionViewFacade;
        };
      };
    };
    programStatus: { switchSession: ReturnType<typeof vi.fn> };
    openSession(sessionId: string): Promise<void>;
  };
  let resolveSnapshotA!: () => void;
  let subscribeCloseSpy: ReturnType<typeof vi.fn<() => void>> | undefined;
  internal.programStatus.switchSession = vi
    .fn()
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new Error('switch B failed'));
  const origSession = internal.client.klient.session;
  internal.client.klient.session = (id: string) => {
    const base = origSession(id);
    if (id !== 'session-a') return base;
    return {
      ...base,
      view: {
        ...base.view,
        snapshot: () =>
          new Promise((resolve) => {
            resolveSnapshotA = () => resolve(sessionSnapshot('session-a'));
          }),
        subscribe: (input, onSignal) => {
          const handle = base.view.subscribe(input, onSignal);
          subscribeCloseSpy = vi.fn(() => handle.close());
          return { ...handle, close: subscribeCloseSpy };
        },
      },
    };
  };

  const openA = internal.openSession('session-a');
  await vi.waitFor(() => expect(internal.controller?.sessionId).toBe('session-a'));
  await expect(internal.openSession('session-b')).rejects.toThrow('switch B failed');
  resolveSnapshotA();
  await openA;

  expect(internal.controller).toBeUndefined();
  expect(subscribeCloseSpy).toHaveBeenCalled();
});

it('routes /compact to prompt submission when an external executor advertises compact and guards mismatched /login targets', async () => {
  const { internal, controller, agentFacade } = driver();
  const agyItem = {
    id: 'antigravity-acp',
    label: 'Antigravity',
    protocol: 'acp-v1',
    status: 'ready',
    model_binding: 'mapped',
    thinking_binding: 'mapped',
    capabilities: {
      prompt_deliveries: ['preamble'],
      steer: 'native',
      permission: { trust_engine_settings: false },
      thinking_binding: true,
      negotiated: { slash_commands: ['compact'] },
    },
  };
  const workItem = {
    ...agyItem,
    id: 'instance-agy-work',
    label: 'Antigravity · Work',
    instance: { source_executor: 'antigravity-acp' },
  };
  (internal as unknown as Record<string, unknown>)['executorCatalog'] = [agyItem, workItem];
  const baseState = controller.getState() as Record<string, unknown>;
  controller.getState = vi.fn(() => ({
    ...baseState,
    session: {
      id: 'session-1',
      status: 'idle',
      created_at: '',
      updated_at: '',
      workspace_id: 'ws-1',
      cwd: 'C:\\repo',
      executor_id: 'antigravity-acp',
      negotiated: { slash_commands: ['compact'] },
    },
  })) as unknown as typeof controller.getState;
  const sendPromptSpy = vi.fn(async () => undefined);
  (internal as unknown as Record<string, unknown>)['sendPrompt'] = sendPromptSpy;

  await internal.handleSlash('/compact keep auth state');
  expect(sendPromptSpy).toHaveBeenCalledWith('/compact keep auth state');
  expect(agentFacade.compact).not.toHaveBeenCalled();

  const completeSpy = vi.fn();
  (internal.client as unknown as Record<string, unknown>)['completeAntigravityLogin'] = completeSpy;
  (internal as unknown as Record<string, unknown>)['pendingAntigravityLogin'] = {
    handle: 'h-work',
    instanceId: 'instance-agy-work',
  };
  await expect(internal.handleSlash('/login antigravity-acp 4/0A-wrong-target')).rejects.toThrow('instance-agy-work');
  expect(completeSpy).not.toHaveBeenCalled();
});

describe('Claude Code parity: single-owner pending queue, passive Enter, atomic recall, and narrow frames', () => {
  it('submits plain busy Enter with preemptForeground: false and keeps routine acceptance quiet', async () => {
    const { tui, internal, controller, controllerState } = driver();
    controllerState.busy = true;
    tui.state.editor.onSubmit?.('follow up after tool');
    await vi.waitFor(() => expect(controller.sendPromptNow).toHaveBeenCalledOnce());
    expect(controller.sendPromptNow).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: 'main',
        text: 'follow up after tool',
        preemptForeground: false,
      }),
    );
    expect(controller.accelerateSteer).not.toHaveBeenCalled();
    expect(internal.showStatus).not.toHaveBeenCalled();
  });

  it('prevents double-press acceleration while accelerateSteer is in flight', async () => {
    const { tui, controller, controllerState } = driver();
    controllerState.busy = true;
    controllerState.abortableTurnId = 14;
    controllerState.queuedPromptIds = ['q-1'];
    let resolveAccel!: (value: { outcome: 'accepted' }) => void;
    controller.accelerateSteer.mockImplementationOnce(
      () => new Promise((resolve) => { resolveAccel = resolve; }),
    );

    tui.state.editor.handleInput('\u0013');
    tui.state.editor.handleInput('\u0013');
    await vi.waitFor(() => expect(controller.accelerateSteer).toHaveBeenCalledOnce());

    resolveAccel({ outcome: 'accepted' });
    await vi.waitFor(() => expect(controller.accelerateSteer).toHaveBeenCalledOnce());
    tui.state.editor.handleInput('\u0013');
    await vi.waitFor(() => expect(controller.accelerateSteer).toHaveBeenCalledTimes(2));
  });

  it('keeps single visible preview per ID in QueueBanner without transcript duplication, retains exceptional receipts in transcript, and separates identical texts by ID', () => {
    const { tui, internal, controller, controllerState } = driver();
    controllerState.busy = true;
    controllerState.queuedPromptIds = ['q-1', 'q-2'];
    controllerState.blocks = [
      { kind: 'tool', id: 'tool-run', toolCallId: 'tc-1', name: 'Bash', status: 'running', input: {} },
      { kind: 'user', id: 'u-w1', promptId: 'w-1', userMessageId: 'u-w1', text: 'same text', steerStatus: 'waiting', createdAt: '2026-01-01T00:00:01.000Z' },
      { kind: 'user', id: 'u-q1', promptId: 'q-1', userMessageId: 'u-q1', text: 'same text', promptStatus: 'queued', createdAt: '2026-01-01T00:00:02.000Z' },
      { kind: 'user', id: 'u-q2', promptId: 'q-2', userMessageId: 'u-q2', text: 'after turn finishes', promptStatus: 'queued', createdAt: '2026-01-01T00:00:03.000Z' },
      { kind: 'user', id: 'u-unconfirmed', promptId: 'unc-1', userMessageId: 'u-unconfirmed', text: 'unknown delivery', steerStatus: 'unconfirmed', createdAt: '2026-01-01T00:00:04.000Z' },
      { kind: 'user', id: 'u-held', promptId: 'held-1', userMessageId: 'u-held', text: 'held receipt', steerStatus: 'held', createdAt: '2026-01-01T00:00:05.000Z' },
      { kind: 'user', id: 'u-delivered', promptId: 'del-1', userMessageId: 'u-delivered', text: 'already delivered', createdAt: '2026-01-01T00:00:00.000Z' },
    ];
    controller.getPendingSteers.mockReturnValue([
      { promptId: 'w-1', userMessageId: 'u-w1', text: 'same text', phase: 'waiting', createdAt: '2026-01-01T00:00:01.000Z' },
      { promptId: 'unc-1', userMessageId: 'u-unconfirmed', text: 'unknown delivery', phase: 'unconfirmed', createdAt: '2026-01-01T00:00:04.000Z' },
      { promptId: 'held-1', userMessageId: 'u-held', text: 'held receipt', phase: 'held', createdAt: '2026-01-01T00:00:05.000Z' },
    ]);

    internal.renderTranscript(controllerState);

    const renderedTranscript = transcriptText(tui, 80);
    expect(renderedTranscript).not.toContain('same text');
    expect(renderedTranscript).not.toContain('after turn finishes');
    expect(renderedTranscript).toContain('already delivered');
    expect(renderedTranscript).toContain('unknown delivery');
    expect(renderedTranscript).toContain('Delivery unknown · check before retry');
    expect(renderedTranscript).toContain('held receipt');
    expect(renderedTranscript).toContain('On hold · review saved prompt');

    const banner = (tui as unknown as { queueBanner: { render(w: number): string[] } }).queueBanner;
    for (const width of [45, 60] as const) {
      const lines = banner.render(width);
      expect(lines.length).toBeGreaterThan(0);
      expect(lines.length).toBeLessThanOrEqual(4);
      for (const line of lines) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(width);
      }
      const plain = lines.map(plainText).join('\n');
      expect(plain).toContain('After tool');
      expect(plain).toContain('Next turn');
      expect(plain).not.toContain('unknown delivery');
      expect(plain).not.toContain('held receipt');
      if (width === 45) {
        expect(plain).toContain('↑ edit last · Ctrl+S send now');
      } else {
        expect(plain).toContain('↑ edit last · Ctrl+Enter / Ctrl+S send now');
      }
    }

    const projection = buildFocusedPendingProjection(
      'main',
      controllerState as unknown as Parameters<typeof buildFocusedPendingProjection>[1],
      controller.getPendingSteers('main'),
    );
    expect(projection.bannerItems.map((item) => item.id)).toEqual(['w-1', 'q-1', 'q-2']);
    expect(projection.recallCandidateId).toBe('q-2');
    expect(projection.acceleratablePromptIds).toEqual(['w-1', 'q-1', 'q-2']);
    const filtered = filterBannerOwnedBlocks(
      controllerState.blocks as unknown as Parameters<typeof filterBannerOwnedBlocks>[0],
      projection,
    );
    expect(filtered.some((b) => b.kind === 'user' && b.promptId === 'w-1')).toBe(false);
    expect(filtered.some((b) => b.kind === 'user' && b.promptId === 'del-1')).toBe(true);
  });

  it('recalls newest waiting steer or queued prompt on ↑ and Alt+↑, guards attachments, mid-flight edits, and already-started races', async () => {
    const { tui, internal, controller, controllerState, queuedPromptContents } = driver();
    controllerState.busy = true;
    controllerState.blocks = [
      { kind: 'user', id: 'u-w1', promptId: 'w-1', text: 'first steer', steerStatus: 'waiting', createdAt: '2026-01-01T00:00:01.000Z' },
    ];
    controller.getPendingSteers.mockReturnValue([
      { promptId: 'w-1', userMessageId: 'u-w1', text: 'first steer', phase: 'waiting', createdAt: '2026-01-01T00:00:01.000Z' },
    ]);
    queuedPromptContents.set('w-1', [{ type: 'text', text: 'first steer full text' }]);

    tui.state.editor.handleInput('\u001B[A');
    await vi.waitFor(() => expect(controller.abortPrompt).toHaveBeenCalledWith('w-1'));
    expect(tui.state.editor.getText()).toBe('first steer full text');

    // Non-text attachment guard: must NOT abort prompt with image/file parts.
    tui.state.editor.setText('');
    controller.abortPrompt.mockClear();
    controller.getPendingSteers.mockReturnValue([]);
    controllerState.queuedPromptIds = ['q-img'];
    queuedPromptContents.set('q-img', [
      { type: 'text', text: 'check screenshot' },
      { type: 'image', source: { kind: 'file', file_id: 'f-1' } },
    ]);
    tui.state.editor.handleInput('\u001B[1;3A');
    await vi.waitFor(() =>
      expect(internal.showStatus).toHaveBeenCalledWith(
        'Cannot recall message with attachments; it stays pending.',
        { transient: true },
      ),
    );
    expect(controller.abortPrompt).not.toHaveBeenCalled();
    expect(tui.state.editor.getText()).toBe('');

    // Already-started race: abortPrompt returns false -> editor stays empty.
    controllerState.queuedPromptIds = ['q-race'];
    queuedPromptContents.set('q-race', [{ type: 'text', text: 'too late' }]);
    controller.abortPrompt.mockResolvedValueOnce(false);
    tui.state.editor.handleInput('\u001B[A');
    await vi.waitFor(() =>
      expect(internal.showStatus).toHaveBeenCalledWith('That message has already started.', { transient: true }),
    );
    expect(tui.state.editor.getText()).toBe('');

    // Mid-flight edit before abort: cancels recall without calling abortPrompt or overwriting draft.
    controllerState.queuedPromptIds = ['q-edit-before'];
    let resolveRead!: (content: readonly MessageContent[] | undefined) => void;
    controller.readQueuedPromptContent.mockImplementationOnce(
      () => new Promise((resolve) => { resolveRead = resolve; }),
    );
    controller.abortPrompt.mockClear();
    tui.state.editor.handleInput('\u001B[A');
    tui.state.editor.setText('new manual typing');
    resolveRead([{ type: 'text', text: 'pulled text' }]);
    await Promise.resolve();
    await Promise.resolve();
    expect(controller.abortPrompt).not.toHaveBeenCalled();
    expect(tui.state.editor.getText()).toBe('new manual typing');

    // Mid-flight edit during abort: saves withdrawn text to cleared-draft ring instead of overwriting draft.
    tui.state.editor.setText('');
    controllerState.queuedPromptIds = ['q-edit-during'];
    queuedPromptContents.set('q-edit-during', [{ type: 'text', text: 'saved to cleared drafts' }]);
    let resolveAbort!: (aborted: boolean) => void;
    controller.abortPrompt.mockImplementationOnce(
      () => new Promise((resolve) => { resolveAbort = resolve; }),
    );
    tui.state.editor.handleInput('\u001B[A');
    await vi.waitFor(() => expect(controller.abortPrompt).toHaveBeenCalledWith('q-edit-during'));
    tui.state.editor.setText('typed while aborting');
    resolveAbort(true);
    await vi.waitFor(() =>
      expect(internal.showStatus).toHaveBeenCalledWith(
        'Withdrew pending prompt (saved to Ctrl+R history because draft or conversation changed).',
        { transient: true },
      ),
    );
    expect(tui.state.editor.getText()).toBe('typed while aborting');
  });

  it('refreshes child QueueBanner on child updates without touching main queue or showing main-only recall hint', () => {
    const { tui, internal, controller, controllerState, ensureAgentState } = driver();
    controllerState.busy = true;
    controllerState.queuedPromptIds = ['main-q1'];
    const childState = ensureAgentState('child-1');
    childState.busy = true;
    childState.blocks = [
      { kind: 'user', id: 'cu-1', promptId: 'child-s1', userMessageId: 'cu-1', text: 'child follow-up', steerStatus: 'waiting', createdAt: '2026-01-01T00:00:01.000Z' },
    ];
    controller.getPendingSteers.mockImplementation((agentId) =>
      agentId === 'child-1'
        ? [{ promptId: 'child-s1', userMessageId: 'cu-1', text: 'child follow-up', phase: 'waiting', createdAt: '2026-01-01T00:00:01.000Z' }]
        : [],
    );

    (tui as unknown as { focusedAgentId: string }).focusedAgentId = 'child-1';
    internal.renderTranscript(childState);

    const banner = (tui as unknown as { queueBanner: { render(w: number): string[] } }).queueBanner;
    const childBanner = banner.render(80).map(plainText).join('\n');
    expect(childBanner).toContain('After step');
    expect(childBanner).toContain('child follow-up');
    expect(childBanner).not.toContain('↑ edit last');
    expect(childBanner).not.toContain('send now');
    expect(transcriptText(tui, 80)).not.toContain('child follow-up');
  });

  it('keeps attachment settlement active while a user block still carries steerStatus', () => {
    const base = createViewState('session-1');
    expect(
      projectAttachmentSettlement(
        { promptId: 'p-1' },
        {
          ...base,
          blocks: [{ kind: 'user', id: 'u-1', promptId: 'p-1', createdAt: '2026-01-01T00:00:00.000Z', text: 'with image', steerStatus: 'waiting' }],
        },
      ),
    ).toBe('active');
    expect(
      projectAttachmentSettlement(
        { promptId: 'p-1' },
        {
          ...base,
          blocks: [{ kind: 'user', id: 'u-1', promptId: 'p-1', createdAt: '2026-01-01T00:00:00.000Z', text: 'with image' }],
        },
      ),
    ).toBe('terminal');
  });
});

describe('native branch queue ownership', () => {
  function branchDriver() {
    const ui = driver();
    const { controllerState, ensureAgentState, sessionFacade, internal } = ui;
    sessionFacade.agents.mockResolvedValue({
      side: { labels: { branch: 'true' } },
      other: { labels: { branch: 'true' } },
      worker: { labels: {} },
      external: { labels: { branch: 'true' }, executor: 'external' },
    });
    controllerState.queuedPromptIds = ['same'];
    controllerState.queuedPromptMeta = { same: { content: [{ type: 'text', text: 'main-only' }] } };
    controllerState.abortableTurnId = 3;
    const side = ensureAgentState('side');
    side.busy = true;
    side.abortableTurnId = 17;
    side.queuedPromptIds = ['first', 'same'];
    side.queuedPromptMeta = {
      first: { queuePosition: 0, content: [{ type: 'text', text: 'branch-first' }] },
      '\u0000model-switch:op-1': { queuePosition: 1 },
      same: { queuePosition: 2, content: [{ type: 'text', text: 'branch-last' }] },
    };
    const banner = () => plainText(internal.queueBanner.render(100).join('\n'));
    return { ...ui, side, banner };
  }

  it('renders the focused drain order and only its own durable receipts, even across same-ID focus changes', async () => {
    const { internal, controllerState, side, emitAgent, tui, banner } = branchDriver();
    const receipt = (text: string) => ({
      prompt_id: 'collision', admission: 'held', created_at: '2026-01-01T00:00:00Z',
      content: [{ type: 'text', text }],
    });
    controllerState.durableIngress = [receipt('main-receipt'), { ...receipt('side-receipt'), agent_id: 'side' },
      { ...receipt('other-receipt'), agent_id: 'other' }];
    await internal.handleSlash('/agent-transcript side');
    expect(banner()).toMatch(/branch-first\n.*Model switch.*op-1\n.*branch-last/u);
    expect(banner()).not.toContain('main-only');
    expect(transcriptText(tui)).toContain('side-receipt');
    expect(transcriptText(tui)).not.toMatch(/main-receipt|other-receipt/u);
    side.queuedPromptMeta['same'] = { queuePosition: 2, content: [{ type: 'text', text: 'updated' }] };
    emitAgent('side');
    expect(banner()).toContain('updated');
    await internal.handleSlash('/agent-transcript other');
    expect(banner()).toBe('');
    expect(transcriptText(tui)).toContain('other-receipt');
    expect(transcriptText(tui)).not.toContain('side-receipt');
    await internal.handleSlash('/branch main');
    emitAgent('side');
    expect(banner()).toContain('main-only');
    expect(banner()).not.toContain('updated');
    expect(transcriptText(tui)).toContain('main-receipt');
    expect(transcriptText(tui)).not.toContain('side-receipt');
  });

  it('holds Alt+Up in place, preserves the original attachment and replaces rather than steering a busy branch', async () => {
    const { internal, controller, queuedPromptContents, tui, banner } = branchDriver();
    const media = { type: 'image' as const, source: { kind: 'file' as const, file_id: 'branch-image' } };
    queuedPromptContents.set('same', [{ type: 'text', text: 'complete text' }, media]);
    await internal.handleSlash('/agent-transcript side');
    tui.state.editor.handleInput('\u001B[1;3A');
    await vi.waitFor(() => { expect(tui.state.editor.getText()).toBe('complete text'); });
    expect(controller.holdQueued).toHaveBeenCalledWith('same', true, 'side');
    expect(controller.readQueuedPromptContent).toHaveBeenCalledWith('same', expect.any(AbortSignal), 'side');
    expect(banner()).toContain('keeping 1 attachment');
    tui.state.editor.setText('revised');
    tui.state.editor.handleInput('\r');
    await vi.waitFor(() => { expect(controller.holdQueued).toHaveBeenLastCalledWith('same', false, 'side'); });
    expect(controller.replaceQueued).toHaveBeenCalledExactlyOnceWith('same', 'revised', [media], undefined, 'side');
    expect(controller.abortPrompt).not.toHaveBeenCalled();
    expect(controller.sendPromptNow).not.toHaveBeenCalled();
    expect(controller.sendPrompt).not.toHaveBeenCalled();
  });

  it('releases on focus loss, including when the content read is still pending', async () => {
    const { internal, controller, queuedPromptContents, tui, banner } = branchDriver();
    queuedPromptContents.set('same', [{ type: 'text', text: 'branch edit' }]);
    await internal.handleSlash('/agent-transcript side');
    tui.state.editor.handleInput('\u001B[1;3A');
    await vi.waitFor(() => { expect(tui.state.editor.getText()).toBe('branch edit'); });
    await internal.handleSlash('/branch main');
    expect(controller.holdQueued).toHaveBeenLastCalledWith('same', false, 'side');
    expect(tui.state.editor.getText()).toBe('');
    expect(banner()).toContain('main-only');
    await internal.handleSlash('/agent-transcript side');
    const read = Promise.withResolvers<readonly MessageContent[]>();
    controller.readQueuedPromptContent.mockReturnValueOnce(read.promise);
    tui.state.editor.handleInput('\u001B[1;3A');
    await vi.waitFor(() => { expect(controller.readQueuedPromptContent).toHaveBeenCalledTimes(2); });
    await internal.handleSlash('/agent-transcript other');
    expect(controller.holdQueued.mock.calls).toEqual([
      ['same', true, 'side'], ['same', false, 'side'], ['same', true, 'side'], ['same', false, 'side'],
    ]);
    read.resolve([{ type: 'text', text: 'late edit' }]);
    await read.promise;
    expect(tui.state.editor.getText()).toBe('');
    expect(controller.replaceQueued).not.toHaveBeenCalled();
  });

  it('accelerates the branch turn and ignores same-ID main ingress during deferred draft admission', async () => {
    const { internal, controller, controllerState, emitController, tui } = branchDriver();
    await internal.handleSlash('/agent-transcript side');
    tui.state.editor.handleInput('\u0013');
    await vi.waitFor(() => {
      expect(controller.accelerateSteer).toHaveBeenCalledExactlyOnceWith({
        agentId: 'side', expectedTurnId: 17, promptIds: ['first', 'same'],
      });
    });
    controllerState.durableIngress = [{ prompt_id: 'draft', admission: 'failed' }];
    controller.sendPromptNow.mockResolvedValueOnce({ promptId: 'draft', outcome: 'restoring' });
    tui.state.editor.setText('a deferred prompt');
    tui.state.editor.handleInput('\u0013');
    await vi.waitFor(() => { expect(controller.subscribe).toHaveBeenCalled(); });
    controllerState.durableIngress.push({ prompt_id: 'draft', admission: 'admitted', delivery_state: 'accepted', agent_id: 'side' });
    emitController();
    await vi.waitFor(() => {
      expect(controller.accelerateSteer).toHaveBeenLastCalledWith({
        agentId: 'side', expectedTurnId: 17, promptIds: ['first', 'same', 'draft'],
      });
    });
  });

  it('keeps busy Enter passive send-now, honors queue mode and settles same-ID media on the submitting agent only', async () => {
    const { internal, controller, controllerState, side, tui, emitAgent, filesFacade } = branchDriver();
    const main = internal.imageAttachments.addImage(new Uint8Array([1]), 'image/png', 1, 1, undefined, 'main-upload');
    await internal.handleInput(`main ${main.placeholder}`);
    await internal.handleSlash('/agent-transcript side');
    tui.state.editor.setText('passive steer');
    tui.state.editor.handleInput('\r');
    await vi.waitFor(() => {
      expect(controller.sendPromptNow).toHaveBeenCalledWith(expect.objectContaining({
        agentId: 'side', text: 'passive steer', preemptForeground: false,
      }));
    });
    expect(controller.accelerateSteer).not.toHaveBeenCalled();
    tui.state.appState.busySubmit = 'queue';
    internal.skillCommands.set('review', { commandName: 'review', name: 'review', description: 'Review' });
    const image = internal.imageAttachments.addImage(new Uint8Array([2]), 'image/png', 1, 1, undefined, 'side-upload');
    tui.state.editor.setText(`inspect /review ${image.placeholder}`);
    tui.state.editor.handleInput('\r');
    await vi.waitFor(() => {
      expect(controller.sendPrompt).toHaveBeenLastCalledWith(expect.objectContaining({
        agentId: 'side', promptId: expect.any(String), skills: [{ name: 'review' }],
        content: [{ type: 'text', text: 'inspect /review ' }, { type: 'image', source: { kind: 'file', file_id: 'side-upload' } }],
      }));
    });
    expect(internal.attachmentSettlementLeases.size).toBe(2);
    await internal.handleSlash('/branch main');
    controllerState.blocks = [{ kind: 'user', promptId: 'prompt-1' }];
    internal.settleAttachmentLeases(controllerState);
    expect(filesFacade.delete.mock.calls).toEqual([['main-upload']]);
    side.blocks = [{ kind: 'user', promptId: 'prompt-1' }];
    emitAgent('side');
    await vi.waitFor(() => { expect(internal.attachmentSettlementLeases.size).toBe(0); });
    expect(filesFacade.delete.mock.calls).toEqual([['main-upload'], ['side-upload']]);
    expect(controller.releaseAgentView).toHaveBeenCalledWith(controller.retainAgentView.mock.calls[0]![0]);
  });

  function queueSelector(tui: DaemonTUI) {
    return (label: string) => {
      const picker = tui.state.editorContainer.children[0]!;
      const rendered = () => plainText(picker.render(80).join('\n'));
      expect(rendered()).toContain(label);
      for (let i = 0; i < 10 && !rendered().includes(`❯ ${label}`); i++) picker.handleInput?.('\u001B[B');
      expect(rendered()).toContain(`❯ ${label}`);
      picker.handleInput?.('\r');
    };
  }

  it('operates the mounted /queue picker by canonical slot, preserving /queue <prompt> and /unqueue', async () => {
    const { internal, controller, tui, queuedPromptContents } = branchDriver();
    await internal.handleSlash('/agent-transcript side');
    const select = queueSelector(tui);
    for (const action of ['Move up', 'Wait for tasks', 'Send now']) {
      await internal.handleSlash('/queue');
      select('3. branch-last');
      select(action);
    }
    expect(controller.moveQueued).toHaveBeenCalledWith('same', 1, 'side');
    expect(controller.setQueuedTiming).toHaveBeenCalledWith('same', 'tasks_done', 'side');
    expect(controller.steerQueued).toHaveBeenCalledWith('same', 'side');
    await internal.handleSlash('/queue');
    select('Clear all queued messages');
    expect(controller.clearQueue).not.toHaveBeenCalled();
    select('Clear queue');
    expect(controller.clearQueue).toHaveBeenCalledWith('side');
    await internal.handleSlash('/queue clear');
    expect(controller.sendPrompt).toHaveBeenCalledWith(expect.objectContaining({ text: 'clear', agentId: 'side' }));
    queuedPromptContents.set('same', [{ type: 'text', text: 'withdrawn' }]);
    await internal.handleSlash('/unqueue');
    expect(controller.abortPrompt).toHaveBeenCalledWith('same', 'side');
    expect(tui.state.editor.getText()).toBe('withdrawn');
  });

  it('blocks queue recall while session cleanup is awaiting staged upload deletion', async () => {
    const { internal, controller, tui, queuedPromptContents, filesFacade } = branchDriver();
    await internal.handleSlash('/agent-transcript side');
    const deletion = Promise.withResolvers<void>();
    filesFacade.delete.mockReturnValueOnce(deletion.promise);
    internal.imageAttachments.addImage(new Uint8Array([1]), 'image/png', 1, 1, undefined, 'staged');
    queuedPromptContents.set('same', [{ type: 'text', text: 'old session' }]);
    internal.startupOverridesPending = false;
    const opening = internal.openSession('session-2');
    await vi.waitFor(() => { expect(filesFacade.delete).toHaveBeenCalledWith('staged'); });
    tui.state.editor.handleInput('\u001B[1;3A');
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    deletion.resolve();
    await opening;
    tui.state.editor.setText('new session');
    tui.state.editor.handleInput('\r');
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    expect(controller.replaceQueued).not.toHaveBeenCalled();
    expect(controller.holdQueued).not.toHaveBeenCalled();
    expect(controller.readQueuedPromptContent).not.toHaveBeenCalled();
  });

  it('moves up one engine slot across a switch after a hidden accepted steer', async () => {
    const { internal, controller, tui, side } = branchDriver();
    controller.getPendingSteers.mockReturnValue([{ promptId: 'accepted', phase: 'waiting', text: 'steer', createdAt: '2026-01-01T00:00:00Z' }]);
    side.queuedPromptMeta = {
      first: { queuePosition: 1, content: [{ type: 'text', text: 'P1' }] },
      '\u0000model-switch:op-1': { queuePosition: 2 },
      same: { queuePosition: 3, content: [{ type: 'text', text: 'P2' }] },
    };
    await internal.handleSlash('/agent-transcript side');
    await internal.handleSlash('/queue');
    const picker = tui.state.editorContainer.children[0]!;
    picker.handleInput?.('\u001B[B');
    expect(plainText(picker.render(80).join('\n'))).toMatch(/❯ \d+\. P2/u);
    picker.handleInput?.('\r');
    queueSelector(tui)('Move up');
    expect(controller.moveQueued).toHaveBeenCalledWith('same', 2, 'side');
  });

  it.each([false, true])('loads saved branch ingress and sets admission only after learning persistence (temporary=%s)', async (temporary) => {
    const { internal, tui, sessionFacade } = branchDriver();
    const saved = sessionSnapshot('session-1', 'model-a');
    const snapshot = Promise.withResolvers<SessionSnapshotResponse>();
    sessionFacade.view.snapshot = vi.fn(async () => snapshot.promise);
    internal.client.klient['session'] = () => sessionFacade;
    const listDurableIngress = vi.fn(async () => ({ ingress: [{
      prompt_id: 'persisted', agent_id: 'side', admission: 'held', created_at: '2026-01-01T00:00:00Z',
      content: [{ type: 'text', text: 'saved branch receipt' }],
    }] }));
    Object.assign(internal.client, { listDurableIngress });
    internal.startupOverridesPending = false;
    const opening = internal.openSession('session-1');
    await vi.waitFor(() => { expect(sessionFacade.view.snapshot).toHaveBeenCalled(); });
    expect(listDurableIngress).not.toHaveBeenCalled();
    snapshot.resolve(temporary ? { ...saved, session: { ...saved.session, ephemeral: true } } : saved);
    await opening;
    await internal.handleSlash('/agent-transcript side');
    internal.client.submitPrompt.mockResolvedValueOnce({ prompt_id: 'new', admission: 'held', content: [{ type: 'text', text: 'follow-up' }] });
    await internal.handleSlash('/queue follow-up');
    expect(listDurableIngress.mock.calls.length > 0).toBe(!temporary);
    expect(transcriptText(tui).includes('saved branch receipt')).toBe(!temporary);
    expect(internal.client.submitPrompt.mock.calls[0]?.[1].admission).toBe(temporary ? undefined : 'durable');
  });

  it('does not resurrect restoring receipts when the agent transcript takes ownership', async () => {
    const { internal, controllerState, side, banner, emitAgent } = branchDriver();
    controllerState.durableIngress = [{ prompt_id: 'race', agent_id: 'side', admission: 'restoring',
      content: [{ type: 'text', text: 'cold message' }] }];
    side.queuedPromptIds = [];
    side.queuedPromptMeta = {};
    await internal.handleSlash('/agent-transcript side');
    expect(banner()).toContain('Preparing');
    side.queuedPromptIds = ['race'];
    side.queuedPromptMeta = { race: { content: [{ type: 'text', text: 'cold message' }] } };
    emitAgent('side');
    expect(banner()).toContain('Next turn');
    expect(banner()).not.toContain('Preparing');
    side.queuedPromptIds = [];
    side.queuedPromptMeta = {};
    side.activePromptId = 'race';
    emitAgent('side');
    expect(banner()).toBe('');
    side.activePromptId = undefined;
    side.blocks = [{ kind: 'user', turnId: 't7', promptId: 'race', text: 'cold message', id: 'u7' }];
    emitAgent('side');
    expect(banner()).toBe('');
  });

  it('releases a held branch prompt once the session recovers from resync after focus loss', async () => {
    const { internal, controller, tui, queuedPromptContents, controllerState, emitController } = branchDriver();
    const dispatch = vi.fn();
    controller.holdQueued.mockImplementation(async (id, held, agentId) => {
      assertSessionWritable(controllerState);
      dispatch(id, held, agentId);
      return true;
    });
    queuedPromptContents.set('same', [{ type: 'text', text: 'editing' }]);
    await internal.handleSlash('/agent-transcript side');
    tui.state.editor.handleInput('\u001B[1;3A');
    await vi.waitFor(() => { expect(tui.state.editor.getText()).toBe('editing'); });
    controllerState.resyncing = true;
    await internal.handleSlash('/branch main');
    expect(tui.state.editor.getText()).toBe('');
    expect(dispatch.mock.calls).toEqual([['same', true, 'side']]);
    controllerState.resyncing = false;
    emitController();
    await vi.waitFor(() => { expect(dispatch).toHaveBeenCalledWith('same', false, 'side'); });
    emitController();
    expect(dispatch).toHaveBeenCalledTimes(2);
  });

  it.each(['Remove message', 'Clear queue'])('settles only confirmed branch uploads and view leases on %s', async (action) => {
    const { internal, controller, tui, filesFacade, side } = branchDriver();
    const select = queueSelector(tui);
    const main = internal.imageAttachments.addImage(new Uint8Array([1]), 'image/png', 1, 1, undefined, 'main-file');
    await internal.handleInput(`main ${main.placeholder}`);
    await internal.handleSlash('/agent-transcript side');
    side.queuedPromptIds = ['prompt-1', 'racing'];
    side.queuedPromptMeta = {
      'prompt-1': { queuePosition: 0, content: [{ type: 'text', text: 'remove me' }] },
      racing: { queuePosition: 1, content: [{ type: 'text', text: 'started' }] },
    };
    const image = internal.imageAttachments.addImage(new Uint8Array([2]), 'image/png', 1, 1, undefined, 'branch-file');
    await internal.handleInput(`side ${image.placeholder}`);
    const key = controller.retainAgentView.mock.calls[0]![0];
    expect(internal.attachmentSettlementLeases.size).toBe(2);
    await internal.handleSlash('/queue');
    select(action === 'Remove message' ? '1. remove me' : 'Clear all queued messages');
    select(action);
    await vi.waitFor(() => { expect(filesFacade.delete).toHaveBeenCalledExactlyOnceWith('branch-file'); });
    expect(controller.releaseAgentView).toHaveBeenCalledExactlyOnceWith(key);
    expect(internal.attachmentSettlementLeases.size).toBe(1);
    expect(internal.attachmentSettlementLeases.has('prompt:session-1:prompt-1')).toBe(true);
  });

  it('never expands a staged branch file into a different timeline', async () => {
    const { internal, controller, tui } = branchDriver();
    await internal.handleSlash('/agent-transcript side');
    await internal.handleSlash(`/attach ${import.meta.filename}`);
    const placeholder = tui.state.editor.getText();
    await internal.handleSlash('/branch main');
    await expect(internal.handleInput(placeholder)).rejects.toThrow('another conversation');
    expect(controller.sendPrompt).not.toHaveBeenCalled();
    await internal.handleSlash('/agent-transcript side');
    await internal.handleInput(placeholder);
    expect(controller.sendPrompt).toHaveBeenCalledWith(expect.objectContaining({
      agentId: 'side', content: expect.arrayContaining([expect.objectContaining({ type: 'file', file_id: 'file-1' })]),
    }));
  });

  it.each(['worker', 'external'])('keeps %s steering-only even when a forest branch flag is stale', async (id) => {
    const { internal, controller, ensureAgentState, tui, banner } = branchDriver();
    controller.getForest.mockReturnValue({ byId: { [id]: { isBranch: true } } });
    const worker = ensureAgentState(id);
    worker.busy = true;
    worker.queuedPromptIds = ['same'];
    await internal.handleSlash(`/agent-transcript ${id}`);
    expect(banner()).toBe('');
    tui.state.editor.handleInput('\u001B[1;3A');
    tui.state.editor.handleInput('\u0013');
    expect(controller.holdQueued).not.toHaveBeenCalled();
    expect(controller.accelerateSteer).not.toHaveBeenCalled();
    tui.state.editor.setText('correction');
    tui.state.editor.handleInput('\u0013');
    await vi.waitFor(() => { expect(controller.sendPromptNow).toHaveBeenCalledWith(expect.objectContaining({ agentId: id })); });
    expect(controller.accelerateSteer).not.toHaveBeenCalled();
    await internal.handleSlash('/queue later');
    expect(internal.client.submitPrompt).toHaveBeenCalledWith('session-1', expect.objectContaining({ agent_id: id }));
    expect(controller.sendPrompt).not.toHaveBeenCalled();
  });
});
