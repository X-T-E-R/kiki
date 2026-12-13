import { access, readFile, writeFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';

import { Container, Spacer, Text, type Component, type Terminal } from '@kiki/pi-tui';
import {
  sameWorkDir,
  type BackgroundTaskInfo,
  type ExperimentalFeatureState,
  type ModelAlias,
  type PermissionMode,
  type PluginInfo,
  type PluginSummary,
} from '@kiki/node-sdk';
import {
  ErrorCode,
  type ExecutorCatalogItem,
  type ExecutorModelCatalogResponse,
  type ManagedUsageResult,
  type MessageContent,
  type PromptStatus,
  type UpdateSessionProfileRequest,
} from '@kiki/protocol';

import type { SessionViewSignal, SessionViewSubscription } from '@kiki/klient/session-view';
import { API_CODES, ApiError } from '@kiki/session-core/transport';
import { sortThinkingEffortsForDisplay } from '@kiki/session-core/settings/thinkingEffort';
import { extractThinkingSummary, latestTurnId } from '@kiki/session-core/session';
import { selectAgentSummary } from '@kiki/session-core/session/agentWorkspace';
import { SendNowError, SessionController } from '@kiki/session-core/session/sessionController';
import { newSteerPromptId } from '@kiki/session-core/session/transcript/steer';
import type {
  ApprovalBlock,
  Block,
  QuestionBlock,
  SessionViewState,
} from '@kiki/session-core/session/transcript/types';

import { ActivityLineComponent, type ActivityLineParts } from '#/tui/components/chrome/activity-line';
import { AgentBreadcrumbComponent, type AgentBreadcrumbSegment } from '#/tui/components/chrome/agent-breadcrumb';
import type { FooterAction } from '#/tui/components/chrome/footer';
import { GutterContainer } from '#/tui/components/chrome/gutter-container';
import { QueueBannerComponent } from '#/tui/components/chrome/queue-banner';
import { WelcomeComponent } from '#/tui/components/chrome/welcome';
import { AgentTreePickerComponent, type AgentTreeEntry } from '#/tui/components/dialogs/agent-tree-picker';
import {
  ApprovalPanelComponent,
  type ApprovalPanelResponse,
} from '#/tui/components/dialogs/approval-panel';
import { ApprovalPreviewViewer } from '#/tui/components/dialogs/approval-preview';
import { ChoicePickerComponent } from '#/tui/components/dialogs/choice-picker';
import {
  CommandPaletteComponent,
  type CommandPaletteEntry,
} from '#/tui/components/dialogs/command-palette';
import { ExperimentsSelectorComponent } from '#/tui/components/dialogs/experiments-selector';
import {
  HistorySearchDialogComponent,
  type HistorySearchEntry,
} from '#/tui/components/dialogs/history-search-dialog';
import { McpDialogComponent, type McpDialogItem } from '#/tui/components/dialogs/mcp-dialog';
import { segmentsFor } from '#/tui/components/dialogs/model-selector';
import { PermissionSelectorComponent } from '#/tui/components/dialogs/permission-selector';
import {
  PluginInstallTrustConfirmComponent,
  PluginMcpSelectorComponent,
  PluginRemoveConfirmComponent,
  PluginsPanelComponent,
} from '#/tui/components/dialogs/plugins-selector';
import { HelpPanelComponent } from '#/tui/components/dialogs/help-panel';
import { QuestionDialogComponent } from '#/tui/components/dialogs/question-dialog';
import { SessionPickerComponent, type SessionRow } from '#/tui/components/dialogs/session-picker';
import { SettingsDialogComponent } from '#/tui/components/dialogs/settings-dialog';
import { ShortcutsOverlayComponent } from '#/tui/components/dialogs/shortcuts-overlay';
import { TabbedModelSelectorComponent } from '#/tui/components/dialogs/tabbed-model-selector';
import { TaskOutputViewer } from '#/tui/components/dialogs/task-output-viewer';
import { TasksBrowserApp, type TasksFilter } from '#/tui/components/dialogs/tasks-browser';
import { ThemeSelectorComponent } from '#/tui/components/dialogs/theme-selector';
import {
  UndoSelectorComponent,
  type RewindAction,
  type UndoChoice,
} from '#/tui/components/dialogs/undo-selector';
import { FileMentionProvider } from '#/tui/components/editor/file-mention-provider';
import { ContextPanelComponent } from '#/tui/components/messages/context-panel';
import { GoalStatusMessageComponent } from '#/tui/components/messages/goal-panel';
import {
  buildUsageReportLines,
  UsagePanelComponent,
  type ManagedUsageReport,
} from '#/tui/components/messages/usage-panel';
import {
  resolveEffectiveScreenAndMouse,
  saveTuiConfig,
  type BusySubmitMode,
  type ScreenMode,
  type TuiConfig,
} from '#/tui/config';
import { CopyPickerComponent, extractCopyTargets, type CopyTarget } from '#/tui/utils/code-blocks';
import {
  createDaemonArgumentCompletions,
  type CachedPersonaEntry,
  type CachedPluginEntry,
  type CachedProviderEntry,
  type CachedTaskEntry,
  type DaemonCompletionSnapshot,
  type LazyCompletionResource,
} from './command-completions';
import { buildDaemonSettingsItems, type DaemonSettingsHost } from './daemon-settings';
import { buildActiveShortcutGroups } from './daemon-shortcuts';
import {
  CTRL_C_HINT,
  CTRL_D_HINT,
  ESC_INTERRUPT_HINT,
  EXIT_CONFIRM_WINDOW_MS,
  INTERACTION_ARM_AFTER_MS,
  INTERRUPT_CONFIRM_WINDOW_MS,
} from '#/tui/constant/kimi-tui';
import {
  MEDIA_SETTLEMENT_RETRY_BASE_MS,
  MEDIA_SETTLEMENT_RETRY_MAX_MS,
  MEDIA_STAGING_TTL_SECONDS,
} from '#/tui/constant/media';
import { ACTIVITY_TICK_INTERVAL_MS, CHROME_GUTTER } from '#/tui/constant/rendering';
import { adaptApprovalRequest } from '#/tui/interactions/approval-adapter';
import {
  adaptQuestionRequest,
  adaptQuestionResponse,
} from '#/tui/interactions/question-adapter';
import type { ApprovalPanelData, QuestionPanelResponse } from '#/tui/interactions/types';
import {
  currentTheme,
  getBuiltInPalette,
  getColorPalette,
  palettesEqual,
  type ColorPalette,
  type ResolvedTheme,
} from '#/tui/theme';
import { createTUIState, type TUIState } from '#/tui/tui-state';
import { parseGoalCommand } from '#/tui/commands/goal-parse';
import type { AppState, KimiTUIOptions, StepRetryState } from '#/tui/types';
import { formatErrorMessage } from '#/tui/utils/event-payload';
import { sanitizeShellOutput } from '#/tui/utils/shell-output';
import { setMarkdownRenderLatex } from '#/tui/utils/markdown-options';
import type { ProgramStatusReporter } from '#/tui/utils/program-status';
import { thinkingEffortForModel } from '#/tui/utils/thinking-config';
import { installTerminalFocusTracking } from '#/tui/utils/terminal-focus';
import {
  installTerminalThemeTracking,
  resolveLiveTerminalTheme,
  type TerminalThemeTrackingHandle,
} from '#/tui/utils/terminal-theme';
import { notifyTerminalOnce } from '#/tui/utils/terminal-notification';
import { buildExportMarkdown } from '#/tui/utils/export-markdown';
import {
  ImageAttachmentStore,
  type MediaAttachment,
} from '#/tui/utils/image-attachment-store';
import { extractInlineSkillActivations } from '#/tui/utils/inline-skill-tokens';
import { readClipboardMedia } from '#/utils/clipboard/clipboard-image';
import { copyTextToClipboard } from '#/utils/clipboard/clipboard-text';
import { appendInputHistory, loadInputHistory } from '#/utils/history/input-history';
import { parseImageMeta } from '#/utils/image/image-mime';
import { openUrl } from '#/utils/open-url';
import { getInputHistoryFile } from '#/utils/paths';
import { loadPluginMarketplace } from '#/utils/plugin-marketplace';
import { parsePluginInstallArgs } from '#/tui/utils/plugin-install-args';
import { editInExternalEditor, resolveEditorCommand } from '#/utils/process/external-editor';
import { detectFdPath } from '#/utils/process/fd-detect';

import {
  antigravityInstanceIdOf,
  checkAntigravityPendingTargetMismatch,
  executorAdvertisesSlashCommand,
  executorThinkingLevelsForModel,
  formatExternalSlashCommandPrompt,
  isAntigravityExecutorId,
  isExternalExecutorId,
  parseAntigravityLoginArgs,
  pickExecutorThinkingForModel,
  resolveExecutorModels,
  type ResolvedExecutorModels,
} from './executor-models';
import { projectAttachmentSettlement } from './attachment-settlement';
import { BranchQueueEdit, QueueHoldReleases, showBranchQueueMenu } from './branch-queue';
import {
  agentIngress,
  buildFocusedPendingProjection,
  waitForDurableDraftAdmission,
  filterBannerOwnedBlocks,
  type FocusedPendingProjection,
} from './pending-queue';
import { executeWebCommand } from './web-command';
import {
  prepareDaemonPrompt,
  type DaemonFileAttachment,
  type PreparedDaemonPrompt,
} from './attachments';
import { SideQuestions } from './btw';
import { DaemonClient, type DaemonPersonaSummary } from './client';
import {
  DAEMON_HELP_DISCOVERY_NOTE,
  daemonAutocompleteCommands,
  daemonHelpCommands,
  daemonSkillCommands,
  parseDaemonSlashInput,
  resolveDaemonCommand,
  validateDaemonCommandArgs,
  type DaemonSkillCommand,
} from './commands';
import { DaemonContentContinuationManager } from './content-continuation';
import { discoverDaemon, resolveDaemonHome, type DaemonConnection } from './discovery';
import { DaemonProgramStatus } from './program-status';
import { DaemonTranscriptRenderer, TranscriptNoteComponent } from './transcript-renderer';
import {
  activityLineText,
  formatBusyActivityLine,
  formatResyncErrorDetail,
  formatRetryActivityLine,
  formatWaitingActivityLine,
  resolveStatusNoticePolicy,
  TurnActivityTracker,
  type ShowStatusOptions,
  type StatusNotice,
} from './activity-status-helper';

export interface DaemonTUIStartupInput {
  readonly cliOptions: {
    readonly session?: string;
    readonly continue: boolean;
    readonly ephemeral?: boolean;
    readonly yolo: boolean;
    readonly auto: boolean;
    readonly plan: boolean;
    readonly model?: string;
    readonly thinking?: string;
    readonly persona?: string;
    readonly agentFiles: readonly string[];
    readonly skillsDirs: readonly string[];
  };
  readonly agentProfile?: string;
  readonly additionalDirs?: readonly string[];
  readonly tuiConfig: TuiConfig;
  readonly tuiConfigPath?: string;
  readonly version: string;
  readonly workDir: string;
  readonly startupNotice?: string;
  readonly programStatus?: ProgramStatusReporter;
}

type SessionSummary = Awaited<ReturnType<DaemonClient['listSessions']>>['items'][number];

type ActivityKind = 'idle' | 'busy' | 'waiting' | 'retry' | 'resyncing' | 'resyncFailed';

function branchMediaKey(sessionId: string, agentId: string, promptId?: string): string {
  return JSON.stringify([sessionId, agentId, promptId]);
}

interface AttachmentSettlementLease {
  readonly sessionId: string;
  readonly agentId: string;
  dispose?: () => void;
  readonly promptId?: string;
  readonly turnId?: string;
  readonly promptState?: PromptStatus;
  readonly uploadIds: Set<string>;
  readonly deadlineAt: number;
  deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  deleteRetryTimer: ReturnType<typeof setTimeout> | undefined;
  deleteFailures: number;
  settled: boolean;
  releasing: boolean;
}

interface AttachmentControllerLease {
  readonly dispose: () => void;
  readonly deadlineTimer: ReturnType<typeof setTimeout>;
}

interface InvalidUploadCleanup {
  failures: number;
  retryTimer: ReturnType<typeof setTimeout> | undefined;
  inFlight: Promise<unknown> | undefined;
}

export class DaemonTUI {
  readonly state: TUIState;
  public onExit?: (exitCode?: number) => Promise<void>;

  private readonly client: DaemonClient;
  private readonly programStatus: DaemonProgramStatus;
  private readonly renderer: DaemonTranscriptRenderer;
  private readonly startup: DaemonTUIStartupInput;
  private currentTuiConfig: TuiConfig;
  private controller: SessionController | undefined;
  private sessionOpenGeneration = 0;
  private mainControllerDispose: (() => void) | undefined;
  private focusedControllerDispose: (() => void) | undefined;
  private activeInteractionId: string | undefined;
  /**
   * An approval or question arrived while the user had their own dialog open
   * (or such a dialog was mounted over it); it is shown once that dialog closes.
   */
  private interactionDeferred = false;
  private activeSessionPicker: SessionPickerComponent | undefined;
  private readonly skillCommands = new Map<string, DaemonSkillCommand>();
  private readonly agentProfileCommands = new Map<string, string>();
  private readonly profileExecutors = new Map<string, string>();
  private executorCatalog: readonly ExecutorCatalogItem[] = [];
  private readonly executorModelCatalogs = new Map<string, ExecutorModelCatalogResponse>();
  private pendingAntigravityLogin:
    | { readonly handle: string; readonly instanceId?: string; readonly flowKind: 'code_paste' | 'loopback_url'; readonly redirectUri: string }
    | undefined;
  private readonly imageAttachments = new ImageAttachmentStore();
  private readonly fileAttachments = new Map<number, DaemonFileAttachment>();
  private nextFileAttachmentId = 1;
  private focusedAgentId = 'main';
  private focusGeneration = 0;
  private focusedMeta?: import('@kiki/klient').AgentMeta;
  private queueEdit?: BranchQueueEdit;
  private sessionTransition = false;
  private readonly holdReleases = new QueueHoldReleases((error) => { this.showSubmissionError(error); });
  private queuePicker?: ChoicePickerComponent;
  private readonly attachmentOwners = new WeakMap<MediaAttachment | DaemonFileAttachment, string>();
  private pendingConfirm:
    | { readonly kind: 'ctrl-c' | 'ctrl-d' | 'escape' | 'draft-cleared' | 'rewind'; readonly timer: ReturnType<typeof setTimeout> }
    | undefined;
  private readonly queueBanner = new QueueBannerComponent();
  private readonly agentBreadcrumb: AgentBreadcrumbComponent;
  private readonly clearedDrafts: Array<{ readonly text: string; readonly mode: 'prompt' | 'bash' }> = [];
  private readonly loadedHistoryEntries: string[] = [];
  private unqueueInFlight = false;
  private accelerateInFlight = false;
  private cachedPlugins: readonly CachedPluginEntry[] = [];
  private cachedTasks: readonly CachedTaskEntry[] = [];
  private cachedPersonas: readonly CachedPersonaEntry[] = [];
  private cachedProviders: readonly CachedProviderEntry[] = [];
  private cachedConfigDomains: readonly string[] = [];
  private cachedWebSessionIds: readonly string[] = [];
  private readonly lazyCacheInFlight = new Set<string>();
  private readonly lazyCacheFetchedAt = new Map<string, number>();
  private configPersistChain: Promise<void> = Promise.resolve();
  private themeChangeGeneration = 0;
  private mcpAuthAbort: AbortController | undefined;
  private startupOverridesPending = true;
  private runModel: string | undefined;
  private preferredThinking: string | undefined;
  private rediscovery: Promise<void> | undefined;
  private disposeConfigEvents: (() => void) | undefined;
  private todoExpanded = false;
  private sourceOverlayLeaseId: string | undefined;
  private sourceOverlayLeaseExpiresAt: number | undefined;
  private sourceOverlayHeartbeat: ReturnType<typeof setTimeout> | undefined;
  private sourceOverlaySessionId: string | undefined;
  private sourceOverlayReattachPending = false;
  private sourceOverlayHeartbeatFailures = 0;
  private readonly attachmentSettlementLeases = new Map<string, AttachmentSettlementLease>();
  private readonly attachmentControllerLeases = new Map<SessionController, AttachmentControllerLease>();
  private readonly attachmentRefreshes = new WeakMap<object, Promise<void>>();
  private readonly invalidUploadCleanups = new Map<string, InvalidUploadCleanup>();
  private readonly unconfirmedUploadIds = new Set<string>();
  private readonly sideControllers = new Set<SessionController>();
  private readonly sideQuestions = new SideQuestions();
  private readonly temporarySessionIds = new Set<string>();
  private stopped = false;
  private disposal: Promise<void> | undefined;
  private exiting: Promise<void> | undefined;
  private sourceOverlayErrorActive = false;
  private activeStatusNotice: StatusNotice | undefined;
  private lastActivityKind: ActivityKind = 'idle';
  /** Whether the busy line was last drawn for a draft ("Esc twice") or an empty input. */
  private activityHasDraft = false;
  private activityTickTimer: ReturnType<typeof setInterval> | undefined;
  private readonly turnActivityTracker = new TurnActivityTracker();
  /**
   * Serializes input-history work (the startup load, then each submit) and
   * resolves to the last persisted entry, so ↑ order and the on-disk dedupe
   * stay correct even when the user submits before the load finishes.
   */
  private inputHistory: Promise<string | undefined> = Promise.resolve(undefined);
  /** Busy flag of the last rendered main view, to notify when a turn ends. */
  private wasBusy = false;
  private completedTurns = 0;
  private disposeFocusTracking: (() => void) | undefined;
  private themeTracker: TerminalThemeTrackingHandle | undefined;
  private authFlowTimer: ReturnType<typeof setTimeout> | undefined;
  /** fd binary for `@` mentions; null keeps the built-in directory scan. */
  private fdPath: string | null = null;
  /** Startup's session open/create; input submitted meanwhile waits for it. */
  private sessionReady: Promise<void> | undefined;
  private readonly transcriptBody = new Container();
  private readonly contentContinuations = new DaemonContentContinuationManager(() => {
    this.refreshFocusedTranscript();
  });

  constructor(private connection: DaemonConnection, startup: DaemonTUIStartupInput, terminal?: Terminal) {
    this.startup = startup;
    this.currentTuiConfig = { ...startup.tuiConfig };
    this.state = createTUIState(createOptions(startup), terminal);
    this.runModel = startup.cliOptions.model;
    this.preferredThinking = startup.cliOptions.thinking;
    this.client = new DaemonClient({ ...connection, onSocketDiagnostic: (event) => {
      if (event.kind === 'retry' || (event.kind === 'close' && event.cause !== 'connection_rebound')) void this.rediscoverDaemon();
    } });
    this.programStatus = new DaemonProgramStatus(
      this.client,
      connection,
      (sequence) => this.state.terminal.write(sequence),
      () => this.state.terminalState.focused,
      (sessionId) => this.temporarySessionIds.has(sessionId),
      process.env,
      startup.programStatus,
    );
    this.agentBreadcrumb = new AgentBreadcrumbComponent(
      (agentId) => {
        void this.openAgentTranscript(agentId).catch((error: unknown) => {
          this.showStatus(formatErrorMessage(error), 'error');
        });
      },
      (branchId) => {
        void this.mergeSpecificBranch(branchId, '').catch((error: unknown) => {
          this.showStatus(formatErrorMessage(error), 'error');
        });
      },
    );
    this.state.screenController.setCanSwitchGuard(() => {
      if (this.state.externalEditorRunning) {
        return 'Cannot switch screen mode while the external editor is running.';
      }
      if (this.state.editorContainer.children[0] !== this.state.editor) {
        return 'Close the active dialog before switching screen mode.';
      }
      return undefined;
    });
    this.state.screenController.setOnAllTakeoversClosed(() => {
      if (
        this.state.editorContainer.children[0] === this.state.editor &&
        this.state.ui.getFocusedComponent() !== this.state.editor
      ) {
        this.state.ui.setFocus(this.state.editor);
      }
      this.deliverDeferredInteraction();
    });
    this.state.screenController.setOnClipboardStatus((message, tone) => {
      this.showStatus(message, { tone, transient: true });
    });
    this.state.screenController.setOnTransientReaderExited((result) => {
      this.setAppState({ screenMode: result.mode, mouse: result.effectiveMouse });
      this.showStatus('Returned to main scrollback.', { transient: true });
    });
    this.state.ui.addInputListener((data) => this.programStatus.input(data));
    this.state.transcriptContainer.addChild(this.transcriptBody);
    this.renderer = new DaemonTranscriptRenderer(
      this.transcriptBody,
      this.state.ui,
      startup.workDir,
      {
        showThinking: startup.tuiConfig.showThinking !== false,
        showTimestamps: startup.tuiConfig.showTimestamps === true,
        onInspectSubagent: (agentId) => {
          void this.openAgentTranscript(agentId).catch((error: unknown) => {
            this.showStatus(formatErrorMessage(error), 'error');
          });
        },
      },
    );
    this.buildLayout();
    this.installEditor();
    this.setupAutocomplete();
  }

  async start(): Promise<void> {
    this.inputHistory = this.loadInputHistory();
    this.state.ui.start();
    this.programStatus.start();
    const configEvents = ['config.changed', 'config.sectionChanged'] as const;
    const subscriptions = configEvents.map((event) => this.client.klient.events.on(event, () => { void this.programStatus.refreshConfig(); }));
    for (const subscription of subscriptions) void subscription.ready.catch((error) => { this.showStatus(formatErrorMessage(error), 'error'); });
    this.disposeConfigEvents = () => { for (const subscription of subscriptions) subscription.dispose(); };
    this.themeTracker = installTerminalThemeTracking(
      this.state.ui,
      (resolved) => {
        this.applyAutoDetectedTheme(resolved);
      },
      {
        shouldAutoDetect: () =>
          !this.stopped &&
          !(this.state.editorContainer.children[0] instanceof ThemeSelectorComponent) &&
          this.state.appState.theme === 'auto',
      },
    );
    // Focus reports let `[notifications] notification_condition = "unfocused"`
    // stay quiet while the user is looking at this terminal, and trigger a
    // debounced OSC 10/11 re-probe when theme is `'auto'`.
    this.installFocusTracking();
    // An installed fd makes `@` completion fast and .gitignore-aware; the
    // built-in scan stops at 2,000 entries. Probing runs `fd --version`, so do
    // it after the first frame. This only looks for an fd that is already
    // installed; it does not download one.
    setImmediate(() => {
      if (this.stopped) return;
      this.fdPath = detectFdPath();
      if (this.fdPath !== null) this.setupAutocomplete();
    });
    this.state.transcriptContainer.clear();
    this.state.transcriptContainer.addChild(new WelcomeComponent(this.state.appState, this.state.terminal.rows));
    this.state.transcriptContainer.addChild(this.transcriptBody);
    this.state.editorContainer.addChild(this.state.editor);
    this.state.ui.setFocus(this.state.editor);
    this.state.todoPanelContainer.addChild(this.state.todoPanel);
    this.state.queueContainer.addChild(this.queueBanner);
    this.state.breadcrumbContainer.addChild(this.agentBreadcrumb);
    this.mountFooter();
    if (this.startup.startupNotice !== undefined) this.showStatus(this.startup.startupNotice);
    this.sessionReady = this.refreshAgentCommands().then(() => this.initializeSession());
    await this.sessionReady;
  }

  private rediscoverDaemon(): Promise<void> {
    if (this.stopped || this.connection.localOwner !== true) return Promise.resolve();
    this.rediscovery ??= (async () => {
      const next = await discoverDaemon(resolveDaemonHome(), this.startup.workDir);
      if (this.stopped || next === null || next.localOwner !== true || (next.url === this.connection.url && next.serverId === this.connection.serverId)) return;
      this.connection = next;
      this.client.rebind(next);
      await this.programStatus.reconnect(next);
    })().catch((error) => { this.showStatus(formatErrorMessage(error), 'error'); }).finally(() => { this.rediscovery = undefined; });
    return this.rediscovery;
  }

  close(): Promise<void> {
    return this.dispose();
  }

  stop(exitCode = 0): Promise<void> {
    this.exiting ??= this.dispose().then(() => this.onExit?.(exitCode));
    return this.exiting;
  }

  getCurrentSessionId(): string {
    return this.controller?.sessionId ?? '';
  }

  hasSessionContent(): boolean {
    return (this.controller?.getState().blocks.length ?? 0) > 0;
  }

  clearProgramStatus(): Promise<void> {
    return this.programStatus.dispose();
  }

  private dispose(): Promise<void> {
    this.disposal ??= this.finishDispose();
    return this.disposal;
  }

  private async finishDispose(): Promise<void> {
    this.stopped = true;
    this.sideQuestions.close('Session closed.');
    this.sessionOpenGeneration += 1;
    let failure: Error | undefined;
    const cleanup = async (operation: () => void | Promise<void>): Promise<void> => {
      try {
        await operation();
      } catch (error) {
        failure ??= error instanceof Error ? error : new Error(String(error));
      }
    };
    clearTimeout(this.authFlowTimer);
    this.authFlowTimer = undefined;
    this.disposeConfigEvents?.();
    this.disposeConfigEvents = undefined;
    await cleanup(() => this.rediscovery);
    await cleanup(() => this.clearProgramStatus());
    await cleanup(() => {
      this.clearPendingConfirm();
    });
    await cleanup(() => this.leaveQueue(true));
    await cleanup(() => this.focusedControllerDispose?.());
    this.focusedControllerDispose = undefined;
    await cleanup(() => this.mainControllerDispose?.());
    this.mainControllerDispose = undefined;
    await cleanup(() => {
      this.contentContinuations.dispose();
    });
    await cleanup(() => this.controller?.close());
    this.controller = undefined;
    await cleanup(() => {
      for (const lease of this.attachmentControllerLeases.values()) {
        lease.dispose();
        clearTimeout(lease.deadlineTimer);
      }
      this.attachmentControllerLeases.clear();
    });
    await cleanup(() => {
      for (const controller of this.sideControllers) controller.close();
      this.sideControllers.clear();
    });
    await cleanup(() => {
      this.renderer.dispose();
    });
    await cleanup(() => this.clearAttachments());
    await cleanup(() => this.releaseSettledAttachmentLeases());
    await cleanup(() => {
      this.clearAttachmentSettlementTimers();
    });
    await cleanup(() => this.disposeInvalidUploadCleanups());
    await cleanup(() => this.releaseExplicitSources());
    await cleanup(() => {
      this.clearSourceOverlayHeartbeat();
    });
    for (const sessionId of this.temporarySessionIds) {
      await cleanup(async () => { await this.client.endEphemeralSession(sessionId); });
    }
    this.temporarySessionIds.clear();
    await cleanup(() => this.client.close());
    await cleanup(() => {
      this.clearStatusNotice();
      this.clearActivityTickTimer();
      this.turnActivityTracker.reset();
    });
    await cleanup(() => {
      this.state.footer.dispose();
    });
    await cleanup(() => {
      this.themeTracker?.dispose();
      this.themeTracker = undefined;
    });
    await cleanup(() => {
      this.disposeFocusTracking?.();
      this.disposeFocusTracking = undefined;
    });
    await cleanup(() => this.state.terminal.drainInput());
    await cleanup(() => {
      this.mcpAuthAbort?.abort();
      this.mcpAuthAbort = undefined;
    });
    await cleanup(() => {
      this.state.ui.stop();
    });
    if (failure !== undefined) throw failure;
  }

  private buildLayout(): void {
    // ScreenController owns both main and alt layouts and preserves them across live switches.
  }

  private mountFooter(): void {
    this.state.footer.setOnAction((action) => {
      this.handleFooterAction(action);
    });
    const wrap = new GutterContainer(CHROME_GUTTER, CHROME_GUTTER);
    wrap.addChild(this.state.footer);
    this.state.screenController.mountFooter(wrap);
  }

  private handleFooterAction(action: FooterAction): void {
    // Do not interrupt a pending approval/question or user dialog with a footer click.
    if (this.activeInteractionId !== undefined) return;
    if (this.state.editorContainer.children[0] !== this.state.editor) {
      this.restoreEditor();
    }
    const run = (promise: Promise<void>): void => {
      void promise.catch((error: unknown) => {
        this.showStatus(formatErrorMessage(error), 'error');
      });
    };
    switch (action) {
      case 'permission':
        this.showPermissionPicker();
        return;
      case 'plan':
        run(this.applyPlanMode());
        return;
      case 'goal':
        run(this.handleGoalCommand(''));
        return;
      case 'model':
        run(this.showModelPicker());
        return;
      case 'effort':
        run(this.showThinkingPicker());
        return;
      case 'tasks':
        run(this.handleTasksCommand(''));
        return;
      case 'agents':
        run(this.showAgentRoster());
        return;
      case 'usage':
        run(this.showUsage());
        return;
      case 'settings':
        this.showSettingsDialog();
        return;
      case 'mouse':
        this.applyMouseReporting(!this.state.screenController.getEffectiveMouse());
        return;
    }
  }

  private installEditor(): void {
    const editor = this.state.editor;
    editor.onSubmit = (text) => {
      if (editor.disableSubmit) {
        editor.setText(text);
        return;
      }
      this.clearPendingConfirm();
      if (this.queueEdit?.active) {
        void this.saveQueueEdit(text);
        return;
      }
      const mode = editor.inputMode;
      const trimmed = text.trim();
      // When a turn is running and busy_submit is 'send_now' (the default),
      // plain Enter steers the active turn immediately (`sendPromptNow`).
      // Slash commands, shell commands (`!`), and active goals keep their normal paths.
      const controller = this.controller;
      const focusedAgentId = this.focusedAgentId;
      const mainState = controller?.getState();
      const focusedBusy =
        controller !== undefined &&
        (focusedAgentId === 'main'
          ? mainState?.busy === true
          : controller.getAgentState(focusedAgentId).busy === true);
      const goalActive = focusedAgentId === 'main' && mainState?.goal?.status === 'active';
      if (
        focusedBusy &&
        !goalActive &&
        mode !== 'bash' &&
        trimmed !== '' &&
        !trimmed.startsWith('/') &&
        !trimmed.startsWith('!') &&
        (this.state.appState.busySubmit ?? 'send_now') === 'send_now'
      ) {
        void this.steerSubmittedText(text, mode, focusedAgentId).catch((error: unknown) =>
          this.showSubmissionError(error),
        );
        return;
      }
      this.recordInputHistory(text, mode);
      const generation = this.focusGeneration;
      const submission = { accepted: false };
      void this.handleInput(text, submission).catch((error: unknown) => {
        // pi-tui clears the editor (and its undo stack) before onSubmit, so a
        // failed send would lose the draft. Put it back unless the daemon had
        // already accepted it — a later resync failure must not invite a
        // duplicate send — or the user has started typing something else.
        if (!submission.accepted && generation === this.focusGeneration && editor.getText() === '') {
          editor.setInputMode(mode);
          editor.setText(text);
        }
        this.showSubmissionError(error);
      });
    };
    editor.onChange = (text) => {
      if (this.queueEdit && !this.queueEdit.active && text !== '') void this.closeQueueEdit();
      // The busy line tells how to interrupt, which depends on the draft.
      if (this.lastActivityKind !== 'busy' || (text.length > 0) === this.activityHasDraft) return;
      if (this.controller !== undefined) this.renderActivityState(this.controller.getState());
    };
    editor.onCtrlC = () => {
      void this.handleInterrupt('ctrl-c');
    };
    editor.onCtrlD = () => {
      this.confirmExit('ctrl-d');
    };
    // Esc with the input focused, after CustomEditor has closed a completion
    // menu or left an empty shell mode: leave history browsing first; while a
    // turn runs, interrupt at once on an empty input, but with a draft only arm
    // the interrupt — that Esc was most likely meant for the input box (a vim
    // reflex, an IME cancel, a split arrow-key sequence). A second Esc within
    // the window interrupts and leaves the draft in place. Idle: nothing.
    editor.onEscape = () => {
      if (this.state.screenController.isTransientReaderActive()) {
        this.clearPendingConfirm();
        void this.exitTransientReader();
        return;
      }
      const armedEscape = this.pendingConfirm?.kind === 'escape';
      const armedRewind = this.pendingConfirm?.kind === 'rewind';
      this.clearPendingConfirm();
      if (editor.restoreHistoryDraft()) return;
      if (this.queueEdit) {
        void this.closeQueueEdit();
        return;
      }
      if (!this.focusedView()?.busy && !this.sideQuestions.current(this.focusedAgentId)) {
        if (editor.getText().length === 0 && editor.inputMode === 'prompt') {
          if (armedRewind) {
            void this.showRewindPicker().catch((error: unknown) => {
              this.showStatus(formatErrorMessage(error), 'error');
            });
          } else if (this.collectUndoChoices().length > 0) {
            this.armConfirm('rewind');
          }
        }
        return;
      }
      if (editor.getText().length === 0 || armedEscape) {
        void this.abortActivePrompt();
        return;
      }
      this.armConfirm('escape');
    };
    editor.onNonEscapeInput = () => {
      this.clearPendingConfirm();
    };
    editor.onShiftTab = () => {
      void this.applyPlanMode().catch((error: unknown) => {
        this.showStatus(formatErrorMessage(error), 'error');
      });
    };
    editor.onToggleToolExpand = () => {
      this.toggleToolOutput();
    };
    editor.onOpenExternalEditor = () => {
      if (this.state.externalEditorRunning) return;
      const command = resolveEditorCommand(this.state.appState.editorCommand);
      if (command === undefined) {
        this.showStatus('No external editor is configured.', 'error');
        return;
      }
      void this.openExternalEditor(command);
    };
    editor.onCtrlS = () => {
      void this.steerPrompt().catch((error: unknown) => this.showSubmissionError(error));
    };
    editor.onAltEnter = () => {
      if (editor.disableSubmit) return;
      const generation = this.focusGeneration;
      const raw = editor.getExpandedText();
      if (this.queueEdit?.active) {
        editor.setText('');
        void this.saveQueueEdit(raw);
        return;
      }
      const trimmed = raw.trim();
      if (trimmed === '') return;
      this.clearPendingConfirm();
      const mode = editor.inputMode;
      editor.setText('');
      this.recordInputHistory(raw, mode);
      const submission = { accepted: false };
      void this.handleInput(raw, submission).catch((error: unknown) => {
        if (!submission.accepted && generation === this.focusGeneration && editor.getText() === '') {
          editor.setInputMode(mode);
          editor.setText(raw);
        }
        this.showSubmissionError(error);
      });
    };
    editor.onAltS = () => {
      if (editor.getExpandedText().trim() !== '') return;
      void this.steerPrompt().catch((error: unknown) => this.showSubmissionError(error));
    };
    editor.onToggleMouse = () => {
      this.applyMouseReporting(!this.state.screenController.getEffectiveMouse());
    };
    editor.onCtrlP = () => {
      this.showCommandPalette();
      return true;
    };
    editor.onCtrlR = () => {
      this.showHistorySearch();
      return true;
    };
    editor.onCtrlF = () => {
      void this.openTranscriptSearch().catch((error: unknown) => {
        this.showStatus(formatErrorMessage(error), 'error');
      });
      return true;
    };
    editor.onQuestionMark = () => {
      this.showShortcutsOverlay();
      return true;
    };
    editor.onAltArrowEmpty = (direction) => {
      void this.cycleFocusedAgent(direction).catch((error: unknown) => {
        this.showStatus(formatErrorMessage(error), 'error');
      });
      return true;
    };
    const recallLastPending = (): boolean => {
      const controller = this.controller;
      if (this.sessionTransition || this.unqueueInFlight || this.queueEdit || !controller) return false;
      const projection = this.pendingProjection(controller, this.focusedView()!);
      const id = projection.recallCandidateId;
      if (id === undefined) return false;
      const edit = this.focusedNativeBranch() && projection.queuedItems.some((item) => item.promptId === id && item.editable);
      const recall = edit ? this.editQueuedPrompt(id) : this.unqueuePrompt(id);
      void recall.catch((error: unknown) => {
        this.showStatus(formatErrorMessage(error), 'error');
      });
      return true;
    };
    editor.onUpArrowEmpty = recallLastPending;
    editor.onAltUpEmpty = recallLastPending;
    editor.onAltT = () => {
      void this.cycleThinkingEffort().catch((error: unknown) => {
        this.showStatus(formatErrorMessage(error), 'error');
      });
      return true;
    };
    editor.onPageUpMain = () => {
      if (this.state.screenController.getMode() !== 'main') return false;
      void this.enterTransientReader(1).catch((error: unknown) => {
        this.showStatus(formatErrorMessage(error), 'error');
      });
      return true;
    };
    editor.onCtrlB = () => {
      const focusedBusy = this.focusedAgentId === 'main'
        ? this.controller?.getState().busy === true
        : this.controller?.getAgentState(this.focusedAgentId).busy === true;
      if (!focusedBusy) return false;
      void this.detachForegroundTasks().catch((error: unknown) => {
        this.showStatus(formatErrorMessage(error), 'error');
      });
      return true;
    };
    editor.onToggleTodoExpand = () => this.toggleTodoList();
    editor.onTextPaste = () => {
      this.clearPendingConfirm();
    };
    editor.onPasteImage = async () => {
      try {
        return await this.handleClipboardPaste();
      } catch (error) {
        this.showStatus(`Attachment upload failed: ${formatErrorMessage(error)}`, 'error');
        return true;
      }
    };
    let historyBrowseMode: 'prompt' | 'bash' | undefined;
    const updateHistoryFilter = () => {
      const mode = historyBrowseMode ?? editor.inputMode;
      editor.setHistoryFilter(
        mode === 'bash' ? (entry) => entry.startsWith('!') : (entry) => !entry.startsWith('!'),
      );
    };
    editor.onInputModeChange = (mode) => {
      this.setAppState({ inputMode: mode });
      if (historyBrowseMode === undefined) updateHistoryFilter();
    };
    editor.onHistoryDraftSave = () => {
      historyBrowseMode = editor.inputMode;
      updateHistoryFilter();
      return historyBrowseMode;
    };
    editor.onHistoryDraftRestore = (mode) => {
      historyBrowseMode = undefined;
      editor.setInputMode(mode as 'prompt' | 'bash');
      updateHistoryFilter();
    };
    editor.onRecall = (entry) => {
      if (entry.startsWith('!')) {
        editor.setInputMode('bash');
        return entry.slice(1);
      }
      editor.setInputMode('prompt');
      return undefined;
    };
    updateHistoryFilter();
  }

  private toggleToolOutput(): void {
    const expanded = !this.state.toolOutputExpanded;
    this.state.toolOutputExpanded = expanded;
    this.contentContinuations.setExpanded(expanded);
    this.renderer.setExpanded(expanded);
    this.refreshFocusedTranscript();
  }

  /** Returns false when the todo list fits and there is nothing to toggle. */
  private toggleTodoList(): boolean {
    if (!this.state.todoPanel.hasOverflow()) return false;
    this.todoExpanded = !this.todoExpanded;
    this.state.todoPanel.setExpanded(this.todoExpanded);
    // The panel sits below the transcript, inside the viewport: a diff render
    // is enough, and a forced one would clear scrollback and replay history.
    this.state.ui.requestRender();
    return true;
  }

  private async loadInputHistory(): Promise<string | undefined> {
    try {
      const entries = await loadInputHistory(getInputHistoryFile(this.startup.workDir));
      for (const entry of entries) {
        this.state.editor.addToHistory(entry.content);
        this.loadedHistoryEntries.push(entry.content);
      }
      return entries.at(-1)?.content;
    } catch {
      // History is a convenience: an unreadable file must not block startup.
      return undefined;
    }
  }

  /**
   * Make a submitted input recallable with ↑ and persist it for this working
   * directory. Shell commands keep a leading `!`; the history filter and
   * `onRecall` use it to restore shell mode.
   */
  private recordInputHistory(text: string, mode: 'prompt' | 'bash'): void {
    const trimmed = text.trim();
    if (trimmed === '') return;
    const entry = mode === 'bash' ? `!${trimmed}` : trimmed;
    const file = getInputHistoryFile(this.startup.workDir);
    this.inputHistory = this.inputHistory.then(async (last) => {
      this.state.editor.addToHistory(entry);
      if (this.loadedHistoryEntries.at(-1) !== entry) {
        this.loadedHistoryEntries.push(entry);
      }
      // A read-only or full home directory must not turn every submit into an error.
      await appendInputHistory(file, entry, last).catch(() => false);
      return entry;
    });
  }

  /**
   * Edit the draft in $VISUAL/$EDITOR. A terminal editor (vim, nano) reads
   * the same tty, so the TUI must let go of it first: stop() leaves raw mode
   * and removes the stdin reader, and no frame is drawn over the editor until
   * start() takes the terminal back.
   */
  private async openExternalEditor(command: string): Promise<void> {
    const { editor, ui } = this.state;
    this.state.externalEditorRunning = true;
    const seed = editor.getExpandedText();
    // Focus reports would reach the editor as stray `ESC [ I` input.
    const trackFocus = this.disposeFocusTracking !== undefined;
    this.disposeFocusTracking?.();
    this.disposeFocusTracking = undefined;
    // Fullscreen only needs the alternate screen released; a plain stop()
    // would replay the whole transcript into the main screen.
    ui.stop({ preserveScreen: ui.mode === 'fullscreen' ? true : undefined });
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    try {
      const text = await editInExternalEditor(seed, command);
      // Editors end the file with a newline the draft never had.
      if (text !== undefined) editor.setText(text.replaceAll('\r\n', '\n').replace(/\n$/u, ''));
    } catch (error) {
      this.showStatus(`External editor failed: ${formatErrorMessage(error)}`, 'error');
    } finally {
      // The child shared stdin; pause it so start() attaches a fresh reader.
      process.stdin.pause();
      ui.start();
      if (trackFocus) this.installFocusTracking();
      ui.requestRender(true);
      this.state.externalEditorRunning = false;
    }
  }

  private async handleClipboardPaste(): Promise<boolean> {
    const agentId = this.focusedAgentId;
    const generation = this.focusGeneration;
    const media = await readClipboardMedia();
    if (this.focusGeneration !== generation || this.focusedAgentId !== agentId || this.stopped) return true;
    if (media === null) return false;
    if (media.kind === 'image') {
      const dimensions = parseImageMeta(media.bytes);
      if (dimensions === null) return false;
      const attachment = this.imageAttachments.addImage(
        media.bytes,
        media.mimeType,
        dimensions.width,
        dimensions.height,
      );
      this.attachmentOwners.set(attachment, agentId);
      this.state.editor.insertTextAtCursor?.(`${attachment.placeholder} `);
      this.syncEditorAtomicPlaceholders();
      this.state.ui.requestRender();
      attachment.pending = this.client.klient.global.files
        .save({
          data: media.bytes,
          filename: `clipboard.${imageExtension(media.mimeType)}`,
          mimeType: media.mimeType,
          expiresInSec: MEDIA_STAGING_TTL_SECONDS,
        })
        .then(async (upload) => {
          const fileExpiresAt = parseUploadExpiry(upload);
          if (fileExpiresAt === undefined) {
            await this.ownInvalidUpload(upload.id);
            throw new Error('Attachment upload did not include an expiry.');
          }
          const completed = this.imageAttachments.completeImage(attachment, {
            bytes: media.bytes,
            mime: media.mimeType,
            width: dimensions.width,
            height: dimensions.height,
            fileId: upload.id,
            fileExpiresAt,
          });
          if (completed === undefined) await this.client.klient.global.files.delete(upload.id);
        })
        .catch((error: unknown) => {
          attachment.pending = undefined;
          this.showStatus(`Attachment upload failed: ${formatErrorMessage(error)}`, 'error');
        });
      return true;
    }
    const attachment = this.imageAttachments.addVideo(
      media.mimeType,
      media.sourcePath,
      media.filename,
    );
    this.attachmentOwners.set(attachment, agentId);
    this.state.editor.insertTextAtCursor?.(`${attachment.placeholder} `);
    this.syncEditorAtomicPlaceholders();
    this.state.ui.requestRender();
    attachment.pending = readFile(media.sourcePath)
      .then((data) =>
        this.client.klient.global.files.save({
          data,
          filename: media.filename,
          mimeType: media.mimeType,
          expiresInSec: MEDIA_STAGING_TTL_SECONDS,
        }),
      )
      .then(async (upload) => {
        const fileExpiresAt = parseUploadExpiry(upload);
        if (fileExpiresAt === undefined) {
          await this.ownInvalidUpload(upload.id);
          throw new Error('Attachment upload did not include an expiry.');
        }
        const completed = this.imageAttachments.completeVideo(attachment, {
          fileId: upload.id,
          fileExpiresAt,
        });
        if (completed === undefined) await this.client.klient.global.files.delete(upload.id);
      })
      .catch((error: unknown) => {
        attachment.pending = undefined;
        this.showStatus(`Attachment upload failed: ${formatErrorMessage(error)}`, 'error');
      });
    return true;
  }

  private async handleInterrupt(kind: 'ctrl-c'): Promise<void> {
    if (this.queueEdit) {
      await this.closeQueueEdit();
      return;
    }
    // A draft is always cleared first (Ctrl+- restores it and Ctrl+R recalls it),
    // and clearing never arms exit, so the shell habit of pressing Ctrl-C twice
    // to drop a line cannot quit the app.
    const currentText = this.state.editor.getText();
    if (currentText.length > 0) {
      this.pushClearedDraft(currentText, this.state.editor.inputMode);
      this.state.editor.setText('', { preservePasteRegistry: true });
      this.armConfirm('draft-cleared');
      return;
    }
    if (this.focusedView()?.busy || this.sideQuestions.current(this.focusedAgentId)) {
      this.clearPendingConfirm();
      await this.abortActivePrompt();
      return;
    }
    this.confirmExit(kind);
  }

  private async abortActivePrompt(): Promise<void> {
    try {
      const controller = this.controller;
      if (controller === undefined) return;
      const side = this.sideQuestions.current(this.focusedAgentId);
      let agentId = this.focusedAgentId;
      if (side && (side.branchId === agentId || !this.focusedView()?.busy)) {
        side.stop('Side question cancelled.');
        if (!side.branchId) return;
        agentId = side.branchId;
      }
      if (agentId !== 'main') {
        const session = this.client.klient.session(controller.sessionId);
        const executorId = controller.getForest()?.byId[agentId]?.executorId ?? await session.getAgentExecutor(agentId);
        const target = session.agent(agentId);
        if (executorId !== undefined && executorId !== 'native') await target.cancelExecution();
        else await target.cancel();
        return;
      }
      await controller.abortActive();
    } catch (error) {
      this.showStatus(formatErrorMessage(error), 'error');
    }
  }

  private restorePromptDraft(content: readonly MessageContent[], queued = false): void {
    const editor = this.state.editor;
    if (editor.inputMode === 'bash' && editor.getText() !== '') {
      this.showStatus('Your message was not put back; press ↑ to recall it.', { transient: true });
      return;
    }
    editor.setInputMode('prompt');
    const text = content.filter((part) => part.type === 'text').map((part) => part.text).join('\n\n');
    const draft = editor.getText();
    editor.setText([draft, text].filter((part) => part !== '').join('\n\n'), { preservePasteRegistry: true });
    const notice = queued ? 'Withdrew the queued message; it is back in the input box.' : 'Your message is back in the input box.';
    this.showStatus(content.some((part) => part.type !== 'text')
      ? 'Your message is back in the input box; attach its files again.' : notice, { transient: true });
  }

  private focusedNativeBranch(): boolean {
    if (this.focusedAgentId === 'main') return false;
    const node = this.controller?.getForest()?.byId[this.focusedAgentId];
    const meta = this.focusedMeta;
    return meta?.labels?.['branch'] === 'true' && !isExternalExecutorId(node?.executorId) &&
      !isExternalExecutorId(meta.execution?.selection.executor ?? meta.executor);
  }

  private pendingProjection(controller: SessionController, view: SessionViewState): FocusedPendingProjection {
    const agentId = this.focusedAgentId;
    const branch = this.focusedNativeBranch();
    return buildFocusedPendingProjection(
      agentId, view, controller.getPendingSteers(agentId), branch,
      this.queueEdit?.active ? this.queueEdit : undefined,
      agentId === 'main' || branch ? agentIngress(controller, agentId) : undefined,
    );
  }

  private showQueue(controller: SessionController): void {
    if (this.sessionTransition) return;
    const agentId = this.focusedAgentId;
    const generation = this.focusGeneration;
    showBranchQueueMenu(controller, agentId, this.pendingProjection(controller, controller.getAgentState(agentId)), {
      mount: (picker) => {
        this.queuePicker = picker;
        this.mountEditorReplacement(picker);
      },
      restore: () => {
        if (this.state.editorContainer.children[0] === this.queuePicker) this.restoreEditor();
        this.queuePicker = undefined;
      },
      current: () => !this.stopped && !this.sessionTransition && this.controller === controller && this.focusGeneration === generation && this.focusedNativeBranch(),
      edit: (id) => this.editQueuedPrompt(id),
      ownsMedia: (id) => this.attachmentSettlementLeases.has(branchMediaKey(controller.sessionId, agentId, id)),
      remove: (id) => this.removeBranchPrompt(controller, agentId, id),
      report: (message, error) => { this.showStatus(message, error ? 'error' : { transient: true }); },
      disposition: (result) => { this.reportSteerDisposition(result, { reportNotPending: true }); },
      error: (error) => { this.showSubmissionError(error); },
    });
  }

  private async editQueuedPrompt(id: string): Promise<void> {
    const { controller, focusedAgentId: agentId, sessionOpenGeneration: epoch } = this;
    if (this.queueEdit || !controller || this.stopped || this.sessionTransition || !this.focusedNativeBranch()) return;
    if (this.holdReleases.has(controller, agentId, id)) throw new Error('The previous edit is still being released.');
    const sessionId = controller.sessionId;
    const editor = this.state.editor;
    if (editor.getText() !== '') throw new Error('Clear the draft before editing a queued message.');
    const current = (): boolean => !this.stopped && !this.sessionTransition && epoch === this.sessionOpenGeneration &&
      this.controller === controller && controller.sessionId === sessionId && this.focusedAgentId === agentId &&
      this.queueEdit === edit && this.focusedNativeBranch();
    const edit = new BranchQueueEdit(controller, agentId, id, editor, current, (error) => {
      if (this.queueEdit !== edit) return;
      void this.closeQueueEdit();
      this.showSubmissionError(error);
    });
    this.queueEdit = edit;
    try {
      if (!(await edit.open())) {
        if (this.queueEdit === edit) await this.closeQueueEdit();
        return;
      }
      this.refreshFocusedTranscript();
    } catch (error) {
      if (this.queueEdit !== edit) return;
      await this.closeQueueEdit();
      throw error;
    }
  }

  private async saveQueueEdit(text: string, sendNow = false): Promise<void> {
    const edit = this.queueEdit;
    if (!edit?.current()) return;
    const { controller, agentId, promptId } = edit;
    const editor = this.state.editor;
    const expectedTurnId = controller.getAgentState(agentId).abortableTurnId;
    editor.disableSubmit = true;
    try {
      const prepared = await this.preparePrompt(text, agentId);
      if (!edit.current()) return;
      await edit.replace(text, prepared);
      if (prepared && this.controller === controller) this.handoffPreparedMedia(prepared, controller, { promptId, agentId });
      if (edit !== this.queueEdit) return;
      await this.closeQueueEdit(false);
      if (sendNow && this.controller === controller && this.focusedAgentId === agentId) {
        const result = await controller.accelerateSteer({ agentId, promptIds: [promptId], expectedTurnId });
        this.reportSteerDisposition(result, { reportNotPending: true });
      }
    } catch (error) {
      if (this.queueEdit === edit && editor.getText() === '') editor.setText(text);
      this.showSubmissionError(error);
    } finally {
      editor.disableSubmit = false;
    }
  }

  private async closeQueueEdit(clearDraft = true): Promise<void> {
    const edit = this.queueEdit;
    if (!edit) return;
    this.queueEdit = undefined;
    const release = this.holdReleases.release(edit, clearDraft);
    if (!this.stopped) this.refreshFocusedTranscript();
    await release.catch((error: unknown) => { this.showSubmissionError(error); });
  }

  private async leaveQueue(detach = false): Promise<void> {
    const controller = this.controller;
    if (this.queuePicker && this.state.editorContainer.children[0] === this.queuePicker) this.restoreEditor();
    this.queuePicker = undefined;
    await this.closeQueueEdit();
    if (detach && controller) {
      await this.holdReleases.detach(controller, (agentId, id) =>
        this.client.holdPrompt(controller.sessionId, id, { held: false }, agentId));
    }
  }

  private async removeBranchPrompt(controller: SessionController, agentId: string, promptId: string): Promise<boolean> {
    const key = branchMediaKey(controller.sessionId, agentId, promptId);
    const lease = this.attachmentSettlementLeases.get(key);
    const removed = await controller.abortPrompt(promptId, agentId);
    if (removed && lease && this.attachmentSettlementLeases.get(key) === lease) this.settleAttachmentLease(key, lease);
    return removed;
  }

  private async unqueuePrompt(candidateId?: string): Promise<void> {
    if (this.unqueueInFlight || this.sessionTransition) return;
    if (this.focusedAgentId !== 'main' && !this.focusedNativeBranch()) {
      this.showStatus('Switch to main conversation before unqueuing (/branch main).', 'error');
      return;
    }
    const controller = this.controller;
    const id =
      candidateId ??
      (controller === undefined
        ? undefined
        : this.pendingProjection(controller, this.focusedView()!).recallCandidateId);
    if (controller === undefined || id === undefined) {
      this.showStatus('Nothing is queued.', { transient: true });
      return;
    }
    const startAgent = this.focusedAgentId;
    const startMode = this.state.editor.inputMode;
    const startDraft = this.state.editor.getText();
    this.unqueueInFlight = true;
    try {
      const content = await controller.readQueuedPromptContent(id, undefined, startAgent);
      if (content === undefined) {
        this.showStatus('That message has already started.', { transient: true });
        return;
      }
      if (
        this.controller !== controller ||
        this.focusedAgentId !== startAgent ||
        this.state.editor.inputMode !== startMode ||
        this.state.editor.getText() !== startDraft
      ) {
        return;
      }
      if (content.some((part) => part.type !== 'text')) {
        this.showStatus('Cannot recall message with attachments; it stays pending.', {
          transient: true,
        });
        return;
      }
      const withdrawn = startAgent === 'main' ? await controller.abortPrompt(id) : await this.removeBranchPrompt(controller, startAgent, id);
      if (!withdrawn) {
        this.showStatus('That message has already started.', { transient: true });
        return;
      }
      if (
        this.controller !== controller ||
        this.focusedAgentId !== startAgent ||
        this.state.editor.inputMode !== startMode ||
        this.state.editor.getText() !== startDraft
      ) {
        const text = content
          .filter((part) => part.type === 'text')
          .map((part) => part.text)
          .join('\n\n');
        if (text.trim().length > 0) {
          this.pushClearedDraft(text, 'prompt');
        }
        this.showStatus(
          'Withdrew pending prompt (saved to Ctrl+R history because draft or conversation changed).',
          { transient: true },
        );
        return;
      }
      this.restorePromptDraft(content, true);
    } finally {
      this.unqueueInFlight = false;
    }
  }

  private pushClearedDraft(text: string, mode: 'prompt' | 'bash'): void {
    const trimmed = text.trim();
    if (trimmed.length === 0) return;
    const last = this.clearedDrafts.at(-1);
    if (last?.text === trimmed && last.mode === mode) return;
    this.clearedDrafts.push({ text: trimmed, mode });
    if (this.clearedDrafts.length > 10) {
      this.clearedDrafts.shift();
    }
  }

  private syncEditorAtomicPlaceholders(): void {
    const placeholders: string[] = [
      ...this.imageAttachments.placeholders(),
      ...[...this.fileAttachments.values()].map((attachment) => attachment.placeholder),
    ];
    this.state.editor.setAtomicPlaceholders(placeholders);
  }

  private confirmExit(kind: 'ctrl-c' | 'ctrl-d'): void {
    if (this.pendingConfirm?.kind === kind) {
      this.clearPendingConfirm();
      void this.stop();
      return;
    }
    this.armConfirm(kind);
  }

  private armConfirm(kind: NonNullable<DaemonTUI['pendingConfirm']>['kind']): void {
    this.clearPendingConfirm();
    const timer = setTimeout(() => {
      if (this.pendingConfirm?.timer !== timer) return;
      this.clearPendingConfirm();
      this.state.ui.requestRender();
    }, kind === 'escape' ? INTERRUPT_CONFIRM_WINDOW_MS : EXIT_CONFIRM_WINDOW_MS);
    this.pendingConfirm = { kind, timer };
    this.state.footer.setTransientHint(
      kind === 'draft-cleared'
        ? 'Ctrl+- to restore'
        : kind === 'rewind'
          ? 'Press Esc again to open /rewind'
          : kind === 'ctrl-c'
            ? CTRL_C_HINT
            : kind === 'ctrl-d'
              ? CTRL_D_HINT
              : ESC_INTERRUPT_HINT,
    );
    this.state.ui.requestRender();
  }

  private clearPendingConfirm(): void {
    if (this.pendingConfirm === undefined) return;
    clearTimeout(this.pendingConfirm.timer);
    this.pendingConfirm = undefined;
    this.state.footer.setTransientHint(null);
  }

  private async configureExplicitSources(sessionId: string): Promise<void> {
    const agentFiles = this.startup.cliOptions.agentFiles;
    const skillDirs = this.startup.cliOptions.skillsDirs;
    if (agentFiles.length === 0 && skillDirs.length === 0) return;
    if (this.sourceOverlaySessionId !== undefined && this.sourceOverlaySessionId !== sessionId) {
      await this.releaseExplicitSources();
    }
    const leaseId = await this.ensureSourceOverlayLease();
    await this.client.updateSessionSourceOverlay(sessionId, {
      lease_id: leaseId,
      agent_files: agentFiles,
      skill_dirs: skillDirs,
    });
    this.sourceOverlaySessionId = sessionId;
  }

  private async ensureSourceOverlayLease(): Promise<string> {
    const previousLeaseId = this.sourceOverlayLeaseId;
    const lease = await this.client.renewServerLease(previousLeaseId);
    this.sourceOverlayLeaseId = lease.lease_id;
    this.sourceOverlayLeaseExpiresAt = lease.expires_at;
    if (previousLeaseId !== undefined && lease.lease_id !== previousLeaseId) {
      this.sourceOverlayReattachPending = this.sourceOverlaySessionId !== undefined;
    }
    if (this.sourceOverlayReattachPending && this.sourceOverlaySessionId !== undefined) {
      await this.client.updateSessionSourceOverlay(this.sourceOverlaySessionId, {
        lease_id: lease.lease_id,
        agent_files: this.startup.cliOptions.agentFiles,
        skill_dirs: this.startup.cliOptions.skillsDirs,
      });
      this.sourceOverlayReattachPending = false;
    }
    if (this.sourceOverlayErrorActive) {
      this.sourceOverlayErrorActive = false;
      if (this.activeStatusNotice?.source === 'source-overlay') {
        this.clearStatusNotice();
        if (this.controller !== undefined) {
          this.renderActivityState(this.controller.getState());
        }
      }
    }
    this.sourceOverlayHeartbeatFailures = 0;
    this.scheduleSourceOverlayHeartbeat();
    return lease.lease_id;
  }

  private scheduleSourceOverlayHeartbeat(retry = false): void {
    this.clearSourceOverlayHeartbeat();
    const expiresAt = this.sourceOverlayLeaseExpiresAt;
    if (expiresAt === undefined) return;
    const delay = retry
      ? Math.min(10_000, 250 * 2 ** Math.min(this.sourceOverlayHeartbeatFailures - 1, 6))
      : Math.max(25, Math.floor((expiresAt - Date.now()) / 2));
    this.sourceOverlayHeartbeat = setTimeout(() => {
      this.sourceOverlayHeartbeat = undefined;
      void this.ensureSourceOverlayLease().catch((error: unknown) => {
        this.sourceOverlayHeartbeatFailures += 1;
        this.sourceOverlayErrorActive = true;
        this.showStatus(`Source overlay lease renewal failed: ${formatErrorMessage(error)}`, {
          tone: 'error',
          source: 'source-overlay',
        });
        this.scheduleSourceOverlayHeartbeat(true);
      });
    }, delay);
    this.sourceOverlayHeartbeat.unref();
  }

  private clearSourceOverlayHeartbeat(): void {
    if (this.sourceOverlayHeartbeat === undefined) return;
    clearTimeout(this.sourceOverlayHeartbeat);
    this.sourceOverlayHeartbeat = undefined;
  }

  private async releaseExplicitSources(): Promise<void> {
    const sessionId = this.sourceOverlaySessionId;
    const leaseId = this.sourceOverlayLeaseId;
    if (sessionId === undefined || leaseId === undefined) return;
    await this.client.updateSessionSourceOverlay(sessionId, {
      lease_id: leaseId,
      agent_files: [],
      skill_dirs: [],
    });
    this.sourceOverlaySessionId = undefined;
  }

  private focusedView(): SessionViewState | undefined {
    return this.focusedAgentId === 'main'
      ? this.controller?.getState()
      : this.controller?.getAgentState(this.focusedAgentId);
  }

  /** Project the focused binding without replacing defaults used by main's next submission. */
  private focusedAppState(): AppState {
    const state = this.state.appState;
    if (!this.controller || this.focusedAgentId === 'main') return state;
    const view = this.controller.getAgentState(this.focusedAgentId);
    const summary = selectAgentSummary(this.controller, this.focusedAgentId);
    const model = summary.model ?? '';
    const maxContextTokens = view.maxContextTokens ?? state.availableModels[model]?.maxContextSize ?? 0;
    const contextTokens = view.contextTokens ?? 0;
    return {
      ...state,
      model,
      agentProfile: summary.profile,
      thinkingEffort: summary.thinkingEffort ?? 'off',
      permissionMode: view.permissionMode ?? 'manual',
      planMode: view.planMode,
      contextTokens,
      maxContextTokens,
      contextUsage: maxContextTokens > 0 ? contextTokens / maxContextTokens : 0,
    };
  }

  private activeExternalExecutorId(): string | undefined {
    const forestExecutor = this.controller?.getForest()?.byId[this.focusedAgentId]?.executorId;
    if (isExternalExecutorId(forestExecutor)) return forestExecutor;
    if (forestExecutor === 'native') return undefined;
    const sessionExecutor = this.controller?.getState().session?.executor_id;
    if (isExternalExecutorId(sessionExecutor)) return sessionExecutor;
    const profileKey = this.state.appState.agentProfile?.toLowerCase();
    const profileExecutor = profileKey === undefined ? undefined : this.profileExecutors.get(profileKey);
    return isExternalExecutorId(profileExecutor) ? profileExecutor : undefined;
  }

  private currentExternalModels(): ResolvedExecutorModels | undefined {
    const executorId = this.activeExternalExecutorId();
    if (executorId === undefined) return undefined;
    const sessionNegotiated = this.controller?.getState().session?.negotiated;
    const catalogItem = this.executorCatalog.find((entry) => entry.id === executorId);
    const modelCatalog = this.executorModelCatalogs.get(executorId);
    return resolveExecutorModels(executorId, sessionNegotiated, catalogItem, modelCatalog);
  }

  private async refreshExternalExecutors(executorId?: string): Promise<void> {
    if (typeof this.client.listExecutors === 'function') {
      try {
        const listed = await this.client.listExecutors();
        this.executorCatalog = listed.items;
      } catch {
        // Older daemons or mocked clients without `/executors` stay unaffected.
      }
    }
    const targetId = executorId ?? this.activeExternalExecutorId();
    if (isExternalExecutorId(targetId) && typeof this.client.getExecutorModels === 'function') {
      try {
        const catalog = await this.client.getExecutorModels(targetId);
        this.executorModelCatalogs.set(targetId, catalog);
      } catch {
        // Unprobed or unsupported executor model catalogs fall back to negotiated/native state.
      }
    }
  }

  private getCompletionSnapshot(): DaemonCompletionSnapshot {
    const controller = this.controller;
    const forest = controller?.getForest();
    const sessionAgents = Object.values(forest?.byId ?? {}).map((node) => ({
      id: node.agentId,
      label: node.label ?? node.name ?? node.agentId,
      status: node.status,
    }));
    const liveTasks: CachedTaskEntry[] = (controller?.getState().tasks ?? []).map((task) => ({
      id: task.id,
      status: task.status,
      description: task.description,
    }));
    const copyCandidates = extractCopyTargets(this.focusedView()?.blocks ?? []).codeBlocks.map(
      (block, index) => ({
        index: index + 1,
        preview: block.preview,
      }),
    );
    const goalRawStatus = this.state.appState.goal?.status;
    const goalStatus =
      goalRawStatus === 'active'
        ? ('running' as const)
        : goalRawStatus === 'paused'
          ? ('paused' as const)
          : undefined;
    const focused = this.focusedAppState();
    return {
      workDir: this.startup.workDir,
      currentModel: focused.model,
      availableModels: this.state.appState.availableModels,
      recentModels: this.currentTuiConfig.recentModels ?? [],
      currentThinkingEffort: focused.thinkingEffort,
      currentPermissionMode: focused.permissionMode,
      currentTheme: this.state.appState.theme,
      effectiveMouse: this.state.screenController.getEffectiveMouse(),
      screenMode: this.state.screenController.getMode(),
      currentAgentProfile: this.state.appState.agentProfile,
      availableAgentProfiles: [...this.agentProfileCommands.values()].map((name) => ({ name })),
      focusedAgentId: this.focusedAgentId,
      sessionAgents,
      plugins: this.cachedPlugins,
      tasks: liveTasks.length > 0 ? liveTasks : this.cachedTasks,
      personas: this.cachedPersonas,
      providers: this.cachedProviders,
      configDomains: this.cachedConfigDomains,
      webSessionIds: this.cachedWebSessionIds,
      goalStatus,
      copyCandidates,
      sessionId: controller?.sessionId,
      externalModels: this.currentExternalModels(),
      executorCatalog: this.executorCatalog,
      pendingAntigravityLogin: this.pendingAntigravityLogin !== undefined,
      requestLazyRefresh: (resource) => this.triggerLazyCompletionRefresh(resource),
    };
  }

  private triggerLazyCompletionRefresh(kind: LazyCompletionResource): void {
    const LAZY_CACHE_TTL_MS = 5_000;
    const lastFetched = this.lazyCacheFetchedAt.get(kind) ?? 0;
    if (this.stopped || this.lazyCacheInFlight.has(kind) || Date.now() - lastFetched < LAZY_CACHE_TTL_MS) {
      return;
    }
    this.lazyCacheInFlight.add(kind);
    const done = (): void => {
      this.lazyCacheFetchedAt.set(kind, Date.now());
      this.lazyCacheInFlight.delete(kind);
      if (!this.stopped) {
        this.state.editor.refreshSlashAutocomplete();
      }
    };
    switch (kind) {
      case 'plugins':
        void this.client.klient.global.plugins
          .list()
          .then((items) => {
            this.cachedPlugins = items.map((item) => ({
              id: item.id,
              name: item.displayName,
              enabled: item.globalEnabled,
            }));
          })
          .catch(() => {})
          .finally(done);
        return;
      case 'tasks': {
        const sid = this.controller?.sessionId;
        if (sid === undefined) {
          done();
          return;
        }
        void this.client.klient
          .session(sid)
          .agent('main')
          .getTasks({ activeOnly: false, limit: 100 })
          .then((items) => {
            this.cachedTasks = items.map((item) => ({
              id: item.taskId,
              status: item.status,
              description: item.description,
            }));
          })
          .catch(() => {})
          .finally(done);
        return;
      }
      case 'personas':
        void this.client
          .listPersonas()
          .then((items) => {
            this.cachedPersonas = items
              .filter((item) => !item.archived)
              .map((item) => ({ id: item.id, name: item.name }));
          })
          .catch(() => {})
          .finally(done);
        return;
      case 'providers':
        void this.client.klient.global.kosong
          .listProviders()
          .then((items) => {
            this.cachedProviders = items.map((item) => ({ id: item.id, description: item.status }));
          })
          .catch(() => {})
          .finally(done);
        return;
      case 'configDomains':
        void this.client.klient.global.config
          .getAll()
          .then((all) => {
            if (all !== null && typeof all === 'object') {
              this.cachedConfigDomains = Object.keys(all as Record<string, unknown>);
            }
          })
          .catch(() => {})
          .finally(done);
        return;
      case 'webSessions':
        void this.client
          .listSessions(20)
          .then((page) => {
            this.cachedWebSessionIds = page.items.map((item) => item.id);
          })
          .catch(() => {})
          .finally(done);
        return;
    }
  }

  private setupAutocomplete(): void {
    const bindings = createDaemonArgumentCompletions(() => this.getCompletionSnapshot());
    const commands = daemonAutocompleteCommands(
      this.skillCommands,
      this.agentProfileCommands,
      bindings,
    );
    const skillCommandNames = new Set(
      [...this.skillCommands.values()].map((skill) => skill.commandName),
    );
    const provider = new FileMentionProvider(
      commands,
      this.startup.workDir,
      this.fdPath,
      this.startup.additionalDirs ?? [],
      () => this.state.appState.inputMode,
      skillCommandNames,
    );
    this.state.editor.setAutocompleteProvider(provider);
    this.state.editor.dynamicArgumentHint = (lines, cursorLine, cursorCol) =>
      provider.getDynamicInlineHint(lines, cursorLine, cursorCol);
    this.state.editor.setArgumentHints(
      new Map(
        commands.flatMap((command) => {
          const hint = command.argumentHint;
          if (hint === undefined) return [];
          return [command.name, ...(command.aliases ?? [])].map(
            (name) => [name, hint] as const,
          );
        }),
      ),
    );
    this.state.editor.setSkillCommandNames(skillCommandNames);
  }

  private async refreshAgentCommands(): Promise<void> {
    const profiles = await this.client.listAgentProfiles();
    this.agentProfileCommands.clear();
    this.profileExecutors.clear();
    for (const profile of profiles.items) {
      if (!profile.disabled) {
        this.agentProfileCommands.set(profile.name.toLowerCase(), profile.name);
        if (isExternalExecutorId(profile.executor)) {
          this.profileExecutors.set(profile.name.toLowerCase(), profile.executor);
        }
      }
    }
    await this.refreshExternalExecutors();
    this.setupAutocomplete();
  }

  private async refreshSkillCommands(sessionId: string): Promise<void> {
    const response = await this.client.listSkills(sessionId);
    if (this.controller?.sessionId !== sessionId) return;
    this.skillCommands.clear();
    for (const skill of daemonSkillCommands(response.skills)) {
      this.skillCommands.set(skill.commandName.toLowerCase(), skill);
    }
    this.setupAutocomplete();
  }

  private async initializeSession(): Promise<void> {
    const sessionFlag = this.startup.cliOptions.session;
    if (sessionFlag === '') {
      await this.showSessionPicker();
      return;
    }
    if (sessionFlag !== undefined) {
      await this.openSession(sessionFlag);
      return;
    }
    if (!this.startup.cliOptions.continue) {
      await this.createSession();
      return;
    }
    let before: string | undefined;
    for (;;) {
      const page = await this.client.listSessions(50, before);
      const existing = page.items.find((item) => samePath(item.cwd, this.startup.workDir));
      if (existing !== undefined) {
        await this.openSession(existing.id);
        return;
      }
      if (page.nextCursor === undefined) break;
      before = page.nextCursor;
    }
    await this.createSession();
  }

  private async ensureSession(): Promise<SessionController> {
    // The input box is live before startup has opened the session; an Enter
    // pressed in that window must use that session, not create a second one.
    if (this.controller === undefined) await this.sessionReady?.catch(() => {});
    if (this.controller !== undefined) return this.controller;
    await this.createSession();
    return this.controller!;
  }

  private async createSession(
    persona = this.startupOverridesPending ? this.startup.cliOptions.persona : undefined,
  ): Promise<void> {
    const session = await this.client.createSession({
      workDir: this.startup.workDir,
      ephemeral: this.startup.cliOptions.ephemeral === true,
      additionalDirs: this.startup.additionalDirs,
      persona,
    });
    if (this.startup.cliOptions.ephemeral === true) this.temporarySessionIds.add(session.id);
    if (!this.startupOverridesPending && this.runModel !== undefined) {
      const model = (await this.client.listModels()).items.find((item) => item.id === this.runModel);
      await this.client.setModel(session.id, this.runModel, model === undefined ? undefined : thinkingEffortForModel(this.preferredThinking, model));
    }
    await this.openSession(session.id);
  }

  private async openSession(sessionId: string): Promise<void> {
    if (this.stopped) return;
    const generation = ++this.sessionOpenGeneration;
    this.sessionTransition = true;
    try {
      await Promise.all([this.leaveQueue(true), this.programStatus.switchSession(sessionId)]);
      if (this.stopped || generation !== this.sessionOpenGeneration) return;
      await this.loadSession(sessionId, generation);
    } finally {
      if (generation === this.sessionOpenGeneration) this.sessionTransition = false;
    }
  }

  private async loadSession(sessionId: string, generation: number): Promise<void> {
    const isStale = (): boolean => this.stopped || this.sessionOpenGeneration !== generation;
    const previous = this.controller;
    this.clearStatusNotice();
    this.clearActivityTickTimer();
    this.turnActivityTracker.reset();
    this.lastActivityKind = 'idle';
    this.wasBusy = false;
    this.state.footer.advanceTip();
    if (previous !== undefined && previous.sessionId !== sessionId) {
      await this.clearAttachments();
      if (isStale()) return;
      this.state.editor.setText('');
      this.renderer.clearNotes();
    }
    const current = this.controller;
    this.sideQuestions.close('Session changed.');
    this.focusedControllerDispose?.();
    this.focusedControllerDispose = undefined;
    this.mainControllerDispose?.();
    if (
      current !== undefined &&
      current.sessionId !== sessionId &&
      this.hasUnsettledAttachmentLeases(current.sessionId)
    ) {
      this.retainAttachmentSettlementController(current);
    } else {
      current?.close();
    }
    this.releaseAttachmentSettlementController(sessionId);
    this.focusGeneration++;
    this.focusedAgentId = 'main';
    this.focusedMeta = undefined;
    this.queueBanner.setItems([]);
    this.renderer.setScope(`${sessionId}:main`);
    this.setAppState({
      model: this.startupOverridesPending ? this.startup.cliOptions.model ?? '' : '',
      agentProfile: this.startupOverridesPending ? this.startup.agentProfile : undefined,
      thinkingEffort: this.startupOverridesPending ? this.startup.cliOptions.thinking ?? 'off' : 'off',
    });
    const sessionView = this.client.klient.session(sessionId).view;
    type Listener = (signal: SessionViewSignal) => void;
    const watchConnection = (attach: (listener: Listener) => SessionViewSubscription, onSignal: Listener) => {
      let detached = false;
      const subscription = attach((signal) => {
        if (detached) return;
        onSignal(signal);
        if (this.controller !== controller) return;
        if (signal.type === 'status' && signal.status === 'closed') {
          this.sideQuestions.close(signal.detail ?? 'Side branch disconnected.');
        }
        if (signal.type === 'ready' && signal.reconnected) void this.programStatus.refreshConfig();
      });
      return {
        ...subscription,
        close: () => {
          // HTTP close emits 'closed' synchronously even when resync is only replacing this attachment.
          detached = true;
          subscription.close();
        },
      };
    };
    const controller = new SessionController(this.client, {
      ...sessionView,
      bootstrap: sessionView.bootstrap === undefined ? undefined : (input, onSignal) =>
        watchConnection((listener) => sessionView.bootstrap!(input, listener), onSignal),
      subscribe: (input, onSignal) => watchConnection((listener) => sessionView.subscribe(input, listener), onSignal),
    }, sessionId);
    this.controller = controller;
    for (const [key, lease] of this.attachmentSettlementLeases) {
      if (lease.sessionId === sessionId && !lease.settled && lease.agentId !== 'main') {
        this.observeAgentMedia(controller, key, lease);
      }
    }
    this.contentContinuations.setTarget(controller, 'main');
    this.contentContinuations.setExpanded(this.state.toolOutputExpanded);
    let lastIngress = controller.getState().durableIngress;
    let persistence: boolean | undefined;
    const syncPersistence = (view: SessionViewState) => {
      if (!view.loaded || view.session?.id !== sessionId) return;
      const temporary = view.session.ephemeral === true;
      if (persistence === temporary) return;
      persistence = temporary;
      controller.setEphemeralHint(temporary);
      if (!temporary) void controller.refreshDurableIngress();
    };
    const unsubscribe = controller.subscribe(() => {
      const view = controller.getState();
      syncPersistence(view);
      this.renderSession(view);
      // The shell can publish a durable receipt without a branch transcript op.
      if (lastIngress !== view.durableIngress && this.focusedNativeBranch()) this.refreshFocusedTranscript();
      lastIngress = view.durableIngress;
    });
    const unsubscribeContent = controller.subscribeContent(() => this.refreshFocusedTranscript());
    const unsubscribeInterrupted = controller.subscribeInterruptedPrompt((content) => {
      if (this.focusedAgentId === 'main') this.restorePromptDraft(content);
    });
    this.mainControllerDispose = () => {
      unsubscribe();
      unsubscribeContent();
      unsubscribeInterrupted();
    };
    const abortIfStale = (): boolean => {
      if (!this.stopped && this.controller === controller && this.sessionOpenGeneration === generation) {
        return false;
      }
      if (this.controller === controller) {
        this.focusedControllerDispose?.();
        this.focusedControllerDispose = undefined;
        this.mainControllerDispose?.();
        this.mainControllerDispose = undefined;
        this.controller = undefined;
        this.contentContinuations.setTarget(undefined, 'main');
        controller.close();
      }
      return true;
    };
    await controller.open();
    if (abortIfStale()) return;
    syncPersistence(controller.getState());
    this.renderSession(controller.getState());
    await this.configureExplicitSources(sessionId);
    if (abortIfStale()) return;
    await this.applyStartupOverrides(controller);
    if (abortIfStale()) return;
    const models = await this.refreshModels();
    if (abortIfStale()) return;
    const view = controller.getState();
    if (view.session !== undefined && !view.busy && !view.model && !view.profile && !this.state.appState.agentProfile && !this.state.appState.model) {
      const [configured, profiles] = await Promise.all([
        this.client.klient.global.config.get<string | undefined>('defaultModel'),
        this.client.listAgentProfiles(view.session.workspace_id),
      ]);
      if (abortIfStale()) return;
      const profile = profiles.items.find((item) => item.name === 'agent');
      const preferred = models.find((item) => item.id === (profile?.pinned_model_alias ?? configured))
        ?? (models.length === 1 && !profile?.pinned_model_alias ? models[0] : undefined);
      if (profile?.executor !== undefined && profile.executor !== 'native') {
        this.setAppState({ agentProfile: profile.name });
      } else if (preferred !== undefined) {
        this.setAppState({ model: preferred.id, thinkingEffort: profile?.thinking_effort ?? preferred.default_effort ?? 'off' });
      }
    }
    await this.refreshSkillCommands(sessionId);
    if (abortIfStale()) return;
    await this.refreshAgentCommands();
  }

  private async applyStartupOverrides(controller: SessionController): Promise<void> {
    if (!this.startupOverridesPending) return;
    const permissionMode: PermissionMode | undefined = this.startup.cliOptions.auto
      ? 'auto'
      : this.startup.cliOptions.yolo
        ? 'yolo'
        : undefined;
    const agentConfig: NonNullable<UpdateSessionProfileRequest['agent_config']> = {
      model: this.startup.cliOptions.model,
      profile: this.startup.agentProfile,
      thinking: this.startup.cliOptions.thinking,
      permission_mode: permissionMode,
      plan_mode: this.startup.cliOptions.plan ? true : undefined,
    };
    if (Object.values(agentConfig).some((value) => value !== undefined)) {
      const session = await this.client.updateSessionProfile(controller.sessionId, {
        agent_config: agentConfig,
      });
      controller.handleSessionRecord(session);
      this.setAppState({
        model: agentConfig.model ?? session.agent_config.model ?? this.state.appState.model,
        agentProfile: session.agent_config.profile ?? this.state.appState.agentProfile,
        thinkingEffort: agentConfig.thinking ?? this.state.appState.thinkingEffort,
        permissionMode:
          session.agent_config.permission_mode ?? this.state.appState.permissionMode,
        planMode: session.agent_config.plan_mode ?? this.state.appState.planMode,
      });
    }
    this.startupOverridesPending = false;
  }

  private renderSession(view: SessionViewState): void {
    if (view.resyncError?.retryable === false) this.sideQuestions.close(view.resyncError.message);
    this.programStatus.update(view);
    this.settleAttachmentLeases(view);
    // An armed Esc has nothing left to interrupt once the turn ends.
    if (!view.busy && this.pendingConfirm?.kind === 'escape') this.clearPendingConfirm();
    if (this.wasBusy && !view.busy) {
      this.state.footer.advanceTip();
      this.completedTurns += 1;
      notifyTerminalOnce(this.state, `turn-complete:${String(this.completedTurns)}`, {
        title: 'Kiki task complete',
        body: view.session?.title ?? undefined,
      });
    }
    this.wasBusy = view.busy;
    if (this.focusedAgentId === 'main') this.renderTranscript(view);
    const model = view.model ?? this.state.appState.model;
    const maxContextTokens = view.maxContextTokens ?? this.state.appState.availableModels[model]?.maxContextSize ?? 0;
    this.setAppState({
      sessionId: view.sessionId,
      model,
      agentProfile: view.profile ?? this.state.appState.agentProfile,
      permissionMode: view.permissionMode ?? this.state.appState.permissionMode,
      planMode: view.planMode,
      thinkingEffort: view.thinkingEffort ?? this.state.appState.thinkingEffort,
      contextTokens: view.contextTokens ?? 0,
      maxContextTokens,
      contextUsage: maxContextTokens > 0 ? (view.contextTokens ?? 0) / maxContextTokens : 0,
      streamingPhase: view.busy ? 'waiting' : 'idle',
      stepRetry:
        view.turnRetry === undefined
          ? null
          : {
              nextAttempt: view.turnRetry.failedAttempt + 1,
              maxAttempts: view.turnRetry.maxAttempts,
              delayMs: view.turnRetry.delayMs,
              errorName: view.turnRetry.errorName ?? 'Error',
              errorMessage: view.turnRetry.errorMessage ?? '',
              statusCode: view.turnRetry.statusCode,
              phase: 'backoff',
            },
      sessionTitle: view.session?.title ?? null,
      goal: view.goal,
    });
    this.state.todoPanel.setTodos(
      view.todos.map((todo) => ({
        title: todo.title,
        status:
          todo.status === 'in_progress' || todo.status === 'done' ? todo.status : 'pending',
      })),
    );
    this.state.footer.setBackgroundCounts({
      bashTasks: view.tasks.filter((task) => task.kind === 'bash' && task.status === 'running').length,
      agentTasks: view.tasks.filter(
        (task) => task.kind === 'subagent' && task.status === 'running',
      ).length,
    });
    this.syncAgentBreadcrumb();
    // Mount (or hold back) approvals first: the activity line reports which.
    this.syncInteractionBlocks(view.blocks);
    this.renderActivityState(view);
  }

  private syncAgentBreadcrumb(): void {
    const forest = this.controller?.getForest();
    const byId = forest?.byId ?? {};
    const focusedId = this.focusedAgentId;
    const path: AgentBreadcrumbSegment[] = [];
    if (focusedId === 'main') {
      path.push({ id: 'main', label: 'main', kind: 'main' });
    } else {
      const chain: AgentBreadcrumbSegment[] = [];
      const visited = new Set<string>();
      let cursor: string | undefined = focusedId;
      while (cursor !== undefined && cursor !== 'main' && !visited.has(cursor)) {
        visited.add(cursor);
        const currentNode: (typeof byId)[string] | undefined = byId[cursor];
        const isBranch = currentNode?.isBranch === true;
        chain.push({
          id: cursor,
          label: currentNode?.label ?? currentNode?.name ?? cursor,
          kind: isBranch ? 'branch' : 'child',
          phase: currentNode?.status,
        });
        cursor = currentNode?.parentAgentId;
      }
      path.push({ id: 'main', label: 'main', kind: 'main' }, ...chain.toReversed());
    }
    let activePeerCount = 0;
    for (const [id, node] of Object.entries(byId)) {
      if (id === 'main') continue;
      if (isOpenBranch(node)) activePeerCount += 1;
      else if (node.status === 'running' || node.busy) {
        activePeerCount += 1;
      }
    }
    const canMergeFocusedBranch = focusedId !== 'main' && isOpenBranch(byId[focusedId]);
    this.agentBreadcrumb.setState({
      focusedAgentId: focusedId,
      path,
      activePeerCount,
      canMergeFocusedBranch,
    });
  }

  private clearStatusNotice(): void {
    if (this.activeStatusNotice?.timer !== undefined) {
      clearTimeout(this.activeStatusNotice.timer);
    }
    this.activeStatusNotice = undefined;
  }

  private clearActivityTickTimer(): void {
    if (this.activityTickTimer !== undefined) {
      clearInterval(this.activityTickTimer);
      this.activityTickTimer = undefined;
    }
  }

  private syncActivityTickTimer(view: SessionViewState): void {
    const shouldTick =
      view.busy &&
      !view.resyncFailed &&
      !view.resyncing &&
      view.turnRetry === undefined &&
      view.turnStartedAt !== undefined &&
      Number.isFinite(view.turnStartedAt) &&
      view.turnStartedAt <= Date.now();

    if (shouldTick) {
      if (this.activityTickTimer !== undefined) return;
      this.activityTickTimer = setInterval(() => {
        if (this.controller === undefined || this.stopped) return;
        this.renderActivityState(this.controller.getState());
      }, ACTIVITY_TICK_INTERVAL_MS);
      this.activityTickTimer.unref?.();
      return;
    }

    this.clearActivityTickTimer();
  }

  private renderActivityState(view: SessionViewState): void {
    this.syncActivityTickTimer(view);
    const now = Date.now();
    const trackerState = this.turnActivityTracker.update(
      view.busy,
      view.blocks ?? [],
      view.turnStartedAt,
      view.queuedPromptIds,
      now,
    );

    let currentActivityKind: ActivityKind = 'idle';
    let activityMessage: string | undefined;
    let activityTone: 'normal' | 'error' = 'normal';
    let activityLine: ActivityLineParts | undefined;
    const interaction = firstPendingInteraction(view.blocks ?? []);

    if (view.resyncFailed) {
      currentActivityKind = 'resyncFailed';
      const detail = formatResyncErrorDetail(view.resyncError);
      activityMessage =
        detail === undefined
          ? 'Session resync failed. Run /reload to retry.'
          : `Session resync failed: ${detail}. Run /reload to retry.`;
      activityTone = 'error';
    } else if (view.resyncing) {
      currentActivityKind = 'resyncing';
      const detail = formatResyncErrorDetail(view.resyncError);
      activityMessage =
        detail === undefined
          ? `Resyncing session (attempt ${String(view.resyncAttempt)})…`
          : `Resyncing session (attempt ${String(view.resyncAttempt)}): ${detail}…`;
    } else if (interaction !== undefined) {
      // awaiting_approval also counts as busy, but the turn is waiting on the
      // user, not working: say so instead of "Working" with a running clock.
      currentActivityKind = 'waiting';
      activityLine = formatWaitingActivityLine(
        interaction.kind,
        this.activeInteractionId !== interaction.id,
      );
    } else if (view.turnRetry !== undefined) {
      currentActivityKind = 'retry';
      this.activityHasDraft = this.state.editor.getText().length > 0;
      const retryState: StepRetryState = {
        nextAttempt: view.turnRetry.failedAttempt + 1,
        maxAttempts: view.turnRetry.maxAttempts,
        delayMs: view.turnRetry.delayMs,
        errorName: view.turnRetry.errorName ?? 'Error',
        errorMessage: view.turnRetry.errorMessage ?? '',
        statusCode: view.turnRetry.statusCode,
        phase: 'backoff',
      };
      activityLine = formatRetryActivityLine(retryState, this.activityHasDraft);
    } else if (view.busy) {
      currentActivityKind = 'busy';
      const runningTasks = view.tasks?.filter((task) => task.status === 'running').length ?? 0;
      const canBackground =
        view.tasks?.some(
          (task) => task.status === 'running' && (task as { detached?: boolean }).detached === false,
        ) === true;
      const streamingThinking =
        this.state.appState.showThinking !== false
          ? (view.blocks ?? []).findLast(
              (block) => block.kind === 'thinking' && block.streaming,
            )
          : undefined;
      const thinkingHeadline =
        streamingThinking?.kind === 'thinking'
          ? extractThinkingSummary(streamingThinking.text, { streaming: true })
          : undefined;
      this.activityHasDraft = this.state.editor.getText().length > 0;
      activityLine = formatBusyActivityLine({
        runningTasks,
        turnStartedAt: view.turnStartedAt,
        hasResponded: trackerState.hasResponded,
        lastResponseAt: trackerState.lastResponseAt,
        now,
        hasDraft: this.activityHasDraft,
        thinkingHeadline,
        canBackground,
      });
    }
    if (activityLine !== undefined) activityMessage = activityLineText(activityLine);

    const activityTransition = this.lastActivityKind !== currentActivityKind;
    this.lastActivityKind = currentActivityKind;

    // Resync failed is absolute highest priority and preempts any status notice.
    if (view.resyncFailed) {
      this.clearStatusNotice();
      this.state.activityContainer.clear();
      this.state.activityContainer.addChild(new Spacer(1));
      this.state.activityContainer.addChild(
        new Text(currentTheme.fg('error', sanitizeShellOutput(activityMessage!)), 0, 0),
      );
      this.state.ui.requestRender();
      return;
    }

    // New work/recovery supersedes notices; quiet refreshes leave them readable.
    if (activityTransition && currentActivityKind !== 'idle') {
      this.clearStatusNotice();
    }

    if (activityMessage === undefined) {
      // Idle clears activity, not a result or error the user is still reading.
      if (this.activeStatusNotice?.source === 'activity') {
        this.clearStatusNotice();
      }
      if (this.activeStatusNotice === undefined) {
        this.state.activityContainer.clear();
        this.state.ui.requestRender();
      }
      return;
    }

    // If the active status notice is already from activity, allow it to update with new tick/wait text.
    if (this.activeStatusNotice !== undefined && this.activeStatusNotice.source !== 'activity') {
      return;
    }

    this.showStatus(activityMessage, { tone: activityTone, source: 'activity', activity: activityLine });
  }

  private async steerSubmittedText(
    raw: string,
    mode: 'prompt' | 'bash',
    targetAgentId: string = this.focusedAgentId,
  ): Promise<void> {
    const editor = this.state.editor;
    const text = raw.trim();
    const controller = this.controller;
    if (controller === undefined || text === '') return;
    if (
      controller
        .getPendingSteers(targetAgentId)
        .some((steer) => steer.phase === 'unconfirmed' && steer.text === text)
    ) {
      if (editor.getText() === '') {
        editor.setInputMode(mode);
        editor.setText(raw);
      }
      this.showStatus('Prompt delivery is unconfirmed. Check the queue before retrying.', 'error');
      return;
    }
    let acknowledged = false;
    editor.disableSubmit = true;
    try {
      const prepared = await this.preparePrompt(text, targetAgentId);
      if (this.controller !== controller) return;
      const skillMap = new Map<string, string>();
      for (const skill of this.skillCommands.values()) {
        skillMap.set(skill.commandName, skill.name);
        skillMap.set(skill.name, skill.name);
      }
      const skills = extractInlineSkillActivations(text, skillMap);
      const promptId = newSteerPromptId();
      const result = await controller
        .sendPromptNow({
          agentId: targetAgentId,
          text,
          content: prepared?.content,
          promptId,
          preemptForeground: false,
          skills: skills.length === 0 ? undefined : skills.map((skill) => ({ name: skill.skillName })),
          onAcknowledged: () => {
            acknowledged = true;
            this.recordInputHistory(text, mode);
          },
        })
        .catch((error: unknown) => {
          if (error instanceof SendNowError && error.reason === 'unknown' && prepared !== undefined) {
            for (const id of [...prepared.mediaUploadIds, ...prepared.fileUploadIds]) {
              this.unconfirmedUploadIds.add(id);
            }
          }
          throw error;
        });
      if (
        prepared !== undefined &&
        this.controller === controller &&
        (result.outcome === 'accepted' ||
          result.outcome === 'steered' ||
          result.outcome === 'started' ||
          result.outcome === 'queued')
      ) {
        this.handoffPreparedMedia(prepared, controller, { promptId, agentId: targetAgentId });
      }
      this.reportSteerDisposition(result);
    } catch (error) {
      const canRestoreDraft =
        error instanceof SendNowError
          ? error.reason === 'refused' || (error.reason === 'submit' && !acknowledged)
          : !acknowledged;
      if (canRestoreDraft && this.controller === controller && this.focusedAgentId === targetAgentId && editor.getText() === '') {
        editor.setInputMode(mode);
        editor.setText(raw);
      }
      throw error;
    } finally {
      editor.disableSubmit = false;
    }
  }

  private reportSteerDisposition(
    result: { readonly outcome: string; readonly reason?: string },
    options?: { readonly reportNotPending?: boolean; readonly reportRestoring?: boolean },
  ): void {
    if (result.outcome === 'failed') {
      const detail = result.reason === undefined ? '.' : ` (${result.reason.replaceAll('_', ' ')}).`;
      this.showStatus(`Prompt steering: failed${detail}`, { tone: 'error', transient: true });
      return;
    }
    if (result.outcome === 'unconfirmed') {
      this.showStatus('Prompt delivery is unconfirmed. Check the transcript before retrying.', 'error');
      return;
    }
    if (result.outcome === 'held') {
      this.showStatus('Prompt is on hold. Review the saved prompt before retrying.', 'error');
      return;
    }
    if (result.outcome === 'cancelled') {
      this.showStatus('Prompt steering: cancelled.', { transient: true });
      return;
    }
    if (result.outcome === 'queued' && result.reason !== undefined) {
      this.showStatus(`Prompt stayed queued (${result.reason.replaceAll('_', ' ')}).`, {
        transient: true,
      });
      return;
    }
    if (result.outcome === 'not_pending' && options?.reportNotPending === true) {
      this.showStatus('Prompt is already underway.', { transient: true });
      return;
    }
    if (result.outcome === 'restoring' && options?.reportRestoring === true) {
      this.showStatus('Prompt is still preparing; send now skipped.', { transient: true });
    }
  }

  private async steerPrompt(): Promise<void> {
    if (this.accelerateInFlight) return;
    this.clearPendingConfirm();
    const editor = this.state.editor;
    const text = editor.getExpandedText().trim();
    const controller = this.controller;
    const focusedAgentId = this.focusedAgentId;
    if (this.queueEdit?.active) {
      if (editor.disableSubmit) return;
      editor.setText('');
      await this.saveQueueEdit(text, true);
      return;
    }
    const view = this.focusedView();
    if (!controller || !view?.busy || (editor.inputMode !== 'bash' && text.startsWith('/'))) {
      if (text !== '') editor.handleInput('\r');
      else this.showStatus('No prompt to steer.', { transient: true });
      return;
    }
    const hasPromptDraft = text !== '' && editor.inputMode !== 'bash' && !text.startsWith('!');
    const canAccelerate = focusedAgentId === 'main' || this.focusedNativeBranch();
    const expectedTurnId = view.abortableTurnId;
    const projection = this.pendingProjection(controller, view);
    const batchIds = [...projection.acceleratablePromptIds];
    if (!hasPromptDraft && batchIds.length === 0) {
      this.showStatus('No prompt to steer.', { transient: true });
      return;
    }
    if (hasPromptDraft && editor.disableSubmit) return;
    if (
      hasPromptDraft &&
      controller
        .getPendingSteers(focusedAgentId)
        .some((steer) => steer.phase === 'unconfirmed' && steer.text === text)
    ) {
      this.showStatus('Prompt delivery is unconfirmed. Check the transcript before retrying.', 'error');
      return;
    }

    this.accelerateInFlight = true;
    try {
      if (hasPromptDraft) {
        editor.disableSubmit = true;
        let draftResult: Awaited<ReturnType<SessionController['sendPromptNow']>>;
        let prepared: Awaited<ReturnType<typeof prepareDaemonPrompt>> | undefined;
        try {
          const draft = editor.getText();
          prepared = await this.preparePrompt(text, focusedAgentId);
          if (this.controller !== controller) return;
          const skillMap = new Map<string, string>();
          for (const skill of this.skillCommands.values()) {
            skillMap.set(skill.commandName, skill.name);
            skillMap.set(skill.name, skill.name);
          }
          const skills = extractInlineSkillActivations(text, skillMap);
          const promptId = newSteerPromptId();
          draftResult = await controller.sendPromptNow({
            agentId: focusedAgentId,
            text,
            content: prepared?.content,
            promptId,
            preemptForeground: canAccelerate ? false : undefined,
            skills: skills.length === 0 ? undefined : skills.map((skill) => ({ name: skill.skillName })),
            onAcknowledged: () => {
              this.recordInputHistory(text, editor.inputMode);
              if (this.controller === controller && this.focusedAgentId === focusedAgentId && editor.getText() === draft) editor.setText('');
            },
          }).catch((error: unknown) => {
            if (error instanceof SendNowError && error.reason === 'unknown' && prepared !== undefined) {
              for (const id of [...prepared.mediaUploadIds, ...prepared.fileUploadIds]) this.unconfirmedUploadIds.add(id);
            }
            if (error instanceof SendNowError && error.reason === 'refused' && this.controller === controller && this.focusedAgentId === focusedAgentId && editor.getText() === '') editor.setText(text);
            throw error;
          });
          if (prepared !== undefined && this.controller === controller && (this.focusedAgentId !== focusedAgentId || editor.getText() === '') &&
              (draftResult.outcome === 'accepted' || draftResult.outcome === 'steered' || draftResult.outcome === 'started' || draftResult.outcome === 'queued')) {
            this.handoffPreparedMedia(prepared, controller, { promptId, agentId: focusedAgentId });
          }
        } finally {
          editor.disableSubmit = false;
        }
        if (!canAccelerate) {
          this.reportSteerDisposition(draftResult);
          return;
        }
        let draftOutcome = draftResult.outcome;
        if (draftOutcome === 'restoring' && this.controller === controller) {
          const settled = await waitForDurableDraftAdmission(controller, focusedAgentId, draftResult.promptId);
          if (settled !== undefined) {
            draftOutcome = settled;
            if (
              prepared !== undefined &&
              this.controller === controller &&
              (this.focusedAgentId !== focusedAgentId || editor.getText() === '') &&
              (settled === 'accepted' || settled === 'steered' || settled === 'started' || settled === 'queued')
            ) {
              this.handoffPreparedMedia(prepared, controller, { promptId: draftResult.promptId, agentId: focusedAgentId });
            }
          }
        }
        if (draftOutcome === 'started') return;
        if (
          draftOutcome === 'failed' ||
          draftOutcome === 'cancelled' ||
          draftOutcome === 'held' ||
          draftOutcome === 'restoring'
        ) {
          this.reportSteerDisposition(
            { outcome: draftOutcome, reason: draftResult.reason },
            { reportRestoring: true },
          );
          return;
        }
        if (
          (draftOutcome === 'accepted' || draftOutcome === 'queued') &&
          !batchIds.includes(draftResult.promptId)
        ) {
          batchIds.push(draftResult.promptId);
        }
      }
      if (batchIds.length === 0 || this.controller !== controller || this.focusedAgentId !== focusedAgentId) return;
      const result = await controller.accelerateSteer({
        promptIds: batchIds,
        agentId: focusedAgentId,
        expectedTurnId,
      });
      this.reportSteerDisposition(result, { reportNotPending: true });
    } finally {
      this.accelerateInFlight = false;
    }
  }

  private async detachForegroundTasks(): Promise<void> {
    const controller = this.controller!;
    const agent = this.client.klient.session(controller.sessionId).agent(this.focusedAgentId);
    const tasks = await agent.getTasks({ activeOnly: true });
    const foreground = tasks.filter((task) => task.status === 'running' && task.detached === false);
    const results = await Promise.all(foreground.map((task) => agent.detachTask(task.taskId)));
    const detached = results.filter((task) => task?.status === 'running' && task.detached === true).length;
    this.showStatus(detached === 0
      ? 'No foreground task to move to background.'
      : `Moved ${String(detached)} foreground task${detached === 1 ? '' : 's'} to background.`,
    { transient: true });
  }

  private showSubmissionError(error: unknown): void {
    const cause = error instanceof SendNowError && error.reason === 'submit' ? error.cause : error;
    if (cause instanceof ApiError && ([ErrorCode.AUTH_PROVISIONING_REQUIRED, ErrorCode.AUTH_TOKEN_MISSING, ErrorCode.AUTH_TOKEN_UNAUTHORIZED] as number[]).includes(cause.code)) {
      this.programStatus.requireAuth(formatErrorMessage(cause));
    }
    this.showStatus(error instanceof SendNowError && error.reason === 'unknown'
      ? 'Prompt delivery is unconfirmed. Check the queue before retrying.'
      : formatErrorMessage(error), 'error');
  }

  /** `submission.accepted` turns true once the daemon has taken the input. */
  private async handleInput(raw: string, submission?: { accepted: boolean }): Promise<void> {
    const text = raw.trim();
    if (text === '') return;
    if (this.state.editor.inputMode === 'bash') {
      this.state.editor.setInputMode('prompt');
      const controller = await this.ensureSession();
      await this.client.runShellCommand(controller.sessionId, raw);
      return;
    }
    if (text.startsWith('/')) {
      await this.handleSlash(text);
      return;
    }
    if (this.controller?.getPendingSteers(this.focusedAgentId).some((steer) => steer.phase === 'unconfirmed' && steer.text === text)) {
      if (submission !== undefined) submission.accepted = true;
      if (this.state.editor.getText() === '') this.state.editor.setText(raw);
      this.showStatus('Prompt delivery is unconfirmed. Check the queue before retrying.', 'error');
      return;
    }
    await this.sendPrompt(raw, undefined, submission);
  }

  private async sendPrompt(
    text: string,
    profile?: string,
    submission?: { accepted: boolean },
  ): Promise<void> {
    const targetAgentId = this.focusedAgentId;
    const branch = this.focusedNativeBranch();
    const controller = await this.ensureSession();
    if (this.controller !== controller) return;
    if (targetAgentId === 'main' && profile === undefined && !this.state.appState.agentProfile && !this.state.appState.model &&
      controller.getState().goal?.status !== 'active') {
      if (this.state.editor.getText() === '') this.state.editor.setText(text);
      await this.showModelPicker();
      return;
    }
    const prepared = await this.preparePrompt(text, targetAgentId);
    if (this.controller !== controller) return;
    const skillMap = new Map<string, string>();
    for (const skill of this.skillCommands.values()) {
      skillMap.set(skill.commandName, skill.name);
      skillMap.set(skill.name, skill.name);
    }
    const inlineSkills = profile === undefined ? extractInlineSkillActivations(text, skillMap) : [];
    if (targetAgentId !== 'main') {
      const skills = inlineSkills.length === 0 ? undefined : inlineSkills.map((skill) => ({ name: skill.skillName }));
      const content = prepared?.content ?? [{ type: 'text' as const, text }];
      const result = branch
        ? await controller.sendPrompt({ agentId: targetAgentId, text, content, promptId: newSteerPromptId(), skills })
        : await this.client.submitPrompt(controller.sessionId, { agent_id: targetAgentId, content, skills });
      if (submission !== undefined) submission.accepted = true;
      if (prepared !== undefined && this.controller === controller) {
        this.handoffPreparedMedia(prepared, controller, {
          agentId: targetAgentId, promptId: result.prompt_id, promptState: result.status,
        });
      }
      if (!branch) await controller.resync();
      return;
    }
    if (profile === undefined) {
      if (inlineSkills.length > 0) {
        if (prepared?.hasFileAttachment === true) {
          throw new Error('File attachments cannot be combined with inline skills.');
        }
        const result = await this.client.klient
          .session(controller.sessionId)
          .agent('main')
          .promptWithSkills({
            input: prepared?.engineContent ?? [{ type: 'text', text }],
            skills: inlineSkills.map((skill) => ({ name: skill.skillName })),
          });
        if (submission !== undefined) submission.accepted = true;
        if (prepared !== undefined) {
          this.handoffPreparedMedia(prepared, controller, {
            promptId: result.prompt_id,
            turnId: result.turn_id,
            promptState: result.state,
          });
        }
        await controller.resync();
        return;
      }
      if (controller.getState().goal?.status === 'active') {
        if (prepared?.hasFileAttachment === true) {
          throw new Error('File attachments cannot be steered into an active goal.');
        }
        const result = await this.client.klient.session(controller.sessionId).agent('main').steer({
          input: prepared?.engineContent ?? [{ type: 'text', text }],
        });
        if (submission !== undefined) submission.accepted = true;
        if (result === undefined || result === null) {
          await controller.resync();
          if (prepared !== undefined) {
            const view = controller.getState();
            if (view.busy || view.goal?.status === 'active') {
              this.handoffPreparedMediaToExpiry(prepared);
            } else {
              await this.releasePreparedMedia(prepared);
            }
          }
          return;
        }
        if (prepared !== undefined) {
          this.handoffPreparedMedia(prepared, controller, { turnId: result.turn_id });
        }
        await controller.resync();
        return;
      }
    }
    const result = await controller.sendPrompt({
      text,
      content: prepared?.content,
      profile,
      model:
        profile === undefined && this.state.appState.model !== ''
          ? this.state.appState.model
          : undefined,
      thinking: profile === undefined ? this.state.appState.thinkingEffort : undefined,
      permissionMode: this.state.appState.permissionMode,
      planMode: this.state.appState.planMode,
    });
    if (submission !== undefined) submission.accepted = true;
    if (prepared !== undefined) {
      this.handoffPreparedMedia(prepared, controller, {
        promptId: result.prompt_id,
        promptState: result.status,
      });
      await controller.resync();
    }
  }

  private preparePrompt(text: string, agentId: string) {
    return prepareDaemonPrompt(text, this.imageAttachments, this.fileAttachments, {
      checkOwner: (attachment) => {
        const owner = this.attachmentOwners.get(attachment);
        if (owner !== undefined && owner !== agentId) throw new Error('This attachment belongs to another conversation.');
      },
      refreshMedia: (attachment) => this.refreshMediaAttachment(attachment),
      refreshFile: (attachment) => this.refreshFileAttachment(attachment),
    });
  }

  private refreshMediaAttachment(attachment: MediaAttachment): Promise<void> {
    return this.refreshAttachmentOnce(attachment, () => this.performMediaAttachmentRefresh(attachment));
  }

  private async performMediaAttachmentRefresh(attachment: MediaAttachment): Promise<void> {
    const previousFileId = attachment.fileId;
    attachment.fileId = undefined;
    attachment.fileExpiresAt = undefined;
    try {
      const data = attachment.kind === 'image' ? attachment.bytes : await readFile(attachment.sourcePath);
      const upload = await this.client.klient.global.files.save({
        data,
        filename:
          attachment.kind === 'image'
            ? `clipboard.${imageExtension(attachment.mime)}`
            : attachment.filename,
        mimeType: attachment.mime,
        expiresInSec: MEDIA_STAGING_TTL_SECONDS,
      });
      const expiresAt = parseUploadExpiry(upload);
      if (expiresAt === undefined) {
        await this.ownInvalidUpload(upload.id);
        throw new Error('The refreshed upload did not include an expiry.');
      }
      attachment.fileId = upload.id;
      attachment.fileExpiresAt = expiresAt;
      if (previousFileId !== undefined && previousFileId !== upload.id) {
        await this.client.klient.global.files.delete(previousFileId).catch(() => undefined);
      }
    } catch (error) {
      throw new Error(
        `Attachment refresh failed for ${attachment.placeholder}: ${formatErrorMessage(error)} Try again.`,
        { cause: error },
      );
    }
  }

  private refreshFileAttachment(attachment: DaemonFileAttachment): Promise<void> {
    return this.refreshAttachmentOnce(attachment, () => this.performFileAttachmentRefresh(attachment));
  }

  private async performFileAttachmentRefresh(attachment: DaemonFileAttachment): Promise<void> {
    const previousFileId = attachment.fileId;
    attachment.fileId = undefined;
    attachment.expiresAt = undefined;
    try {
      const data = await readFile(attachment.sourcePath);
      const upload = await this.client.klient.global.files.save({
        data,
        filename: attachment.name,
        mimeType: attachment.mediaType,
        expiresInSec: MEDIA_STAGING_TTL_SECONDS,
      });
      const expiresAt = parseUploadExpiry(upload);
      if (expiresAt === undefined) {
        await this.ownInvalidUpload(upload.id);
        throw new Error('The refreshed upload did not include an expiry.');
      }
      attachment.fileId = upload.id;
      attachment.expiresAt = expiresAt;
      attachment.size = data.byteLength;
      if (previousFileId !== undefined && previousFileId !== upload.id) {
        await this.client.klient.global.files.delete(previousFileId).catch(() => undefined);
      }
    } catch (error) {
      throw new Error(
        `Attachment refresh failed for ${attachment.placeholder}: ${formatErrorMessage(error)} Try again.`,
        { cause: error },
      );
    }
  }

  private refreshAttachmentOnce(attachment: object, refresh: () => Promise<void>): Promise<void> {
    const existing = this.attachmentRefreshes.get(attachment);
    if (existing !== undefined) return existing;
    const pending = refresh().finally(() => {
      this.attachmentRefreshes.delete(attachment);
    });
    this.attachmentRefreshes.set(attachment, pending);
    return pending;
  }

  private async ownInvalidUpload(fileId: string): Promise<void> {
    let cleanup = this.invalidUploadCleanups.get(fileId);
    if (cleanup === undefined) {
      cleanup = { failures: 0, retryTimer: undefined, inFlight: undefined };
      this.invalidUploadCleanups.set(fileId, cleanup);
    }
    await this.attemptInvalidUploadCleanup(fileId, cleanup, true);
  }

  private attemptInvalidUploadCleanup(
    fileId: string,
    cleanup: InvalidUploadCleanup,
    scheduleRetry: boolean,
  ): Promise<unknown> {
    if (cleanup.inFlight !== undefined) return cleanup.inFlight;
    if (cleanup.retryTimer !== undefined) {
      clearTimeout(cleanup.retryTimer);
      cleanup.retryTimer = undefined;
    }
    const inFlight = this.client.klient.global.files
      .delete(fileId)
      .then(() => {
        this.invalidUploadCleanups.delete(fileId);
        return undefined;
      })
      .catch((error: unknown) => {
        cleanup.failures += 1;
        if (scheduleRetry && !this.stopped) {
          cleanup.retryTimer = setTimeout(() => {
            cleanup.retryTimer = undefined;
            void this.attemptInvalidUploadCleanup(fileId, cleanup, true);
          }, mediaDeleteRetryDelay(cleanup.failures));
          cleanup.retryTimer.unref();
        }
        return error;
      })
      .finally(() => {
        cleanup.inFlight = undefined;
      });
    cleanup.inFlight = inFlight;
    return inFlight;
  }

  private async disposeInvalidUploadCleanups(): Promise<void> {
    for (const cleanup of this.invalidUploadCleanups.values()) {
      if (cleanup.retryTimer !== undefined) {
        clearTimeout(cleanup.retryTimer);
        cleanup.retryTimer = undefined;
      }
    }
    await Promise.all(
      [...this.invalidUploadCleanups.values()].flatMap((cleanup) =>
        cleanup.inFlight === undefined ? [] : [cleanup.inFlight],
      ),
    );
    const errors = (
      await Promise.all(
        [...this.invalidUploadCleanups].map(([fileId, cleanup]) =>
          this.attemptInvalidUploadCleanup(fileId, cleanup, false),
        ),
      )
    ).filter((error) => error !== undefined);
    if (errors.length > 0) {
      throw new AggregateError(errors, 'Failed to clean up invalid attachment uploads');
    }
  }

  private handoffPreparedMedia(
    prepared: PreparedDaemonPrompt,
    controller: SessionController,
    identity: {
      readonly agentId?: string;
      readonly promptId?: string;
      readonly turnId?: number;
      readonly promptState?: PromptStatus;
    },
  ): void {
    const uploadIds = [...prepared.mediaUploadIds, ...prepared.fileUploadIds];
    if (uploadIds.length === 0) return;
    for (const id of prepared.imageAttachmentIds) this.imageAttachments.remove(id);
    for (const id of prepared.fileAttachmentIds) this.fileAttachments.delete(id);
    this.syncEditorAtomicPlaceholders();
    const turnId = identity.turnId === undefined ? undefined : String(identity.turnId);
    const agentId = identity.agentId ?? 'main';
    const key = agentId !== 'main'
      ? branchMediaKey(controller.sessionId, agentId, identity.promptId)
      : identity.promptId === undefined ? `turn:${controller.sessionId}:${turnId}` : `prompt:${controller.sessionId}:${identity.promptId}`;
    const existing = this.attachmentSettlementLeases.get(key);
    if (existing !== undefined) {
      for (const id of uploadIds) existing.uploadIds.add(id);
      return;
    }
    const deadlineAt = Math.min(
      Date.now() + MEDIA_STAGING_TTL_SECONDS * 1_000,
      ...prepared.uploadExpiresAt,
    );
    const lease: AttachmentSettlementLease = {
      sessionId: controller.sessionId,
      agentId,
      promptId: identity.promptId,
      turnId,
      promptState: identity.promptState,
      uploadIds: new Set(uploadIds),
      deadlineAt,
      deadlineTimer: undefined,
      deleteRetryTimer: undefined,
      deleteFailures: 0,
      settled: false,
      releasing: false,
    };
    lease.deadlineTimer = setTimeout(() => {
      this.expireAttachmentSettlementLease(key, lease);
    }, Math.max(0, deadlineAt - Date.now()));
    lease.deadlineTimer.unref();
    this.attachmentSettlementLeases.set(key, lease);
    if (agentId === 'main') this.settleAttachmentLeases(controller.getState());
    else this.observeAgentMedia(controller, key, lease);
  }

  private observeAgentMedia(controller: SessionController, key: string, lease: AttachmentSettlementLease): void {
    lease.dispose?.();
    const { agentId } = lease;
    const settle = () => { this.settleAttachmentLeases(controller.getAgentState(agentId), agentId); };
    const unsubscribe = controller.subscribeAgent(agentId, settle);
    lease.dispose = () => {
      unsubscribe();
      controller.releaseAgentView(key);
    };
    controller.retainAgentView(key, agentId, 'delta');
    settle();
  }

  private handoffPreparedMediaToExpiry(prepared: PreparedDaemonPrompt): void {
    for (const id of prepared.imageAttachmentIds) this.imageAttachments.remove(id);
    for (const id of prepared.fileAttachmentIds) this.fileAttachments.delete(id);
    this.syncEditorAtomicPlaceholders();
  }

  private async releasePreparedMedia(prepared: PreparedDaemonPrompt): Promise<void> {
    for (const id of prepared.imageAttachmentIds) this.imageAttachments.remove(id);
    for (const id of prepared.fileAttachmentIds) this.fileAttachments.delete(id);
    this.syncEditorAtomicPlaceholders();
    await Promise.allSettled(
      [...prepared.mediaUploadIds, ...prepared.fileUploadIds].map((fileId) =>
        this.client.klient.global.files.delete(fileId),
      ),
    );
  }

  private hasUnsettledAttachmentLeases(sessionId: string): boolean {
    return [...this.attachmentSettlementLeases.values()].some(
      (lease) => lease.sessionId === sessionId && !lease.settled,
    );
  }

  private retainAttachmentSettlementController(controller: SessionController): void {
    this.sideControllers.add(controller);
    const dispose = controller.subscribe(() => {
      this.settleAttachmentLeases(controller.getState());
    });
    const deadlineAt = Math.max(
      ...[...this.attachmentSettlementLeases.values()]
        .filter((lease) => lease.sessionId === controller.sessionId && !lease.settled)
        .map((lease) => lease.deadlineAt),
    );
    const deadlineTimer = setTimeout(() => {
      this.releaseAttachmentSettlementController(controller.sessionId);
    }, Math.max(0, deadlineAt - Date.now()));
    deadlineTimer.unref();
    this.attachmentControllerLeases.set(controller, { dispose, deadlineTimer });
  }

  private releaseAttachmentSettlementController(sessionId: string): void {
    for (const [controller, lease] of this.attachmentControllerLeases) {
      if (controller.sessionId !== sessionId) continue;
      lease.dispose();
      clearTimeout(lease.deadlineTimer);
      controller.close();
      this.attachmentControllerLeases.delete(controller);
      this.sideControllers.delete(controller);
    }
  }

  private settleAttachmentLeases(view: SessionViewState, agentId = 'main'): void {
    for (const [key, lease] of this.attachmentSettlementLeases) {
      if (lease.sessionId !== view.sessionId || lease.agentId !== agentId || lease.settled) continue;
      const projection = projectAttachmentSettlement(
        {
          promptId: lease.promptId,
          turnId: lease.turnId,
          promptState: lease.promptState,
        },
        view,
      );
      if (projection !== 'terminal') continue;
      this.settleAttachmentLease(key, lease);
    }
    if (!this.hasUnsettledAttachmentLeases(view.sessionId)) {
      this.releaseAttachmentSettlementController(view.sessionId);
    }
  }

  private settleAttachmentLease(key: string, lease: AttachmentSettlementLease): void {
    if (lease.settled) return;
    lease.settled = true;
    lease.dispose?.();
    lease.dispose = undefined;
    void this.releaseAttachmentSettlementLease(key, lease);
    if (!this.hasUnsettledAttachmentLeases(lease.sessionId)) this.releaseAttachmentSettlementController(lease.sessionId);
  }

  private async releaseAttachmentSettlementLease(
    key: string,
    lease: AttachmentSettlementLease,
  ): Promise<void> {
    if (lease.releasing || !lease.settled) return;
    if (Date.now() >= lease.deadlineAt) {
      this.expireAttachmentSettlementLease(key, lease);
      return;
    }
    if (lease.deleteRetryTimer !== undefined) {
      clearTimeout(lease.deleteRetryTimer);
      lease.deleteRetryTimer = undefined;
    }
    lease.releasing = true;
    const uploadIds = [...lease.uploadIds];
    const results = await Promise.allSettled(
      uploadIds.map((fileId) => this.client.klient.global.files.delete(fileId)),
    );
    for (const [index, result] of results.entries()) {
      if (result.status === 'fulfilled') lease.uploadIds.delete(uploadIds[index]!);
    }
    lease.releasing = false;
    if (this.attachmentSettlementLeases.get(key) !== lease) return;
    if (lease.uploadIds.size === 0) {
      this.completeAttachmentSettlementLease(key, lease);
      return;
    }
    if (this.stopped || Date.now() >= lease.deadlineAt) {
      this.expireAttachmentSettlementLease(key, lease);
      return;
    }
    lease.deleteFailures += 1;
    const retryDelay = Math.min(
      mediaDeleteRetryDelay(lease.deleteFailures),
      lease.deadlineAt - Date.now(),
    );
    lease.deleteRetryTimer = setTimeout(() => {
      lease.deleteRetryTimer = undefined;
      void this.releaseAttachmentSettlementLease(key, lease);
    }, retryDelay);
    lease.deleteRetryTimer.unref();
  }

  private completeAttachmentSettlementLease(
    key: string,
    lease: AttachmentSettlementLease,
  ): void {
    if (lease.deadlineTimer !== undefined) clearTimeout(lease.deadlineTimer);
    if (lease.deleteRetryTimer !== undefined) clearTimeout(lease.deleteRetryTimer);
    this.attachmentSettlementLeases.delete(key);
    lease.dispose?.();
  }

  private expireAttachmentSettlementLease(key: string, lease: AttachmentSettlementLease): void {
    this.completeAttachmentSettlementLease(key, lease);
    if (!this.hasUnsettledAttachmentLeases(lease.sessionId)) {
      this.releaseAttachmentSettlementController(lease.sessionId);
    }
  }

  private async releaseSettledAttachmentLeases(): Promise<void> {
    await Promise.all(
      [...this.attachmentSettlementLeases]
        .filter(([, lease]) => lease.settled)
        .map(([key, lease]) => this.releaseAttachmentSettlementLease(key, lease)),
    );
  }

  private clearAttachmentSettlementTimers(): void {
    for (const lease of this.attachmentSettlementLeases.values()) {
      lease.dispose?.();
      if (lease.deadlineTimer !== undefined) clearTimeout(lease.deadlineTimer);
      if (lease.deleteRetryTimer !== undefined) clearTimeout(lease.deleteRetryTimer);
    }
  }

  private async clearAttachments(): Promise<void> {
    const uploadIds = [
      ...this.imageAttachments.clear(),
      ...[...this.fileAttachments.values()].flatMap((attachment) =>
        attachment.fileId === undefined ? [] : [attachment.fileId],
      ),
    ];
    this.fileAttachments.clear();
    this.nextFileAttachmentId = 1;
    this.syncEditorAtomicPlaceholders();
    await Promise.allSettled(
      uploadIds.filter((fileId) => !this.unconfirmedUploadIds.has(fileId))
        .map((fileId) => this.client.klient.global.files.delete(fileId)),
    );
  }

  private async handleSlash(text: string): Promise<void> {
    const { token, rawToken, args } = parseDaemonSlashInput(text);
    const resolved = resolveDaemonCommand(token, args);
    if (resolved === undefined) {
      const skill = this.skillCommands.get(token) ?? (token.startsWith('skill:')
        ? [...this.skillCommands.values()].find((entry) => entry.name.toLowerCase() === token.slice(6))
        : undefined);
      if (skill !== undefined) {
        const agentId = this.focusedAgentId;
        const controller = await this.ensureSession();
        const prepared = await this.preparePrompt(args, agentId);
        const skillArgs = prepared === undefined ? args : prepared.content
          .filter((part) => part.type === 'text').map((part) => part.text).join('');
        const attachments = prepared?.content.filter((part) => part.type !== 'text');
        await this.client.activateSkill(
          controller.sessionId,
          skill.name,
          skillArgs === '' ? undefined : skillArgs,
          attachments,
          agentId,
        );
        if (prepared !== undefined) this.handoffPreparedMediaToExpiry(prepared);
        return;
      }
      const profile = this.agentProfileCommands.get(token);
      if (profile !== undefined) {
        if (args === '') {
          this.showStatus(`/${profile} requires a prompt.`, 'error');
          return;
        }
        await this.sendPrompt(args, profile);
        return;
      }
      if (this.state.editor.getText() === '') this.state.editor.setText(text);
      this.showStatus(`Unknown command: /${rawToken}`, 'error');
      return;
    }
    if ('status' in resolved) {
      this.showStatus(
        `/${resolved.name} is not available in the terminal UI — ${resolved.description}`,
        'error',
      );
      return;
    }
    const argumentError = validateDaemonCommandArgs(resolved);
    if (argumentError !== undefined) {
      this.showStatus(argumentError, 'error');
      return;
    }
    switch (resolved.name) {
      case 'exit':
        await this.stop();
        return;
      case 'stop': {
        if (!this.focusedView()?.busy && !this.sideQuestions.current(this.focusedAgentId)) {
          this.showStatus('Nothing is running.', { transient: true });
          return;
        }
        await this.abortActivePrompt();
        return;
      }
      case 'unqueue':
        await this.unqueuePrompt();
        return;
      case 'queue':
        if (args === '') {
          if (this.controller && this.focusedNativeBranch()) this.showQueue(this.controller);
          else this.showStatus('/queue requires a prompt.', 'error');
          return;
        }
        await this.sendPrompt(args);
        this.showStatus('Prompt queued.', { transient: true });
        return;
      case 'mouse':
        this.handleMouseCommand(args);
        return;
      case 'screen':
        await this.handleScreenCommand(args);
        return;
      case 'palette':
        this.showCommandPalette();
        return;
      case 'find':
        await this.openTranscriptSearch(args);
        return;
      case 'context':
        await this.showContextBreakdown();
        return;
      case 'expand':
        this.toggleToolOutput();
        return;
      case 'todos':
        if (!this.toggleTodoList()) {
          this.showStatus('The todo list is already shown in full.', { transient: true });
        }
        return;
      case 'sessions':
        await this.showSessionPicker();
        return;
      case 'new':
        await this.createSession();
        return;
      case 'agent':
        if (args === '') await this.showAgentPicker();
        else await this.applyAgentProfile(args);
        return;
      case 'persona':
        await this.handlePersonaCommand(args);
        return;
      case 'model':
        if (args === '') await this.showModelPicker();
        else await this.applyModel(args);
        return;
      case 'permission':
        if (args === '') this.showPermissionPicker();
        else await this.applyPermission(args as PermissionMode);
        return;
      case 'yolo':
      case 'auto':
        await this.applyPermission(resolved.name, true);
        return;
      case 'plan':
        await this.applyPlanMode();
        return;
      case 'agents':
        await this.showAgentRoster();
        return;
      case 'agent-transcript':
        await this.openAgentTranscript(args === '' ? 'main' : args);
        return;
      case 'effort':
        if (args === '') await this.showThinkingPicker();
        else await this.applyThinking(args);
        return;
      case 'title':
        if (args === '') this.showStatus(this.state.appState.sessionTitle ?? 'Untitled session');
        else await this.applyTitle(args);
        return;
      case 'status':
        this.showSessionStatus();
        return;
      case 'usage':
        await this.showUsage();
        return;
      case 'compact':
        await this.compactSession(args);
        return;
      case 'tasks':
        await this.handleTasksCommand(args);
        return;
      case 'fork':
        await this.forkCurrentSession(args);
        return;
      case 'plugins':
        await this.handlePluginsCommand(args);
        return;
      case 'provider':
        await this.handleProviderCommand(args);
        return;
      case 'reload':
        await this.reloadDaemonState();
        return;
      case 'login':
        await this.login(args === '' ? undefined : args);
        return;
      case 'logout':
        await this.logout(args === '' ? undefined : args);
        return;
      case 'mcp':
        await this.showMcpStatus();
        return;
      case 'goal':
        await this.handleGoalCommand(args);
        return;
      case 'settings':
        await this.handleSettingsCommand(args);
        return;
      case 'undo':
        if (this.focusedAgentId !== 'main') {
          this.showStatus('Switch to main conversation before undoing (/branch main).', 'error');
          return;
        }
        if (rawToken.toLowerCase() === 'rewind') {
          await this.showRewindPicker();
        } else {
          await this.undoLastTurn();
        }
        return;
      case 'attach':
        await this.attachFile(args);
        return;
      case 'experiments':
        await this.showExperiments();
        return;
      case 'export-view':
        await this.exportMarkdown(args);
        return;
      case 'btw':
        await this.askBtw(args);
        return;
      case 'branch':
        await this.handleBranchCommand(args);
        return;
      case 'merge':
        await this.mergeSpecificBranch(this.focusedAgentId, args);
        return;
      case 'copy':
        await this.handleCopyCommand(args);
        return;
      case 'editor':
        this.configureEditor(args);
        return;
      case 'init':
        await this.activateInitSkill();
        return;
      case 'theme':
        if (args === '') this.showThemePicker();
        else await this.applyTheme(args, true);
        return;
      case 'help':
        this.mountEditorReplacement(new HelpPanelComponent({
          commands: daemonHelpCommands(),
          note: `${DAEMON_HELP_DISCOVERY_NOTE}\nLocal docs: ${resolve(resolveDaemonHome(), 'docs')} (en/ or zh/)`,
          maxVisible: () => Math.max(1, this.state.terminal.rows - 10),
          onClose: () => {
            this.restoreEditor();
          },
        }));
        return;
      case 'web': {
        const result = await executeWebCommand(this.client.klient, args);
        this.showStatus(result.message);
        if (result.openUrl !== undefined) openUrl(result.openUrl);
        return;
      }
      case 'version':
        this.showStatus(this.state.appState.version);
        return;
    }
  }

  private async handlePersonaCommand(args: string): Promise<void> {
    const [action, rest] = splitFirst(args);
    if (action === '' || action === 'list') {
      if (rest !== '') throw new Error('Use /persona list or /persona switch <id>.');
      await this.listPersonas();
      return;
    }
    if (action !== 'switch') {
      throw new Error('Use /persona list or /persona switch <id>.');
    }
    if (rest === '') throw new Error('/persona switch requires a persona id.');
    if (/\s/u.test(rest)) throw new Error('/persona switch accepts one persona id.');
    const persona = (await this.client.listPersonas()).find(
      (item) => item.id === rest && !item.archived,
    );
    if (persona === undefined) throw new Error(`Persona "${rest}" was not found.`);
    await this.createSession(persona.id);
    this.showStatus(`Started a new session with persona ${persona.name}.`);
  }

  private async listPersonas(): Promise<void> {
    const personas = (await this.client.listPersonas()).filter((persona) => !persona.archived);
    this.showResult(
      personas.map(formatPersonaSummary).join('\n') || 'No active personas configured.',
    );
  }

  private async refreshModels() {
    const { items } = await this.client.listModels();
    const available = items.filter((item) => item.enabled !== false);
    this.setAppState({ availableModels: Object.fromEntries(available.map((item) => [item.id, {
      provider: item.provider_id,
      model: item.remote_id,
      displayName: item.display_name ?? item.id,
      maxContextSize: item.max_context_size,
      capabilities: item.effective_capabilities ?? item.capabilities,
      supportEfforts: item.support_efforts,
      defaultEffort: item.default_effort,
      protocol: item.effective_protocol === 'plugin' ? undefined : (item.effective_protocol ?? item.protocol),
    }])) });
    return available;
  }

  private async applyModel(
    model: string,
    explicitThinking?: string,
    persistAsDefault?: boolean,
  ): Promise<void> {
    const agentId = this.focusedAgentId;
    if (agentId !== 'main') {
      const controller = await this.ensureSession();
      const agent = this.client.klient.session(controller.sessionId).agent(agentId);
      const result = await agent.setModel(model);
      if (explicitThinking !== undefined) await agent.setEffort(explicitThinking);
      this.showStatus(`${agentId}: model ${result.model}.${result.notice ? ` ${result.notice}` : ''}`);
      return;
    }
    const externalId = this.activeExternalExecutorId();
    if (externalId !== undefined) {
      await this.refreshExternalExecutors(externalId);
      const external = this.currentExternalModels();
      if (external !== undefined && external.models.length > 0 && !external.models.includes(model)) {
        throw new Error(`Model "${model}" is not available on ${external.label}.`);
      }
      const controller = await this.ensureSession();
      const levels = external === undefined ? [] : executorThinkingLevelsForModel(external, model);
      const thinkingEffort = explicitThinking !== undefined && (levels.length === 0 || levels.includes(explicitThinking))
        ? explicitThinking
        : pickExecutorThinkingForModel(
            this.preferredThinking,
            this.state.appState.thinkingEffort,
            levels,
          );
      const session = await this.client.setModel(controller.sessionId, model, thinkingEffort);
      this.runModel = model;
      controller.handleSessionRecord(session);
      this.setAppState({
        model,
        ...(thinkingEffort !== undefined ? { thinkingEffort } : {}),
      });
      return;
    }
    const models = await this.refreshModels();
    const choice = models.find((item) => item.id === model);
    if (choice === undefined) throw new Error(`Model "${model}" was not found.`);
    const controller = await this.ensureSession();
    const currentEffort = this.state.appState.thinkingEffort;
    const capabilities = this.state.appState.availableModels[this.state.appState.model]?.capabilities ?? [];
    if (this.preferredThinking === undefined && (currentEffort !== 'off'
        || capabilities.includes('thinking') && !capabilities.includes('always_thinking'))) this.preferredThinking = currentEffort;
    const thinkingEffort = explicitThinking ?? thinkingEffortForModel(this.preferredThinking, choice);
    const session = await this.client.setModel(controller.sessionId, model, thinkingEffort);
    this.runModel = model;
    if (explicitThinking !== undefined) this.preferredThinking = explicitThinking;
    controller.handleSessionRecord(session);
    const contextTokens = this.state.appState.contextTokens;
    this.setAppState({ model, thinkingEffort, maxContextTokens: choice.max_context_size,
      contextUsage: choice.max_context_size > 0 ? contextTokens / choice.max_context_size : 0 });
    this.recordRecentModel(model);
    const { config, kosong } = this.client.klient.global;
    if (persistAsDefault === true) {
      await kosong.setDefaultModel(model);
    } else if (persistAsDefault === undefined && !(await config.get<string | undefined>('defaultModel'))) {
      await kosong.setDefaultModel(model);
    }
  }

  private recordRecentModel(alias: string): void {
    const existing = this.currentTuiConfig.recentModels ?? [];
    const next = [alias, ...existing.filter((item) => item !== alias)].slice(0, 8);
    this.persistTuiConfigPatch({ recentModels: next });
  }

  private toggleFavoriteModel(alias: string, favorited: boolean): void {
    const existing = this.currentTuiConfig.favoriteModels ?? [];
    const next = favorited
      ? [alias, ...existing.filter((item) => item !== alias)]
      : existing.filter((item) => item !== alias);
    this.persistTuiConfigPatch({ favoriteModels: next });
  }

  private async applyThinking(thinking: string): Promise<void> {
    const agentId = this.focusedAgentId;
    const controller = await this.ensureSession();
    if (agentId !== 'main') {
      const { effort } = await this.client.klient.session(controller.sessionId).agent(agentId).setEffort(thinking);
      this.showStatus(`${agentId}: thinking effort ${effort}.`, { transient: true });
      return;
    }
    const session = await this.client.setThinking(controller.sessionId, thinking);
    controller.handleSessionRecord(session);
    this.preferredThinking = thinking;
    this.setAppState({ thinkingEffort: thinking });
  }

  private async applyPlanMode(enabled?: boolean): Promise<void> {
    const agentId = this.focusedAgentId;
    const controller = await this.ensureSession();
    if (agentId !== 'main') {
      const agent = this.client.klient.session(controller.sessionId).agent(agentId);
      const entering = enabled ?? (await agent.getPlan()) === null;
      if (entering) await agent.enterPlan();
      else await agent.exitPlan();
      this.showStatus(`${agentId}: plan mode ${entering ? 'on' : 'off'}.`, { transient: true });
      return;
    }
    const planMode = enabled ?? !this.state.appState.planMode;
    const session = await this.client.setPlanMode(controller.sessionId, planMode);
    controller.handleSessionRecord(session);
    this.setAppState({ planMode });
  }

  private async applyTitle(title: string): Promise<void> {
    const controller = await this.ensureSession();
    const session = await this.client.setTitle(controller.sessionId, title);
    controller.handleSessionRecord(session);
    this.setAppState({ sessionTitle: session.title });
  }

  private showSessionStatus(): void {
    const state = this.focusedAppState();
    this.showResult(
      [
        `Session: ${state.sessionId === '' ? 'not started' : state.sessionId}`,
        `Conversation: ${this.focusedAgentId}`,
        `Working directory: ${state.workDir}`,
        `Daemon: ${this.connection.url}`,
        `Daemon ID: ${this.connection.serverId ?? 'unavailable from this connection'}`,
        `Home ID: ${this.connection.identity?.homeId ?? 'unavailable from this connection'}`,
        `Host ID: ${this.connection.identity?.hostId ?? 'unavailable from this connection'}`,
        `Model: ${state.model === '' ? 'not selected' : state.model}`,
        `Profile: ${state.agentProfile ?? 'default'}`,
        `Thinking: ${state.thinkingEffort}`,
        `Permission: ${state.permissionMode}`,
        `Plan: ${state.planMode ? 'on' : 'off'}`,
      ].join('\n'),
    );
  }

  private async showUsage(): Promise<void> {
    const controller = this.controller;
    if (controller === undefined) {
      this.showResult('No token usage recorded yet.');
      return;
    }
    const usage = await this.client.klient.session(controller.sessionId).agent('main').getUsage();
    const rest = this.client.klient.rest as
      | Partial<typeof this.client.klient.rest>
      | undefined;
    const [accounting, managedRaw] = await Promise.all([
      rest?.sessionUsageAccounting?.(controller.sessionId).catch(() => undefined) ??
        Promise.resolve(undefined),
      rest?.oauth?.usage?.().catch(() => undefined) ?? Promise.resolve(undefined),
    ]);
    const sessionCostUsd =
      accounting !== undefined && accounting.cost_unknown !== true
        ? accounting.cost_usd_estimated
        : undefined;
    const managed = mapManagedUsageResult(managedRaw);
    const state = this.state.appState;
    const panel = new UsagePanelComponent(
      () =>
        buildUsageReportLines({
          sessionUsage: usage,
          sessionCostUsd,
          contextUsage: state.contextUsage,
          contextTokens: state.contextTokens,
          maxContextTokens: state.maxContextTokens,
          managedUsage: managed.report,
          managedUsageError: managed.error,
        }),
      'primary',
      ' Usage ',
    );
    this.renderer.addNote(new PanelNoteComponent(panel));
  }

  private async compactSession(instruction: string): Promise<void> {
    const agentId = this.focusedAgentId;
    const controller = await this.ensureSession();
    if (controller !== this.controller || agentId !== this.focusedAgentId) return;
    const externalId = this.activeExternalExecutorId();
    if (externalId !== undefined) {
      const catalogItem = this.executorCatalog.find((entry) => entry.id === externalId);
      if (executorAdvertisesSlashCommand('compact', controller.getState().session?.negotiated, catalogItem)) {
        await this.sendPrompt(formatExternalSlashCommandPrompt('compact', instruction));
        return;
      }
    }
    const started = await this.client.klient
      .session(controller.sessionId)
      .agent(agentId)
      .compact(instruction === '' ? undefined : { instruction });
    this.showStatus(
      started ? 'Context compaction started.' : 'Context compaction is already running.',
      { transient: true },
    );
  }

  private async handleTasksCommand(args: string): Promise<void> {
    const controller = await this.ensureSession();
    const agent = this.client.klient.session(controller.sessionId).agent('main');
    const [action, taskId] = splitFirst(args);
    if (action === 'stop') {
      if (taskId === '') throw new Error('/tasks stop requires a task id.');
      await agent.stopTask({ taskId });
      await controller.resync();
      return;
    }
    if (action === 'output') {
      if (taskId === '') throw new Error('/tasks output requires a task id.');
      this.showResult(await agent.getTaskOutput({ taskId, tail: 20_000 }));
      return;
    }
    if (args !== '') {
      this.showResult(await agent.getTaskOutput({ taskId: args, tail: 20_000 }));
      return;
    }
    const tasks = await agent.getTasks({ activeOnly: false, limit: 100 });
    this.cachedTasks = tasks.map((task) => ({
      id: task.taskId,
      status: task.status,
      description: task.description,
    }));
    this.openTasksBrowser(controller, tasks);
  }

  private openTasksBrowser(
    controller: SessionController,
    initialTasks: readonly BackgroundTaskInfo[],
  ): void {
    const agent = this.client.klient.session(controller.sessionId).agent('main');
    let tasks: readonly BackgroundTaskInfo[] = initialTasks;
    let filter: TasksFilter = 'all';
    let selectedTaskId: string | undefined = initialTasks.find((t) => t.detached !== false)?.taskId;
    let tailOutput: string | undefined;
    let tailLoading = false;
    let flashMessage: string | undefined;
    let closed = false;
    let endBrowserTakeover: (() => void) | undefined;
    let pollTimer: ReturnType<typeof setInterval> | undefined;
    let outputPollTimer: ReturnType<typeof setTimeout> | undefined;
    let tailRequestGen = 0;
    let viewerOpen = false;

    const pushProps = (): void => {
      if (closed) return;
      browser.setProps({
        tasks,
        filter,
        selectedTaskId,
        tailOutput,
        tailLoading,
        flashMessage,
        onSelect: (id) => {
          selectedTaskId = id;
          flashMessage = undefined;
          loadTail(id);
        },
        onToggleFilter: () => {
          filter = filter === 'all' ? 'active' : 'all';
          pushProps();
        },
        onRefresh: () => {
          void refreshTasks();
        },
        onCancel: () => {
          closeBrowser();
        },
        onStopConfirmed: (id) => {
          void agent
            .stopTask({ taskId: id })
            .then(() => {
              flashMessage = `Stopped ${id}.`;
              return refreshTasks();
            })
            .catch((error: unknown) => {
              flashMessage = formatErrorMessage(error);
              pushProps();
            });
        },
        onStopIgnored: (_id, reason) => {
          flashMessage = reason === 'terminal' ? 'Task already ended.' : undefined;
          pushProps();
        },
        onOpenOutput: (id) => {
          openFullOutput(id);
        },
      });
      this.state.ui.requestRender();
    };

    const loadTail = (taskId: string | undefined): void => {
      if (taskId === undefined) {
        tailOutput = undefined;
        tailLoading = false;
        pushProps();
        return;
      }
      const gen = ++tailRequestGen;
      tailLoading = true;
      pushProps();
      void agent
        .getTaskOutput({ taskId, tail: 8_192 })
        .then((out) => {
          if (closed || gen !== tailRequestGen) return;
          tailOutput = out;
          tailLoading = false;
          pushProps();
        })
        .catch((error: unknown) => {
          if (closed || gen !== tailRequestGen) return;
          tailOutput = `[error loading output: ${formatErrorMessage(error)}]`;
          tailLoading = false;
          pushProps();
        });
    };

    const refreshTasks = async (): Promise<void> => {
      if (closed) return;
      try {
        tasks = await agent.getTasks({ activeOnly: false, limit: 100 });
        this.cachedTasks = tasks.map((task) => ({
          id: task.taskId,
          status: task.status,
          description: task.description,
        }));
        if (selectedTaskId === undefined || !tasks.some((t) => t.taskId === selectedTaskId)) {
          selectedTaskId = tasks.find((t) => t.detached !== false)?.taskId;
        }
        if (selectedTaskId !== undefined && !viewerOpen) loadTail(selectedTaskId);
        else pushProps();
      } catch (error) {
        flashMessage = formatErrorMessage(error);
        pushProps();
      }
    };

    const openFullOutput = (taskId: string): void => {
      let viewerClosed = false;
      let viewerRequestGen = 0;
      let wasRunning = tasks.find((t) => t.taskId === taskId)?.status === 'running';
      let endViewerTakeover: (() => void) | undefined;
      viewerOpen = true;
      const closeViewer = (): void => {
        if (viewerClosed) return;
        viewerClosed = true;
        viewerOpen = false;
        if (outputPollTimer !== undefined) {
          clearTimeout(outputPollTimer);
          outputPollTimer = undefined;
        }
        endViewerTakeover?.();
        if (!closed && selectedTaskId !== undefined) {
          loadTail(selectedTaskId);
        }
      };
      const viewer = new TaskOutputViewer(
        {
          taskId,
          info: tasks.find((t) => t.taskId === taskId),
          output: tailOutput ?? '',
          onClose: closeViewer,
        },
        this.state.terminal,
      );
      endViewerTakeover = this.state.screenController.beginTakeover(viewer);
      const scheduleNextFetch = (): void => {
        if (viewerClosed || closed) return;
        const info = tasks.find((t) => t.taskId === taskId);
        if (info === undefined || info.status !== 'running') {
          if (wasRunning) {
            wasRunning = false;
            fetchViewerOutput(false);
          }
          return;
        }
        wasRunning = true;
        outputPollTimer = setTimeout(() => {
          outputPollTimer = undefined;
          fetchViewerOutput(true);
        }, 1_500);
        outputPollTimer.unref?.();
      };
      const fetchViewerOutput = (continuePolling: boolean): void => {
        const gen = ++viewerRequestGen;
        void agent
          .getTaskOutput({ taskId, tail: 65_536 })
          .then((out) => {
            if (viewerClosed || closed || gen !== viewerRequestGen) return;
            const info = tasks.find((t) => t.taskId === taskId);
            viewer.setProps({ taskId, info, output: out, onClose: closeViewer });
            this.state.ui.requestRender();
          })
          .catch(() => {})
          .finally(() => {
            if (continuePolling) scheduleNextFetch();
          });
      };
      fetchViewerOutput(true);
    };

    const closeBrowser = (): void => {
      if (closed) return;
      closed = true;
      if (pollTimer !== undefined) {
        clearInterval(pollTimer);
        pollTimer = undefined;
      }
      if (outputPollTimer !== undefined) {
        clearTimeout(outputPollTimer);
        outputPollTimer = undefined;
      }
      endBrowserTakeover?.();
    };

    const browser = new TasksBrowserApp(
      {
        tasks,
        filter,
        selectedTaskId,
        tailOutput,
        tailLoading,
        flashMessage,
        onSelect: () => {},
        onToggleFilter: () => {},
        onRefresh: () => {},
        onCancel: closeBrowser,
        onStopConfirmed: () => {},
        onOpenOutput: () => {},
      },
      this.state.terminal,
    );
    endBrowserTakeover = this.state.screenController.beginTakeover(browser);
    pushProps();
    if (selectedTaskId !== undefined) loadTail(selectedTaskId);
    pollTimer = setInterval(() => {
      if (tasks.some((t) => t.status === 'running')) {
        void refreshTasks();
      }
    }, 2_000);
    pollTimer.unref?.();
  }

  private async forkCurrentSession(title: string): Promise<void> {
    const controller = await this.ensureSession();
    const fork = await this.client.klient
      .session(controller.sessionId)
      .fork(title === '' ? undefined : { title });
    this.showStatus(`Session forked: ${fork.id}`);
  }

  private async handlePluginsCommand(args: string): Promise<void> {
    const plugins = this.client.klient.global.plugins;
    const [action, rest] = splitFirst(args);
    if (action === '') {
      await this.showPluginsPanel();
      return;
    }
    if (action === 'marketplace') {
      const pluginConfig = await this.client.klient.global.config.get<{
        readonly marketplace_url?: string;
      }>('plugins');
      const marketplace = await loadPluginMarketplace({
        workDir: this.startup.workDir,
        source: rest === '' ? undefined : rest,
        configSource: pluginConfig?.marketplace_url,
      });
      this.showResult(
        [
          `Source: ${marketplace.source}`,
          ...marketplace.plugins.map((item) => item.displayName),
        ].join('\n'),
      );
      return;
    }
    if (action === 'install') {
      const parsed = parsePluginInstallArgs(rest);
      const source = parsed.source;
      if (source === '') throw new Error('/plugins install [--trust] [--sha256 <64-hex>] requires an explicit source.');
      const previewInput = parsed.sha256 === undefined ? { source } : { source, sha256: parsed.sha256 };
      const plan = await plugins.preview(previewInput);
      this.showResult(`Plugin: ${plan.id}\nSource: ${source}\nContributions: ${plan.contributions.join(', ')}\nTrusted Node code runs with your full account permissions, not in a sandbox.`);
      if (plan.consentRequired && !parsed.trust) throw new Error('To consent once to this source, run /plugins install --trust <source>.');
      await plugins.install(parsed.sha256 === undefined
        ? { source, fingerprint: plan.fingerprint, consent: parsed.trust }
        : { source, sha256: parsed.sha256, fingerprint: plan.fingerprint, consent: parsed.trust });
    } else if (action === 'enable' || action === 'disable') {
      if (rest === '') throw new Error(`/plugins ${action} requires a plugin id.`);
      await plugins.setEnabled({ id: rest, enabled: action === 'enable' });
    } else if (action === 'remove') {
      if (rest === '') throw new Error('/plugins remove requires a plugin id.');
      await plugins.remove(rest);
    } else if (action === 'reload') {
      await plugins.reload();
    } else {
      throw new Error('Use /plugins marketplace|install|enable|disable|remove|reload.');
    }
    await this.controller?.resync();
    await this.refreshAgentCommands();
    if (this.controller !== undefined) await this.refreshSkillCommands(this.controller.sessionId);
  }

  private async handleProviderCommand(args: string): Promise<void> {
    const providers = this.client.klient.global.kosong;
    const [action, rest] = splitFirst(args);
    if (action === '') {
      const items = await providers.listProviders();
      this.showResult(
        items.map((item) => `${item.id} · ${item.status}`).join('\n') || 'No providers configured.',
      );
      return;
    }
    if (action === 'remove') {
      if (rest === '') throw new Error('/provider remove requires a provider id.');
      await providers.removeProvider(rest);
    } else if (action === 'refresh') {
      await providers.refreshProviders();
    } else if (action === 'add') {
      const [id, json] = splitFirst(rest);
      if (id === '' || json === '') {
        throw new Error(
          '/provider add requires an id and JSON configuration. To import a known provider without writing JSON, use `kiki provider catalog add <providerId> --api-key <key>` in a terminal.',
        );
      }
      await providers.addProvider(id, parseProviderInput(json) as never);
    } else {
      throw new Error('Use /provider add|remove|refresh.');
    }
    await this.refreshAgentCommands();
  }

  private async reloadDaemonState(): Promise<void> {
    await this.client.klient.global.config.reload();
    await this.client.klient.global.plugins.reload();
    await this.controller?.resync();
    await this.refreshAgentCommands();
    if (this.controller !== undefined) await this.refreshSkillCommands(this.controller.sessionId);
  }

  private async login(provider: string | undefined): Promise<void> {
    clearTimeout(this.authFlowTimer);
    this.authFlowTimer = undefined;
    const parsedAgy = parseAntigravityLoginArgs(
      provider,
      this.activeExternalExecutorId(),
      this.executorCatalog,
      this.pendingAntigravityLogin,
    );
    if (parsedAgy !== undefined) {
      await this.handleAntigravityLogin(parsedAgy);
      return;
    }
    const flow = await this.client.klient.global.auth.startLogin(provider);
    if (flow.status === 'authenticated') {
      this.programStatus.requireAuth(undefined);
      this.showStatus(`Authenticated with ${flow.provider}.`, { transient: true });
      return;
    }
    this.programStatus.requireAuth(`Sign in to ${flow.provider} to continue.`);
    openUrl(flow.verification_uri_complete);
    this.showResult(
      `Open ${flow.verification_uri} and enter code ${flow.user_code}. The provider is added to the daemon as soon as authentication completes.`,
    );
    this.watchLogin(flow.provider, flow.flow_id, flow.interval);
  }

  private watchLogin(provider: string, flowId: string, interval: number): void {
    this.authFlowTimer = setTimeout(() => {
      this.authFlowTimer = undefined;
      void this.client.klient.global.auth.flow(provider).then(async (flow) => {
        if (this.stopped || flow?.flow_id !== flowId) return;
        if (flow.status === 'pending') this.watchLogin(provider, flowId, interval);
        else if (flow.status === 'authenticated') {
          this.programStatus.requireAuth(undefined);
          await this.refreshModels();
        }
      }).catch((error: unknown) => this.showStatus(`Sign-in status failed: ${formatErrorMessage(error)}`, 'error'));
    }, interval * 1000);
    this.authFlowTimer.unref();
  }

  private async handleAntigravityLogin(
    parsed: NonNullable<ReturnType<typeof parseAntigravityLoginArgs>>,
  ): Promise<void> {
    if (parsed.kind === 'cancel') {
      const active = this.pendingAntigravityLogin;
      this.pendingAntigravityLogin = undefined;
      if (active !== undefined) {
        await this.client.cancelAntigravityLogin(active.handle, active.instanceId).catch(() => undefined);
      }
      this.showStatus('Cancelled Antigravity sign-in.', { transient: true });
      return;
    }
    if (parsed.kind === 'complete') {
      const pending = this.pendingAntigravityLogin;
      if (pending === undefined) {
        throw new Error('No pending Antigravity sign-in. Run /login antigravity-acp first.');
      }
      const mismatch = checkAntigravityPendingTargetMismatch(parsed, pending);
      if (mismatch !== undefined) {
        throw new Error(mismatch);
      }
      const trimmed = parsed.codeOrUrl.trim();
      const isHttpUrl = /^https?:\/\/\S+$/i.test(trimmed);
      const outcome = await this.client.completeAntigravityLogin({
        handle: pending.handle,
        code_or_url: trimmed,
        ...(isHttpUrl ? { redirect_url: trimmed } : {}),
        ...(pending.instanceId !== undefined ? { instance_id: pending.instanceId } : {}),
      });
      if (outcome.signed_in) {
        this.pendingAntigravityLogin = undefined;
        this.programStatus.requireAuth(undefined);
        await this.refreshExternalExecutors(pending.instanceId ?? 'antigravity-acp');
        const account = outcome.profile?.account_label;
        const modelCount = outcome.profile?.models?.length;
        const summary = [
          account ? `Signed in to Antigravity as ${account}.` : 'Signed in to Antigravity.',
          modelCount !== undefined && modelCount > 0 ? `${modelCount} models available.` : undefined,
        ].filter(Boolean).join(' ');
        this.showResult(summary);
        return;
      }
      if (!outcome.retryable) this.pendingAntigravityLogin = undefined;
      if (outcome.message_code === 'subscription_required') {
        this.showStatus(
          outcome.message ?? 'This Google account does not have an active Antigravity plan.',
          'error',
        );
        return;
      }
      this.showStatus(
        outcome.message ?? (outcome.retryable ? 'Code not accepted. Paste the code again with /login <code>.' : 'Antigravity sign-in ended. Run /login antigravity-acp to start again.'),
        'error',
      );
      return;
    }
    const started = await this.client.startAntigravityLogin({
      method_id: 'oauth-personal',
      ...(parsed.instanceId !== undefined ? { instance_id: parsed.instanceId } : {}),
    });
    if (started.already_signed_in) {
      this.pendingAntigravityLogin = undefined;
      this.programStatus.requireAuth(undefined);
      await this.refreshExternalExecutors(parsed.instanceId ?? 'antigravity-acp');
      const account = started.profile?.account_label;
      this.showStatus(
        account ? `Already signed in to Antigravity (${account}).` : 'Already signed in to Antigravity.',
        { transient: true },
      );
      return;
    }
    const flowKind = started.flow_kind ?? (started.redirect_uri.includes('antigravity.google') ? 'code_paste' : 'loopback_url');
    this.pendingAntigravityLogin = {
      handle: started.handle,
      instanceId: parsed.instanceId,
      flowKind,
      redirectUri: started.redirect_uri,
    };
    this.programStatus.requireAuth('Complete Antigravity sign-in with /login <code>.');
    openUrl(started.auth_url);
    this.showResult(
      flowKind === 'code_paste'
        ? `Open ${started.auth_url} to sign in with Google, then copy the code from antigravity.google and run: /login <code> (or /login cancel).`
        : `Open ${started.auth_url} to sign in with Google, then copy the callback URL (${started.redirect_uri}...) and run: /login <callback-url>.`,
    );
  }

  private async logout(provider: string | undefined): Promise<void> {
    const trimmed = provider?.trim();
    const activeExecutor = this.activeExternalExecutorId();
    const targetAgy = trimmed !== undefined && trimmed !== ''
      ? (isAntigravityExecutorId(trimmed, this.executorCatalog) ? trimmed : undefined)
      : (isAntigravityExecutorId(activeExecutor, this.executorCatalog) ? activeExecutor : undefined);
    if (targetAgy !== undefined) {
      const instanceId = antigravityInstanceIdOf(targetAgy, this.executorCatalog);
      await this.client.logoutAntigravity(instanceId);
      this.pendingAntigravityLogin = undefined;
      this.showStatus(`Logged out from ${targetAgy}.`, { transient: true });
      return;
    }
    const result = await this.client.klient.global.auth.logout(provider);
    this.showStatus(`Logged out from ${result.provider}.`, { transient: true });
  }

  private async showMcpStatus(): Promise<void> {
    const controller = await this.ensureSession();
    const agent = this.client.klient.session(controller.sessionId).agent('main');
    const [servers, capabilities, authStatuses] = await Promise.all([
      agent.getMcpServers(),
      agent.listMcpSessionCapabilities?.().catch(() => undefined) ?? Promise.resolve(undefined),
      this.client.klient.global.mcp?.authStatuses?.({ cwd: this.startup.workDir, verify: false }).catch(() => undefined)
        ?? Promise.resolve(undefined),
    ]);

    let built = buildMcpDialogItems(servers, capabilities, authStatuses);
    if (built.items.length === 0) {
      this.showResult('No MCP servers configured.');
      return;
    }

    const refreshDialog = async (dialog: McpDialogComponent): Promise<void> => {
      const [nextServers, nextCaps, nextAuth] = await Promise.all([
        agent.getMcpServers(),
        agent.listMcpSessionCapabilities?.().catch(() => undefined) ?? Promise.resolve(undefined),
        this.client.klient.global.mcp?.authStatuses?.({ cwd: this.startup.workDir, verify: false }).catch(() => undefined)
          ?? Promise.resolve(undefined),
      ]);
      built = buildMcpDialogItems(nextServers, nextCaps, nextAuth);
      dialog.setItems(built.items);
      this.state.ui.requestRender();
    };

    const dialog = new McpDialogComponent({
      items: built.items,
      onSetOverride: (locatorKey, override) => {
        if (agent.setMcpSessionOverride === undefined) {
          this.showStatus('MCP session overrides are unavailable on this daemon.', 'error');
          return;
        }
        const realLocator = built.locatorsByKey.get(locatorKey);
        if (realLocator === undefined) {
          this.showStatus(`Cannot change session override for ${locatorKey}: server locator unavailable.`, 'error');
          return;
        }
        void agent
          .setMcpSessionOverride({ locator: realLocator, override })
          .then(() => refreshDialog(dialog))
          .catch((error: unknown) => this.showStatus(formatErrorMessage(error), 'error'));
      },
      onReconnect: (runtimeName) => {
        if (agent.reconnectMcpServer === undefined) return;
        this.showStatus(`Reconnecting MCP server ${runtimeName}…`, { transient: true });
        void agent
          .reconnectMcpServer(runtimeName)
          .then(() => {
            this.showStatus(`Reconnected ${runtimeName}.`, { transient: true });
            return refreshDialog(dialog);
          })
          .catch((error: unknown) => this.showStatus(formatErrorMessage(error), 'error'));
      },
      onAuth: (locatorKey) => {
        const mcpGlobal = this.client.klient.global.mcp;
        if (mcpGlobal?.beginAuth === undefined) return;
        const realLocator = built.locatorsByKey.get(locatorKey);
        if (realLocator === undefined) {
          this.showStatus(`Cannot start authorization for ${locatorKey}: server locator unavailable.`, 'error');
          return;
        }
        this.mcpAuthAbort?.abort();
        const abort = new AbortController();
        this.mcpAuthAbort = abort;
        void mcpGlobal
          .beginAuth({ locator: realLocator, cwd: this.startup.workDir })
          .then(async (flow) => {
            if (abort.signal.aborted) return;
            if (flow.status === 'already-authorized') {
              this.showStatus(`MCP server ${locatorKey} is already authorized.`, { transient: true });
              await refreshDialog(dialog);
              return;
            }
            if (flow.status === 'authorization-required') {
              if (flow.authorizationUrl.length > 0) {
                openUrl(flow.authorizationUrl);
                this.showStatus(`Opened MCP sign-in in browser for ${locatorKey}.`);
              }
              if (mcpGlobal.completeAuth !== undefined) {
                await mcpGlobal.completeAuth({ flowId: flow.flowId }, { signal: abort.signal });
                if (abort.signal.aborted) return;
                this.showStatus(`MCP authorization completed for ${locatorKey}.`, { transient: true });
                await refreshDialog(dialog);
              }
            }
          })
          .catch((error: unknown) => {
            if (!abort.signal.aborted) this.showStatus(formatErrorMessage(error), 'error');
          });
      },
      onCancel: () => {
        this.mcpAuthAbort?.abort();
        this.mcpAuthAbort = undefined;
        this.restoreEditor();
      },
    });
    this.mountEditorReplacement(dialog);
  }

  private async showPluginsPanel(
    initialTab?: 'installed' | 'official' | 'third-party' | 'custom',
    selectedId?: string,
    pluginHint?: { readonly id: string; readonly text: string },
  ): Promise<void> {
    const plugins = this.client.klient.global.plugins;
    const [installed, capabilities] = await Promise.all([
      plugins.list(),
      this.client.klient.global.capabilities?.list?.().catch(() => undefined) ?? Promise.resolve(undefined),
    ]);
    this.cachedPlugins = installed.map((item) => ({
      id: item.id,
      name: item.displayName,
      enabled: item.globalEnabled,
    }));
    const installedIds = new Set(installed.map((item) => item.id));
    const pluginConfig = await this.client.klient.global.config
      .get<{ readonly marketplace_url?: string }>('plugins')
      .catch(() => undefined);

    const panel = new PluginsPanelComponent({
      installed,
      installedIds,
      capabilities,
      catalogIsDefault: pluginConfig?.marketplace_url === undefined,
      initialTab,
      selectedId,
      pluginHint,
      onRequestMarketplace: () => {
        panel.setMarketplaceLoading();
        this.state.ui.requestRender();
        void loadPluginMarketplace({
          workDir: this.startup.workDir,
          configSource: pluginConfig?.marketplace_url,
        })
          .then((market) => {
            panel.setMarketplace(market.plugins, market.source);
            this.state.ui.requestRender();
          })
          .catch((error: unknown) => {
            panel.setMarketplaceError(formatErrorMessage(error));
            this.state.ui.requestRender();
          });
      },
      onSelect: (selection) => {
        void this.handlePluginsPanelSelection(panel, selection, installed).catch((error: unknown) => {
          panel.clearInstalling();
          this.showStatus(formatErrorMessage(error), 'error');
        });
      },
      onCancel: () => {
        this.restoreEditor();
      },
    });
    this.mountEditorReplacement(panel);
  }

  private async handlePluginsPanelSelection(
    panel: PluginsPanelComponent,
    selection: Parameters<NonNullable<ConstructorParameters<typeof PluginsPanelComponent>[0]['onSelect']>>[0],
    installed: readonly PluginSummary[],
  ): Promise<void> {
    const plugins = this.client.klient.global.plugins;
    const syncAfterPluginMutation = async (): Promise<void> => {
      await this.controller?.resync();
      await this.refreshAgentCommands();
      if (this.controller !== undefined) await this.refreshSkillCommands(this.controller.sessionId);
    };
    switch (selection.kind) {
      case 'open-url':
        openUrl(selection.url);
        this.showStatus(`Opened ${selection.label} in browser.`, { transient: true });
        return;
      case 'toggle':
        await plugins.setEnabled({ id: selection.id, enabled: selection.enabled });
        await syncAfterPluginMutation();
        await this.showPluginsPanel('installed', selection.id, {
          id: selection.id,
          text: selection.enabled ? 'enabled' : 'disabled',
        });
        return;
      case 'reload':
        await plugins.reload();
        await syncAfterPluginMutation();
        await this.showPluginsPanel('installed');
        this.showStatus('Reloaded plugins.', { transient: true });
        return;
      case 'details': {
        const info = await plugins.info(selection.id);
        this.restoreEditor();
        this.showResult(
          [
            `Plugin: ${info.displayName} (${info.id})`,
            `Source: ${info.source ?? 'local'}`,
            `State: ${info.state} · enabled: ${String(info.globalEnabled)}`,
            `MCP servers: ${String(info.enabledMcpServerCount)}/${String(info.mcpServerCount)}`,
          ].join('\n'),
        );
        return;
      }
      case 'mcp': {
        const info = await plugins.info(selection.id);
        this.showPluginMcpDialog(info);
        return;
      }
      case 'remove': {
        const target = installed.find((item) => item.id === selection.id);
        const confirm = new PluginRemoveConfirmComponent({
          id: selection.id,
          displayName: target?.displayName ?? selection.id,
          onDone: (result) => {
            if (result.kind !== 'confirm') {
              void this.showPluginsPanel('installed', selection.id);
              return;
            }
            void plugins
              .remove(selection.id)
              .then(() => syncAfterPluginMutation())
              .then(() => this.showPluginsPanel('installed'))
              .then(() => this.showStatus(`Removed plugin ${selection.id}.`, { transient: true }))
              .catch((error: unknown) => this.showStatus(formatErrorMessage(error), 'error'));
          },
        });
        this.mountEditorReplacement(confirm);
        return;
      }
      case 'install':
      case 'install-source': {
        const source = selection.kind === 'install' ? selection.entry.source : selection.source;
        const label = selection.kind === 'install' ? selection.entry.displayName : source;
        panel.setInstalling(label);
        this.state.ui.requestRender();
        const plan = await plugins.preview({ source });
        const runInstall = async (consent: boolean): Promise<void> => {
          await plugins.install({ source, fingerprint: plan.fingerprint, consent });
          await syncAfterPluginMutation();
          await this.showPluginsPanel('installed', plan.id, { id: plan.id, text: 'installed' });
          this.showStatus(`Installed plugin ${plan.id}.`, { transient: true });
        };
        if (!plan.consentRequired) {
          await runInstall(false);
          return;
        }
        const daemonIdentity = this.connection.serverId
          ? `${this.connection.url} (daemon ${this.connection.serverId})`
          : this.connection.url;
        const trust = new PluginInstallTrustConfirmComponent({
          label: `${label} (${plan.id})`,
          notice:
            `Third-party plugin not reviewed by Kimi. Source: ${source} · ` +
            `Contributions: ${plan.contributions.join(', ') || 'none'} · ` +
            `Fingerprint: ${plan.fingerprint} · Target daemon: ${daemonIdentity}. ` +
            'It can bundle MCP servers, skills, or files that run code and access your workspace. ' +
            'Install only if you trust the source and fingerprint.',
          onDone: (result) => {
            if (result.kind !== 'confirm') {
              void this.showPluginsPanel('installed');
              return;
            }
            void runInstall(true).catch((error: unknown) => {
              this.showStatus(formatErrorMessage(error), 'error');
              this.restoreEditor();
            });
          },
        });
        this.mountEditorReplacement(trust);
        return;
      }
    }
  }

  private showPluginMcpDialog(
    info: PluginInfo,
    selectedServer?: string,
    serverHint?: { readonly server: string; readonly text: string },
  ): void {
    const picker = new PluginMcpSelectorComponent({
      info,
      selectedServer,
      serverHint,
      onSelect: (sel) => {
        if (sel.kind === 'back') {
          void this.showPluginsPanel('installed', info.id);
          return;
        }
        void this.client.klient.global.plugins
          .setMcpServerEnabled({ id: sel.pluginId, server: sel.server, enabled: sel.enabled })
          .then(() => this.client.klient.global.plugins.info(sel.pluginId))
          .then((updated) => {
            this.showPluginMcpDialog(updated, sel.server, {
              server: sel.server,
              text: sel.enabled ? 'enabled' : 'disabled',
            });
          })
          .catch((error: unknown) => this.showStatus(formatErrorMessage(error), 'error'));
      },
      onCancel: () => {
        this.restoreEditor();
      },
    });
    this.mountEditorReplacement(picker);
  }

  private async handleGoalCommand(args: string): Promise<void> {
    const parsed = parseGoalCommand(args);
    if (parsed.kind === 'error') throw new Error(parsed.message);
    const controller = await this.ensureSession();
    if (parsed.kind === 'status') {
      const goal = await this.client.getGoal(controller.sessionId);
      if (goal === null) {
        this.showResult('No active goal. Start one with /goal <objective>.');
        return;
      }
      this.renderer.addNote(new GoalStatusMessageComponent(goal));
      return;
    }
    if (parsed.kind === 'create') {
      if (parsed.replace && (await this.client.getGoal(controller.sessionId)) !== null) {
        await this.applyGoalConfig(controller, { goal_control: 'cancel' });
      }
      await this.applyGoalConfig(controller, { goal_objective: parsed.objective });
      return;
    }
    await this.applyGoalConfig(controller, { goal_control: parsed.kind });
  }

  private async applyGoalConfig(
    controller: SessionController,
    agentConfig: Pick<
      NonNullable<UpdateSessionProfileRequest['agent_config']>,
      'goal_objective' | 'goal_control'
    >,
  ): Promise<void> {
    const session = await this.client.updateSessionProfile(controller.sessionId, {
      agent_config: agentConfig,
    });
    controller.handleSessionRecord(session);
    await controller.resync();
  }

  private persistTuiConfigPatch(patch: Partial<TuiConfig>): void {
    this.currentTuiConfig = { ...this.currentTuiConfig, ...patch };
    const path = this.startup.tuiConfigPath;
    if (path !== undefined) {
      const snapshot = { ...this.currentTuiConfig };
      this.configPersistChain = this.configPersistChain
        .then(() => saveTuiConfig(snapshot, path))
        .catch((error: unknown) => {
          this.showStatus(`Failed to save tui.toml: ${formatErrorMessage(error)}`, 'error');
        });
    }
  }

  private applyMouseReporting(enabled: boolean): void {
    const mode = this.state.screenController.getMode();
    if (mode === 'main') {
      if (enabled) {
        void this.switchScreenMode('alt', false, true)
          .then((switched) => {
            if (switched) {
              this.state.screenController.setSavedMousePreference(true);
              this.persistTuiConfigPatch({ mouse: true });
            }
          })
          .catch((error: unknown) => {
            this.showStatus(formatErrorMessage(error), 'error');
          });
        return;
      }
      this.state.screenController.setSavedMousePreference(false);
      this.persistTuiConfigPatch({ mouse: false });
      this.setAppState({ mouse: false });
      this.showStatus('Mouse reporting off — drag to select text', { transient: true });
      return;
    }
    this.state.screenController.setSavedMousePreference(enabled);
    this.persistTuiConfigPatch({ mouse: enabled });
    this.setAppState({ mouse: enabled });
    this.showStatus(
      enabled ? 'Mouse reporting on' : 'Mouse reporting off — drag to select text',
      { transient: true },
    );
  }

  private handleMouseCommand(args: string): void {
    const normalized = args.trim().toLowerCase();
    if (normalized === '') {
      this.applyMouseReporting(!this.state.screenController.getEffectiveMouse());
      return;
    }
    if (normalized === 'on' || normalized === 'true' || normalized === 'enable') {
      this.applyMouseReporting(true);
      return;
    }
    if (normalized === 'off' || normalized === 'false' || normalized === 'disable') {
      this.applyMouseReporting(false);
      return;
    }
    this.showStatus('/mouse expects on, off, or no arguments.', 'error');
  }

  private async handleScreenCommand(args: string): Promise<void> {
    const normalized = args.trim().toLowerCase();
    const current = this.state.screenController.getMode();
    if (normalized === '') {
      const modeDesc = current === 'alt' ? 'alt (fullscreen)' : 'main (native scrollback)';
      this.showStatus(`Screen mode: ${modeDesc} · use /screen alt or /screen main`, {
        transient: true,
      });
      return;
    }
    let target: ScreenMode;
    if (normalized === 'alt' || normalized === 'fullscreen') {
      target = 'alt';
    } else if (normalized === 'main' || normalized === 'scrollback') {
      target = 'main';
    } else {
      this.showStatus('/screen expects alt, main, or no arguments.', 'error');
      return;
    }
    await this.switchScreenMode(target, true);
  }

  private async switchScreenMode(
    target: ScreenMode,
    persist: boolean,
    mouseOverride?: boolean,
  ): Promise<boolean> {
    const result = await this.state.screenController.switchScreen(target, {
      transient: false,
      mouseOverride,
    });
    if (!result.switched && result.reason !== undefined) {
      this.showStatus(result.reason, 'error');
      return false;
    }
    this.setAppState({
      screenMode: result.mode,
      mouse: result.effectiveMouse,
    });
    if (persist) {
      this.persistTuiConfigPatch({ screenMode: result.mode });
    }
    const { envOverride } = resolveEffectiveScreenAndMouse(this.currentTuiConfig);
    const envNote =
      persist && envOverride !== undefined && envOverride !== result.mode
        ? ` (KIKI_TUI_FULL_SCREEN=${process.env['KIKI_TUI_FULL_SCREEN']} will override on next launch)`
        : '';
    this.showStatus(
      result.mode === 'alt'
        ? `Switched to fullscreen alt screen (mouse ${result.effectiveMouse ? 'on' : 'off'})${envNote}.`
        : `Switched to main scrollback screen${envNote}.`,
      { transient: true },
    );
    return true;
  }

  private async enterTransientReader(scrollUpPages = 1): Promise<void> {
    const result = await this.state.screenController.enterTransientReader(scrollUpPages);
    if (!result.switched && result.reason !== undefined) {
      this.showStatus(result.reason, 'error');
      return;
    }
    this.setAppState({ screenMode: result.mode, mouse: result.effectiveMouse });
    this.showStatus('Fullscreen transcript reader · End or Esc to return to main scrollback', {
      transient: true,
    });
  }

  private async exitTransientReader(): Promise<void> {
    const result = await this.state.screenController.exitTransientReader();
    this.setAppState({ screenMode: result.mode, mouse: result.effectiveMouse });
    this.showStatus('Returned to main scrollback.', { transient: true });
  }

  private async openTranscriptSearch(_initialQuery = ''): Promise<void> {
    if (this.state.screenController.getMode() === 'main') {
      const entered = await this.state.screenController.enterTransientReader(0);
      if (!entered.switched && entered.reason !== undefined) {
        this.showStatus(entered.reason, 'error');
        return;
      }
      this.setAppState({ screenMode: entered.mode, mouse: entered.effectiveMouse });
    }
    if (!(await this.state.screenController.openTranscriptSearch())) {
      this.showStatus('Close the active overlay before searching the transcript.', 'error');
    }
  }

  private createSettingsHost(): DaemonSettingsHost {
    return {
      getAppState: () => this.focusedAppState(),
      getScreenMode: () => this.state.screenController.getMode(),
      getEffectiveMouse: () => this.state.screenController.getEffectiveMouse(),
      setBusySubmit: (mode: BusySubmitMode) => {
        this.setAppState({ busySubmit: mode });
        this.persistTuiConfigPatch({ busySubmit: mode });
        this.state.ui.requestRender();
      },
      setMouseReporting: (enabled: boolean) => {
        if (enabled && this.state.screenController.getMode() === 'main') {
          this.restoreEditor();
        }
        this.applyMouseReporting(enabled);
      },
      switchScreenMode: async (mode: ScreenMode) => {
        this.restoreEditor();
        await this.switchScreenMode(mode, true);
      },
      setShowThinking: (enabled: boolean) => {
        this.renderer.setShowThinking(enabled);
        this.setAppState({ showThinking: enabled });
        this.persistTuiConfigPatch({ showThinking: enabled });
        this.state.ui.requestRender();
      },
      setShowTimestamps: (enabled: boolean) => {
        this.renderer.setShowTimestamps(enabled);
        this.setAppState({ showTimestamps: enabled });
        this.persistTuiConfigPatch({ showTimestamps: enabled });
        this.state.ui.requestRender();
      },
      setRenderLatex: (enabled: boolean) => {
        setMarkdownRenderLatex(enabled);
        this.setAppState({ renderLatex: enabled });
        this.persistTuiConfigPatch({ renderLatex: enabled });
        this.state.ui.invalidate();
        this.state.ui.requestRender(true);
      },
      setNotifications: (next: TuiConfig['notifications']) => {
        this.setAppState({ notifications: next });
        this.persistTuiConfigPatch({ notifications: next });
        this.state.ui.requestRender();
      },
      applyTheme: async (theme: string) => {
        await this.applyTheme(theme, true);
      },
      applyPermission: (mode) => this.applyPermission(mode),
      applyPlanMode: (enabled) => this.applyPlanMode(enabled),
      openPermissionPicker: () => this.showPermissionPicker(),
      openModelPicker: () => this.showModelPicker(),
      openThinkingPicker: () => this.showThinkingPicker(),
      showRedactedConfigJson: () => this.handleSettingsCommand('json'),
      closeDialog: () => this.restoreEditor(),
      onError: (error) => this.showStatus(formatErrorMessage(error), 'error'),
    };
  }

  private showSettingsDialog(): void {
    const dialog = new SettingsDialogComponent({
      items: buildDaemonSettingsItems(this.createSettingsHost()),
      onCancel: () => {
        this.restoreEditor();
      },
      onCtrlC: () => {
        this.restoreEditor();
      },
      onCtrlD: () => {
        this.restoreEditor();
      },
    });
    this.mountEditorReplacement(dialog);
  }

  private showCommandPalette(): void {
    const settingsItems = buildDaemonSettingsItems(this.createSettingsHost());
    const settingsById = new Map(settingsItems.map((item) => [item.id, item]));
    const commands = daemonHelpCommands();
    const otherScreen: ScreenMode = this.state.screenController.getMode() === 'alt' ? 'main' : 'alt';
    const entries: CommandPaletteEntry[] = [
      { id: 'cmd:model', category: 'Suggested', label: '/model', description: 'Switch active model & effort', shortcut: '/model' },
      { id: `cmd:screen ${otherScreen}`, category: 'Suggested', label: `/screen ${otherScreen}`, description: otherScreen === 'alt' ? 'Switch to fullscreen alt screen' : 'Switch to main scrollback screen', shortcut: '/screen' },
      { id: 'cmd:find', category: 'Suggested', label: '/find', description: 'Search transcript', shortcut: 'Ctrl+F' },
      { id: 'cmd:rewind', category: 'Suggested', label: '/rewind', description: 'Jump, fork, or undo turns', shortcut: 'Esc Esc' },
      { id: 'cmd:context', category: 'Suggested', label: '/context', description: 'Inspect context window breakdown', shortcut: '/context' },
      { id: 'cmd:tasks', category: 'Suggested', label: '/tasks', description: 'Browse background tasks & live output', shortcut: '/tasks' },
      { id: 'cmd:agents', category: 'Suggested', label: '/agents', description: 'Inspect agent & branch tree', shortcut: 'Alt+←/→' },
    ];
    for (const cmd of commands) {
      const disabled = cmd.disabled;
      entries.push({
        id: `cmd:${cmd.name}`,
        category: 'Commands',
        label: `/${cmd.name}`,
        description: cmd.description,
        disabledReason: disabled ? cmd.description : undefined,
        searchText: `${cmd.name} ${cmd.argumentHint ?? ''} ${cmd.description}`,
      });
    }
    for (const setting of settingsItems) {
      entries.push({
        id: `setting:${setting.id}`,
        category: 'Settings',
        label: `${setting.label}: ${setting.getValue()}`,
        description: setting.description,
        searchText: `${setting.label} ${setting.id} ${setting.description}`,
      });
    }
    for (const skill of this.skillCommands.values()) {
      entries.push({
        id: `skill:${skill.commandName}`,
        category: 'Skills',
        label: `/${skill.commandName}`,
        description: skill.description,
        searchText: `${skill.commandName} ${skill.name} ${skill.description}`,
      });
    }
    for (const profile of this.agentProfileCommands.values()) {
      entries.push({
        id: `profile:${profile}`,
        category: 'Agents',
        label: `/${profile}`,
        description: `Send prompt with agent profile ${profile}`,
        searchText: profile,
      });
    }

    const palette = new CommandPaletteComponent({
      entries,
      onSelect: (entry) => {
        if (entry.disabledReason !== undefined) {
          this.showStatus(`${entry.label} is unavailable: ${entry.disabledReason}`, 'error');
          return;
        }
        this.restoreEditor();
        if (entry.id.startsWith('setting:')) {
          const item = settingsById.get(entry.id.slice('setting:'.length));
          item?.onActivate('enter');
          return;
        }
        if (entry.id.startsWith('profile:') || entry.id.startsWith('skill:')) {
          this.state.editor.setText(`${entry.label} `);
          this.state.ui.requestRender();
          return;
        }
        const cmdName = entry.id.slice('cmd:'.length);
        void this.handleSlash(`/${cmdName}`).catch((error: unknown) => {
          this.showStatus(formatErrorMessage(error), 'error');
        });
      },
      onCancel: () => {
        this.restoreEditor();
      },
    });
    this.mountEditorReplacement(palette);
  }

  private showShortcutsOverlay(): void {
    const groups = buildActiveShortcutGroups({
      screenMode: this.state.screenController.getMode(),
      mouseEnabled: this.state.screenController.getEffectiveMouse(),
      busySubmit: this.state.appState.busySubmit ?? 'send_now',
      ctrlPBoundToHistory: false,
    });
    const overlay = new ShortcutsOverlayComponent({
      groups,
      onInsertLiteralQuestion: () => {
        this.restoreEditor();
        this.state.editor.insertTextAtCursor?.('?');
        this.state.ui.requestRender();
      },
      onOpenPalette: () => {
        this.restoreEditor();
        this.showCommandPalette();
      },
      onOpenHelp: () => {
        this.restoreEditor();
        void this.handleSlash('/help').catch((error: unknown) => {
          this.showStatus(formatErrorMessage(error), 'error');
        });
      },
      onCancel: () => {
        this.restoreEditor();
      },
    });
    this.mountEditorReplacement(overlay);
  }

  private showHistorySearch(): void {
    const editor = this.state.editor;
    const savedText = editor.getText();
    const savedMode = editor.inputMode;

    const entries: HistorySearchEntry[] = [];
    const seen = new Set<string>();
    for (let i = this.clearedDrafts.length - 1; i >= 0; i--) {
      const draft = this.clearedDrafts[i]!;
      const key = `${draft.mode}:${draft.text}`;
      if (seen.has(key)) continue;
      seen.add(key);
      entries.push({ text: draft.text, source: 'cleared-draft', mode: draft.mode });
    }
    for (let i = this.loadedHistoryEntries.length - 1; i >= 0; i--) {
      const raw = this.loadedHistoryEntries[i]!;
      const isBash = raw.startsWith('!');
      const text = isBash ? raw.slice(1) : raw;
      const mode: 'prompt' | 'bash' = isBash ? 'bash' : 'prompt';
      const key = `${mode}:${text}`;
      if (seen.has(key)) continue;
      seen.add(key);
      entries.push({ text, source: 'history', mode });
    }

    const dialog = new HistorySearchDialogComponent({
      entries,
      onAccept: (entry) => {
        this.restoreEditor();
        editor.setInputMode(entry.mode ?? 'prompt');
        editor.setText(entry.text, { preservePasteRegistry: true });
        this.state.ui.requestRender();
      },
      onCancel: () => {
        this.restoreEditor();
        editor.setInputMode(savedMode);
        editor.setText(savedText, { preservePasteRegistry: true });
        this.state.ui.requestRender();
      },
    });
    this.mountEditorReplacement(dialog);
  }

  private async showContextBreakdown(): Promise<void> {
    const controller = this.controller;
    if (controller === undefined) {
      this.renderer.addNote(
        new PanelNoteComponent(
          new ContextPanelComponent({
            targetLabel: 'main',
            contextTokens: 0,
            unavailableReason: 'No active session.',
          }),
        ),
      );
      return;
    }
    const targetLabel = this.focusedAgentId === 'main' ? 'main' : `main (viewing ${this.focusedAgentId})`;
    try {
      const status = await this.client.getSessionStatus(controller.sessionId);
      const breakdown = status.context_breakdown
        ? {
            systemTokens: status.context_breakdown.system_tokens,
            toolsTokens: status.context_breakdown.tools_tokens,
            messagesTokens: status.context_breakdown.messages_tokens,
            estimated: true as const,
          }
        : undefined;
      this.renderer.addNote(
        new PanelNoteComponent(
          new ContextPanelComponent({
            targetLabel,
            contextTokens: status.context_tokens,
            maxContextTokens: status.max_context_tokens,
            breakdown,
            unavailableReason: breakdown === undefined ? 'Session is cold or provider did not report breakdown.' : undefined,
          }),
        ),
      );
    } catch (error) {
      this.renderer.addNote(
        new PanelNoteComponent(
          new ContextPanelComponent({
            targetLabel,
            contextTokens: this.state.appState.contextTokens,
            maxContextTokens: this.state.appState.maxContextTokens > 0 ? this.state.appState.maxContextTokens : undefined,
            unavailableReason: formatErrorMessage(error),
          }),
        ),
      );
    }
  }

  private collectUndoChoices(): UndoChoice[] {
    const blocks = this.controller?.getState().blocks ?? [];
    const users = blocks.filter(
      (block): block is Extract<Block, { kind: 'user' }> => block.kind === 'user',
    );
    const total = users.length;
    return users.map((block, index) => {
      const count = total - index;
      const firstLine = block.text.split('\n')[0]?.trim() ?? '[empty message]';
      return {
        id: block.id,
        count,
        input: block.text,
        label: `#${String(index + 1)} ${firstLine}`,
        messageId: block.userMessageId,
      };
    });
  }

  private async showRewindPicker(): Promise<void> {
    if (this.focusedAgentId !== 'main') {
      this.showStatus('Switch to main conversation before rewinding (/branch main).', 'error');
      return;
    }
    const controller = this.controller;
    if (controller === undefined) {
      this.showStatus('No active session to rewind.', { transient: true });
      return;
    }
    const choices = this.collectUndoChoices();
    if (choices.length === 0) {
      this.showStatus('No turns available to rewind.', { transient: true });
      return;
    }
    const latestUserIdAtOpen = choices.at(-1)?.id;
    const restoreUndonePrompt = (choice: UndoChoice, topIdBeforeUndo: string | undefined): void => {
      if (
        topIdBeforeUndo === latestUserIdAtOpen &&
        this.state.editor.getText() === '' &&
        choice.input.trim().length > 0
      ) {
        this.state.editor.setText(choice.input);
      }
    };
    const picker = new UndoSelectorComponent({
      choices,
      onSelect: (choice) => {
        const topIdBeforeUndo = controller.getState().blocks.findLast((b) => b.kind === 'user')?.id;
        this.restoreEditor();
        void this.undoLastTurn(choice.count)
          .then(() => {
            restoreUndonePrompt(choice, topIdBeforeUndo);
          })
          .catch((error: unknown) => {
            this.showStatus(formatErrorMessage(error), 'error');
          });
      },
      onAction: async (choice: UndoChoice, action: RewindAction) => {
        if (action === 'jump') {
          const width = Math.max(1, this.state.terminal.columns - 2);
          const lineOffset = this.renderer.getBlockLineOffset(choice.id, width);
          if (lineOffset === undefined) {
            picker.releaseSubmitLock();
            this.showStatus('Target message is not mounted in the current transcript view.', 'error');
            return;
          }
          this.restoreEditor();
          const jumped = await this.state.screenController.scrollToTranscriptLine(lineOffset);
          if (!jumped) {
            this.showStatus('Unable to jump to that message right now.', 'error');
            return;
          }
          this.setAppState({
            screenMode: this.state.screenController.getMode(),
            mouse: this.state.screenController.getEffectiveMouse(),
          });
          this.showStatus(`Jumped to ${choice.label}.`, { transient: true });
          return;
        }
        if (action === 'fork') {
          if (!choice.messageId) {
            picker.releaseSubmitLock();
            this.showStatus('Canonical message id unavailable for targeted fork.', 'error');
            return;
          }
          try {
            const forked = await this.client.forkSession(controller.sessionId, {
              through_message_id: choice.messageId,
            });
            this.restoreEditor();
            await this.openSession(forked.id);
            this.showStatus(`Forked session ${forked.id} from ${choice.label}.`);
          } catch (error) {
            picker.releaseSubmitLock();
            this.showStatus(formatErrorMessage(error), 'error');
          }
          return;
        }
        try {
          const topIdBeforeUndo = controller.getState().blocks.findLast((b) => b.kind === 'user')?.id;
          await this.undoLastTurn(choice.count);
          this.restoreEditor();
          restoreUndonePrompt(choice, topIdBeforeUndo);
          this.showStatus(
            `Undid last ${String(choice.count)} ${choice.count === 1 ? 'turn' : 'turns'} (conversation only; files unchanged).`,
            { transient: true },
          );
        } catch (error) {
          picker.releaseSubmitLock();
          this.showStatus(formatErrorMessage(error), 'error');
        }
      },
      onCancel: () => {
        this.restoreEditor();
      },
    });
    this.mountEditorReplacement(picker);
  }

  private async cycleFocusedAgent(direction: 'left' | 'right'): Promise<void> {
    const controller = this.controller;
    if (controller === undefined) return;
    const forest = controller.getForest();
    const ids = ['main', ...Object.keys(forest?.byId ?? {}).filter((id) => id !== 'main')];
    if (ids.length <= 1) return;
    const cur = Math.max(0, ids.indexOf(this.focusedAgentId));
    const delta = direction === 'left' ? -1 : 1;
    const nextId = ids[(cur + delta + ids.length) % ids.length]!;
    await this.openAgentTranscript(nextId, controller);
    this.showStatus(`Switched conversation to ${nextId}.`, { transient: true });
  }

  private async cycleThinkingEffort(): Promise<void> {
    const { model: modelId, thinkingEffort, availableModels } = this.focusedAppState();
    const model = availableModels[modelId];
    if (model === undefined) {
      this.showStatus('Select a model before toggling thinking effort.', 'error');
      return;
    }
    const segments = segmentsFor(model);
    if (segments.length <= 1) {
      this.showStatus(`Thinking effort is fixed (${segments[0] ?? 'off'}) for ${modelId}.`, {
        transient: true,
      });
      return;
    }
    const curIdx = segments.indexOf(thinkingEffort);
    const next = segments[(curIdx + 1) % segments.length]!;
    await this.applyThinking(next);
    if (this.focusedAgentId === 'main') this.showStatus(`Thinking effort: ${next}`, { transient: true });
  }

  private async handleSettingsCommand(args: string): Promise<void> {
    const config = this.client.klient.global.config;
    const [domain, json] = splitFirst(args);
    if (domain === '') {
      this.showSettingsDialog();
      return;
    }
    if (domain === 'json' && json === '') {
      this.showResult(JSON.stringify(redactSensitive(await config.getAll()), undefined, 2));
      return;
    }
    if (json === '') {
      this.showResult(JSON.stringify(redactSensitive(await config.get(domain)), undefined, 2));
      return;
    }
    const value = JSON.parse(json) as unknown;
    rejectSensitiveConfigWrite(value, []);
    await config.replace({ domain, value });
    await config.reload();
    this.showStatus(`Updated daemon config domain ${domain}.`);
  }

  private async undoLastTurn(count = 1): Promise<void> {
    const controller = await this.ensureSession();
    if (count > 1) await this.client.undoSession(controller.sessionId, count);
    else await this.client.undoSession(controller.sessionId);
    await controller.resync({ rewrite: true });
  }

  private async attachFile(path: string): Promise<void> {
    if (path === '') throw new Error('/attach requires a file path.');
    const agentId = this.focusedAgentId;
    const generation = this.focusGeneration;
    const absolutePath = resolve(this.startup.workDir, path);
    const data = await readFile(absolutePath);
    const name = basename(absolutePath);
    const mediaType = fileMediaType(name);
    const upload = await this.client.klient.global.files.save({
      data,
      filename: name,
      mimeType: mediaType,
      expiresInSec: MEDIA_STAGING_TTL_SECONDS,
    });
    const expiresAt = parseUploadExpiry(upload);
    if (expiresAt === undefined) {
      await this.ownInvalidUpload(upload.id);
      throw new Error('Attachment upload did not include an expiry.');
    }
    if (this.stopped || generation !== this.focusGeneration || agentId !== this.focusedAgentId) {
      await this.client.klient.global.files.delete(upload.id);
      return;
    }
    const id = this.nextFileAttachmentId++;
    const attachment: DaemonFileAttachment = {
      id,
      fileId: upload.id,
      expiresAt,
      sourcePath: absolutePath,
      name,
      mediaType,
      size: data.byteLength,
      placeholder: `[file #${String(id)} ${name}]`,
    };
    this.attachmentOwners.set(attachment, agentId);
    this.fileAttachments.set(id, attachment);
    this.state.editor.insertTextAtCursor?.(`${attachment.placeholder} `);
    this.syncEditorAtomicPlaceholders();
    this.state.ui.requestRender();
  }

  private async showExperiments(): Promise<void> {
    const flags = await this.client.klient.global.flags.list();
    if (flags.length === 0) {
      this.showResult('No experimental features registered.');
      return;
    }
    const selector = new ExperimentsSelectorComponent({
      features: flags as readonly ExperimentalFeatureState[],
      onApply: (changes) => {
        this.restoreEditor();
        void this.applyExperimentalFlags(changes).catch((error: unknown) => {
          this.showStatus(formatErrorMessage(error), 'error');
        });
      },
      onCancel: () => {
        this.restoreEditor();
      },
    });
    this.mountEditorReplacement(selector);
  }

  private async applyExperimentalFlags(
    changes: readonly { readonly id: string; readonly enabled: boolean }[],
  ): Promise<void> {
    if (changes.length === 0) return;
    const config = this.client.klient.global.config;
    const patch: Record<string, boolean> = {};
    for (const change of changes) {
      patch[change.id] = change.enabled;
    }
    await config.set({ domain: 'experimental', patch });
    await config.reload();
    const verified = await this.client.klient.global.flags.list().catch(() => undefined);
    await this.controller?.resync();
    const overridden = verified
      ? changes.filter((c) => {
          const current = verified.find((f) => f.id === c.id);
          return current !== undefined && current.enabled !== c.enabled;
        })
      : [];
    if (overridden.length > 0) {
      this.showStatus(
        `Saved experimental flags (${overridden.map((c) => c.id).join(', ')} overridden by environment).`,
        { transient: true },
      );
      return;
    }
    this.showStatus(
      `Applied ${String(changes.length)} experimental ${changes.length === 1 ? 'flag' : 'flags'} and reloaded daemon config.`,
      { transient: true },
    );
  }

  private async exportMarkdown(path: string): Promise<void> {
    const controller = await this.ensureSession();
    const outputPath = resolve(
      this.startup.workDir,
      path === '' ? `kimi-session-${controller.sessionId}.md` : path,
    );
    await writeFile(
      outputPath,
      buildLoadedTranscriptMarkdown({
        sessionId: controller.sessionId,
        workDir: this.startup.workDir,
        blocks: controller.getState().blocks,
        tokenCount: this.state.appState.contextTokens,
        now: new Date(),
      }),
      'utf8',
    );
    this.showStatus(outputPath);
  }

  private async askBtw(question: string): Promise<void> {
    if (question === '') throw new Error('/btw requires a question.');
    const parentId = this.focusedAgentId;
    const controller = await this.ensureSession();
    if (this.stopped || this.controller !== controller) return;
    const { resyncError } = controller.getState();
    if (resyncError?.retryable === false) throw new Error(`Side branch unavailable: ${resyncError.message}`);
    const title = `btw · ${question}`;
    const note = new TranscriptNoteComponent(`${title}\nAsking a side branch…`);
    this.renderer.addNote(note);
    const update = (suffix: string, answer?: string): void => {
      if (this.stopped || this.controller !== controller) return;
      note.update(title + suffix, answer);
      this.state.ui.requestRender();
    };
    try {
      const error = await this.sideQuestions.ask(this.client, controller, parentId, question, update);
      if (error !== undefined && !this.stopped && this.controller === controller) {
        update(`\n${error}`);
        this.showStatus(error, 'error');
      }
    } catch (error) {
      update(`\n${formatErrorMessage(error)}`);
      throw error;
    }
  }

  private async handleBranchCommand(task: string): Promise<void> {
    const controller = await this.ensureSession();
    if (this.controller !== controller) return;
    if (task === 'main') {
      await this.openAgentTranscript('main', controller);
      if (this.controller !== controller) return;
      this.showStatus('Switched to main conversation.');
      return;
    }
    const created = await this.client.createBranch(controller.sessionId, {
      parent_agent_id: this.focusedAgentId,
      seed: 'fresh',
      tools_locked: false,
      task: task === '' ? undefined : task,
      title: task === '' ? undefined : task.slice(0, 64),
    });
    if (this.controller !== controller) return;
    await controller.resync();
    if (this.controller !== controller) return;
    await this.openAgentTranscript(created.agent_id, controller);
    if (this.controller !== controller) return;
    this.showStatus(
      `Switched to branch ${created.agent_id} — use /merge to fold back or /branch main to return.`,
    );
  }

  private async mergeSpecificBranch(
    agentId: string,
    summary: string,
    existingController?: SessionController,
  ): Promise<void> {
    const controller = existingController ?? (await this.ensureSession());
    if (this.controller !== controller) return;
    const roster = await this.client.klient.session(controller.sessionId).agents();
    if (this.controller !== controller) return;
    const nodes = controller.getForest()?.byId ?? {};
    const flags = (id: string) => branchFlags(nodes[id], roster[id]);
    let targetBranchId = agentId;
    if (agentId === 'main') {
      const ids = new Set([...Object.keys(roster), ...Object.keys(nodes)]);
      const open = [...ids].filter((id) => id !== 'main' && isOpenBranch(flags(id)));
      if (open.length > 1) throw new Error('Multiple branches are open. Focus a branch with /agents before running /merge.');
      if (open[0] === undefined) throw new Error('No open branch to merge. Open one with /branch first.');
      targetBranchId = open[0];
    } else {
      const branch = flags(agentId);
      if (!branch.isBranch) throw new Error(`${agentId} is not a branch. Select an open branch with /agents.`);
      if (branch.branchSealed) throw new Error(`Branch ${agentId} is already sealed. Select an open branch with /agents.`);
    }
    const folded = await this.client.foldBranch(controller.sessionId, {
      branch_id: targetBranchId,
      summary: summary === '' ? undefined : summary,
      done: true,
    });
    if (this.controller !== controller) return;
    await controller.resync();
    if (this.controller !== controller) return;
    if (folded.status === 'prompted') {
      this.showStatus(`Asked ${targetBranchId} to summarize and merge back into main.`);
      return;
    }
    if (this.focusedAgentId === targetBranchId && folded.sealed) {
      await this.openAgentTranscript('main', controller);
      if (this.controller !== controller) return;
    }
    this.syncAgentBreadcrumb();
    this.showStatus(`Merged ${targetBranchId} into main.`);
  }

  private async handleCopyCommand(args: string): Promise<void> {
    const blocks = this.focusedView()?.blocks ?? [];
    const { codeBlocks, allTargets } = extractCopyTargets(blocks);
    const trimmed = args.trim();
    if (trimmed !== '') {
      const num = Number(trimmed);
      if (!Number.isInteger(num) || num < 1 || num > codeBlocks.length) {
        throw new Error(
          codeBlocks.length === 0
            ? 'No code blocks found in completed assistant messages.'
            : `/copy expects a code block number between 1 and ${String(codeBlocks.length)}.`,
        );
      }
      await this.copyTargetText(codeBlocks[num - 1]!);
      return;
    }
    if (allTargets.length === 0) {
      throw new Error('No completed assistant message to copy.');
    }
    if (codeBlocks.length === 0) {
      await this.copyTargetText(allTargets[0]!);
      return;
    }
    const picker = new CopyPickerComponent({
      targets: allTargets,
      onCopy: (target) => {
        this.restoreEditor();
        void this.copyTargetText(target).catch((error: unknown) => {
          this.showStatus(formatErrorMessage(error), 'error');
        });
      },
      onWriteFile: (target, filePath) => {
        this.restoreEditor();
        void this.writeCopyTargetToFile(target, filePath).catch((error: unknown) => {
          this.showStatus(formatErrorMessage(error), 'error');
        });
      },
      onCancel: () => {
        this.restoreEditor();
      },
    });
    this.mountEditorReplacement(picker);
  }

  private async copyTargetText(target: CopyTarget): Promise<void> {
    const channel = await copyTextToClipboard(target.text);
    if (channel === 'failed') throw new Error('Clipboard access is unavailable.');
    this.showStatus(
      channel === 'osc52'
        ? `Sent ${target.label} to your terminal's clipboard (OSC 52).`
        : `Copied ${target.label}.`,
      { transient: true },
    );
  }

  private async writeCopyTargetToFile(target: CopyTarget, filePath: string): Promise<void> {
    const absolutePath = resolve(this.startup.workDir, filePath);
    const exists = await access(absolutePath).then(() => true, () => false);
    if (!exists) {
      await writeFile(absolutePath, target.text, 'utf8');
      this.showStatus(`Wrote ${target.label} to ${absolutePath}`, { transient: true });
      return;
    }
    const confirm = new ChoicePickerComponent({
      title: `Overwrite existing file ${absolutePath}?`,
      options: [
        { value: 'cancel', label: 'Cancel', description: 'Keep existing file untouched.' },
        { value: 'overwrite', label: 'Overwrite file', tone: 'danger', description: 'Replace file contents.' },
      ],
      onSelect: (choice) => {
        this.restoreEditor();
        if (choice !== 'overwrite') return;
        void writeFile(absolutePath, target.text, 'utf8')
          .then(() => this.showStatus(`Wrote ${target.label} to ${absolutePath}`, { transient: true }))
          .catch((error: unknown) => this.showStatus(formatErrorMessage(error), 'error'));
      },
      onCancel: () => {
        this.restoreEditor();
      },
    });
    this.mountEditorReplacement(confirm);
  }

  private installFocusTracking(): void {
    this.disposeFocusTracking = installTerminalFocusTracking(this.state, (focused) => {
      if (focused) this.themeTracker?.scheduleReprobe();
    });
  }

  private showThemePicker(): void {
    const snapshotPalette = currentTheme.palette;
    const snapshotTheme = this.state.appState.theme;
    ++this.themeChangeGeneration;

    const picker = new ThemeSelectorComponent({
      currentValue: snapshotTheme,
      onHighlightChange: (candidate) => {
        const gen = ++this.themeChangeGeneration;
        void this.resolveThemePalette(candidate)
          .then((palette) => {
            if (this.themeChangeGeneration !== gen || this.stopped) return;
            currentTheme.setPalette(palette);
            this.state.ui.invalidate();
            this.state.ui.requestRender(true);
          })
          .catch((error: unknown) => {
            if (this.themeChangeGeneration !== gen) return;
            this.showStatus(`Theme preview failed: ${formatErrorMessage(error)}`, 'error');
          });
      },
      onSelect: (theme) => {
        ++this.themeChangeGeneration;
        this.restoreEditor();
        void this.applyTheme(theme, true).catch((error: unknown) => {
          currentTheme.setPalette(snapshotPalette);
          this.state.ui.invalidate();
          this.state.ui.requestRender(true);
          this.showStatus(formatErrorMessage(error), 'error');
        });
      },
      onCancel: () => {
        ++this.themeChangeGeneration;
        currentTheme.setPalette(snapshotPalette);
        this.setAppState({ theme: snapshotTheme });
        this.state.ui.invalidate();
        this.state.ui.requestRender(true);
        this.restoreEditor();
      },
    });
    this.mountEditorReplacement(picker);
  }

  private configureEditor(command: string): void {
    if (command === '') {
      this.showStatus(resolveEditorCommand(this.state.appState.editorCommand) ?? 'No external editor configured.');
      return;
    }
    this.setAppState({ editorCommand: command });
  }

  private async activateInitSkill(): Promise<void> {
    const controller = await this.ensureSession();
    await this.client.activateSkill(controller.sessionId, 'init');
  }

  private async resolveThemePalette(theme: AppState['theme']): Promise<ColorPalette> {
    if (theme === 'auto') {
      if (this.stopped) return getBuiltInPalette('dark');
      if (this.state.screenController.isStarted()) {
        const resolved = await resolveLiveTerminalTheme(this.state.ui, {
          isActive: () => !this.stopped && this.state.screenController.isStarted(),
        });
        return getBuiltInPalette(resolved);
      }
      return getColorPalette('auto');
    }
    return getColorPalette(theme);
  }

  private applyAutoDetectedTheme(resolved: ResolvedTheme): void {
    if (
      this.stopped ||
      this.state.editorContainer.children[0] instanceof ThemeSelectorComponent ||
      this.state.appState.theme !== 'auto'
    ) {
      return;
    }
    const nextPalette = getBuiltInPalette(resolved);
    if (palettesEqual(currentTheme.palette, nextPalette)) {
      return;
    }
    currentTheme.setPalette(nextPalette);
    this.state.ui.invalidate();
    this.state.ui.requestRender(true);
  }

  private async applyTheme(theme: string, persist = false): Promise<void> {
    if (theme === '') {
      this.showStatus(this.state.appState.theme);
      return;
    }
    const gen = ++this.themeChangeGeneration;
    const palette = await this.resolveThemePalette(theme as AppState['theme']);
    if (this.stopped || this.themeChangeGeneration !== gen) return;
    currentTheme.setPalette(palette);
    this.setAppState({ theme: theme as AppState['theme'] });
    if (persist) {
      this.persistTuiConfigPatch({ theme });
    }
    // Transcript sync no longer invalidates the tree, so cached, already
    // coloured lines must be dropped here for the new palette to show.
    this.state.ui.invalidate();
    this.state.ui.requestRender(true);
  }

  private bindConfigPicker() {
    const controller = this.controller;
    const agentId = this.focusedAgentId;
    return (apply: () => Promise<void>) => {
      this.restoreEditor();
      if (this.stopped || this.controller !== controller || this.focusedAgentId !== agentId) {
        this.showStatus('Conversation changed. Reopen the picker to change its settings.', 'error');
        return;
      }
      void apply().catch((error: unknown) => this.showStatus(formatErrorMessage(error), 'error'));
    };
  }

  private async showThinkingPicker(): Promise<void> {
    const select = this.bindConfigPicker();
    const { model: modelId, thinkingEffort } = this.focusedAppState();
    const externalId = this.activeExternalExecutorId();
    if (externalId !== undefined) {
      await this.refreshExternalExecutors(externalId);
      const external = this.currentExternalModels();
      const externalLevels = external === undefined ? [] : executorThinkingLevelsForModel(external, modelId);
      if (externalLevels.length > 0) {
        const efforts = [...externalLevels];
        if (thinkingEffort !== '' && !efforts.includes(thinkingEffort)) {
          efforts.push(thinkingEffort);
        }
        const picker = new ChoicePickerComponent({
          title: 'Select thinking effort',
          options: efforts.map((effort) => ({ value: effort, label: effort })),
          currentValue: thinkingEffort,
          onSelect: (effort) => select(() => this.applyThinking(effort)),
          onCancel: () => {
            this.restoreEditor();
          },
        });
        this.mountEditorReplacement(picker);
        return;
      }
    }
    const models = await this.client.listModels();
    const model = models.items.find((item) => item.id === modelId);
    if (model === undefined) throw new Error('Select a model before choosing thinking effort.');
    const supported = model.support_efforts ?? [];
    const efforts = [
      'off',
      ...(supported.length > 0
        ? sortThinkingEffortsForDisplay(supported)
        : model.capabilities?.includes('thinking') === true
          ? ['on']
          : []),
    ];
    if (!efforts.includes(thinkingEffort)) {
      efforts.push(thinkingEffort);
    }
    const picker = new ChoicePickerComponent({
      title: 'Select thinking effort',
      options: efforts.map((effort) => ({ value: effort, label: effort })),
      currentValue: thinkingEffort,
      onSelect: (effort) => select(() => this.applyThinking(effort)),
      onCancel: () => {
        this.restoreEditor();
      },
    });
    this.mountEditorReplacement(picker);
  }

  private async showModelPicker(): Promise<void> {
    const select = this.bindConfigPicker();
    const { model: modelId, thinkingEffort } = this.focusedAppState();
    const externalId = this.activeExternalExecutorId();
    if (externalId !== undefined) {
      await this.refreshExternalExecutors(externalId);
      const external = this.currentExternalModels();
      if (external !== undefined && external.models.length > 0) {
        const picker = new ChoicePickerComponent({
          title: `Select ${external.label} model`,
          options: external.models.map((id) => {
            const levels = executorThinkingLevelsForModel(external, id);
            return {
              value: id,
              label: id,
              description: levels.length > 0 ? `${external.label} · ${levels.join('/')}` : external.label,
            };
          }),
          currentValue: modelId,
          searchable: true,
          onSelect: (model) => select(() => this.applyModel(model)),
          onCancel: () => {
            this.restoreEditor();
          },
        });
        this.mountEditorReplacement(picker);
        return;
      }
    }
    const models = await this.refreshModels();
    if (models.length === 0) {
      this.programStatus.requireAuth('Sign in with /login or configure a provider to continue.');
      this.showStatus('No models configured. Run /login or configure a provider.', { transient: true });
      return;
    }
    const modelRecord: Record<string, ModelAlias> = { ...this.state.appState.availableModels };
    const picker = new TabbedModelSelectorComponent({
      models: modelRecord,
      currentValue: modelId,
      currentThinkingEffort: thinkingEffort,
      title: this.focusedAgentId === 'main' ? undefined : ` Select a model for ${this.focusedAgentId}`,
      favorites: this.currentTuiConfig.favoriteModels,
      recent: this.currentTuiConfig.recentModels,
      onToggleFavorite: (alias, favorited) => {
        this.toggleFavoriteModel(alias, favorited);
      },
      onSelect: (selection) => select(() => this.applyModel(selection.alias, selection.thinking, true)),
      onSessionOnlySelect: this.focusedAgentId !== 'main' ? undefined : (selection) =>
        select(() => this.applyModel(selection.alias, selection.thinking, false)),
      onCancel: () => {
        this.restoreEditor();
      },
    });
    this.mountEditorReplacement(picker);
  }

  private async applyAgentProfile(profile: string): Promise<void> {
    const profiles = await this.client.listAgentProfiles();
    if (!profiles.items.some((item) => item.name === profile && !item.disabled)) {
      throw new Error(`Agent profile "${profile}" was not found.`);
    }
    const controller = await this.ensureSession();
    const session = await this.client.setProfile(controller.sessionId, profile);
    controller.handleSessionRecord(session);
    this.setAppState({
      agentProfile: session.agent_config.profile ?? profile,
      model: session.agent_config.model,
      permissionMode: session.agent_config.permission_mode ?? this.state.appState.permissionMode,
      planMode: session.agent_config.plan_mode ?? this.state.appState.planMode,
    });
  }

  private async showAgentPicker(): Promise<void> {
    const profiles = await this.client.listAgentProfiles();
    const picker = new ChoicePickerComponent({
      title: 'Select agent profile',
      options: profiles.items
        .filter((item) => !item.disabled)
        .map((item) => ({
          value: item.name,
          label: item.name,
          description: item.description,
        })),
      currentValue: this.state.appState.agentProfile,
      searchable: true,
      onSelect: (profile) => {
        this.restoreEditor();
        void this.applyAgentProfile(profile).catch((error: unknown) => {
          this.showStatus(formatErrorMessage(error), 'error');
        });
      },
      onCancel: () => {
        this.restoreEditor();
      },
    });
    this.mountEditorReplacement(picker);
  }

  private async applyPermission(requested: PermissionMode, toggle = false): Promise<void> {
    const agentId = this.focusedAgentId;
    const controller = await this.ensureSession();
    if (agentId !== 'main') {
      const agent = this.client.klient.session(controller.sessionId).agent(agentId);
      const mode = toggle && await agent.getPermission() === requested ? 'manual' : requested;
      await agent.setPermission(mode, { broadcast: false });
      const effective = await agent.getPermission();
      const limit = effective === mode ? '' : ` Parent permission ceiling limited the request for ${mode}.`;
      this.showStatus(`${agentId}: permission ${effective}.${limit}`, { transient: true });
      return;
    }
    const mode = toggle && this.state.appState.permissionMode === requested ? 'manual' : requested;
    const session = await this.client.setPermission(controller.sessionId, mode);
    controller.handleSessionRecord(session);
    this.setAppState({ permissionMode: mode });
  }

  private showPermissionPicker(): void {
    const select = this.bindConfigPicker();
    const picker = new PermissionSelectorComponent({
      currentValue: this.focusedAppState().permissionMode,
      onSelect: (mode) => select(() => this.applyPermission(mode)),
      onCancel: () => {
        this.restoreEditor();
      },
    });
    this.mountEditorReplacement(picker);
  }

  private async showAgentRoster(): Promise<void> {
    const controller = await this.ensureSession();
    const roster = await this.client.klient.session(controller.sessionId).agents();
    const forest = controller.getForest();
    const ids = new Set(['main', ...Object.keys(roster), ...Object.keys(forest?.byId ?? {})]);
    const childrenByParent = new Map<string, string[]>();
    for (const id of ids) {
      if (id === 'main') continue;
      const parentId = forest?.byId[id]?.parentAgentId ?? 'main';
      const parentKey = ids.has(parentId) ? parentId : 'main';
      const bucket = childrenByParent.get(parentKey) ?? [];
      bucket.push(id);
      childrenByParent.set(parentKey, bucket);
    }
    const entries: AgentTreeEntry[] = [];
    const visited = new Set<string>();
    const visit = (agentId: string, depth: number): void => {
      if (visited.has(agentId)) return;
      visited.add(agentId);
      const meta = roster[agentId];
      const node = forest?.byId[agentId];
      const { isBranch, branchSealed } = branchFlags(node, meta);
      const toolsLocked = node?.toolsLocked === true || meta?.labels?.['toolsLocked'] === 'true';
      const status = node?.status;
      const isRunning = status === 'running' || node?.busy === true;
      entries.push({
        id: agentId,
        parentId: node?.parentAgentId,
        depth,
        label: node?.label ?? node?.name ?? meta?.userLabel ?? meta?.displayName ?? agentId,
        kind: agentId === 'main' ? 'main' : isBranch ? 'branch' : 'child',
        status,
        model: node?.model ?? meta?.model,
        isBranch,
        branchSealed,
        toolsLocked,
        isRunning,
      });
      for (const childId of childrenByParent.get(agentId) ?? []) {
        visit(childId, depth + 1);
      }
    };
    visit('main', 0);
    for (const id of ids) visit(id, 1);

    const picker = new AgentTreePickerComponent({
      entries,
      currentAgentId: this.focusedAgentId,
      onSelect: (agentId) => {
        this.restoreEditor();
        void this.openAgentTranscript(agentId).catch((error: unknown) => {
          this.showStatus(formatErrorMessage(error), 'error');
        });
      },
      onMergeBranch: (branchId) => {
        this.restoreEditor();
        void this.mergeSpecificBranch(branchId, '', controller).catch((error: unknown) => {
          this.showStatus(formatErrorMessage(error), 'error');
        });
      },
      onStopAgent: (agentId) => {
        this.restoreEditor();
        const target = this.client.klient.session(controller.sessionId).agent(agentId);
        const executorId = forest?.byId[agentId]?.executorId;
        const stopCall =
          executorId !== undefined && executorId !== 'native'
            ? target.cancelExecution()
            : target.cancel();
        void stopCall
          .then(() => {
            this.showStatus(`Requested stop for ${agentId}.`, { transient: true });
          })
          .catch((error: unknown) => {
            this.showStatus(formatErrorMessage(error), 'error');
          });
      },
      onCancel: () => {
        this.restoreEditor();
      },
    });
    this.mountEditorReplacement(picker);
  }

  private async openAgentTranscript(
    agentId: string,
    expectedController?: SessionController,
  ): Promise<void> {
    const generation = ++this.focusGeneration;
    const controller = expectedController ?? (await this.ensureSession());
    if (this.controller !== controller || generation !== this.focusGeneration) return;
    const meta = agentId === 'main' ? undefined : (await this.client.klient.session(controller.sessionId).agents())[agentId];
    if (this.controller !== controller || generation !== this.focusGeneration || this.stopped) return;
    const release = this.leaveQueue();
    this.focusedMeta = meta;
    this.focusedControllerDispose?.();
    this.focusedControllerDispose = undefined;
    this.focusedAgentId = agentId;
    this.renderer.setScope(`${controller.sessionId}:${agentId}`);
    this.contentContinuations.setTarget(controller, agentId);
    controller.setFocusedAgent(agentId);
    this.syncAgentBreadcrumb();
    if (agentId === 'main') {
      this.state.footer.setState({ ...this.state.appState });
      this.renderTranscript(controller.getState());
      return release;
    }
    const render = () => {
      if (this.controller !== controller || this.focusedAgentId !== agentId || this.stopped) return;
      this.syncAgentBreadcrumb();
      this.state.footer.setState(this.focusedAppState());
      this.renderTranscript(controller.getAgentState(agentId));
    };
    this.focusedControllerDispose = controller.subscribeAgent(agentId, render);
    render();
    await release;
  }

  private refreshFocusedTranscript(): void {
    const view = this.focusedView();
    if (view !== undefined) this.renderTranscript(view);
  }

  private renderTranscript(
    view: SessionViewState,
    precomputedProjection?: FocusedPendingProjection,
  ): void {
    const controller = this.controller;
    const projection = precomputedProjection ?? (controller && this.pendingProjection(controller, view));
    this.queueBanner.setItems(projection?.bannerItems ?? []);
    const visibleBlocks =
      projection === undefined ? view.blocks : filterBannerOwnedBlocks(view.blocks, projection);
    this.contentContinuations.setLocallyExpandedBlockIds(this.renderer.getLocallyExpandedBlockIds());
    this.contentContinuations.syncBlocks(view.blocks, view.detailLoads);
    this.renderer.sync(visibleBlocks, {
      liveTurnId: view.busy ? latestTurnId(view.blocks) : undefined,
      turnTail: view.busy ? undefined : view.turnTail,
      forest: controller?.getForest(),
      tasks: view.tasks,
      ingress: projection?.ingress,
      toolMetaRevision: this.contentContinuations.getRevision(),
      resolveBlockMeta: (block) => this.contentContinuations.resolveBlockMeta(block, view.detailLoads),
      onLocalExpandChanged: (expandedIds) => {
        this.contentContinuations.setLocallyExpandedBlockIds(expandedIds);
        this.refreshFocusedTranscript();
      },
    });
  }

  private async showSessionPicker(
    scope: 'cwd' | 'all' = this.state.sessionsScope,
    initialSelectedSessionId?: string,
  ): Promise<void> {
    this.state.sessionsScope = scope;
    let page = await this.client.listSessions(50);
    let nextCursor = page.nextCursor;
    const visibleRows = (items: readonly SessionSummary[]) =>
      items
        .filter((session) => scope === 'all' || samePath(session.cwd, this.startup.workDir))
        .map(sessionRow);
    const initialRows = visibleRows(page.items);
    if (scope === 'cwd') {
      while (initialRows.length === 0 && nextCursor !== undefined) {
        page = await this.client.listSessions(50, nextCursor);
        nextCursor = page.nextCursor;
        initialRows.push(...visibleRows(page.items));
      }
    }
    const picker = new SessionPickerComponent({
      sessions: initialRows,
      loading: false,
      currentSessionId: this.controller?.sessionId ?? '',
      scope,
      initialSelectedSessionId,
      hasMore: nextCursor !== undefined,
      onSelect: (row) => {
        this.restoreEditor();
        void this.openSession(row.id).catch((error: unknown) => {
          this.showStatus(formatErrorMessage(error), 'error');
        });
      },
      onCancel: () => {
        this.restoreEditor();
      },
      // With a session open these keys only close the picker; the startup
      // picker has no session to return to, so there they exit.
      onCtrlC: () => {
        if (this.controller === undefined) void this.stop();
        else this.restoreEditor();
      },
      onCtrlD: () => {
        if (this.controller === undefined) void this.stop();
        else this.restoreEditor();
      },
      onToggleScope: (selectedSessionId) => {
        void this.showSessionPicker(scope === 'all' ? 'cwd' : 'all', selectedSessionId).catch(
          (error: unknown) => {
            this.showStatus(formatErrorMessage(error), 'error');
          },
        );
      },
      onLoadMore: () => {
        void loadMore(false);
      },
      onSearchDrain: () => {
        void loadMore(true);
      },
      onDeleteRequest: (row) => this.deleteSessionFromPicker(row),
    });
    let loading = false;
    const loadMore = async (drain: boolean): Promise<void> => {
      if (loading || nextCursor === undefined) return;
      loading = true;
      picker.setPaging(true, true);
      try {
        for (;;) {
          page = await this.client.listSessions(50, nextCursor);
          nextCursor = page.nextCursor;
          const appended = visibleRows(page.items);
          picker.appendSessions(appended);
          if (nextCursor === undefined || (!drain && appended.length > 0)) break;
        }
      } catch (error) {
        this.showStatus(formatErrorMessage(error), 'error');
      } finally {
        loading = false;
        picker.setPaging(nextCursor !== undefined, false);
        this.state.ui.requestRender();
      }
    };
    this.mountEditorReplacement(picker);
    this.activeSessionPicker = picker;
  }

  private async deleteSessionFromPicker(row: SessionRow): Promise<void> {
    if (row.id === this.controller?.sessionId) {
      await this.deleteCurrentSessionFromPicker(row);
      return;
    }
    try {
      await this.client.klient.session(row.id).delete();
    } catch (error) {
      this.showStatus(`Failed to delete session ${row.id}: ${formatErrorMessage(error)}`, 'error');
      return;
    }
    if (this.activeSessionPicker !== undefined) {
      await this.showSessionPicker(this.state.sessionsScope);
    }
    this.showStatus('Session deleted.', { transient: true });
  }

  private async deleteCurrentSessionFromPicker(row: SessionRow): Promise<void> {
    await this.leaveQueue(true);
    this.sideQuestions.close('Session closed.');
    this.mainControllerDispose?.();
    this.mainControllerDispose = undefined;
    this.focusedControllerDispose?.();
    this.focusedControllerDispose = undefined;
    this.controller?.close();
    this.controller = undefined;
    try {
      await this.client.klient.session(row.id).delete();
    } catch (error) {
      this.showStatus(`Failed to delete session ${row.id}: ${formatErrorMessage(error)}`, 'error');
      await this.createSession();
      this.restoreEditor();
      return;
    }
    this.restoreEditor();
    await this.createSession();
    this.showStatus('Session deleted.');
  }

  private syncInteractionBlocks(blocks: readonly Block[]): void {
    const interaction = firstPendingInteraction(blocks);
    if (interaction === undefined) {
      this.interactionDeferred = false;
      if (this.activeInteractionId !== undefined) {
        if (this.state.screenController.isTakeoverActive()) {
          // Remove the stale approval/question panel from the underlying editor container
          // without stealing focus from the active full-screen takeover.
          this.state.editorContainer.clear();
          this.state.editorContainer.addChild(this.state.editor);
        } else {
          this.restoreEditor();
        }
      }
      this.activeInteractionId = undefined;
      return;
    }
    if (interaction.id === this.activeInteractionId) return;
    notifyTerminalOnce(this.state, `interaction:${interaction.id}`, {
      title: interaction.kind === 'approval' ? 'Kiki needs your approval' : 'Kiki has a question',
      body: interaction.kind === 'approval'
        ? interaction.request.action
        : interaction.request.questions[0]?.question,
    });
    // Never replace a dialog the user opened (a picker, /help) or a full-screen
    // takeover (/tasks, TaskOutputViewer, ApprovalPreviewViewer): the keys they
    // are pressing for it would land on the approval. The status line says a
    // request is waiting; restoreEditor() / takeover close shows it immediately
    // before the editor can take another keystroke.
    if (
      this.state.screenController.isTakeoverActive() ||
      (this.activeInteractionId === undefined &&
        this.state.editorContainer.children[0] !== this.state.editor)
    ) {
      this.interactionDeferred = true;
      return;
    }
    this.interactionDeferred = false;
    this.activeInteractionId = interaction.id;
    if (interaction.kind === 'approval') {
      if (interaction.request.tool_name === 'tool' && interaction.request.tool_input_display === undefined) {
        const controller = this.controller!;
        void this.client.klient.session(controller.sessionId).approvals.list().then((requests) => {
          if (this.controller !== controller || this.activeInteractionId !== interaction.id) return;
          const request = requests.find((item) => item.id === interaction.request.approval_id);
          if (request !== undefined) {
            const toolCallId =
              request.toolCallId ?? interaction.request.tool_call_id ?? interaction.request.approval_id;
            this.showApproval(
              interaction,
              adaptApprovalRequest(
                { ...request, toolCallId },
                this.findToolArgsForApproval(interaction, toolCallId),
              ),
            );
          }
        }).catch((error: unknown) => {
          if (this.controller !== controller || this.activeInteractionId !== interaction.id) return;
          this.activeInteractionId = undefined;
          this.showStatus(`Could not load approval: ${formatErrorMessage(error)} Run /reload to retry.`, 'error');
        });
      } else {
        this.showApproval(
          interaction,
          approvalPanelData(
            interaction,
            this.findToolArgsForApproval(interaction, interaction.request.tool_call_id),
          ),
        );
      }
    } else this.showQuestion(interaction);
  }

  private showApproval(block: ApprovalBlock, data: ApprovalPanelData): void {
    // Returning the response promise makes the panel ignore keys until it
    // settles, so a second press cannot answer twice.
    const panel = new ApprovalPanelComponent(
      { data },
      (response) =>
        this.respondApproval(block, response).catch((error: unknown) => {
          this.showStatus(formatErrorMessage(error), 'error');
        }),
      () => this.toggleToolOutput(),
      (preview, allBlocks) => this.mountEditorReplacement(new ApprovalPreviewViewer({
        block: preview,
        blocks: allBlocks,
        maxRows: () => {
          const { terminal, footer, dockContainer, activityContainer, todoPanelContainer } = this.state;
          const width = Math.max(1, terminal.columns - 2 * CHROME_GUTTER);
          return terminal.rows - footer.render(width).length - activityContainer.render(terminal.columns).length
            - todoPanelContainer.render(terminal.columns).length - (dockContainer === undefined ? 0 : 1);
        },
        onClose: () => this.mountEditorReplacement(panel),
      }, this.state.terminal)),
      this.interactionArming(),
    );
    this.mountEditorReplacement(panel);
  }

  private findToolArgsForApproval(
    interaction: ApprovalBlock,
    toolCallId: string | undefined,
  ): unknown {
    if (toolCallId === undefined || this.controller === undefined) return undefined;
    const candidateAgents = [
      interaction.originAgentId,
      this.focusedAgentId,
      'main',
    ].filter((id): id is string => id !== undefined && id.length > 0);
    for (const agentId of new Set(candidateAgents)) {
      const blocks =
        agentId === 'main'
          ? this.controller.getState().blocks
          : this.controller.getAgentState(agentId).blocks;
      for (const item of blocks) {
        if (item.kind === 'tool' && item.toolCallId === toolCallId) {
          return item.args;
        }
      }
    }
    return undefined;
  }

  /**
   * Approvals and questions mount on their own, often while the user is
   * typing into the input box they replace. Enter and option keys stay inert
   * until no key has arrived for INTERACTION_ARM_AFTER_MS; the window starts
   * at mount, so it always ends at least that long after the last keystroke
   * the input box received.
   */
  private interactionArming(): { armAfterMs: number; onArmed: () => void } {
    return {
      armAfterMs: INTERACTION_ARM_AFTER_MS,
      onArmed: () => {
        this.state.ui.requestRender();
      },
    };
  }

  private async respondApproval(
    block: ApprovalBlock,
    response: ApprovalPanelResponse,
  ): Promise<void> {
    const decision =
      response.response === 'approved' || response.response === 'approved_for_session'
        ? 'approved'
        : response.response;
    await this.handleInteractionResponse(() =>
      this.client.resolveApproval(this.controller!.sessionId, block.request.approval_id, {
        decision,
        scope: response.response === 'approved_for_session' ? 'session' : undefined,
        feedback: response.feedback,
        selected_label: response.selected_label,
        selected_option_id: response.selected_option_id,
      }),
    );
  }

  private showQuestion(block: QuestionBlock): void {
    const dialog = new QuestionDialogComponent(
      { data: adaptQuestionRequest(block) },
      (response) =>
        this.respondQuestion(block, response).catch((error: unknown) => {
          this.showStatus(formatErrorMessage(error), 'error');
        }),
      undefined,
      () => this.toggleToolOutput(),
      this.interactionArming(),
    );
    this.mountEditorReplacement(dialog);
  }

  private async respondQuestion(
    block: QuestionBlock,
    response: QuestionPanelResponse,
  ): Promise<void> {
    await this.handleInteractionResponse(() =>
      response.answers.length === 0
        ? this.client.dismissQuestion(this.controller!.sessionId, block.request.question_id)
        : this.client.resolveQuestion(this.controller!.sessionId, block.request.question_id, {
            answers: adaptQuestionResponse(block, response),
            method: response.method,
          }),
    );
  }

  private async handleInteractionResponse(request: () => Promise<unknown>): Promise<void> {
    try {
      await request();
    } catch (error) {
      if (!isSettledInteractionError(error)) {
        this.showStatus(formatErrorMessage(error), 'error');
        return;
      }
    }
    try {
      await this.finishInteractionResponse();
    } catch (error) {
      this.showStatus(formatErrorMessage(error), 'error');
    }
  }

  private async finishInteractionResponse(): Promise<void> {
    this.activeInteractionId = undefined;
    this.restoreEditor();
    await this.controller?.resync();
  }

  private mountEditorReplacement(component: Parameters<TUIState['editorContainer']['addChild']>[0]): void {
    this.activeSessionPicker = undefined;
    if (
      this.activeInteractionId !== undefined &&
      !(component instanceof ApprovalPanelComponent || component instanceof QuestionDialogComponent || component instanceof ApprovalPreviewViewer)
    ) {
      // A dialog the user asked for (e.g. a picker that finished loading after
      // an approval appeared) takes the slot; the approval comes back when it
      // closes instead of being lost behind it.
      this.activeInteractionId = undefined;
      this.interactionDeferred = true;
    }
    this.state.editorContainer.clear();
    this.state.editorContainer.addChild(component);
    this.state.ui.setFocus(component);
    this.state.ui.requestRender();
  }

  private restoreEditor(): void {
    this.activeSessionPicker = undefined;
    this.state.editorContainer.clear();
    this.state.editorContainer.addChild(this.state.editor);
    this.state.ui.setFocus(this.state.editor);
    this.state.ui.requestRender();
    this.deliverDeferredInteraction();
  }

  private deliverDeferredInteraction(): void {
    if (
      !this.interactionDeferred ||
      this.controller === undefined ||
      this.state.screenController.isTakeoverActive() ||
      this.state.editorContainer.children[0] !== this.state.editor
    ) {
      return;
    }
    this.interactionDeferred = false;
    const view = this.controller.getState();
    this.syncInteractionBlocks(view.blocks);
    this.renderActivityState(view);
  }

  /**
   * Show a read-out the user asked for (a /status or /usage result, a list)
   * in the transcript, where the next turn does not clear it. Short
   * acknowledgements and errors stay in the status line.
   */
  private showResult(text: string): void {
    this.renderer.addNote(new TranscriptNoteComponent(text));
  }

  private showStatus(
    message: string,
    options?: 'normal' | 'error' | ShowStatusOptions,
  ): void {
    // If resyncFailed is currently active, it has absolute top priority and cannot be overwritten.
    const view = this.controller?.getState();
    if (view?.resyncFailed) {
      this.renderActivityState(view);
      return;
    }

    const normalizedOptions: ShowStatusOptions =
      typeof options === 'string'
        ? { tone: options }
        : options ?? {};
    const tone = normalizedOptions.tone ?? 'normal';
    const policy = resolveStatusNoticePolicy(tone, normalizedOptions);
    this.clearStatusNotice();

    let timer: ReturnType<typeof setTimeout> | undefined;
    if (policy.transient && policy.ttlMs !== undefined) {
      timer = setTimeout(() => {
        if (this.activeStatusNotice?.timer === timer) {
          this.activeStatusNotice = undefined;
          if (this.controller !== undefined) {
            this.renderActivityState(this.controller.getState());
          } else {
            this.state.activityContainer.clear();
            this.state.ui.requestRender();
          }
        }
      }, policy.ttlMs);
      timer.unref?.();
    }

    this.activeStatusNotice = {
      message,
      tone,
      transient: policy.transient,
      source: policy.source,
      timer,
    };

    // The blank line separates the status from the transcript above, like
    // the blank line every transcript block starts with.
    this.state.activityContainer.clear();
    this.state.activityContainer.addChild(new Spacer(1));
    this.state.activityContainer.addChild(
      normalizedOptions.activity !== undefined
        ? new ActivityLineComponent(normalizedOptions.activity)
        : new Text(currentTheme.fg(tone === 'error' ? 'error' : 'textDim', sanitizeShellOutput(message)), 0, 0),
    );
    this.state.ui.requestRender();
  }

  private setAppState(patch: Partial<AppState>): void {
    Object.assign(this.state.appState, patch);
    this.state.footer.setState({ ...this.focusedAppState() });
    this.state.ui.requestRender();
  }
}

type BranchFlags = { readonly isBranch?: boolean; readonly branchSealed?: boolean };

function branchFlags(node: BranchFlags | undefined, meta?: { readonly labels?: Readonly<Record<string, string>> }) {
  if (meta === undefined) return { isBranch: node?.isBranch === true, branchSealed: node?.branchSealed === true };
  return { isBranch: meta.labels?.['branch'] === 'true', branchSealed: meta.labels?.['branchSealed'] === 'true' };
}

function isOpenBranch(node: BranchFlags | undefined): boolean {
  return node?.isBranch === true && !node.branchSealed;
}

export function buildLoadedTranscriptMarkdown(input: {
  readonly sessionId: string;
  readonly workDir: string;
  readonly blocks: readonly Block[];
  readonly tokenCount: number;
  readonly now: Date;
}): string {
  const history = input.blocks.flatMap((block) => {
    if (block.kind !== 'user' && block.kind !== 'assistant') return [];
    return [{
      role: block.kind,
      content: [{ type: 'text', text: block.text }],
      toolCalls: [],
    }];
  });
  return buildExportMarkdown({
    sessionId: input.sessionId,
    workDir: input.workDir,
    history: history as never,
    tokenCount: input.tokenCount,
    now: input.now,
  }).replace(
    '# Kiki Session Export',
    '# Kiki Loaded Transcript View\n\n> Includes only loaded user and assistant text. Tools, media, and other blocks are omitted.',
  );
}

function firstPendingInteraction(
  blocks: readonly Block[],
): ApprovalBlock | QuestionBlock | undefined {
  return blocks.find(
    (block): block is ApprovalBlock | QuestionBlock =>
      (block.kind === 'approval' && block.resolution === undefined) ||
      (block.kind === 'question' && block.outcome === undefined),
  );
}

function isSettledInteractionError(error: unknown): boolean {
  // "Not found" is how an interaction the session already dropped answers. The engine cancels a
  // pending approval when its turn ends and forgets it a minute later, so an open dialog can
  // outlive its request; resyncing is the exit, not an error the user has to retry.
  return (
    error instanceof ApiError &&
    (error.code === API_CODES.APPROVAL_ALREADY_RESOLVED ||
      error.code === API_CODES.APPROVAL_EXPIRED ||
      error.code === API_CODES.APPROVAL_NOT_FOUND ||
      error.code === API_CODES.QUESTION_EXPIRED ||
      error.code === API_CODES.QUESTION_DISMISSED ||
      error.code === API_CODES.QUESTION_NOT_FOUND)
  );
}

function approvalPanelData(block: ApprovalBlock, toolArgs?: unknown): ApprovalPanelData {
  const request = block.request;
  return adaptApprovalRequest(
    {
      turnId: request.turn_id,
      toolCallId: request.tool_call_id,
      toolName: request.tool_name,
      action: request.action,
      display: request.tool_input_display ?? { kind: 'generic', summary: request.action },
    } as Parameters<typeof adaptApprovalRequest>[0],
    toolArgs,
  );
}


function sessionRow(session: SessionSummary): SessionRow {
  return {
    id: session.id,
    title: session.title ?? null,
    last_prompt: session.lastPrompt ?? null,
    work_dir: session.cwd ?? '',
    updated_at: session.updatedAt,
    metadata: session.custom,
  };
}

function formatPersonaSummary(persona: DaemonPersonaSummary): string {
  return [persona.id, persona.name, persona.title, persona.job]
    .filter((value): value is string => value !== undefined && value.length > 0)
    .join(' · ');
}

function splitFirst(value: string): readonly [string, string] {
  const trimmed = value.trim();
  const boundary = trimmed.search(/\s/u);
  return boundary === -1
    ? [trimmed, '']
    : [trimmed.slice(0, boundary), trimmed.slice(boundary).trim()];
}

function samePath(left: string, right: string): boolean {
  return sameWorkDir(left, right);
}

const SENSITIVE_CONFIG_KEY = /(?:api[-_]?key|token|secret|password|authorization|headers|env)/iu;
const PROVIDER_ENV_REFERENCE = /^\$([A-Z_][A-Z0-9_]*)$/u;

function redactSensitive(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactSensitive);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => [
      key,
      SENSITIVE_CONFIG_KEY.test(key) ? '[redacted]' : redactSensitive(child),
    ]),
  );
}

