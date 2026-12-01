/**
 * `@kiki/klient` public surface — the transport-agnostic client facade
 * over the agent-core-v2 engine. Create a klient with one of the transport
 * entry points (`@kiki/klient/ipc` or `/memory`); everything
 * exported here behaves identically regardless of which one carried the
 * bytes.
 */

export type {
  CallOptions,
  EventSourceRef,
  IDisposable,
  KlientChannel,
  ScopeRef,
} from './core/channel.js';
export type { TerminalFacade, TerminalSignal, TerminalAttachResult, TerminalConnectionStatus } from './core/facade/terminal.js';
export type {
  NotificationHealth,
  NotificationErrorKind,
  NotificationCredentialCheck,
  NotificationGlobalSettings,
  NotificationInstance,
  NotificationChannel,
  NotificationCredentialSlot,
  NotificationSettings,
  NotificationProviderDescriptor,
  NotificationDelivery,
  HttpRestBinaryFile,
  HttpRestMediaOptions,
  HttpRestMediaReceipt,
  HttpRestMediaSink,
  HttpRestConfigPatch,
  HttpRestCronTask,
  HttpRestCronTaskDetail,
  HttpRestCreateCronTask,
  HttpRestUpdateCronTask,
  HttpRestCronTaskQuery,
  HttpRestFacade,
  HttpRestListSessionsQuery,
  HttpRestPluginMarketplaceEntry,
  HttpRestPluginMarketplaceResponse,
  HttpRestPreviewHostFileOptions,
  HttpRestPreviewHostFileResult,
  HttpRestRequestOptions,
  HttpRestSearchMessageHit,
  HttpRestSearchMessagesBody,
  HttpRestSearchMessagesResponse,
  HttpRestSessionArchive,
} from './core/facade/http-rest.js';
export type * from './core/facade/external-clients.js';
export type * from './core/facade/portable-spaces.js';
export { RPCError } from './core/errors.js';
export { KlientValidationError, type ValidationPhase } from './core/validation.js';
export {
  createKlientFromChannel,
  type AgentHandle,
  type Klient,
  type KlientOptions,
  type SessionHandle,
} from './core/klient.js';
export type { EventSubscription, KlientEvents } from './core/events/hub.js';
export type * from './contract/board/types.js';
export type { GlobalAgentPanelFacade, PersonaAvatarData } from './core/facade/global.js';
export { createPersonaAvatarData } from './core/facade/global.js';
export type { Caller, ScopedCaller, ScopedStreamCaller } from './core/facade/global.js';

export type {
  ConfigTargetLiteral,
  FileDownload,
  GlobalAuthFacade,
  GlobalConfigFacade,
  GlobalFacade,
  GlobalFilesFacade,
  GlobalFlagsFacade,
  GlobalHostFsFacade,
  GlobalThreadsFacade,
  GlobalKosongFacade,
  GlobalMcpFacade,
  GlobalPluginsFacade,
  GlobalPersonasFacade,
  GlobalBotsFacade,
  GlobalRoomsFacade,
  GlobalSessionsFacade,
  GlobalWorkspacesFacade,
  KlientEnvInfo,
  ModelCatalogItem,
  OAuthFlowSnapshot,
  OAuthFlowStart,
  OAuthLoginCancelResponse,
  OAuthLogoutResponse,
  OAuthMethodStatus,
  ProviderCatalogItem,
  RefreshProviderModelsOptions,
  RefreshProviderModelsResponse,
  SetDefaultModelResponse,
} from './core/facade/global.js';

export type {
  AnonymousProviderInput,
  GenerateEvent,
  GenerateInput,
  GenerateParams,
  ProviderAuth,
  ProviderInput,
  RequestIdentityPolicy,
} from './core/facade/kosong-types.js';

export type {
  SessionApprovalsFacade,
  SessionFacade,
  SessionInteractionsFacade,
  SessionQuestionsFacade,
  SessionRestoreOptions,
  SessionSkillsFacade,
  SessionStatus,
} from './core/facade/session.js';
export type {
  AgentCommandInfo,
  AgentContextData,
  ContextRebuildControl,
  ContextRebuildResult,
  ContextStrategy,
  ContextStrategyStatus,
  AgentFacade,
  AgentTaskInfo,
  McpServerEntry,
  McpSessionCapability,
  McpSessionOverride,
  PlanData,
  PromptLaunchResult,
  PromptWithSkillsInput,
  PromptWithSkillsResult,
  SkillActivationResult,
  SetModelResult,
  ShellCommandResult,
  ThinkingLevel,
  UsageStatus,
} from './core/facade/agent.js';

