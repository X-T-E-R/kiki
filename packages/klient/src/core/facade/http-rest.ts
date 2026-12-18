import type { GlobalBotsFacade, GlobalRoomsFacade } from './botRooms.js';
import type { PluginInfo, PluginSummary } from '@kiki/agent-core-v2/app/plugin/types';

import type {
  ActivateSkillRequest,
  ActivateSkillResult,
  ApprovalRequest,
  ArchiveSessionResponse,
  AuthSummary,
  ConfigResponse,
  CronRunResult,
  CronScriptExecution,
  CronTrigger,
  CronTriggerCheck,
  FsBrowseResponse,
  FsListRequest,
  FsListResponse,
  FsReadRequest,
  FsReadResponse,
  FsSearchResponse,
  GetTaskQuery,
  GoalSnapshot,
  GetCatalogProviderResponse,
  ListMcpServersResponse,
  CreateNamedAgentProfileRequest,
  ListNamedAgentProfilesQuery,
  ListNamedAgentProfilesResponse,
  ListShippedAgentProfilesResponse,
  ListSkillsResponse,
  ListTasksResponse,
  ListToolsResponse,
  ListSessionsQuery,
  Message,
  MetaResponse,
  NamedAgentProfile,
  PageResponse,
  PatchConfigRequest,
  ProbeProviderRequest,
  PromptItem,
  PromptSubmission,
  ProbeProviderResponse,
  PromptListResponse,
  RestoreSessionResponse,
  Session,
  SessionCreate,
  ShippedAgentProfile,
  Task,
  UpdateNamedAgentProfileRequest,
  UpdateSessionProfileRequest,
  PersonaAvatarData,
  PersonaCardFormat,
  PersonaDeleteResponse,
  PersonaImportPreview,
  PersonaImportResponse,
  PersonaPutInput,
  PersonaSnapshot,
  PersonaSummary,
  PluginModelCatalog,
} from '@kiki/protocol';
import type { UsageResponse, UsagePricingResponse, UsagePricingUpdate } from '@kiki/protocol';

export interface NotificationGlobalSettings {
  enabled: boolean;
  suppress_viewing_session: boolean;
  min_work_ms: number;
  work_stable_ms: number;
  question_delay_ms: number;
  quiet_hours?: { start: string; end: string; time_zone: string };
}

export type NotificationHealth = 'ok' | 'connection_failed' | 'unauthorized' | 'unknown';
export type NotificationErrorKind = 'auth' | 'forbidden' | 'not_found' | 'rate_limited' | 'transient' | 'too_long' | 'bad_format' | 'dependency_missing' | 'configuration' | 'protocol' | 'unknown';

export interface NotificationInstance {
  provider_id: string;
  enabled: boolean;
  revision: string;
  options: Record<string, unknown>;
  label?: string;
  health?: NotificationHealth;
}

export interface NotificationChannel {
  provider_instance_id: string;
  enabled: boolean;
  revision: string;
  target: Record<string, unknown>;
  directions: ['send'];
  scenes: { work_complete: boolean; question_pending: boolean };
  label?: string;
  health?: NotificationHealth;
}

export interface NotificationCredentialSlot {
  provider_id: string;
  provider_instance_id: string;
  purpose: string;
  env: string;
  configured: boolean;
}

export interface NotificationSettings {
  global: NotificationGlobalSettings;
  provider_instances: Record<string, NotificationInstance>;
  channels: Record<string, NotificationChannel>;
  credential_slots: Record<string, NotificationCredentialSlot>;
}

export interface NotificationProviderDescriptor {
  id: string;
  can_send: boolean;
  can_receive: boolean;
  status: 'available' | 'unverified' | 'dependency_missing';
  status_reason?: string;
  instance_fields: readonly { key: string; label: string; kind: 'text' | 'select' | 'secret' | 'number' | 'json'; required: boolean; options?: readonly string[]; purpose?: string }[];
  target_fields: readonly { key: string; label: string; kind: 'text' | 'number'; required: boolean }[];
}

export interface NotificationDelivery {
  delivery_id: string;
  channel_id: string;
  status: 'queued' | 'sending' | 'accepted_by_provider' | 'suppressed' | 'failed' | 'expired' | 'unknown' | 'cancelled';
  attempt: number;
  created_at: string;
  expires_at: string;
  result: { status: 'accepted' | 'suppressed' | 'failed' | 'unknown'; message_ids: string[]; retryable: boolean; error_kind?: NotificationErrorKind; diagnostic_code?: string } | null;
}

export interface NotificationCredentialCheck {
  result: 'ok' | 'failed' | 'requires_test_send';
  health: NotificationHealth;
  error_kind?: NotificationErrorKind;
}

export interface HttpRestManagedAdapterInstallation {
  readonly version: string;
  readonly integrity: string;
  readonly source: string;
  readonly install_id: string;
}

export interface HttpRestManagedAdapterStatus {
  readonly id: string;
  readonly release: {
    readonly package_name: string;
    readonly version: string;
    readonly integrity: string;
    readonly source: string;
    readonly entry: string;
  };
  readonly active?: HttpRestManagedAdapterInstallation;
  readonly previous?: HttpRestManagedAdapterInstallation;
  readonly phase: 'idle' | 'downloading' | 'verifying' | 'installing' | 'activating' | 'failed';
  readonly error?: string;
}

/** HTTP deadlines and cancellation remain active until the response body is consumed. */
export interface HttpRestRequestOptions {
  readonly signal?: AbortSignal;
  /** Zero disables the deadline; omission uses the channel default. */
  readonly timeoutMs?: number;
}

export interface HttpRestListSessionsQuery extends ListSessionsQuery {
  readonly workspace_id?: string;
}

export interface HttpRestSearchMessagesBody {
  readonly query: string;
  readonly mode?: 'terms' | 'literal';
  readonly op?: 'AND' | 'OR';
  readonly container?: { readonly session_id?: string; readonly agent_id?: string };
  readonly workspace_id?: string;
  readonly role?: 'user' | 'assistant' | 'tool' | 'title';
  readonly include_tool_output?: boolean;
  readonly start_time?: number;
  readonly end_time?: number;
  readonly sort?: 'score' | 'time_desc' | 'time_asc';
  readonly page_size?: number;
  readonly page_token?: string;
}

export interface HttpRestSearchMessageHit {
  readonly session_id: string;
  readonly workspace_id: string;
  readonly session_title: string;
  readonly agent_id: string;
  readonly role: 'user' | 'assistant' | 'tool' | 'title';
  readonly snippet: string;
  readonly time: number;
  readonly turn?: number;
  readonly step_id?: string;
  readonly score: number;
}