function rejectSensitiveConfigWrite(value: unknown, path: readonly string[]): void {
  if (Array.isArray(value)) {
    for (const child of value) rejectSensitiveConfigWrite(child, path);
    return;
  }
  if (value === null || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    const nextPath = [...path, key];
    if (SENSITIVE_CONFIG_KEY.test(key)) {
      throw new Error(`Settings cannot write sensitive field ${nextPath.join('.')}.`);
    }
    rejectSensitiveConfigWrite(child, nextPath);
  }
}

function parseProviderInput(json: string): Record<string, unknown> {
  const parsed = JSON.parse(json) as unknown;
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Provider configuration must be a JSON object.');
  }
  const input = structuredClone(parsed) as Record<string, unknown>;
  const auth = input['auth'];
  if (auth === null || typeof auth !== 'object' || Array.isArray(auth)) {
    throw new Error('Provider configuration requires auth.');
  }
  const providerAuth = auth as Record<string, unknown>;
  if (providerAuth['method'] === 'api-key') {
    const match = typeof providerAuth['apiKey'] === 'string'
      ? PROVIDER_ENV_REFERENCE.exec(providerAuth['apiKey'])
      : null;
    if (match === null) {
      throw new Error('Provider API keys must use an environment reference such as $KIMI_API_KEY.');
    }
    const value = process.env[match[1]!];
    if (value === undefined) throw new Error(`Provider API key environment variable ${match[1]} is not set.`);
    providerAuth['apiKey'] = value;
  } else if (providerAuth['method'] !== 'oauth') {
    throw new Error('Provider auth method must be api-key or oauth.');
  }
  rejectSensitiveProviderFields(input, []);
  return input;
}