export type {
  CatalogChangedPayload,
  KlientEventName,
  KlientEventPayloads,
  SessionArchivedPayload,
  SessionMetaUpdatedPayload,
} from './contract/global/events.js';
export type { SessionEventPayloads } from './contract/session/events.js';
export type { SessionViewChannel, SessionViewChannelSubscription } from './core/channel.js';
export type { SessionCommandsFacade } from './core/facade/session-commands.js';
export type {
  SessionViewFacade,
  SessionViewSignal,
  SessionViewSubscribeInput,
  SessionViewSubscription,
  SessionViewTranscriptCatchUpInput,
  SessionViewTranscriptFacade,
  SessionViewTranscriptPageInput,
} from './core/facade/session-view.js';
export {
  sessionViewSignalSchema,
  sessionViewSubscribeInputSchema,
  sessionViewTranscriptCatchUpInputSchema,
  sessionViewTranscriptContentInputSchema,
  sessionViewTranscriptContentOutputSchema,
  sessionViewTranscriptPageInputSchema,
} from './contract/session/view.js';
export type { AgentEventPayloads } from './contract/agent/events.js';

// Wire types re-exported for consumer convenience (type-only; the engine is
// not pulled in at runtime for http consumers).
export type {
  SessionListQuery,
  SessionSummary,
} from '@kiki/agent-core-v2/app/sessionIndex/sessionIndex';
export type { Page } from '@kiki/agent-core-v2/persistence/interface/queryStore';
export type {
  Workspace,
  WorkspaceUpdate,
} from '@kiki/agent-core-v2/app/workspace/workspace';
export type {
  ConfigDiagnostic,
  ConfigInspectValue,
} from '@kiki/agent-core-v2/app/config/config';
export type { ProviderConfig } from '@kiki/agent-core-v2/kosong/provider/provider';
export type { AuthStatus } from '@kiki/agent-core-v2/app/auth/auth';
export type { ExperimentalFeatureState } from '@kiki/agent-core-v2/app/flag/flag';
export type {
  FsBrowseOptions,
  FsBrowseResponse,
  FsHomeResponse,
} from '@kiki/agent-core-v2/app/hostFolderBrowser/hostFolderBrowser';
export type { FileMeta } from '@kiki/agent-core-v2/app/file/fileService';
export type {
  PluginCommandDef,
  PluginInfo,
  PluginSummary,
  PluginUpdateStatus,
  ReloadSummary,
} from '@kiki/agent-core-v2/app/plugin/types';
export type {
  AgentMeta,
  SessionMeta,
  SessionMetaPatch,
} from '@kiki/agent-core-v2/session/sessionMetadata/sessionMetadata';
export type {
  ApprovalRequest,
  ApprovalResponse,
} from '@kiki/agent-core-v2/session/approval/approval';
export type {
  QuestionRequest,
  QuestionResult,
} from '@kiki/agent-core-v2/session/question/question';
export type {
  Interaction,
  InteractionKind,
} from '@kiki/agent-core-v2/session/interaction/interaction';
export type { SkillSummary } from '@kiki/agent-core-v2/app/skillCatalog/types';
export type {
  GlobalMcpServerConfig,
  McpManagedServer,
  McpServerAuthBeginResult,
  McpServerAuthState,
  McpServerAuthStatus,
  McpServerInspection,
  McpServerLocator,
  McpServerTestResult,
  McpServerTestTarget,
} from '@kiki/agent-core-v2/app/mcpManagement/mcpManagement';
export type { ContentPart } from '@kiki/agent-core-v2/kosong/contract/message';
export type { PermissionMode } from '@kiki/agent-core-v2/agent/permissionPolicy/types';
export type {
  ListThreadsInput,
  ListThreadsResult,
  ReadThreadInput,
  ReadThreadResult,
  SendThreadMessageInput,
  SendThreadMessageResult,
  ThreadActivity,
  ThreadRef,
  ThreadSummary,
  ThreadTurn,
  WaitThreadInput,
  WaitThreadResult,
  WaitThreadsInput,
  WaitThreadsResult,
} from '@kiki/agent-core-v2/app/threadCommunication/threadCommunication';