export interface HttpRestSearchMessagesResponse {
  readonly items: readonly HttpRestSearchMessageHit[];
  readonly has_more: boolean;
  readonly page_token?: string;
  readonly incomplete?: 'candidate_cap' | 'postings_budget' | 'deadline' | 'scan_budget';
  readonly coverage?: {
    readonly domain: 'full_text';
    readonly complete: boolean;
    readonly gaps: readonly string[];
    readonly scanned: { readonly bytes: number; readonly records: number };
  };
  readonly index_state: {
    readonly state: 'building' | 'ready' | 'readonly' | 'unavailable';
    readonly indexed_sessions: number;
    readonly total_sessions: number;
    readonly documents: number;
    readonly stale?: boolean;
    readonly degraded?: string;
    readonly reason?:
      | 'disabled'
      | 'indexer_backoff'
      | 'memory_budget'
      | 'wal_stuck'
      | 'disk_low'
      | 'corrupt_rebuilding'
      | 'sqlite_unavailable'
      | 'runtime_disabled';
  };
  readonly source: 'live' | 'index';
}

export interface HttpRestPluginMarketplaceEntry {
  readonly id: string;
  readonly tier: 'official' | 'curated' | 'third-party';
  readonly displayName: string;
  readonly description?: string;
  readonly homepage?: string;
  readonly icon?: string;
  readonly category?: string;
  readonly keywords?: readonly string[];
  readonly relevance?: {
    readonly cwd?: readonly string[];
    readonly fileGlobs?: readonly string[];
    readonly commands?: readonly string[];
    readonly dependencies?: readonly string[];
  };
  readonly version?: string;
  readonly source: string;
  readonly sha256?: string;
  readonly installed?: { readonly version?: string; readonly enabled: boolean };
  readonly updateAvailable?: boolean;
}

export interface HttpRestPluginMarketplaceResponse {
  readonly configured: boolean;
  readonly source?: string;
  readonly entries: readonly HttpRestPluginMarketplaceEntry[];
}

export interface HttpRestBinaryFile {
  readonly bytes: Uint8Array;
  readonly mime: string;
  readonly name?: string;
  readonly etag?: string;
  readonly notModified?: boolean;
}

export interface HttpRestPreviewHostFileOptions extends HttpRestRequestOptions {
  readonly ifNoneMatch?: string;
}

export interface HttpRestPreviewHostFileResult {
  readonly text: string;
  readonly truncated: boolean;
  readonly lossless: boolean;
  readonly etag?: string;
  readonly notModified?: boolean;
}

export interface HttpRestMediaOptions extends HttpRestRequestOptions {
  readonly ifNoneMatch?: string;
  readonly range?: string;
  readonly mediaType?: string;
  readonly maxBytes?: number;
}

export interface HttpRestMediaReceipt {
  readonly bytes: number;
  readonly mime: string;
  readonly name?: string;
  readonly etag?: string;
  readonly contentRange?: string;
  readonly totalBytes?: number;
  readonly notModified: boolean;
}

export type HttpRestMediaSink = (chunk: Uint8Array, progress: HttpRestMediaReceipt) => void | Promise<void>;

export interface HttpRestSessionArchive {
  readonly blob: Blob;
  readonly filename: string;
}

export interface HttpRestPersonaCardInput {
  readonly data: Uint8Array;
  readonly format?: PersonaCardFormat;
  readonly filename?: string;
}

export interface HttpRestPersonaImportInput extends HttpRestPersonaCardInput {
  readonly id?: string;
  readonly name?: string;
}

/**
 * Aggregated cron task wire shape from `GET /api/cron` (kap-server
 * `src/protocol/rest-cron.ts`; snake_case, not re-exported by `@kiki/protocol`).
 * Paused tasks carry `next_fire_at: null` and sort after live ones.
 */
export interface HttpRestCronTask {
  readonly id: string;
  readonly session_id: string | null;
  readonly workspace_id: string;
  readonly cron: string;
  readonly human_schedule: string;
  readonly prompt_preview: string;
  readonly next_fire_at: string | null;
  readonly recurring: boolean;
  /**
   * Effective delivery mode. Older hosts omit the field; absent then reads as
   * `idle`, the default a host applies on the task's next fire.
   */
  readonly delivery_mode?: import('@kiki/protocol').CronDeliveryMode;
  readonly paused: boolean;
  readonly age_days: number;
  readonly stale: boolean;
  readonly created_at: string;
  readonly last_fired_at: string | null;
  readonly trigger?: CronTrigger;
  readonly approved_script?: CronScriptExecution;
  readonly last_trigger_check?: CronTriggerCheck;
}

export interface HttpRestCronTaskDetail extends HttpRestCronTask {
  readonly prompt: string;
}

export interface HttpRestCreateCronTask {
  readonly session_id: string;
  readonly cron: string;
  readonly prompt: string;
  readonly recurring?: boolean;
  readonly delivery_mode?: import('@kiki/protocol').CronDeliveryMode;
  readonly trigger?: CronTrigger;
  readonly script_confirmation?: CronScriptExecution;
  readonly paused?: boolean;
}

export type HttpRestUpdateCronTask = Omit<Partial<Omit<HttpRestCreateCronTask, 'paused'>>, 'trigger'> & {
  readonly trigger?: CronTrigger | null;
};

/** `session_id` disambiguates a task id that exists in several sessions. */
export interface HttpRestCronTaskQuery {
  readonly session_id?: string;
  readonly page_size?: number;
  readonly offset?: number;
}

export type HttpRestConfigPatch = PatchConfigRequest & {
  readonly [key: string]: unknown;
};

/**
 * Typed KAP REST gaps that are intentionally HTTP-only. The transport owns
 * authentication, envelopes, cancellation, and deadlines; this surface has no
 * arbitrary URL or untyped request escape hatch.
 */
export interface HttpRestFacade {
  readonly decision: {
    probe(input: import('@kiki/protocol').DecisionConnectionProbeInput, options?: HttpRestRequestOptions): Promise<import('@kiki/protocol').DecisionConnectionProbeResult>;
    moveReviewerKey(input: import('@kiki/protocol').MoveReviewerKeyInput): Promise<import('@kiki/protocol').MoveReviewerKeyResult>;
  };
  readonly memory: {
    settings(query?: { workspace_id?: string }): Promise<import('@kiki/protocol').MemorySettingsResponse>;
    updateSettings(patch: import('@kiki/protocol').MemorySettingsPatch, query?: { workspace_id?: string }): Promise<import('@kiki/protocol').MemorySettingsResponse>;
    probe(input: { confirm_destination: string }, options?: HttpRestRequestOptions): Promise<import('@kiki/protocol').MemoryAdvisorProbeResult>;
    status(query: { session_id: string; agent_id?: string }): Promise<import('@kiki/protocol').MemoryAdvisorStatus | null>;
    gardenerScan(input?: import('@kiki/protocol').MemoryGardenerScanRequest, options?: HttpRestRequestOptions): Promise<import('@kiki/protocol').MemoryGardenerScanResponse>;
    gardenerPropose(input: import('@kiki/protocol').MemoryGardenerProposeRequest, options?: HttpRestRequestOptions): Promise<import('@kiki/protocol').MemoryGardenerProposeResponse>;
  };
  readonly outputLayer: import('./output-layer.js').OutputLayerFacade;
  readonly externalClients: import('./external-clients.js').ExternalClientsFacade;
  readonly webAccess: import('./web-access.js').WebAccessFacade;
  readonly connections: import('./connections.js').ConnectionsFacade;
  readonly mesh: import('./mesh.js').MeshFacade;
  readonly sync: import('./sync.js').SyncFacade;
  readonly threadBridges: import('./thread-bridges.js').ThreadBridgesFacade;
  readonly usageExport: import('./usage-export.js').UsageExportFacade;
  readonly providerQuotas: import('./provider-quota.js').ProviderQuotaFacade;
  readonly portableSpaces: import('./portable-spaces.js').PortableSpacesFacade;
  readonly personalSync: import('./personal-sync.js').PersonalSyncFacade;
  healthz(baseUrlOverride?: string): Promise<boolean>;
  meta(options?: HttpRestRequestOptions): Promise<MetaResponse & { readonly experimental_flags?: Record<string, boolean> }>;
  renewLease(body: { readonly lease_id?: string }): Promise<{
    readonly lease_id: string;
    readonly expires_at: number;
  } | undefined>;
  usage(query: Record<string, string | readonly string[] | number | boolean | undefined>, options?: HttpRestRequestOptions): Promise<UsageResponse>;
  sessionUsageAccounting(sessionId: string, options?: HttpRestRequestOptions): Promise<import('@kiki/protocol').UsageAccountingSnapshot>;
  requestGovernance(): Promise<import('@kiki/protocol').RequestGovernanceSnapshot>;
  agentActivity(): Promise<import('@kiki/protocol').AgentActivitySnapshot>;
  readonly usageRescan: {
    status(): Promise<import('@kiki/protocol').UsageRescanStatus>;
    start(): Promise<import('@kiki/protocol').UsageRescanStatus>;
  };
  readonly usagePricing: {
    get(models?: readonly string[]): Promise<UsagePricingResponse>;
    set(update: UsagePricingUpdate): Promise<UsagePricingResponse>;
  };