function rejectSensitiveProviderFields(value: unknown, path: readonly string[]): void {
  if (Array.isArray(value)) {
    for (const child of value) rejectSensitiveProviderFields(child, path);
    return;
  }
  if (value === null || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    const nextPath = [...path, key];
    const isResolvedApiKey = nextPath.length === 2 && nextPath[0] === 'auth' && key === 'apiKey';
    if (!isResolvedApiKey && SENSITIVE_CONFIG_KEY.test(key)) {
      throw new Error(`Provider configuration cannot include plaintext ${nextPath.join('.')}.`);
    }
    rejectSensitiveProviderFields(child, nextPath);
  }
}

function mediaDeleteRetryDelay(failures: number): number {
  return Math.min(
    MEDIA_SETTLEMENT_RETRY_MAX_MS,
    MEDIA_SETTLEMENT_RETRY_BASE_MS * 2 ** Math.min(failures - 1, 6),
  );
}

function parseUploadExpiry(upload: { readonly expires_at?: string }): number | undefined {
  if (upload.expires_at === undefined) return undefined;
  const expiresAt = Date.parse(upload.expires_at);
  return Number.isFinite(expiresAt) ? expiresAt : undefined;
}

function imageExtension(mime: string): string {
  switch (mime) {
    case 'image/jpeg':
      return 'jpg';
    case 'image/gif':
      return 'gif';
    case 'image/webp':
      return 'webp';
    default:
      return 'png';
  }
}