  readonly shortcuts: {
    read(platform: import('@kiki/protocol').ShortcutPlatform): Promise<import('@kiki/protocol').ShortcutResponse>;
    write(platform: import('@kiki/protocol').ShortcutPlatform, preferences: import('@kiki/protocol').ShortcutPreferences): Promise<import('@kiki/protocol').ShortcutResponse>;
    reset(platform: import('@kiki/protocol').ShortcutPlatform, target?: { platform?: import('@kiki/protocol').ShortcutPlatform; action?: import('@kiki/protocol').ShortcutAction }): Promise<import('@kiki/protocol').ShortcutResponse>;
  };

  readonly browser: {
    setupPresets(): Promise<import('@kiki/protocol').BrowserSetupList>;
    setupStatus(preset: import('@kiki/protocol').BrowserPresetId): Promise<import('@kiki/protocol').BrowserSetupStatus>;
    prepare(preset: import('@kiki/protocol').BrowserPresetId, input: import('@kiki/protocol').BrowserSetupPrepareInput): Promise<import('@kiki/protocol').BrowserSetupStatus>;
    connectPreset(preset: import('@kiki/protocol').BrowserPresetId, input?: import('@kiki/protocol').BrowserSetupConnectInput): Promise<import('@kiki/protocol').BrowserSetupStatus>;
    openPreset(preset: import('@kiki/protocol').BrowserPresetId, input?: import('@kiki/protocol').BrowserSetupOpenInput): Promise<import('@kiki/protocol').BrowserSetupStatus>;
    updatePreset(preset: import('@kiki/protocol').BrowserPresetId, input?: import('@kiki/protocol').BrowserSetupUpdateInput): Promise<import('@kiki/protocol').BrowserSetupStatus>;
    createShortcut(preset: import('@kiki/protocol').BrowserPresetId, input?: import('@kiki/protocol').BrowserSetupShortcutInput): Promise<import('@kiki/protocol').BrowserSetupStatus>;
    cancelSetup(preset: import('@kiki/protocol').BrowserPresetId): Promise<import('@kiki/protocol').BrowserSetupStatus>;
    list(): Promise<import('@kiki/protocol').BrowserControlList>;
    /** Writes `browser_control` through POST /config. `enabled` is the existing native_browser flag. */
    saveSettings(patch: import('@kiki/protocol').BrowserControlSettingsPatch): Promise<import('@kiki/protocol').ConfigResponse>;
    upsert(id: string, input: import('@kiki/protocol').BrowserConnectionInput): Promise<{ readonly connection: import('@kiki/protocol').BrowserConnection }>;
    remove(id: string): Promise<{ readonly removed: true }>;
    setDefault(browser?: string): Promise<{ readonly browser?: string }>;
    status(id: string): Promise<import('@kiki/protocol').BrowserStatus>;
    tabs(id: string): Promise<import('@kiki/protocol').BrowserTabsResponse>;
    catalog(id: string, options?: { includeSchema?: boolean }): Promise<import('@kiki/protocol').BrowserCatalogResponse>;
    check(id: string): Promise<import('@kiki/protocol').BrowserStatus>;
    connect(id: string): Promise<import('@kiki/protocol').BrowserStatus>;
    disconnect(id: string): Promise<import('@kiki/protocol').BrowserStatus>;
  };

  readonly ssh: {
    list(workspaceId?: string): Promise<{
      readonly hosts: readonly import('@kiki/protocol').SshHost[];
      readonly statuses?: Readonly<Record<string, import('@kiki/protocol').SshHostStatus>>;
    }>;
    discover(): Promise<{ readonly hosts: readonly import('@kiki/protocol').SshHost[] }>;
    upsert(id: string, host: import('@kiki/protocol').SshHostInput, workspaceId?: string): Promise<{ readonly host: import('@kiki/protocol').SshHost }>;
    remove(id: string, workspaceId?: string): Promise<{ readonly removed: true }>;
    configSync(): Promise<import('@kiki/protocol').SshConfigSyncSettings>;
    setConfigSync(enabled: boolean): Promise<import('@kiki/protocol').SshConfigSyncSettings>;
    hostKeys(id: string, workspaceId?: string): Promise<import('@kiki/protocol').SshHostKeys>;
    connectionApproval(): Promise<{ readonly enabled: boolean }>;
    setConnectionApproval(enabled: boolean): Promise<{ readonly enabled: boolean }>;
    writeBack(id: string, workspaceId?: string): Promise<{ readonly written: true }>;
    status(id: string, workspaceId?: string): Promise<import('@kiki/protocol').SshHostStatus>;
    disconnect(id: string, workspaceId?: string): Promise<{ readonly disconnected: true }>;
    sessionHosts(sessionId: string): Promise<import('@kiki/protocol').SshSessionHostsResponse>;
    addSessionHost(sessionId: string, hostId: string): Promise<{ readonly host: import('@kiki/protocol').SshHost }>;
    removeSessionHost(sessionId: string, hostId: string): Promise<{ readonly removed: true }>;
    submitApproval(sessionId: string, approvalId: string, body: import('@kiki/protocol').SshApprovalSubmit): Promise<{ readonly resolved: true }>;
    copySharedCredentialsToIsolated(body: import('@kiki/protocol').CopySharedSshCredentialsRequest): Promise<import('@kiki/protocol').CopySharedSshCredentialsResponse>;
  };

  readonly worktrees: {
    list(query?: { readonly workspace_id?: string; readonly state?: import('@kiki/protocol').WorktreeRecord['state'] }): Promise<{ readonly worktrees: readonly import('@kiki/protocol').WorktreeRecord[] }>;
    get(id: string): Promise<import('@kiki/protocol').WorktreeRecord>;
    inspect(id: string): Promise<import('@kiki/protocol').WorktreeInspection>;
    remove(id: string, body?: import('@kiki/protocol').WorktreeRemoveRequest): Promise<{ readonly outcome: import('@kiki/protocol').WorktreeRemovalOutcome }>;
    gc(dryRun: boolean): Promise<{ readonly candidates: readonly { readonly id: string; readonly outcome: import('@kiki/protocol').WorktreeRemovalOutcome }[] }>;
  };

  readonly sessions: {
    list(query?: HttpRestListSessionsQuery, options?: HttpRestRequestOptions): Promise<import('@kiki/protocol').ListSessionsResponse>;
    listEphemeral(query?: Pick<HttpRestListSessionsQuery, 'before_id' | 'page_size' | 'workspace_id' | 'persona'>): Promise<import('@kiki/protocol').ListEphemeralSessionsResponse>;
    create(body: SessionCreate): Promise<Session>;
    creationStatus(creationId: string, options?: HttpRestRequestOptions): Promise<import('@kiki/protocol').SessionCreationStatus>;
    saveEphemeral(sessionId: string): Promise<import('@kiki/protocol').SaveEphemeralSessionResponse>;
    endEphemeral(sessionId: string, body?: { readonly worktree?: 'keep' | 'remove' }): Promise<import('@kiki/protocol').EndEphemeralSessionResponse>;
    compact(sessionId: string, body?: import('@kiki/protocol').CompactSessionRequest): Promise<import('@kiki/protocol').CompactSessionResponse>;
    getAutoCompact(sessionId: string, agentId: string): Promise<import('@kiki/protocol').AutoCompactStatus>;
    setAutoCompact(sessionId: string, agentId: string, input: import('@kiki/protocol').AutoCompactWrite): Promise<import('@kiki/protocol').AutoCompactWriteResult>;
    inspectHooks(sessionId: string, agentId: string): Promise<import('@kiki/protocol').AgentHooksInspect>;
    undo(sessionId: string, body?: Partial<import('@kiki/protocol').UndoSessionRequest>): Promise<import('@kiki/protocol').UndoSessionResponse>;
    updateProfile(sessionId: string, body: UpdateSessionProfileRequest): Promise<Session>;
    move(sessionId: string, body: import('@kiki/protocol').MoveSessionRequest): Promise<import('@kiki/protocol').MoveSessionResponse>;
    getPersonaSettings(sessionId: string): Promise<import('@kiki/protocol').SessionPersonaSettings>;
    applyPersonaSettings(sessionId: string, input?: import('@kiki/protocol').ApplyPersonaSettingsRequest): Promise<import('@kiki/protocol').SessionPersonaSettings>;
    archive(sessionId: string, options?: import('@kiki/protocol').ArchiveSessionRequest): Promise<ArchiveSessionResponse>;
    restore(sessionId: string): Promise<RestoreSessionResponse>;
    recover(sessionId: string, body?: import('@kiki/protocol').RecoverSessionRequest): Promise<import('@kiki/protocol').RecoverSessionResponse>;
    detachGroup(sessionId: string, options?: HttpRestRequestOptions): Promise<import('@kiki/protocol').DetachSessionGroupResponse>;
    deleteArchived(sessionId: string, options?: import('@kiki/protocol').DeleteArchivedSessionRequest): Promise<import('@kiki/protocol').DeleteArchivedSessionsResponse>;
    deleteAllArchived(): Promise<import('@kiki/protocol').DeleteArchivedSessionsResponse>;
    goal(sessionId: string): Promise<GoalSnapshot | null>;
    listMessages(
      sessionId: string,
      query?: { readonly before_id?: string; readonly page_size?: number },
    ): Promise<PageResponse<Message>>;
    listPrompts(sessionId: string, query?: { readonly admission?: 'durable'; readonly agent_id?: string; readonly cursor?: string; readonly observe?: true }): Promise<PromptListResponse>;
    getPrompt(sessionId: string, promptId: string, query?: { readonly admission?: 'durable'; readonly agent_id?: string }): Promise<PromptItem>;
    resumePrompt(sessionId: string, promptId: string, body: PromptSubmission, query?: { readonly agent_id?: string }): Promise<PromptItem>;
    listApprovals(sessionId: string): Promise<ApprovalRequest[]>;
    listQuestions(sessionId: string): Promise<import('@kiki/protocol').QuestionRequest[]>;
    listTasks(sessionId: string, query?: { readonly status?: import('@kiki/protocol').TaskStatus; readonly page_size?: number; readonly offset?: number }): Promise<ListTasksResponse>;
    /** Read-only, incremental whole-session metadata. Drain next_page_token before interpreting coverage as complete. */
    listAgentTasks(sessionId: string, query?: import('../../contract/session/agent-tasks.js').ListAgentTasksQuery, options?: HttpRestRequestOptions): Promise<import('../../contract/session/agent-tasks.js').ListAgentTasksResponse>;
    listSubagents(sessionId: string, query?: import('@kiki/protocol').SessionSubagentsQuery, options?: HttpRestRequestOptions): Promise<import('@kiki/protocol').SessionSubagentsResponse>;
    getTask(sessionId: string, taskId: string, query?: GetTaskQuery): Promise<Task>;
    listSkills(sessionId: string): Promise<ListSkillsResponse>;
    activateSkill(
      sessionId: string,
      skillName: string,
      body?: ActivateSkillRequest,
    ): Promise<ActivateSkillResult>;
    fsSearch(
      sessionId: string,
      body: Partial<import('@kiki/protocol').FsSearchRequest> & { readonly query: string },
      options?: HttpRestRequestOptions,
    ): Promise<FsSearchResponse>;
    fsList(
      sessionId: string,
      body?: Partial<FsListRequest>,
      options?: HttpRestRequestOptions,
    ): Promise<FsListResponse>;
    fsRead(
      sessionId: string,
      body: Partial<FsReadRequest> & { readonly path: string },
      options?: HttpRestRequestOptions,
    ): Promise<FsReadResponse>;
    media(sessionId: string, fileId: string, options?: HttpRestMediaOptions): Promise<HttpRestBinaryFile>;
    mediaPreview(sessionId: string, fileId: string, options?: HttpRestMediaOptions): Promise<HttpRestBinaryFile>;
    downloadMedia(sessionId: string, fileId: string, sink: HttpRestMediaSink, options?: HttpRestMediaOptions): Promise<HttpRestMediaReceipt>;
    /** Canonical session audio or video. `url` is a bearer-free Range resource; close it when the element is done. */
    openMediaPlayback(sessionId: string, fileId: string, options?: HttpRestRequestOptions): Promise<import('../../contract/session/media-playback.js').SessionMediaPlayback>;
    closeMediaPlayback(previewId: string, options?: HttpRestRequestOptions): Promise<void>;
    export(sessionId: string): Promise<HttpRestSessionArchive>;
  };