function fileMediaType(name: string): string {
  const extension = name.toLowerCase().split('.').at(-1);
  if (extension === undefined) return 'application/octet-stream';
  switch (extension) {
    case 'json':
      return 'application/json';
    case 'md':
      return 'text/markdown';
    case 'txt':
    case 'log':
      return 'text/plain';
    case 'png':
      return 'image/png';
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg';
    case 'gif':
      return 'image/gif';
    case 'webp':
      return 'image/webp';
    case 'pdf':
      return 'application/pdf';
    default:
      return 'application/octet-stream';
  }
}

class PanelNoteComponent implements Component {
  constructor(private readonly inner: Component) {}

  invalidate(): void {
    this.inner.invalidate();
  }

  render(width: number): string[] {
    return ['', ...this.inner.render(width)];
  }
}

function mapManagedUsageResult(
  raw: ManagedUsageResult | undefined,
): { readonly report?: ManagedUsageReport; readonly error?: string } {
  if (raw === undefined) return {};
  if (raw.kind === 'error') return { error: raw.message };
  const mapRow = (row: NonNullable<typeof raw.summary>) => ({
    name: row.name,
    window: row.window,
    used: row.used,
    limit: row.limit,
    resetAt: row.reset_at,
  });
  return {
    report: {
      summary: raw.summary === null ? null : mapRow(raw.summary),
      limits: raw.limits.map(mapRow),
      extraUsage:
        raw.extra_usage === null
          ? null
          : {
              balanceCents: raw.extra_usage.balance_cents,
              totalCents: raw.extra_usage.total_cents,
              monthlyChargeLimitEnabled: raw.extra_usage.monthly_charge_limit_enabled,
              monthlyChargeLimitCents: raw.extra_usage.monthly_charge_limit_cents,
              monthlyUsedCents: raw.extra_usage.monthly_used_cents,
              currency: raw.extra_usage.currency,
            },
    },
  };
}