  readonly sidebar: {
    list(
      query?: import('@kiki/protocol').SidebarSessionsQuery,
      options?: HttpRestRequestOptions,
    ): Promise<import('@kiki/protocol').SidebarSessionsPage>;
    groupMembers(
      groupId: string,
      query?: import('@kiki/protocol').SidebarGroupMembersQuery,
      options?: HttpRestRequestOptions,
    ): Promise<import('@kiki/protocol').SidebarGroupMembersResponse>;
    resolveUnits(
      body: import('@kiki/protocol').ResolveSidebarUnitsRequest,
      options?: HttpRestRequestOptions,
    ): Promise<import('@kiki/protocol').ResolveSidebarUnitsResponse>;
  };

  readonly bots: GlobalBotsFacade;
  readonly rooms: GlobalRoomsFacade;
  readonly personas: {
    list(options?: { readonly includeArchived?: boolean }): Promise<readonly PersonaSummary[]>;
    sessionHeads(query?: import('@kiki/protocol').PersonaSessionHeadsQuery, options?: HttpRestRequestOptions): Promise<import('@kiki/protocol').PersonaSessionHeadsResponse>;
    get(id: string): Promise<PersonaSnapshot>;
    ensureHome(id: string): Promise<{ readonly homeSessionId: string }>;
    setHome(id: string, sessionId: string): Promise<import('@kiki/protocol').PersonaState>;
    updateState(id: string, input: import('@kiki/protocol').PersonaStateUpdate): Promise<import('@kiki/protocol').PersonaState>;
    put(input: PersonaPutInput): Promise<PersonaSnapshot>;
    duplicate(id: string, options?: { readonly id?: string; readonly name?: string }): Promise<PersonaSnapshot>;
    archive(id: string, archived?: boolean): Promise<{ readonly version: 1; readonly archived: boolean }>;
    delete(id: string, options?: { readonly expectedRevision?: string }): Promise<PersonaDeleteResponse>;
    previewImport(input: HttpRestPersonaCardInput): Promise<PersonaImportPreview>;
    importCard(input: HttpRestPersonaImportInput): Promise<PersonaImportResponse>;
    exportCard(id: string, format: PersonaCardFormat, options?: HttpRestRequestOptions & { readonly includeMemory?: boolean }): Promise<HttpRestBinaryFile>;
    getAvatar(id: string, options?: HttpRestRequestOptions): Promise<HttpRestBinaryFile>;
    putAvatar(id: string, data: Uint8Array, mimeType?: string, shape?: import('@kiki/protocol').PersonaAvatarShape): Promise<import('@kiki/protocol').PersonaAvatarUploadResponse>;
    deleteAvatar(id: string): Promise<import('@kiki/protocol').PersonaAvatarDeleteResponse>;
    avatar(input: { readonly id: string; readonly name: string; readonly avatarMime?: string; readonly avatarShape?: import('@kiki/protocol').PersonaAvatarShape }): PersonaAvatarData;
  };

  readonly skills: {
    /** Read global skills, or a disposable directory snapshot for an absolute cwd, without registering a workspace or creating a session. */
    list(cwd?: string): Promise<ListSkillsResponse>;
    readBuiltinContent(name: string, options?: HttpRestRequestOptions): Promise<import('@kiki/protocol').BuiltinSkillContentResponse>;
    previewHostInstall(host: 'claude' | 'codex' | 'grok' | 'agents', skill: 'kiki-as-subagent' | 'kiki-ops'): Promise<{ readonly skill: string; readonly host: string; readonly directory: string; readonly path: string; readonly overwrites: boolean; readonly revision: string }>;
    installHost(host: 'claude' | 'codex' | 'grok' | 'agents', skill: 'kiki-as-subagent' | 'kiki-ops', revision: string): Promise<{ readonly skill: string; readonly host: string; readonly directory: string; readonly path: string; readonly overwrites: boolean; readonly revision: string }>;
  };

  /** GUI skin files in the server's Kiki themes directory. Read-only by design. */
  readonly skins: {
    list(): Promise<import('@kiki/protocol').ListSkinsResponse>;
    get(skinId: string): Promise<import('@kiki/protocol').GetSkinResponse>;
  };

  readonly workspaces: {
    list(): Promise<import('@kiki/protocol').ListWorkspacesResponse>;
    listCatalog(opts?: { readonly includeTrust?: boolean }, options?: HttpRestRequestOptions): Promise<import('@kiki/protocol').ListWorkspaceCatalogResponse>;
    detail(workspaceId: string): Promise<import('@kiki/protocol').Workspace>;
    inspect(root: string): Promise<import('@kiki/protocol').InspectWorkspaceResponse>;
    rename(workspaceId: string, name: string): Promise<import('@kiki/protocol').Workspace>;
    setPinned(workspaceId: string, pinned: boolean): Promise<import('@kiki/protocol').Workspace>;
    /**
     * Metadata-only rename/pin: `PATCH /workspaces/{id}?view=catalog` answers the
     * catalog entry, so the server skips the session-count and git probes that
     * the default full-workspace PATCH pays for. The body is the same
     * `{ name?, pinned? }` patch as `rename`/`setPinned`.
     */
    updateCatalog(
      workspaceId: string,
      input: import('@kiki/protocol').WorkspaceUpdate,
    ): Promise<import('@kiki/protocol').WorkspaceCatalogEntry>;
    trust(workspaceId: string): Promise<{ readonly trusted: boolean }>;
    setTrust(workspaceId: string, trusted: boolean): Promise<{ readonly trusted: boolean }>;
    remove(workspaceId: string): Promise<{ readonly deleted: true }>;
    listSkills(workspaceId: string): Promise<ListSkillsResponse>;
    getTrust(workspaceId: string): Promise<import('@kiki/protocol').WorkspaceTrustResponse>;
    untrust(workspaceId: string): Promise<import('@kiki/protocol').WorkspaceTrustResponse>;
  };

  readonly homes: {
    presets(): Promise<import('@kiki/protocol').SpacePresetsResponse>;
    list(): Promise<import('@kiki/protocol').ListSpacesResponse>;
    detail(id: string): Promise<import('@kiki/protocol').SpaceDetail>;
    preferences(id: string): Promise<Pick<import('@kiki/protocol').SpaceDetail, 'preferences' | 'preference_authority'>>;
    preview(id: string, body: import('@kiki/protocol').SpacePlanRequest): Promise<import('@kiki/protocol').SpacePreview>;
    apply(id: string, body: import('@kiki/protocol').SpaceApplyRequest): Promise<import('@kiki/protocol').SpaceMutationResponse>;
    undo(id: string, undoId: string): Promise<import('@kiki/protocol').SpaceMutationResponse>;
    importPreferences(id: string, body: import('@kiki/protocol').SpacePreferenceImport): Promise<import('@kiki/protocol').SpacePreferenceImportResponse>;
    create(body: import('@kiki/protocol').CreateSpaceRequest): Promise<import('@kiki/protocol').SpaceRecord>;
    inspect(body: import('@kiki/protocol').AttachSpaceRequest): Promise<import('@kiki/protocol').InspectSpacePathResponse>;
    attach(body: import('@kiki/protocol').AttachSpaceRequest): Promise<import('@kiki/protocol').SpaceRecord>;
    sshCopyCandidates(id: string): Promise<import('@kiki/protocol').SshCopyCandidatesResponse>;
    update(id: string, body: import('@kiki/protocol').UpdateSpaceRequest): Promise<import('@kiki/protocol').UpdateSpaceResponse>;
    remove(id: string): Promise<import('@kiki/protocol').ListSpacesResponse>;
    erase(id: string, body: import('@kiki/protocol').DeleteSpaceRequest): Promise<import('@kiki/protocol').ListSpacesResponse>;
  };