function createOptions(input: DaemonTUIStartupInput): KimiTUIOptions {
  const permissionMode: PermissionMode = input.cliOptions.auto
    ? 'auto'
    : input.cliOptions.yolo
      ? 'yolo'
      : 'manual';
  return {
    initialAppState: {
      model: input.cliOptions.model ?? '',
      workDir: input.workDir,
      additionalDirs: [...(input.additionalDirs ?? [])],
      sessionId: '',
      permissionMode,
      planMode: input.cliOptions.plan,
      agentProfile: input.agentProfile,
      agentFiles: input.cliOptions.agentFiles,
      inputMode: 'prompt',
      thinkingEffort: input.cliOptions.thinking ?? 'off',
      contextUsage: 0,
      contextTokens: 0,
      maxContextTokens: 0,
      isCompacting: false,
      isReplaying: false,
      streamingPhase: 'idle',
      streamingStartTime: 0,
      stepRetry: null,
      theme: input.tuiConfig.theme,
      busySubmit: input.tuiConfig.busySubmit ?? 'send_now',
      mouse: input.tuiConfig.mouse,
      screenMode: input.tuiConfig.screenMode ?? 'main',
      showThinking: input.tuiConfig.showThinking ?? true,
      showTimestamps: input.tuiConfig.showTimestamps ?? false,
      version: input.version,
      editorCommand: input.tuiConfig.editorCommand,
      disablePasteBurst: input.tuiConfig.disablePasteBurst,
      renderLatex: input.tuiConfig.renderLatex,
      cacheExpiryHint: input.tuiConfig.cacheExpiryHint,
      notifications: input.tuiConfig.notifications,
      statusLine: input.tuiConfig.statusLine,
      availableModels: {},
      availableProviders: {},
      sessionTitle: null,
      goal: null,
      mcpServersSummary: null,
    },
    startup: {
      sessionFlag: input.cliOptions.session,
      continueLast: input.cliOptions.continue,
      yolo: input.cliOptions.yolo,
      auto: input.cliOptions.auto,
      plan: input.cliOptions.plan,
      model: input.cliOptions.model,
      thinking: input.cliOptions.thinking,
      agentProfile: input.agentProfile,
      agentFiles: input.cliOptions.agentFiles,
      startupNotice: input.startupNotice,
    },
  };
}

type StructuredMcpLocator =
  | { readonly source: 'global'; readonly name: string }
  | { readonly source: 'plugin'; readonly pluginId: string; readonly serverName: string };

function isStructuredMcpLocator(value: unknown): value is StructuredMcpLocator {
  if (value === null || typeof value !== 'object') return false;
  const obj = value as Record<string, unknown>;
  if (obj['source'] === 'global' && typeof obj['name'] === 'string' && obj['name'].length > 0) {
    return true;
  }
  if (
    obj['source'] === 'plugin' &&
    typeof obj['pluginId'] === 'string' &&
    obj['pluginId'].length > 0 &&
    typeof obj['serverName'] === 'string' &&
    obj['serverName'].length > 0
  ) {
    return true;
  }
  return false;
}

function formatMcpLocatorKey(locator: StructuredMcpLocator): string {
  return locator.source === 'global'
    ? `global:${locator.name}`
    : `plugin:${locator.pluginId}:${locator.serverName}`;
}

function canOAuthForAuthStatus(authStatus: string | undefined): boolean {
  return (
    authStatus === 'oauth-required' ||
    authStatus === 'oauth-expired' ||
    authStatus === 'oauth-authorized'
  );
}

function buildMcpDialogItems(
  servers: readonly { readonly name: string; readonly status: string; readonly toolCount?: number; readonly error?: string }[],
  capabilities: readonly unknown[] | undefined,
  authStatuses: readonly unknown[] | undefined,
): { readonly items: McpDialogItem[]; readonly locatorsByKey: Map<string, StructuredMcpLocator> } {
  const locatorsByKey = new Map<string, StructuredMcpLocator>();
  const liveByName = new Map(servers.map((s) => [s.name, s]));
  const authByName = new Map<string, string>();
  if (Array.isArray(authStatuses)) {
    for (const raw of authStatuses) {
      if (raw === null || typeof raw !== 'object') continue;
      const entry = raw as Record<string, unknown>;
      const name = typeof entry['name'] === 'string' ? entry['name'] : undefined;
      const authStatus = typeof entry['authStatus'] === 'string' ? entry['authStatus'] : undefined;
      if (name !== undefined && authStatus !== undefined) {
        authByName.set(name, authStatus);
      }
    }
  }

  if (Array.isArray(capabilities) && capabilities.length > 0) {
    const runtimeNameCounts = new Map<string, number>();
    for (const raw of capabilities) {
      if (raw === null || typeof raw !== 'object') continue;
      const rn = (raw as Record<string, unknown>)['runtimeName'];
      if (typeof rn === 'string') {
        runtimeNameCounts.set(rn, (runtimeNameCounts.get(rn) ?? 0) + 1);
      }
    }

    const items: McpDialogItem[] = [];
    for (const raw of capabilities) {
      if (raw === null || typeof raw !== 'object') continue;
      const cap = raw as Record<string, unknown>;
      const structuredLocator = isStructuredMcpLocator(cap['locator']) ? cap['locator'] : undefined;
      const locatorKey = structuredLocator
        ? formatMcpLocatorKey(structuredLocator)
        : typeof cap['runtimeName'] === 'string'
          ? cap['runtimeName']
          : String(items.length);
      if (structuredLocator !== undefined) {
        locatorsByKey.set(locatorKey, structuredLocator);
      }
      const runtimeName = typeof cap['runtimeName'] === 'string' ? cap['runtimeName'] : undefined;
      const displayName =
        structuredLocator?.source === 'plugin'
          ? `${structuredLocator.pluginId}/${structuredLocator.serverName}`
          : structuredLocator?.source === 'global'
            ? structuredLocator.name
            : (runtimeName ?? locatorKey);
      const origin = typeof cap['origin'] === 'string' ? cap['origin'] : 'global';
      const rawOverride = cap['override'];
      const override: 'on' | 'off' | 'inherit' =
        rawOverride === 'on' || rawOverride === 'off' || rawOverride === 'inherit'
          ? rawOverride
          : 'inherit';
      const capConnection = typeof cap['connection'] === 'string' ? cap['connection'] : undefined;
      // Only merge live runtime stats when the runtimeName uniquely identifies this entry
      // or the capability itself reports an active runtime connection.
      const uniqueRuntime = runtimeName !== undefined && runtimeNameCounts.get(runtimeName) === 1;
      const live =
        runtimeName !== undefined &&
        (uniqueRuntime || capConnection === 'connected' || capConnection === 'connecting' || capConnection === 'failed')
          ? liveByName.get(runtimeName)
          : undefined;
      const connection = capConnection ?? live?.status ?? 'unavailable';
      const authStatus =
        typeof cap['authStatus'] === 'string'
          ? cap['authStatus']
          : uniqueRuntime && runtimeName !== undefined
            ? authByName.get(runtimeName)
            : undefined;
      items.push({
        locator: locatorKey,
        runtimeName,
        displayName,
        origin,
        override,
        connection,
        authStatus,
        toolCount: live?.toolCount,
        error: (typeof cap['error'] === 'string' ? cap['error'] : undefined) ?? live?.error,
        canAuth: structuredLocator !== undefined && canOAuthForAuthStatus(authStatus),
        canReconnect:
          runtimeName !== undefined &&
          (uniqueRuntime || capConnection === 'connected' || capConnection === 'connecting' || capConnection === 'failed'),
      });
    }
    if (items.length > 0) return { items, locatorsByKey };
  }

  return {
    items: servers.map((server) => {
      const authStatus = authByName.get(server.name);
      return {
        locator: server.name,
        runtimeName: server.name,
        displayName: server.name,
        origin: 'session',
        override: 'inherit',
        connection: server.status,
        authStatus,
        toolCount: server.toolCount,
        error: server.error,
        canAuth: false,
        canReconnect: true,
      };
    }),
    locatorsByKey,
  };
}