  readonly config: {
    get(): Promise<ConfigResponse>;
    patch(body: HttpRestConfigPatch): Promise<ConfigResponse>;
    removeOverride(body: import('@kiki/protocol').RemoveSpaceConfigOverrideRequest): Promise<ConfigResponse>;
    previewModelGenerationMigration(): Promise<import('@kiki/protocol').ModelGenerationMigrationPreviewResponse>;
    applyModelGenerationMigration(revision: string): Promise<import('@kiki/protocol').ModelGenerationMigrationApplyResponse>;
    restoreModelGenerationMigration(backupKey: string, revision: string): Promise<import('@kiki/protocol').ModelGenerationMigrationRestoreResponse>;
  };

  readonly catalog: {
    list(options?: HttpRestRequestOptions): Promise<import('@kiki/protocol').ListCatalogProvidersResponse>;
    provider(providerId: string): Promise<GetCatalogProviderResponse>;
    importProvider(input: { catalog_id: string; id?: string; api_key?: string; base_url?: string }, options?: HttpRestRequestOptions): Promise<import('@kiki/protocol').ImportCatalogProviderResponse>;
    importRegistry(input: { url: string; api_key?: string }, options?: HttpRestRequestOptions): Promise<import('@kiki/protocol').ImportCustomRegistryResponse>;
  };

  readonly oauth: {
    usage(provider?: string, options?: HttpRestRequestOptions): Promise<import('@kiki/protocol').ManagedUsageResult>;
  };

  readonly providers: {
    /** Test unsaved connection fields without writing configuration or discovery state. */
    probe(draft: ProbeProviderRequest, options?: HttpRestRequestOptions): Promise<ProbeProviderResponse>;
    /** One real inference request against a saved provider; the result is persisted without secrets. */
    test(providerId: string, options?: HttpRestRequestOptions): Promise<import('@kiki/protocol').ProviderConnectionTestResult>;
    health(): Promise<import('@kiki/protocol').ListProviderHealthResponse>;
  };

  readonly nbSearch: {
    capabilities(): Promise<import('@kiki/protocol').NbSearchCapabilities>;
    test(options?: HttpRestRequestOptions): Promise<import('@kiki/protocol').NbSearchTestStatus>;
    probe(input: import('@kiki/protocol').NbSearchProbeRequest, options?: HttpRestRequestOptions): Promise<import('@kiki/protocol').NbSearchProbeResult>;
    /** User-requested only; cold/expired caches may make remote usage calls. Never needed to save settings. */
    keyUsage(instanceId: string, refresh?: boolean, options?: HttpRestRequestOptions): Promise<import('@kiki/protocol').NbSearchKeyUsageView>;
    readCredential(instanceId: string, reveal: boolean): Promise<import('@kiki/protocol').NbSearchManagedCredentialView>;
    writeCredential(instanceId: string, value: string | null, expectedVersion: string, expectedBinding: string): Promise<import('@kiki/protocol').NbSearchManagedCredentialView>;
  };

  /** `/request-identity/*`: identity profiles, client release tracks, usage and recent requests. Mutations return the full catalog. */
  readonly requestIdentity: {
    get(): Promise<import('@kiki/protocol').RequestIdentityCatalog>;
    preview(body: import('@kiki/protocol').RequestIdentityPreviewRequest): Promise<import('@kiki/protocol').RequestIdentityPreview>;
    duplicateProfile(from: string, label?: string): Promise<import('@kiki/protocol').RequestIdentityCatalog>;
    updateProfile(id: string, draft: import('@kiki/protocol').RequestIdentityProfileDraft): Promise<import('@kiki/protocol').RequestIdentityCatalog>;
    deleteProfile(id: string): Promise<import('@kiki/protocol').RequestIdentityCatalog>;
    checkTrack(track: import('@kiki/protocol').RequestIdentityTrackId, source: import('@kiki/protocol').RequestIdentityUpdateSource): Promise<import('@kiki/protocol').RequestIdentityCatalog>;
    applyTrack(track: import('@kiki/protocol').RequestIdentityTrackId, version: string): Promise<import('@kiki/protocol').RequestIdentityCatalog>;
    trackAction(track: import('@kiki/protocol').RequestIdentityTrackId, action: 'dismiss' | 'rollback' | 'reset'): Promise<import('@kiki/protocol').RequestIdentityCatalog>;
    pinTrack(track: import('@kiki/protocol').RequestIdentityTrackId, pinned: boolean): Promise<import('@kiki/protocol').RequestIdentityCatalog>;
    setManifestUrl(url: string | null): Promise<import('@kiki/protocol').RequestIdentityCatalog>;
  };

  readonly notifications: {
    listCompletions(): Promise<readonly { session_id: string; episode_id: string; completed_at: number }[]>;
    getSettings(): Promise<NotificationSettings>;
    updateSettings(settings: NotificationGlobalSettings): Promise<NotificationSettings>;
    listProviders(): Promise<readonly NotificationProviderDescriptor[]>;
    upsertInstance(id: string, instance: NotificationInstance, slots: Record<string, Omit<NotificationCredentialSlot, 'configured'>>): Promise<NotificationSettings>;
    deleteInstance(id: string): Promise<NotificationSettings>;
    upsertChannel(id: string, channel: NotificationChannel): Promise<NotificationSettings>;
    deleteChannel(id: string): Promise<NotificationSettings>;
    setCredential(slotId: string, value: string | null): Promise<{ configured: boolean }>;
    checkCredential(instanceId: string): Promise<NotificationCredentialCheck>;
    sendTest(channelId: string): Promise<NotificationDelivery>;
    listDeliveries(channelId?: string): Promise<readonly NotificationDelivery[]>;
  };

  readonly imSessions: {
    snapshot(): Promise<import('@kiki/protocol').ImSessionSnapshot>;
    catalog(): Promise<import('@kiki/protocol').ImCatalog>;
    setupCatalog(): Promise<import('@kiki/protocol').ImSetupCatalog>;
    setup(input: import('@kiki/protocol').ImSetupRequest): Promise<import('@kiki/protocol').ImSetupResult>;
    setPolicy(policy: import('@kiki/protocol').ImPolicy): Promise<import('@kiki/protocol').ImSessionSnapshot>;
    patchPolicy(policy: Partial<Omit<import('@kiki/protocol').ImPolicy, 'coalesce_window_ms'>> & { coalesce_window_ms?: number | null }): Promise<import('@kiki/protocol').ImSessionSnapshot>;
    paste(text: string, instanceId?: string): Promise<import('@kiki/protocol').ImPasteResult>;
    check(instanceId: string): Promise<import('@kiki/protocol').ImCheckResult>;
    listen(instanceId: string, listening: boolean): Promise<import('@kiki/protocol').ImSessionSnapshot>;
    removeInstance(instanceId: string): Promise<import('@kiki/protocol').ImSessionSnapshot>;
    confirm(discoveryId: string, body: import('@kiki/protocol').ImConfirmRequest): Promise<import('@kiki/protocol').ImSessionSnapshot>;
    dismiss(discoveryId: string): Promise<import('@kiki/protocol').ImSessionSnapshot>;
    updateBinding(id: string, patch: import('@kiki/protocol').ImBindingPatch): Promise<import('@kiki/protocol').ImSessionSnapshot>;
    removeBinding(id: string): Promise<import('@kiki/protocol').ImSessionSnapshot>;
    testBinding(id: string): Promise<import('@kiki/protocol').ImBindingTestResult>;
    /** Output catalog with real media capabilities; only enabled channels with `bound !== false` join this thread's default fan-out. */
    channelViews(sessionId: string): Promise<import('@kiki/protocol').ImTargetChannels>;
    /** The internal conversation view stays enabled; disabling it is rejected. */
    setInternalChannel(sessionId: string, enabled: boolean): Promise<{ readonly enabled: boolean }>;
    setNotificationChannel(sessionId: string, channelId: string, enabled: boolean): Promise<import('@kiki/protocol').ImTargetChannels>;
    removeNotificationChannel(sessionId: string, channelId: string): Promise<import('@kiki/protocol').ImTargetChannels>;
    startWechatQr(): Promise<{ readonly login_id: string; readonly image: string }>;
    pollWechatQr(id: string, verifyCode?: string): Promise<{ readonly status: string; readonly provider_instance_id?: string; readonly account_id?: string }>;
    cancelWechatQr(id: string): Promise<Record<string, never>>;
  };

  readonly secrets: {
    /** Explicit, authenticated reveal of one secret value; bulk reads stay redacted. */
    reveal(ref: import('@kiki/protocol').SecretRef): Promise<import('@kiki/protocol').RevealedSecret>;
  };

  readonly executors: {
    discover(options?: HttpRestRequestOptions): Promise<import('@kiki/protocol').ExecutorDiscoveryResponse>;
    list(): Promise<import('@kiki/protocol').ListExecutorsResponse>;
    listAccountSources(executorId: string, options?: HttpRestRequestOptions): Promise<import('@kiki/protocol').ExecutorAccountSourcesResponse>;
    listAccounts(executorId: string, source: string, options?: HttpRestRequestOptions): Promise<import('@kiki/protocol').ExecutorAccountsResponse>;
    listInstallations(options?: HttpRestRequestOptions): Promise<{ readonly items: readonly HttpRestManagedAdapterStatus[] }>;
    install(executorId: string, options?: HttpRestRequestOptions): Promise<HttpRestManagedAdapterStatus>;
    rollback(executorId: string, options?: HttpRestRequestOptions): Promise<HttpRestManagedAdapterStatus>;
    getModels(executorId: string, options?: HttpRestRequestOptions): Promise<import('@kiki/protocol').GetExecutorModelsResponse>;
    refreshModels(executorId: string, options?: HttpRestRequestOptions): Promise<import('@kiki/protocol').RefreshExecutorModelsResponse>;
    listLocalSessions(executorId: string, query?: { readonly limit?: number }, options?: HttpRestRequestOptions): Promise<import('@kiki/protocol').LocalSessionDirectory>;
    getLocalSession(executorId: string, localSessionId: string, options?: HttpRestRequestOptions): Promise<import('@kiki/protocol').LocalSessionDetail>;
    /** Attaches without sending a prompt; duplicate calls return the existing Kiki session. */
    resumeLocalSession(executorId: string, localSessionId: string, body: import('@kiki/protocol').ResumeLocalSessionRequest, options?: HttpRestRequestOptions): Promise<import('@kiki/protocol').ResumeLocalSessionResponse>;
  };

  readonly harnessQuota: {
    /** Definitions plus the current cache. Does not contact a quota source. */
    cached(options?: HttpRestRequestOptions): Promise<{ readonly sources: readonly import('@kiki/protocol').PluginHarnessQuotaSnapshot[] }>;
    /** One explicit read. The host still applies the source interval and single in-flight request. */
    read(source: string, options?: HttpRestRequestOptions): Promise<{ readonly sources: readonly import('@kiki/protocol').PluginHarnessQuotaSnapshot[] }>;
    /** Invoke a bounded declarative action declared by a registered harness quota plugin source. */
    performAction(
      sourceId: string,
      body: import('@kiki/protocol').HarnessQuotaActionRequest,
      options?: HttpRestRequestOptions,
    ): Promise<import('@kiki/protocol').HarnessQuotaActionResponse>;
  };

  readonly agents: {
    referenceCandidates(query: import('@kiki/protocol').AgentReferenceCandidatesQuery, options?: HttpRestRequestOptions): Promise<import('@kiki/protocol').AgentReferenceCandidatesResponse>;
    list(query?: string | ListNamedAgentProfilesQuery): Promise<ListNamedAgentProfilesResponse>;
    previewFile(body: import('@kiki/protocol').PreviewAgentProfileFileRequest, options?: HttpRestRequestOptions): Promise<import('@kiki/protocol').PreviewAgentProfileFileResponse>;
    previewExecutorPrompt(name: string, body?: import('@kiki/protocol').ExecutorPromptPreviewRequest): Promise<import('@kiki/protocol').ExecutorPromptPreviewResponse>;
    previewModelMenu(name: string, body: import('@kiki/protocol').AgentModelMenuPreviewRequest, options?: HttpRestRequestOptions): Promise<import('@kiki/protocol').AgentModelMenuPreviewResponse>;
    create(body: CreateNamedAgentProfileRequest): Promise<NamedAgentProfile>;
    update(name: string, body: UpdateNamedAgentProfileRequest): Promise<NamedAgentProfile>;
    delete(
      name: string,
      query: { readonly workspace_id: string; readonly scope: 'user' | 'project'; readonly source_file?: string },
    ): Promise<{ readonly deleted: true; readonly name: string; readonly scope: 'user' | 'project'; readonly source_file: string }>;
    /** Shipped (built-in) profile templates: management status and restore-original. */
    readonly shipped: {
      list(): Promise<ListShippedAgentProfilesResponse>;
      restore(id: string): Promise<ShippedAgentProfile>;
    };
  };

  readonly filesystem: {
    browseHostFolder(
      path?: string,
      options?: { readonly includeFiles?: boolean } & HttpRestRequestOptions,
    ): Promise<FsBrowseResponse>;
    openHtmlPreview(input: import('@kiki/protocol').HtmlPreviewRequest, options?: HttpRestRequestOptions): Promise<import('@kiki/protocol').HtmlPreviewResponse>;
    closeHtmlPreview(previewId: string, options?: HttpRestRequestOptions): Promise<void>;
    readHostFile(path: string, options?: HttpRestRequestOptions): Promise<string>;
    previewHostFile(path: string, maxBytes: number, options?: HttpRestPreviewHostFileOptions): Promise<HttpRestPreviewHostFileResult>;
    readHostFileBytes(path: string, options?: HttpRestMediaOptions): Promise<HttpRestBinaryFile>;
    readHostMediaPreview(path: string, options?: HttpRestMediaOptions): Promise<HttpRestBinaryFile>;
    downloadHostFile(path: string, sink: HttpRestMediaSink, options?: HttpRestMediaOptions): Promise<HttpRestMediaReceipt>;
    workspaceFsSearch(
      workspace: string,
      body: Partial<import('@kiki/protocol').FsSearchRequest> & { readonly query: string },
      options?: HttpRestRequestOptions,
    ): Promise<FsSearchResponse>;
  };

  readonly threads: {
    messages(query?: import('@kiki/protocol').ListThreadMessagesQuery,
      options?: HttpRestRequestOptions): Promise<import('@kiki/protocol').ListThreadMessagesResponse>;
  };

  readonly search: {
    messages(
      body: HttpRestSearchMessagesBody,
      options?: HttpRestRequestOptions,
    ): Promise<HttpRestSearchMessagesResponse>;
    retry(): Promise<{ retried: boolean }>;
    status(): Promise<{ index_state: HttpRestSearchMessagesResponse['index_state'] & {
      readonly retry_after_ms?: number;
      readonly writer?: boolean;
    } }>;
  };

  /** Cross-workspace cron aggregate: `GET /api/cron` plus per-task actions. */
  readonly cron: {
    script(sessionId: string, script: string): Promise<{ readonly execution: CronScriptExecution | null }>;
    get(taskId: string, query?: HttpRestCronTaskQuery): Promise<{ readonly task: HttpRestCronTaskDetail }>;
    create(input: HttpRestCreateCronTask): Promise<{ readonly task: HttpRestCronTaskDetail }>;
    update(taskId: string, input: HttpRestUpdateCronTask, query?: HttpRestCronTaskQuery): Promise<{ readonly task: HttpRestCronTaskDetail }>;
    list(query?: HttpRestCronTaskQuery): Promise<{
      readonly items: readonly HttpRestCronTask[];
      readonly has_more?: boolean;
      readonly next_offset?: number;
    }>;
    pause(
      taskId: string,
      query?: HttpRestCronTaskQuery,
    ): Promise<{ readonly task: HttpRestCronTask }>;
    resume(
      taskId: string,
      query?: HttpRestCronTaskQuery,
    ): Promise<{ readonly task: HttpRestCronTask }>;
    /** Fire the task once right now; the schedule itself is untouched. */
    run(
      taskId: string,
      query?: HttpRestCronTaskQuery,
    ): Promise<CronRunResult>;
    remove(
      taskId: string,
      query?: HttpRestCronTaskQuery,
    ): Promise<{ readonly deleted: true }>;
  };

  readonly runtime: {
    listTools(sessionId?: string): Promise<ListToolsResponse>;
    listMcpServers(): Promise<ListMcpServersResponse>;
    restartMcpServer(serverId: string): Promise<import('@kiki/protocol').RestartMcpServerResult>;
  };

  readonly plugins: {
    navigation(): Promise<import('@kiki/protocol').PluginNavigation>;
    models(): Promise<PluginModelCatalog>;
    usage(target: import('@kiki/protocol').PluginUsageTarget): Promise<import('@kiki/protocol').PluginUsageResponse>;
    setUsage(input: import('@kiki/protocol').PluginUsageRequest): Promise<import('@kiki/protocol').PluginUsageResponse>;
    marketplace(): Promise<HttpRestPluginMarketplaceResponse>;
    preview(input: import('@kiki/protocol').PluginPreviewRequest): Promise<import('@kiki/protocol').PluginInstallPlan>;
    install(input: string | import('@kiki/protocol').PluginInstallRequest): Promise<PluginSummary>;
    info(id: string): Promise<PluginInfo>;
    settings(id: string): Promise<import('@kiki/protocol').PluginSettingsResponse>;
    setSettings(id: string, input: import('@kiki/protocol').PluginSettingsPatch): Promise<import('@kiki/protocol').PluginSettingsResponse>;
    setEnabled(id: string, enabled: boolean, options?: { readonly defaultEnabled?: boolean }): Promise<{ readonly ok: true }>;
    remove(id: string, options?: { readonly deleteData?: boolean }): Promise<{ readonly ok: true }>;
    rollback(id: string): Promise<{ readonly ok: true }>;
    reload(id: string): Promise<{ readonly ok: true }>;
    installPrerequisite(id: string, input: import('@kiki/protocol').PluginPrerequisiteInstall): Promise<{ readonly ok: true }>;
    panels(target?: import('@kiki/protocol').PluginUsageTarget): Promise<{ readonly panels: readonly import('@kiki/protocol').PluginPanelSummary[] }>;
    panelDocument(id: string, panelId: string, target?: import('@kiki/protocol').PluginUsageTarget): Promise<import('@kiki/protocol').PluginPanelDocument>;
    panelBridge(id: string, panelId: string, input: import('@kiki/protocol').PluginPanelBridgeRequest): Promise<import('@kiki/protocol').PluginPanelBridgeResponse>;
    commands(target?: import('@kiki/protocol').PluginUsageTarget): Promise<{ readonly commands: readonly { readonly pluginId: string; readonly name: string; readonly description: string; readonly prompt: string }[] }>;
    recommend(input: { readonly cwd?: string; readonly files?: readonly string[]; readonly commands?: readonly string[]; readonly dependencies?: readonly string[] }): Promise<{ readonly entries: readonly HttpRestPluginMarketplaceEntry[] }>;
    dismissRecommendation(id: string): Promise<{ readonly ok: true }>;
  };

  readonly modelAliases: {
    list(): Promise<import('@kiki/protocol').ListModelAliasesResponse>;
    get(aliasName: string): Promise<import('@kiki/protocol').ModelAliasCatalogItem>;
    create(input: import('@kiki/protocol').CreateModelAliasRequest): Promise<import('@kiki/protocol').ModelAliasEntity>;
    update(aliasName: string, input: import('@kiki/protocol').PatchModelAliasRequest): Promise<import('@kiki/protocol').ModelAliasEntity>;
    remove(aliasName: string): Promise<import('@kiki/protocol').DeleteModelAliasResponse>;
  };

  readonly modelRoutingScripts: {
    list(): Promise<import('@kiki/protocol').ListModelRoutingScriptsResponse>;
    get(scriptId: string): Promise<import('@kiki/protocol').ModelRoutingScriptEntity>;
    create(input: import('@kiki/protocol').CreateModelRoutingScriptRequest): Promise<import('@kiki/protocol').ModelRoutingScriptEntity>;
    update(scriptId: string, input: import('@kiki/protocol').PatchModelRoutingScriptRequest): Promise<import('@kiki/protocol').ModelRoutingScriptEntity>;
    remove(scriptId: string): Promise<import('@kiki/protocol').DeleteModelRoutingScriptResponse>;
  };

  readonly auth: {
    summary(): Promise<AuthSummary>;
  };

  readonly raw: import('./raw-substrate.js').RawSubstrateFacade;
}
