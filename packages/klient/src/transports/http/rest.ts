import type {
  HttpRestConfigPatch,
  HttpRestCronTask,
  HttpRestCronTaskDetail,
  HttpRestCronTaskQuery,
  HttpRestFacade,
  HttpRestListSessionsQuery,
  HttpRestPreviewHostFileOptions,
  HttpRestRequestOptions,
} from '../../core/facade/http-rest.js';
import { personaAvatarForm, personaCardForm } from './persona-form.js';
import { createConnectionsFacade } from './connections.js';
import { createMeshFacade } from './mesh.js';
import { createSyncFacade } from './sync.js';
import { createThreadBridgesFacade } from './thread-bridges.js';
import { createExternalClientsFacade } from './external-clients.js';
import type { HttpChannelValidator } from './validator.js';
import { MEDIA_PREVIEW_MAX_BYTES } from '@kiki/protocol/media-preview';
import type {
  ActivateSkillRequest,
  AuthSummary,
  ConfigResponse,
  CronRunResult,
  CronScriptExecution,
  FsBrowseResponse,
  FsListResponse,
  FsReadResponse,
  FsSearchResponse,
  GetCatalogProviderResponse,
  ListMcpServersResponse,
  CreateNamedAgentProfileRequest,
  ListNamedAgentProfilesQuery,
  ListNamedAgentProfilesResponse,
  ListShippedAgentProfilesResponse,
  ListSkillsResponse,
  ListTasksResponse,
  ListToolsResponse,
  Message,
  MetaResponse,
  NamedAgentProfile,
  PageResponse,
  PromptItem,
  PromptListResponse,
  PromptSubmission,
  QuestionRequest,
  Session,
  SessionCreate,
  ShippedAgentProfile,
  Task,
  UpdateNamedAgentProfileRequest,
  UpdateSessionProfileRequest,
  PersonaImportPreview,
  PersonaImportResponse,
  PersonaSnapshot,
  PersonaSummary,
} from '@kiki/protocol';

function lazyAsyncFacade<T extends object>(load: () => Promise<T>): T {
  let promise: Promise<T> | undefined;
  const get = () => (promise ??= load());
  return new Proxy({} as T, {
    get(_target, prop) {
      if (prop === 'then') return undefined;
      return (...args: unknown[]) =>
        get().then((facade) => {
          const fn = (facade as Record<PropertyKey, unknown>)[prop];
          if (typeof fn !== 'function') throw new TypeError(`REST facade method ${String(prop)} is not a function`);
          return (fn as (...a: unknown[]) => unknown).apply(facade, args);
        });
    },
  });
}

export interface HttpRestJsonOptions extends HttpRestRequestOptions {
  readonly method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  readonly body?: unknown;
  readonly rawBody?: unknown;
  readonly query?: Record<string, string | readonly string[] | number | boolean | undefined>;
  readonly headers?: Readonly<Record<string, string>>;
  readonly cache?: 'no-store';
  readonly okCodes?: readonly number[];
  readonly allowMissingRoute?: boolean;
  readonly expectBinary?: boolean;
  readonly jsonErrorOnSuccess?: boolean;
  readonly skipAuth?: boolean;
  readonly baseUrl?: string;
  readonly maxBodyBytes?: number;
  readonly maxResponseBytes?: number;
}

export interface HttpRestTransport {
  json<T>(path: string, options?: HttpRestJsonOptions): Promise<T>;
  raw<T>(
    path: string,
    options: HttpRestJsonOptions | undefined,
    consume: (response: Response) => Promise<T>,
  ): Promise<T>;
}

export function createHttpRestFacade(transport: HttpRestTransport, validator?: HttpChannelValidator): HttpRestFacade {
  const parse = <T>(raw: unknown, fn: ((value: unknown) => T) | undefined): T => (fn !== undefined ? fn(raw) : (raw as T));
  return {
    decision: {
      probe: async (body, options) => parse(await transport.json('/decision/probe', { method: 'POST', body: parse(body, validator?.decisionProbeInput), ...options }), validator?.decisionProbeOutput),
      moveReviewerKey: async (body) => parse(await transport.json('/decision/move-reviewer-key', { method: 'POST', body: parse(body, validator?.moveReviewerKeyInput) }), validator?.moveReviewerKeyOutput),
    },
    memory: {
      settings: async (query) => parse(await transport.json('/memory/settings', { query }), validator?.memorySettingsOutput),
      updateSettings: async (body, query) => parse(await transport.json('/memory/settings', { method: 'PATCH', body: parse(body, validator?.memorySettingsPatch), query }), validator?.memorySettingsOutput),
      probe: async (body, options) => parse(await transport.json('/memory/advisor/probe', { method: 'POST', body: parse(body, validator?.memoryAdvisorProbeInput), ...options }), validator?.memoryAdvisorProbeOutput),
      status: async (query) => parse(await transport.json('/memory/advisor/status', { query }), validator?.memoryAdvisorStatus),
      gardenerScan: async (body = {}, options) => parse(await transport.json('/memory/gardener:scan', { method: 'POST', body: parse(body, validator?.memoryGardenerScanInput), ...options }), validator?.memoryGardenerScanOutput),
      gardenerPropose: async (body, options) => parse(await transport.json('/memory/gardener:propose', { method: 'POST', body: parse(body, validator?.memoryGardenerProposeInput), ...options }), validator?.memoryGardenerProposeOutput),
    },
    outputLayer: lazyAsyncFacade(() => import('./output-layer.js').then((m) => m.createOutputLayerFacade(transport))),
    externalClients: createExternalClientsFacade(transport),
    webAccess: lazyAsyncFacade(() => import('./web-access.js').then((m) => m.createWebAccessFacade(transport))),
    connections: createConnectionsFacade(transport),
    mesh: createMeshFacade(transport),
    sync: createSyncFacade(transport),
    threadBridges: createThreadBridgesFacade(transport),
    usageExport: lazyAsyncFacade(() => import('./usage-export.js').then((m) => m.createUsageExportFacade(transport))),
    providerQuotas: lazyAsyncFacade(() => import('./provider-quota.js').then((m) => m.createProviderQuotaFacade(transport))),
    portableSpaces: lazyAsyncFacade(() => import('./portable-spaces.js').then((m) => m.createPortableSpacesFacade(transport))),
    personalSync: lazyAsyncFacade(() => import('./personal-sync.js').then((m) => m.createPersonalSyncFacade(transport))),
    raw: lazyAsyncFacade(() => import('./raw-substrate.js').then((m) => m.createRawSubstrateFacade(transport))),
    healthz: async (baseUrlOverride) => {
      try {
        const data = await transport.json<{ readonly ok?: boolean } | null>('/healthz', {
          baseUrl: baseUrlOverride,
          timeoutMs: 0,
          skipAuth: true,
        });
        return data?.ok === true;
      } catch {
        return false;
      }
    },

    meta: (options) => transport.json<MetaResponse & { readonly experimental_flags?: Record<string, boolean> }>('/meta', {
      signal: options?.signal,
      timeoutMs: options?.timeoutMs,
    }),

    renewLease: (body) => transport.json<{
      readonly lease_id: string;
      readonly expires_at: number;
    } | undefined>('/leases', {
      method: 'POST',
      body,
      allowMissingRoute: true,
    }),

    usage: (query, options) => transport.json('/usage', { query, signal: options?.signal }),
    sessionUsageAccounting: (sessionId, options) => transport.json(`/usage/sessions/${encodeURIComponent(sessionId)}/accounting`, { signal: options?.signal }),
    requestGovernance: () => transport.json('/usage/realtime'),
    agentActivity: () => transport.json('/usage/realtime/agents'),
    usageRescan: {
      status: () => transport.json('/usage/rescan'),
      start: () => transport.json('/usage/rescan', { method: 'POST' }),
    },
    usagePricing: {
      get: (models) => transport.json('/usage/pricing', { query: { model: models } }),
      set: (update) => transport.json('/usage/pricing', { method: 'PUT', body: update }),
    },

    shortcuts: {
      read: (platform) => transport.json('/gui/shortcuts', { query: { platform } }),
      write: (platform, preferences) => transport.json('/gui/shortcuts', { method: 'PUT', query: { platform }, body: { preferences } }),
      reset: (platform, target = {}) => transport.json('/gui/shortcuts/reset', { method: 'POST', query: { platform }, body: target }),
    },

    browser: {
      setupPresets: () => transport.json('/browser/setup'),
      setupStatus: (preset) => transport.json(`/browser/setup/${encodeURIComponent(preset)}`),
      prepare: (preset, input) => transport.json(`/browser/setup/${encodeURIComponent(preset)}:prepare`, { method: 'POST', body: input }),
      connectPreset: (preset, input = {}) => transport.json(`/browser/setup/${encodeURIComponent(preset)}:connect`, { method: 'POST', body: input }),
      openPreset: (preset, input = {}) => transport.json(`/browser/setup/${encodeURIComponent(preset)}:open`, { method: 'POST', body: input }),
      updatePreset: (preset, input = {}) => transport.json(`/browser/setup/${encodeURIComponent(preset)}:update`, { method: 'POST', body: input }),
      createShortcut: (preset, input = {}) => transport.json(`/browser/setup/${encodeURIComponent(preset)}:shortcut`, { method: 'POST', body: input }),
      cancelSetup: (preset) => transport.json(`/browser/setup/${encodeURIComponent(preset)}:cancel`, { method: 'POST', body: {} }),
      list: () => transport.json('/browser/connections'),
      saveSettings: (patch) => transport.json('/config', { method: 'POST', body: { browser_control: patch } }),
      upsert: (id, input) => transport.json(`/browser/connections/${encodeURIComponent(id)}`, { method: 'PUT', body: input }),
      remove: (id) => transport.json(`/browser/connections/${encodeURIComponent(id)}`, { method: 'DELETE' }),
      setDefault: (browser) => transport.json('/browser/default', { method: 'PUT', body: { browser } }),
      status: (id) => transport.json(`/browser/connections/${encodeURIComponent(id)}:status`),
      tabs: (id) => transport.json(`/browser/connections/${encodeURIComponent(id)}:tabs`),
      catalog: (id, options) => transport.json(`/browser/connections/${encodeURIComponent(id)}:catalog`, { query: { includeSchema: options?.includeSchema } }),
      check: (id) => transport.json(`/browser/connections/${encodeURIComponent(id)}:check`, { method: 'POST', body: {} }),
      connect: (id) => transport.json(`/browser/connections/${encodeURIComponent(id)}:connect`, { method: 'POST', body: {} }),
      disconnect: (id) => transport.json(`/browser/connections/${encodeURIComponent(id)}:disconnect`, { method: 'POST', body: {} }),
    },

    ssh: {
      list: (workspaceId) => transport.json('/ssh/hosts', { query: { workspace_id: workspaceId } }),
      discover: () => transport.json('/ssh/hosts:discover'),
      upsert: (id, host, workspaceId) => transport.json(`/ssh/hosts/${encodeURIComponent(id)}`, {
        method: 'PUT', body: host, query: { workspace_id: workspaceId },
      }),
      remove: (id, workspaceId) => transport.json(`/ssh/hosts/${encodeURIComponent(id)}`, {
        method: 'DELETE', query: { workspace_id: workspaceId },
      }),
      configSync: () => transport.json('/ssh/config-sync'),
      setConfigSync: (enabled) => transport.json('/ssh/config-sync', { method: 'PUT', body: { enabled } }),
      hostKeys: (id, workspaceId) => transport.json(`/ssh/hosts/${encodeURIComponent(id)}:host-keys`, {
        query: { workspace_id: workspaceId },
      }),
      connectionApproval: () => transport.json('/ssh/connection-approval'),
      setConnectionApproval: (enabled) => transport.json('/ssh/connection-approval', { method: 'PUT', body: { enabled } }),
      writeBack: (id, workspaceId) => transport.json(`/ssh/hosts/${encodeURIComponent(id)}:write-back`, {
        method: 'POST', body: {}, query: { workspace_id: workspaceId },
      }),
      status: (id, workspaceId) => transport.json(`/ssh/hosts/${encodeURIComponent(id)}:status`, {
        query: { workspace_id: workspaceId },
      }),
      disconnect: (id, workspaceId) => transport.json(`/ssh/hosts/${encodeURIComponent(id)}:disconnect`, {
        method: 'POST', body: {}, query: { workspace_id: workspaceId },
      }),
      sessionHosts: (sessionId) => transport.json(`/sessions/${encodeURIComponent(sessionId)}/ssh/hosts`),
      addSessionHost: (sessionId, hostId) => transport.json(
        `/sessions/${encodeURIComponent(sessionId)}/ssh/hosts/${encodeURIComponent(hostId)}`, { method: 'PUT', body: {} },
      ),
      removeSessionHost: (sessionId, hostId) => transport.json(
        `/sessions/${encodeURIComponent(sessionId)}/ssh/hosts/${encodeURIComponent(hostId)}`, { method: 'DELETE' },
      ),
      submitApproval: (sessionId, approvalId, body) => transport.json(
        `/sessions/${encodeURIComponent(sessionId)}/ssh/approvals/${encodeURIComponent(approvalId)}`,
        { method: 'POST', body },
      ),
      copySharedCredentialsToIsolated: (body) => transport.json('/ssh/credentials:copy-to-isolated', { method: 'POST', body }),
    },

    worktrees: {
      list: (query) => transport.json('/worktrees', { query }),
      get: (id) => transport.json(`/worktrees/${encodeURIComponent(id)}`),
      inspect: (id) => transport.json(`/worktrees/${encodeURIComponent(id)}:inspect`, { method: 'POST', body: {} }),
      remove: (id, body = {}) => transport.json(`/worktrees/${encodeURIComponent(id)}:remove`, { method: 'POST', body }),
      gc: (dryRun) => transport.json('/worktrees:gc', { method: 'POST', body: { dryRun } }),
    },

    sessions: {
      list: (query: HttpRestListSessionsQuery = {}, options) => transport.json<import('@kiki/protocol').ListSessionsResponse>('/sessions', {
        signal: options?.signal,
        timeoutMs: options?.timeoutMs,
        query: {
          page_size: query.page_size ?? 50,
          before_id: query.before_id,
          after_id: query.after_id,
          busy: query.busy,
          include_archive: query.include_archive,
          include_ephemeral: query.include_ephemeral,
          archived_only: query.archived_only,
          q: query.q,
          exclude_empty: query.exclude_empty,
          pinned: query.pinned,
          workspace_id: query.workspace_id,
          persona: query.persona,
        },
      }),
      listEphemeral: (query = {}) => transport.json<import('@kiki/protocol').ListEphemeralSessionsResponse>('/sessions/ephemeral', { query: { ...query, page_size: query.page_size ?? 50 } }),
      create: (body: SessionCreate) => transport.json<Session>('/sessions', { method: 'POST', body }),
      creationStatus: (creationId, options) => transport.json(`/sessions/creation/${encodeURIComponent(creationId)}`, { signal: options?.signal, timeoutMs: options?.timeoutMs }),
      saveEphemeral: (sessionId: string) => transport.json<import('@kiki/protocol').SaveEphemeralSessionResponse>(`/sessions/${encodeURIComponent(sessionId)}/ephemeral/save`, { method: 'POST', body: {} }),
      endEphemeral: (sessionId: string, body = {}) => transport.json<import('@kiki/protocol').EndEphemeralSessionResponse>(`/sessions/${encodeURIComponent(sessionId)}/ephemeral/end`, { method: 'POST', body }),
      compact: (sessionId: string, body = {}) => transport.json(
        `/sessions/${encodeURIComponent(sessionId)}:compact`,
        { method: 'POST', body },
      ),
      getAutoCompact: (sessionId: string, agentId: string) => transport.json(
        `/sessions/${encodeURIComponent(sessionId)}/agents/${encodeURIComponent(agentId)}/auto-compact`,
      ),
      setAutoCompact: (sessionId: string, agentId: string, input: import('@kiki/protocol').AutoCompactWrite) => transport.json(
        `/sessions/${encodeURIComponent(sessionId)}/agents/${encodeURIComponent(agentId)}/auto-compact`,
        { method: 'PATCH', body: input },
      ),
      inspectHooks: (sessionId: string, agentId: string) => transport.json<import('@kiki/protocol').AgentHooksInspect>(
        `/sessions/${encodeURIComponent(sessionId)}/agents/${encodeURIComponent(agentId)}/hooks`,
      ),
      undo: (sessionId: string, body = {}) => transport.json(
        `/sessions/${encodeURIComponent(sessionId)}:undo`,
        { method: 'POST', body },
      ),
      updateProfile: (sessionId: string, body: UpdateSessionProfileRequest) => transport.json<Session>(
        `/sessions/${encodeURIComponent(sessionId)}/profile`,
        { method: 'POST', body },
      ),
      move: (sessionId: string, body: import('@kiki/protocol').MoveSessionRequest) => transport.json<import('@kiki/protocol').MoveSessionResponse>(
        `/sessions/${encodeURIComponent(sessionId)}/move`,
        { method: 'POST', body },
      ),
      getPersonaSettings: (sessionId: string) => transport.json<import('@kiki/protocol').SessionPersonaSettings>(
        `/sessions/${encodeURIComponent(sessionId)}/persona-settings`,
      ),
      applyPersonaSettings: (sessionId: string, input = {}) => transport.json<import('@kiki/protocol').SessionPersonaSettings>(
        `/sessions/${encodeURIComponent(sessionId)}/persona-settings`, { method: 'POST', body: input },
      ),
      archive: (sessionId: string, options: import('@kiki/protocol').ArchiveSessionRequest = {}) => transport.json('/sessions/' + encodeURIComponent(sessionId) + ':archive', {
        method: 'POST', body: options, timeoutMs: 0,
      }),
      restore: (sessionId: string) => transport.json('/sessions/' + encodeURIComponent(sessionId) + ':restore', {
        method: 'POST', body: {}, timeoutMs: 0,
      }),
      recover: (sessionId: string, body = {}) => transport.json<import('@kiki/protocol').RecoverSessionResponse>(
        `/sessions/${encodeURIComponent(sessionId)}/recover`,
        { method: 'POST', body },
      ),
      detachGroup: async (sessionId: string, options?: HttpRestRequestOptions) =>
        parse(
          await transport.json('/sessions/' + encodeURIComponent(sessionId) + ':detach-group', {
            method: 'POST',
            body: {},
            ...options,
          }),
          validator?.detachGroup,
        ),
      deleteArchived: async (sessionId: string, options = {}) =>
        parse(
          await transport.json('/sessions/' + encodeURIComponent(sessionId) + ':delete-archived', {
            method: 'POST', body: parse(options, validator?.deleteArchivedInput), timeoutMs: 0,
          }),
          validator?.deleteArchivedOutput,
        ),
      deleteAllArchived: async () =>
        parse(
          await transport.json('/sessions:delete-archived', { method: 'POST', body: {}, timeoutMs: 0 }),
          validator?.deleteArchivedOutput,
        ),
      goal: (sessionId: string) => transport.json('/sessions/' + encodeURIComponent(sessionId) + '/goal'),
      listMessages: (sessionId: string, query = {}) => transport.json<PageResponse<Message>>(
        `/sessions/${encodeURIComponent(sessionId)}/messages`,
        { query: { before_id: query.before_id, page_size: query.page_size ?? 50 } },
      ),
      listPrompts: (sessionId: string, query = {}) => transport.json<PromptListResponse>(
        `/sessions/${encodeURIComponent(sessionId)}/prompts`,
        { query: { admission: query.admission, agent_id: query.agent_id, cursor: query.cursor, observe: query.observe } },
      ),
      getPrompt: (sessionId: string, promptId: string, query = {}) => transport.json<PromptItem>(
        `/sessions/${encodeURIComponent(sessionId)}/prompts/${encodeURIComponent(promptId)}`,
        { query: { admission: query.admission, agent_id: query.agent_id } },
      ),
      resumePrompt: (sessionId: string, promptId: string, body: PromptSubmission, query = {}) => transport.json<PromptItem>(
        `/sessions/${encodeURIComponent(sessionId)}/prompts/${encodeURIComponent(promptId)}:resume`,
        { method: 'POST', body, query: { admission: 'durable', agent_id: query.agent_id } },
      ),
      listApprovals: async (sessionId: string) => {
        const result = await transport.json<{ readonly items: import('@kiki/protocol').ApprovalRequest[] }>(
          `/sessions/${encodeURIComponent(sessionId)}/approvals`,
          { query: { status: 'pending' } },
        );
        return result.items;
      },
      listQuestions: async (sessionId: string) => {
        const result = await transport.json<{ readonly items: QuestionRequest[] }>(
          `/sessions/${encodeURIComponent(sessionId)}/questions`,
          { query: { status: 'pending' } },
        );
        return result.items;
      },
      listTasks: (sessionId: string, query) => transport.json<ListTasksResponse>(
        `/sessions/${encodeURIComponent(sessionId)}/tasks`,
        { query: { status: query?.status, page_size: query?.page_size, offset: query?.offset } },
      ),
      listAgentTasks: async (sessionId, query = {}, options = {}) => {
        const input = parse(query, validator?.listAgentTasksQuery);
        return parse(
          await transport.json(
            `/sessions/${encodeURIComponent(sessionId)}/agent-tasks`,
            { ...options, query: { page_size: input.page_size, page_token: input.page_token } },
          ),
          validator?.listAgentTasksResponse,
        );
      },
      listSubagents: (sessionId, query = {}, options = {}) => transport.json<import('@kiki/protocol').SessionSubagentsResponse>(
        `/sessions/${encodeURIComponent(sessionId)}/subagents`,
        { ...options, query: { q: query.q, status: query.status, agent_id: query.agent_id, limit: query.limit } },
      ),
      getTask: (sessionId: string, taskId: string, query = {}) => transport.json<Task>(
        `/sessions/${encodeURIComponent(sessionId)}/tasks/${encodeURIComponent(taskId)}`,
        {
          query: {
            with_output: query.with_output,
            output_bytes: query.output_bytes,
            agent_id: query.agent_id,
          },
        },
      ),
      listSkills: (sessionId: string) => transport.json<ListSkillsResponse>(
        `/sessions/${encodeURIComponent(sessionId)}/skills`,
      ),
      activateSkill: (sessionId: string, skillName: string, body: ActivateSkillRequest = {}) => transport.json(
        `/sessions/${encodeURIComponent(sessionId)}/skills/${encodeURIComponent(skillName)}:activate`,
        { method: 'POST', body },
      ),
      fsSearch: (sessionId: string, body, options) => transport.json<FsSearchResponse>(
        `/sessions/${encodeURIComponent(sessionId)}/fs:search`,
        { method: 'POST', body, signal: options?.signal, timeoutMs: options?.timeoutMs },
      ),
      fsList: (sessionId: string, body = {}, options) => transport.json<FsListResponse>(
        `/sessions/${encodeURIComponent(sessionId)}/fs:list`,
        { method: 'POST', body, signal: options?.signal, timeoutMs: options?.timeoutMs },
      ),
      fsRead: (sessionId: string, body, options) => transport.json<FsReadResponse>(
        `/sessions/${encodeURIComponent(sessionId)}/fs:read`,
        { method: 'POST', body, signal: options?.signal, timeoutMs: options?.timeoutMs, maxResponseBytes: fsReadMaxResponseBytes(body.length) },
      ),
      media: async (sessionId: string, fileId: string, options) => readBinary(
        transport, `/sessions/${encodeURIComponent(sessionId)}/media/${encodeURIComponent(fileId)}`,
        { signal: options?.signal, timeoutMs: options?.timeoutMs, headers: mediaHeaders(options) },
        options?.maxBytes,
      ),
      mediaPreview: async (sessionId: string, fileId: string, options) => readBinary(
        transport, `/sessions/${encodeURIComponent(sessionId)}/media/${encodeURIComponent(fileId)}/preview`,
        { query: { media_type: options?.mediaType }, signal: options?.signal, timeoutMs: options?.timeoutMs, headers: mediaHeaders(options) }, MEDIA_PREVIEW_MAX_BYTES,
      ),
      downloadMedia: (sessionId, fileId, sink, options) => transport.raw(
        `/sessions/${encodeURIComponent(sessionId)}/media/${encodeURIComponent(fileId)}`,
        { method: 'GET', expectBinary: true, signal: options?.signal, timeoutMs: options?.timeoutMs ?? 0, headers: mediaHeaders(options) },
        (response) => consumeMedia(response, sink, options?.signal),
      ),
      openMediaPlayback: async (sessionId, fileId, options) =>
        parse(
          await transport.json(
            `/sessions/${encodeURIComponent(sessionId)}/media-playback`,
            { method: 'POST', body: { file_id: fileId }, signal: options?.signal, timeoutMs: options?.timeoutMs ?? 15_000 },
          ),
          validator?.mediaPlayback,
        ),
      closeMediaPlayback: async (previewId, options) => {
        await transport.json<null>(`/sessions/media-playback/${encodeURIComponent(previewId)}`, { method: 'DELETE', signal: options?.signal, timeoutMs: options?.timeoutMs ?? 10_000 });
      },
      export: (sessionId: string) => transport.raw(
        `/sessions/${encodeURIComponent(sessionId)}/export`,
        { method: 'POST', body: {}, timeoutMs: 0, expectBinary: true, jsonErrorOnSuccess: true },
        async (response) => {
          const disposition = response.headers.get('content-disposition') ?? '';
          const match = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/iu.exec(disposition);
          return {
            blob: await response.blob(),
            filename: match?.[1] ?? `kiki-session-${sessionId}.zip`,
          };
        },
      ),
    },

    sidebar: {
      list: async (query = {}, options) =>
        parse(
          await transport.json('/sidebar/sessions', {
            query: {
              cursor: query.cursor,
              page_size: query.page_size,
              member_limit: query.member_limit,
              sort: query.sort,
              workspace_id: query.workspace_id,
              persona: query.persona,
              busy: query.busy,
              include_archive: query.include_archive,
              archived_only: query.archived_only,
              include_private: query.include_private,
              private_only: query.private_only,
              exclude_empty: query.exclude_empty,
              pinned: query.pinned,
              q: query.q,
            },
            signal: options?.signal,
            timeoutMs: options?.timeoutMs,
          }),
          validator?.sidebarList,
        ),
      groupMembers: async (groupId: string, query = {}, options) =>
        parse(
          await transport.json(`/sidebar/groups/${encodeURIComponent(groupId)}/members`, {
            query: {
              cursor: query.cursor,
              page_size: query.page_size,
              workspace_id: query.workspace_id,
              persona: query.persona,
              busy: query.busy,
              include_archive: query.include_archive,
              archived_only: query.archived_only,
              include_private: query.include_private,
              private_only: query.private_only,
              exclude_empty: query.exclude_empty,
              pinned: query.pinned,
              q: query.q,
            },
            signal: options?.signal,
            timeoutMs: options?.timeoutMs,
          }),
          validator?.sidebarGroupMembers,
        ),
      resolveUnits: async (body, options) =>
        parse(
          await transport.json('/sidebar/units:resolve', {
            method: 'POST',
            body: parse(body, validator?.resolveSidebarUnitsInput),
            signal: options?.signal,
            timeoutMs: options?.timeoutMs,
          }),
          validator?.resolveSidebarUnitsOutput,
        ),
    },

    bots: {
      list: () => transport.json('/bots'),
      enable: (id) => transport.json(`/bots/${encodeURIComponent(id)}/enable`, { method: 'POST' }),
      ensureHomeSession: (id) => transport.json(`/bots/${encodeURIComponent(id)}/home`, { method: 'POST' }),
      update: (id, body) => transport.json(`/bots/${encodeURIComponent(id)}`, { method: 'PATCH', body }),
    },
    rooms: {
      list: () => transport.json('/rooms'),
      listItems: (options) => transport.json('/rooms/items', {
        signal: options?.signal,
        timeoutMs: options?.timeoutMs,
      }),
      get: (id) => transport.json(`/rooms/${encodeURIComponent(id)}`),
      create: (body) => transport.json('/rooms', { method: 'POST', body }),
      createFromThreads: (body) => transport.json('/rooms/from-threads', { method: 'POST', body }),
      searchThreads: (query) => transport.json('/rooms/threads', { query }),
      addMember: (id, body) => transport.json(`/rooms/${encodeURIComponent(id)}/members`, { method: 'POST', body }),
      removeMember: (id, memberId) => transport.json(`/rooms/${encodeURIComponent(id)}/members/${encodeURIComponent(memberId)}`, { method: 'DELETE' }),
      update: (id, body) => transport.json(`/rooms/${encodeURIComponent(id)}`, { method: 'PATCH', body }),
      delete: async (id) => { await transport.json(`/rooms/${encodeURIComponent(id)}`, { method: 'DELETE' }); },
      postUserMessage: (id, body) => transport.json(`/rooms/${encodeURIComponent(id)}/messages`, { method: 'POST', body }),
      pause: (id) => transport.json(`/rooms/${encodeURIComponent(id)}/pause`, { method: 'POST' }),
      continue: (id) => transport.json(`/rooms/${encodeURIComponent(id)}/continue`, { method: 'POST' }),
      stop: (id) => transport.json(`/rooms/${encodeURIComponent(id)}/stop`, { method: 'POST' }),
      log: (id, query) => transport.json(`/rooms/${encodeURIComponent(id)}/log`, { query }),
      usage: (id) => transport.json(`/rooms/${encodeURIComponent(id)}/usage`),
    },
    personas: {
      list: (options) => transport.json<readonly PersonaSummary[]>('/personas', {
        query: { includeArchived: options?.includeArchived },
      }),
      sessionHeads: (query, options) => transport.json<import('@kiki/protocol').PersonaSessionHeadsResponse>('/personas/session-heads', {
        query: query === undefined ? undefined : {
          per_persona_limit: query.per_persona_limit,
          include_private: query.include_private,
          private_only: query.private_only,
        },
        signal: options?.signal,
        timeoutMs: options?.timeoutMs,
      }),
      get: (id) => transport.json<PersonaSnapshot>(`/personas/${encodeURIComponent(id)}`),
      ensureHome: (id) => transport.json(`/personas/${encodeURIComponent(id)}/home`, { method: 'POST' }),
      setHome: (id, sessionId) => transport.json(`/personas/${encodeURIComponent(id)}/home`, { method: 'PUT', body: { sessionId } }),
      updateState: (id, body) => transport.json(`/personas/${encodeURIComponent(id)}/state`, { method: 'PATCH', body }),
      put: (input) => transport.json<PersonaSnapshot>(`/personas/${encodeURIComponent(input.definition.id)}`, {
        method: 'PUT',
        body: input,
      }),
      duplicate: (id, options) => transport.json<PersonaSnapshot>(`/personas/${encodeURIComponent(id)}:duplicate`, {
        method: 'POST', body: options ?? {},
      }),
      archive: (id, archived = true) => transport.json(`/personas/${encodeURIComponent(id)}:archive`, {
        method: 'POST', body: { archived },
      }),
      delete: (id, options) => transport.json(`/personas/${encodeURIComponent(id)}`, {
        method: 'DELETE', query: { expectedRevision: options?.expectedRevision },
      }),
      previewImport: (input) => transport.json<PersonaImportPreview>('/personas/import/preview', {
        method: 'POST', rawBody: personaCardForm(input),
      }),
      importCard: (input) => transport.json<PersonaImportResponse>('/personas/import', {
        method: 'POST', rawBody: personaCardForm(input),
      }),
      exportCard: (id, format, options) => readBinary(transport, `/personas/${encodeURIComponent(id)}/export`, {
        query: { format, includeMemory: options?.includeMemory }, signal: options?.signal, timeoutMs: options?.timeoutMs,
      }),
      getAvatar: (id, options) => readBinary(transport, `/personas/${encodeURIComponent(id)}/avatar`, {
        signal: options?.signal, timeoutMs: options?.timeoutMs,
      }),
      putAvatar: (id, data, mimeType, shape) => transport.json(`/personas/${encodeURIComponent(id)}/avatar`, {
        method: 'PUT', rawBody: personaAvatarForm(data, mimeType, shape),
      }),
      deleteAvatar: (id) => transport.json(`/personas/${encodeURIComponent(id)}/avatar`, { method: 'DELETE' }),
      avatar: ({ id, name, avatarMime, avatarShape }) => ({
        id,
        name,
        avatarUrl: avatarMime === undefined ? undefined : `/api/personas/${encodeURIComponent(id)}/avatar`,
        avatarShape: avatarMime === undefined ? undefined : avatarShape,
      }),
    },

    skills: {
      list: (cwd) => transport.json<ListSkillsResponse>('/skills', { query: { cwd } }),
      readBuiltinContent: (name: string, options?: HttpRestRequestOptions) => transport.json<import('@kiki/protocol').BuiltinSkillContentResponse>(
        `/skills/${encodeURIComponent(name)}:content`, { signal: options?.signal, timeoutMs: options?.timeoutMs },
      ),
      previewHostInstall: (host: 'claude' | 'codex' | 'grok' | 'agents', skill: 'kiki-as-subagent' | 'kiki-ops') => transport.json<{
        skill: string; host: string; directory: string; path: string; overwrites: boolean; revision: string;
      }>(`/skills/${encodeURIComponent(skill)}:preview-install`, { method: 'POST', body: { host } }),
      installHost: (host: 'claude' | 'codex' | 'grok' | 'agents', skill: 'kiki-as-subagent' | 'kiki-ops', revision: string) => transport.json<{
        skill: string; host: string; directory: string; path: string; overwrites: boolean; revision: string;
      }>(`/skills/${encodeURIComponent(skill)}:install`, { method: 'POST', body: { host, revision, confirmed: true } }),
    },

    skins: {
      // `allowMissingRoute`: a server older than the skin surface answers 404,
      // and an outdated server must not make the appearance page look broken.
      list: () => transport.json<import('@kiki/protocol').ListSkinsResponse>('/skins', {
        allowMissingRoute: true,
      }),
      get: (skinId: string) => transport.json<import('@kiki/protocol').GetSkinResponse>(
        `/skins/${encodeURIComponent(skinId)}`,
      ),
    },

    workspaces: {
      list: () => transport.json('/workspaces'),
      listCatalog: (opts, options) => transport.json('/workspaces', {
        query: opts?.includeTrust === true ? { view: 'catalog', include_trust: '1' } : { view: 'catalog' },
        signal: options?.signal,
        timeoutMs: options?.timeoutMs,
      }),
      detail: (workspaceId: string) => transport.json(`/workspaces/${encodeURIComponent(workspaceId)}`),
      trust: (workspaceId: string) => transport.json(`/workspaces/${encodeURIComponent(workspaceId)}/trust`),
      setTrust: (workspaceId: string, trusted: boolean) => transport.json(`/workspaces/${encodeURIComponent(workspaceId)}/${trusted ? 'trust' : 'untrust'}`, { method: 'POST' }),
      inspect: (root: string) => transport.json('/workspaces:inspect', {
        method: 'POST', body: { root },
      }),
      rename: (workspaceId: string, name: string) => transport.json(
        `/workspaces/${encodeURIComponent(workspaceId)}`,
        { method: 'PATCH', body: { name } },
      ),
      setPinned: (workspaceId: string, pinned: boolean) => transport.json(
        `/workspaces/${encodeURIComponent(workspaceId)}`,
        { method: 'PATCH', body: { pinned } },
      ),
      updateCatalog: (workspaceId: string, input: import('@kiki/protocol').WorkspaceUpdate) => transport.json<import('@kiki/protocol').WorkspaceCatalogEntry>(
        `/workspaces/${encodeURIComponent(workspaceId)}`,
        { method: 'PATCH', query: { view: 'catalog' }, body: input },
      ),
      remove: (workspaceId: string) => transport.json(
        `/workspaces/${encodeURIComponent(workspaceId)}`,
        { method: 'DELETE' },
      ),
      listSkills: (workspaceId: string) => transport.json<ListSkillsResponse>(
        `/workspaces/${encodeURIComponent(workspaceId)}/skills`,
      ),
      getTrust: (workspaceId: string) => transport.json<import('@kiki/protocol').WorkspaceTrustResponse>(
        `/workspaces/${encodeURIComponent(workspaceId)}/trust`,
      ),
      untrust: (workspaceId: string) => transport.json<import('@kiki/protocol').WorkspaceTrustResponse>(
        `/workspaces/${encodeURIComponent(workspaceId)}/untrust`,
        { method: 'POST' },
      ),
    },

    homes: {
      presets: () => transport.json<import('@kiki/protocol').SpacePresetsResponse>('/homes/presets'),
      list: () => transport.json<import('@kiki/protocol').ListSpacesResponse>('/homes'),
      detail: (id) => transport.json<import('@kiki/protocol').SpaceDetail>(`/homes/${encodeURIComponent(id)}/settings`),
      preferences: (id) => transport.json<Pick<import('@kiki/protocol').SpaceDetail, 'preferences' | 'preference_authority'>>(
        `/homes/${encodeURIComponent(id)}/settings`, { query: { view: 'preferences' } },
      ),
      preview: (id, body) => transport.json<import('@kiki/protocol').SpacePreview>(`/homes/${encodeURIComponent(id)}/settings/preview`, { method: 'POST', body }),
      apply: (id, body) => transport.json<import('@kiki/protocol').SpaceMutationResponse>(`/homes/${encodeURIComponent(id)}/settings/apply`, { method: 'POST', body }),
      undo: (id, undo_id) => transport.json<import('@kiki/protocol').SpaceMutationResponse>(`/homes/${encodeURIComponent(id)}/settings/undo`, { method: 'POST', body: { undo_id } }),
      importPreferences: (id, body) => transport.json<import('@kiki/protocol').SpacePreferenceImportResponse>(`/homes/${encodeURIComponent(id)}/settings/import-preferences`, { method: 'POST', body }),
      create: (body) => transport.json<import('@kiki/protocol').SpaceRecord>('/homes', { method: 'POST', body }),
      inspect: (body) => transport.json<import('@kiki/protocol').InspectSpacePathResponse>('/homes:inspect', { method: 'POST', body }),
      attach: (body) => transport.json<import('@kiki/protocol').SpaceRecord>('/homes:attach', { method: 'POST', body }),
      sshCopyCandidates: (id) => transport.json<import('@kiki/protocol').SshCopyCandidatesResponse>(`/homes/${encodeURIComponent(id)}/ssh-copy-candidates`),
      update: (id, body) => transport.json<import('@kiki/protocol').UpdateSpaceResponse>(`/homes/${encodeURIComponent(id)}`, { method: 'PATCH', body }),
      remove: (id) => transport.json<import('@kiki/protocol').ListSpacesResponse>(`/homes/${encodeURIComponent(id)}`, { method: 'DELETE' }),
      erase: (id, body) => transport.json<import('@kiki/protocol').ListSpacesResponse>(`/homes/${encodeURIComponent(id)}:delete`, { method: 'POST', body }),
    },

    config: {
      get: () => transport.json<ConfigResponse>('/config'),
      patch: (body: HttpRestConfigPatch) => transport.json<ConfigResponse>('/config', {
        method: 'POST',
        body,
      }),
      removeOverride: (body) => transport.json<ConfigResponse>('/config/overrides:remove', { method: 'POST', body }),
      previewModelGenerationMigration: () => transport.json('/config/model-generation-migration'),
      applyModelGenerationMigration: (revision) => transport.json('/config/model-generation-migration/apply', {
        method: 'POST', body: { revision, confirmed: true },
      }),
      restoreModelGenerationMigration: (backupKey, revision) => transport.json('/config/model-generation-migration/restore', {
        method: 'POST', body: { backup_key: backupKey, revision, confirmed: true },
      }),
    },

    catalog: {
      list: (options) => transport.json('/catalog/providers', { signal: options?.signal, timeoutMs: options?.timeoutMs }),
      provider: (providerId: string) => transport.json<GetCatalogProviderResponse>(
        `/catalog/providers/${encodeURIComponent(providerId)}`,
      ),
      importProvider: (input, options) => transport.json('/providers:import_catalog', {
        method: 'POST', body: input, signal: options?.signal, timeoutMs: options?.timeoutMs,
      }),
      importRegistry: (input, options) => transport.json('/providers:import_registry', {
        method: 'POST', body: input, signal: options?.signal, timeoutMs: options?.timeoutMs,
      }),
    },

    oauth: {
      usage: (provider, options) => transport.json('/oauth/usage', {
        query: { provider }, signal: options?.signal, timeoutMs: options?.timeoutMs,
      }),
    },

    providers: {
      probe: (draft, options) => transport.json('/providers:probe', {
        method: 'POST',
        body: draft,
        signal: options?.signal,
        timeoutMs: options?.timeoutMs,
      }),
      test: (providerId, options) => transport.json(`/providers/${encodeURIComponent(providerId)}:test`, {
        method: 'POST', body: {}, signal: options?.signal, timeoutMs: options?.timeoutMs,
      }),
      health: () => transport.json('/providers:health'),
    },

    nbSearch: {
      capabilities: () => transport.json('/nb-search/capabilities'),
      keyUsage: (instanceId, refresh = false, options) => transport.json('/nb-search/keys/usage', {
        method: 'POST', body: { instance_id: instanceId, refresh },
        signal: options?.signal, timeoutMs: options?.timeoutMs,
      }),
      test: (options) => transport.json('/nb-search/test', {
        signal: options?.signal,
        timeoutMs: options?.timeoutMs,
      }),
      probe: (input, options) => transport.json('/nb-search/probe', {
        method: 'POST',
        body: input,
        signal: options?.signal,
        timeoutMs: options?.timeoutMs,
      }),
      readCredential: (instanceId, reveal) => transport.json('/nb-search/credentials/read', {
        method: 'POST', body: { instance_id: instanceId, reveal },
      }),
      writeCredential: (instanceId, value, expectedVersion, expectedBinding) => transport.json('/nb-search/credentials/write', {
        method: 'POST', body: { instance_id: instanceId, value, expected_version: expectedVersion, expected_binding: expectedBinding },
      }),
    },

    requestIdentity: {
      get: () => transport.json('/request-identity'),
      preview: (body) => transport.json('/request-identity/preview', { method: 'POST', body }),
      duplicateProfile: (from, label) => transport.json('/request-identity/profiles', { method: 'POST', body: { from, label } }),
      updateProfile: (id, draft) => transport.json(`/request-identity/profiles/${encodeURIComponent(id)}`, { method: 'PUT', body: draft }),
      deleteProfile: (id) => transport.json(`/request-identity/profiles/${encodeURIComponent(id)}`, { method: 'DELETE' }),
      checkTrack: (track, source) => transport.json(`/request-identity/tracks/${track}/check`, { method: 'POST', body: { source } }),
      applyTrack: (track, version) => transport.json(`/request-identity/tracks/${track}/apply`, { method: 'POST', body: { version } }),
      trackAction: (track, action) => transport.json(`/request-identity/tracks/${track}/${action}`, { method: 'POST', body: {} }),
      pinTrack: (track, pinned) => transport.json(`/request-identity/tracks/${track}/pin`, { method: 'PUT', body: { pinned } }),
      setManifestUrl: (url) => transport.json('/request-identity/manifest', { method: 'PUT', body: { url } }),
    },

    notifications: {
      listCompletions: () => transport.json('/notifications/completions'),
      getSettings: () => transport.json('/notifications/settings'),
      updateSettings: (settings) => transport.json('/notifications/settings', { method: 'PUT', body: settings }),
      listProviders: () => transport.json('/notifications/providers'),
      upsertInstance: (id, instance, slots) => transport.json(`/notifications/instances/${encodeURIComponent(id)}`, { method: 'PUT', body: { instance, slots } }),
      deleteInstance: (id) => transport.json(`/notifications/instances/${encodeURIComponent(id)}`, { method: 'DELETE' }),
      upsertChannel: (id, channel) => transport.json(`/notifications/channels/${encodeURIComponent(id)}`, { method: 'PUT', body: channel }),
      deleteChannel: (id) => transport.json(`/notifications/channels/${encodeURIComponent(id)}`, { method: 'DELETE' }),
      setCredential: (slotId, value) => transport.json(`/notifications/credentials/${encodeURIComponent(slotId)}`, { method: 'PUT', body: { value } }),
      checkCredential: (instanceId) => transport.json(`/notifications/instances/${encodeURIComponent(instanceId)}:check`, { method: 'POST', body: {} }),
      sendTest: (channelId) => transport.json(`/notifications/channels/${encodeURIComponent(channelId)}:test`, { method: 'POST', body: {} }),
      listDeliveries: (channelId) => transport.json('/notifications/deliveries', { query: channelId === undefined ? undefined : { channel_id: channelId } }),
    },

    imSessions: {
      snapshot: () => transport.json('/im/sessions'),
      catalog: () => transport.json('/im/sessions/catalog'),
      setupCatalog: () => transport.json('/im/sessions/setup'),
      setup: (body) => transport.json('/im/sessions/setup', { method: 'POST', body }),
      setPolicy: (policy) => transport.json('/im/sessions/policy', { method: 'PUT', body: policy }),
      patchPolicy: (policy) => transport.json('/im/sessions/policy', { method: 'PATCH', body: policy }),
      paste: (text, instanceId) => transport.json('/im/sessions/paste', { method: 'POST', body: { text, ...(instanceId === undefined ? {} : { instance_id: instanceId }) } }),
      check: (instanceId) => transport.json(`/im/sessions/instances/${encodeURIComponent(instanceId)}/check`, { method: 'POST', body: {} }),
      listen: (instanceId, listening) => transport.json(`/im/sessions/instances/${encodeURIComponent(instanceId)}/listen`, { method: 'POST', body: { listening } }),
      removeInstance: (instanceId) => transport.json(`/im/sessions/instances/${encodeURIComponent(instanceId)}`, { method: 'DELETE' }),
      confirm: (discoveryId, body) => transport.json(`/im/sessions/discoveries/${encodeURIComponent(discoveryId)}/confirm`, { method: 'POST', body }),
      dismiss: (discoveryId) => transport.json(`/im/sessions/discoveries/${encodeURIComponent(discoveryId)}/dismiss`, { method: 'POST', body: {} }),
      updateBinding: (id, patch) => transport.json(`/im/sessions/bindings/${encodeURIComponent(id)}`, { method: 'PATCH', body: patch }),
      removeBinding: (id) => transport.json(`/im/sessions/bindings/${encodeURIComponent(id)}`, { method: 'DELETE' }),
      testBinding: (id) => transport.json(`/im/sessions/bindings/${encodeURIComponent(id)}/test`, { method: 'POST', body: {} }),
      channelViews: (sessionId) => transport.json(`/im/sessions/targets/${encodeURIComponent(sessionId)}/channels`),
      setNotificationChannel: (sessionId, channelId, enabled) => transport.json(`/im/sessions/targets/${encodeURIComponent(sessionId)}/notify/${encodeURIComponent(channelId)}`, { method: 'PUT', body: { enabled } }),
      removeNotificationChannel: (sessionId, channelId) => transport.json(`/im/sessions/targets/${encodeURIComponent(sessionId)}/notify/${encodeURIComponent(channelId)}`, { method: 'DELETE' }),
      setInternalChannel: (sessionId, enabled) => transport.json(`/im/sessions/targets/${encodeURIComponent(sessionId)}/internal`, { method: 'PUT', body: { enabled } }),
      startWechatQr: () => transport.json('/im/sessions/wechat/qrcode', { method: 'POST', body: {} }),
      pollWechatQr: (id, verifyCode) => transport.json(`/im/sessions/wechat/qrcode/${encodeURIComponent(id)}/poll`, { method: 'POST', body: verifyCode === undefined ? {} : { verify_code: verifyCode } }),
      cancelWechatQr: (id) => transport.json(`/im/sessions/wechat/qrcode/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: {} }),
    },

    secrets: {
      reveal: (ref) => transport.json('/secrets:reveal', { method: 'POST', body: { ref } }),
    },

    executors: {
      discover: async (options) => parse(await transport.json('/executors/discovery', options), validator?.executorDiscovery),
      list: () => transport.json('/executors'),
      listAccountSources: async (executorId, options) => parse(await transport.json(`/executors/${encodeURIComponent(executorId)}/account-sources`, options), validator?.executorAccountSources),
      listAccounts: async (executorId, source, options) => parse(await transport.json(`/executors/${encodeURIComponent(executorId)}/accounts`, { ...options, query: { source } }), validator?.executorAccounts),
      listInstallations: (options) => transport.json('/executors/installations', options),
      install: (executorId, options) => transport.json(
        `/executors/${encodeURIComponent(executorId)}/install`, { ...options, method: 'POST', body: {} },
      ),
      rollback: (executorId, options) => transport.json(
        `/executors/${encodeURIComponent(executorId)}/rollback`, { ...options, method: 'POST', body: {} },
      ),
      getModels: (executorId, options) => transport.json<import('@kiki/protocol').GetExecutorModelsResponse>(
        `/executors/${encodeURIComponent(executorId)}/models`, options,
      ),
      refreshModels: (executorId, options) => transport.json<import('@kiki/protocol').RefreshExecutorModelsResponse>(
        `/executors/${encodeURIComponent(executorId)}/models:refresh`, { ...options, method: 'POST', body: {} },
      ),
      listLocalSessions: (executorId, query, options) => transport.json(
        `/executors/${encodeURIComponent(executorId)}/local-sessions`, { ...options, query },
      ),
      getLocalSession: (executorId, localSessionId, options) => transport.json(
        `/executors/${encodeURIComponent(executorId)}/local-sessions/${encodeURIComponent(localSessionId)}`, options,
      ),
      resumeLocalSession: (executorId, localSessionId, body, options) => transport.json(
        `/executors/${encodeURIComponent(executorId)}/local-sessions/${encodeURIComponent(localSessionId)}/resume`,
        { ...options, method: 'POST', body },
      ),
    },

    harnessQuota: {
      cached: async (options) => parse(await transport.json('/harness-quota', options), validator?.harnessQuotaCache),
      read: async (source, options) => parse(await transport.json('/harness-quota/read', {
        ...options, method: 'POST', body: parse({ source }, validator?.harnessQuotaReadInput),
      }), validator?.harnessQuotaCache),
      performAction: async (sourceId, body, options) => parse(
        await transport.json(`/harness-quota/${encodeURIComponent(sourceId)}/action`, {
          ...options, method: 'POST', body: parse(body, validator?.harnessQuotaActionInput),
        }),
        validator?.harnessQuotaActionOutput,
      ),
    },

    agents: {
      referenceCandidates: async (query, options) => parse(
        await transport.json('/agents/references', { ...options, query: parse(query, validator?.agentRefCandidatesQuery) }),
        validator?.agentRefCandidatesOutput,
      ),
      list: (query?: string | ListNamedAgentProfilesQuery) => transport.json<ListNamedAgentProfilesResponse>('/agents', {
        query: typeof query === 'string' ? { workspace_id: query } : query,
      }),
      previewFile: (body, options) => transport.json(
        '/agent-profiles/file-preview', { ...options, method: 'POST', body },
      ),
      previewExecutorPrompt: (name, body = {}) => transport.json(
        `/agents/${encodeURIComponent(name)}/executor-prompt:preview`, { method: 'POST', body },
      ),
      previewModelMenu: (name, body, options) => transport.json(
        `/agents/${encodeURIComponent(name)}/model-menu:preview`, { ...options, method: 'POST', body },
      ),
      create: (body: CreateNamedAgentProfileRequest) => transport.json<NamedAgentProfile>(
        '/agent-profiles', { method: 'POST', body },
      ),
      update: (name: string, body: UpdateNamedAgentProfileRequest) => transport.json<NamedAgentProfile>(
        `/agents/${encodeURIComponent(name)}`,
        { method: 'PATCH', body },
      ),
      delete: (name: string, query: { readonly workspace_id: string; readonly scope: 'user' | 'project'; readonly source_file?: string }) =>
        transport.json<{ readonly deleted: true; readonly name: string; readonly scope: 'user' | 'project'; readonly source_file: string }>(
          `/agents/${encodeURIComponent(name)}`,
          { method: 'DELETE', query },
        ),
      shipped: {
        list: () => transport.json<ListShippedAgentProfilesResponse>('/agents/shipped'),
        restore: (id: string) => transport.json<ShippedAgentProfile>(
          `/agents/shipped/${encodeURIComponent(id)}:restore`,
          { method: 'POST', body: {} },
        ),
      },
    },

    filesystem: {
      browseHostFolder: (path, options) => transport.json<FsBrowseResponse>('/fs:browse', {
        query: {
          ...(path === undefined ? {} : { path }),
          ...(options?.includeFiles === true ? { include_files: 'true' } : {}),
        },
        signal: options?.signal,
        timeoutMs: options?.timeoutMs,
      }),
      openHtmlPreview: (input: import('@kiki/protocol').HtmlPreviewRequest, options?: HttpRestRequestOptions) => transport.json<import('@kiki/protocol').HtmlPreviewResponse>('/fs:html-preview', { ...options, method: 'POST', body: input }),
      closeHtmlPreview: async (previewId: string, options?: HttpRestRequestOptions) => { await transport.json<null>(`/fs:html-preview/${encodeURIComponent(previewId)}`, { ...options, method: 'DELETE' }); },
      readHostFile: (path: string, options?: HttpRestRequestOptions) => transport.raw(
        '/fs:content',
        { method: 'GET', query: { path }, cache: 'no-store', signal: options?.signal, timeoutMs: options?.timeoutMs },
        (response) => response.text(),
      ),
      previewHostFile: (path: string, maxBytes: number, options?: HttpRestPreviewHostFileOptions) => transport.raw(
        '/fs:content',
        {
          method: 'GET',
          query: { path },
          cache: 'no-store',
          headers: previewHostFileHeaders(maxBytes, options?.ifNoneMatch),
          signal: options?.signal,
          timeoutMs: options?.timeoutMs,
        },
        decodePreviewHostFile(maxBytes),
      ),
      readHostFileBytes: (path: string, options) => readBinary(transport, '/fs:content', {
        query: { path }, signal: options?.signal, timeoutMs: options?.timeoutMs, headers: mediaHeaders(options),
      }, options?.maxBytes),
      readHostMediaPreview: (path, options) => readBinary(transport, '/fs:content', {
        query: { path, preview: 'media' }, signal: options?.signal, timeoutMs: options?.timeoutMs, headers: mediaHeaders(options),
      }, MEDIA_PREVIEW_MAX_BYTES),
      downloadHostFile: (path, sink, options) => transport.raw('/fs:content', {
        method: 'GET', expectBinary: true, query: { path }, signal: options?.signal, timeoutMs: options?.timeoutMs ?? 0, headers: mediaHeaders(options),
      }, (response) => consumeMedia(response, sink, options?.signal)),
      workspaceFsSearch: (workspace: string, body, options) => transport.json<FsSearchResponse>('/workspace/fs:search', {
        method: 'POST',
        body: { ...body, workspace },
        signal: options?.signal,
        timeoutMs: options?.timeoutMs,
      }),
    },

    threads: {
      messages: (query, options) => transport.json('/threads/messages', {
        query, signal: options?.signal, timeoutMs: options?.timeoutMs,
      }),
    },

    search: {
      messages: (body, options) => transport.json('/search', {
        method: 'POST',
        body,
        signal: options?.signal,
        timeoutMs: options?.timeoutMs,
      }),
      retry: () => transport.json('/search/retry', { method: 'POST' }),
      status: () => transport.json('/search/status', { method: 'GET' }),
    },

    cron: {
      script: (sessionId, script) => transport.json<{ readonly execution: CronScriptExecution | null }>(
        '/cron/scripts', { query: { session_id: sessionId, script } },
      ),
      get: (taskId, query = {}) => transport.json<{ readonly task: HttpRestCronTaskDetail }>(
        `/cron/${encodeURIComponent(taskId)}`, { query: { session_id: query.session_id } },
      ),
      create: (input) => transport.json<{ readonly task: HttpRestCronTaskDetail }>(
        '/cron', { method: 'POST', body: input },
      ),
      update: (taskId, input, query = {}) => transport.json<{ readonly task: HttpRestCronTaskDetail }>(
        `/cron/${encodeURIComponent(taskId)}`, { method: 'PATCH', body: input, query: { session_id: query.session_id } },
      ),
      list: (query: HttpRestCronTaskQuery = {}) => transport.json<{
        readonly items: readonly HttpRestCronTask[];
        readonly has_more?: boolean;
        readonly next_offset?: number;
      }>(
        '/cron',
        { query: { session_id: query.session_id, page_size: query.page_size, offset: query.offset } },
      ),
      pause: (taskId, query: HttpRestCronTaskQuery = {}) => transport.json<{ readonly task: HttpRestCronTask }>(
        `/cron/${encodeURIComponent(taskId)}:pause`,
        { method: 'POST', body: {}, query: { session_id: query.session_id } },
      ),
      resume: (taskId, query: HttpRestCronTaskQuery = {}) => transport.json<{ readonly task: HttpRestCronTask }>(
        `/cron/${encodeURIComponent(taskId)}:resume`,
        { method: 'POST', body: {}, query: { session_id: query.session_id } },
      ),
      run: (taskId, query: HttpRestCronTaskQuery = {}) => transport.json<CronRunResult>(
        `/cron/${encodeURIComponent(taskId)}:run`,
        { method: 'POST', body: {}, query: { session_id: query.session_id } },
      ),
      remove: (taskId, query: HttpRestCronTaskQuery = {}) => transport.json<{ readonly deleted: true }>(
        `/cron/${encodeURIComponent(taskId)}`,
        { method: 'DELETE', query: { session_id: query.session_id } },
      ),
    },

    runtime: {
      listTools: (sessionId) => transport.json<ListToolsResponse>('/tools', {
        query: sessionId === undefined ? undefined : { session_id: sessionId },
      }),
      listMcpServers: () => transport.json<ListMcpServersResponse>('/mcp/runtime/servers'),
      restartMcpServer: (serverId) => transport.json('/mcp/runtime/servers/' + encodeURIComponent(serverId) + ':restart', {
        method: 'POST',
        body: {},
      }),
    },

    plugins: {
      navigation: () => transport.json('/plugins/navigation'),
      models: async () => parse(await transport.json('/plugins/models'), validator?.pluginModelCatalog),
      usage: (target) => transport.json('/plugins/usage', { query: target }),
      setUsage: (input) => transport.json('/plugins/usage', { method: 'POST', body: input }),
      marketplace: () => transport.json('/plugins/marketplace'),
      preview: (input) => transport.json('/plugins:preview', {
        method: 'POST',
        body: input,
        timeoutMs: 0,
      }),
      install: (input) => transport.json('/plugins', {
        method: 'POST',
        body: typeof input === 'string' ? { source: input } : input,
        timeoutMs: 0,
      }),
      info: (id: string) => transport.json('/plugins/' + encodeURIComponent(id)),
      settings: (id: string) => transport.json(`/plugins/${encodeURIComponent(id)}/settings`),
      setSettings: (id: string, input) => transport.json(`/plugins/${encodeURIComponent(id)}/settings`, { method: 'POST', body: input }),
      setEnabled: (id: string, enabled: boolean, options?: { readonly defaultEnabled?: boolean }) => transport.json(
        `/plugins/${encodeURIComponent(id)}:${enabled ? 'enable' : 'disable'}`,
        { method: 'POST', body: options?.defaultEnabled === undefined ? {} : { defaultEnabled: options.defaultEnabled } },
      ),
      remove: (id: string, options) => transport.json(
        `/plugins/${encodeURIComponent(id)}:remove`,
        { method: 'POST', body: options ?? {} },
      ),
      rollback: (id: string) => transport.json(
        `/plugins/${encodeURIComponent(id)}:rollback`,
        { method: 'POST', body: {} },
      ),
      reload: (id: string) => transport.json(
        `/plugins/${encodeURIComponent(id)}:reload`,
        { method: 'POST', body: {} },
      ),
      installPrerequisite: (id: string, input) => transport.json(
        `/plugins/${encodeURIComponent(id)}:install-prerequisite`,
        { method: 'POST', body: input, timeoutMs: 0 },
      ),
      panels: (target) => transport.json('/plugins/panels', { query: target }),
      panelDocument: (id: string, panelId: string, target) => transport.json(
        `/plugins/${encodeURIComponent(id)}/panels/${encodeURIComponent(panelId)}/document`, { query: target },
      ),
      panelBridge: (id: string, panelId: string, input) => transport.json(
        `/plugins/${encodeURIComponent(id)}/panels/${encodeURIComponent(panelId)}/bridge`,
        { method: 'POST', body: input },
      ),
      commands: (target) => transport.json('/plugins/commands', { query: target }),
      recommend: (input) => transport.json('/plugins/recommendations/match', { method: 'POST', body: input }),
      dismissRecommendation: (id: string) => transport.json(
        `/plugins/${encodeURIComponent(id)}:dismiss-recommendation`, { method: 'POST', body: {} },
      ),
    },

    modelAliases: {
      list: () => transport.json('/model-aliases'),
      get: (aliasName: string) => transport.json(`/model-aliases/${encodeURIComponent(aliasName)}`),
      create: (input) => transport.json('/model-aliases', { method: 'POST', body: input }),
      update: (aliasName: string, input) => transport.json(`/model-aliases/${encodeURIComponent(aliasName)}`, { method: 'PATCH', body: input }),
      remove: (aliasName: string) => transport.json(`/model-aliases/${encodeURIComponent(aliasName)}`, { method: 'DELETE' }),
    },

    modelRoutingScripts: {
      list: () => transport.json('/model-routing-scripts'),
      get: (scriptId: string) => transport.json(`/model-routing-scripts/${encodeURIComponent(scriptId)}`),
      create: (input) => transport.json('/model-routing-scripts', { method: 'POST', body: input }),
      update: (scriptId: string, input) => transport.json(`/model-routing-scripts/${encodeURIComponent(scriptId)}`, { method: 'PATCH', body: input }),
      remove: (scriptId: string) => transport.json(`/model-routing-scripts/${encodeURIComponent(scriptId)}`, { method: 'DELETE' }),
    },

    auth: {
      summary: () => transport.json<AuthSummary>('/auth'),
    },
  };
}

const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true });
const utf8LossyDecoder = new TextDecoder('utf-8');

function previewHostFileHeaders(maxBytes: number, ifNoneMatch?: string): Record<string, string> {
  const headers: Record<string, string> = { range: `bytes=0-${maxBytes - 1}` };
  if (ifNoneMatch !== undefined) headers['if-none-match'] = ifNoneMatch;
  return headers;
}

function hasBinaryControlBytes(bytes: Uint8Array): boolean {
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x7f &&
    bytes[1] === 0x45 &&
    bytes[2] === 0x4c &&
    bytes[3] === 0x46
  ) {
    return true;
  }
  for (let i = 0; i < bytes.length; i += 1) {
    const byte = bytes[i]!;
    if (byte === 0x00 || byte === 0x7f) return true;
    if (byte < 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d) {
      return true;
    }
  }
  return false;
}

function trimIncompleteTrailingUtf8(bytes: Uint8Array): Uint8Array {
  let continuationStart = bytes.length;
  let continuationCount = 0;
  while (continuationStart > 0 && continuationCount < 3 && (bytes[continuationStart - 1]! & 0xc0) === 0x80) {
    continuationStart -= 1;
    continuationCount += 1;
  }
  const leadIndex = continuationStart - 1;
  if (leadIndex < 0) return bytes;
  const lead = bytes[leadIndex]!;
  const expected = lead >= 0xc2 && lead <= 0xdf ? 2
    : lead >= 0xe0 && lead <= 0xef ? 3
      : lead >= 0xf0 && lead <= 0xf4 ? 4
        : undefined;
  if (expected === undefined || bytes.length - leadIndex >= expected) return bytes;
  const second = bytes[leadIndex + 1];
  if (second !== undefined && (second < 0x80 || second > 0xbf)) return bytes;
  if (lead === 0xe0 && second !== undefined && second < 0xa0) return bytes;
  if (lead === 0xed && second !== undefined && second > 0x9f) return bytes;
  if (lead === 0xf0 && second !== undefined && second < 0x90) return bytes;
  if (lead === 0xf4 && second !== undefined && second > 0x8f) return bytes;
  return bytes.subarray(0, leadIndex);
}

function decodePreviewHostFile(maxBytes: number) {
  return async (response: Response): Promise<import('../../core/facade/http-rest.js').HttpRestPreviewHostFileResult> => {
    const etag = response.headers.get('etag') ?? undefined;
    if (response.status === 304) {
      return { text: '', truncated: false, lossless: true, etag, notModified: true };
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    const truncated =
      response.status === 206 &&
      Number(response.headers.get('content-range')?.split('/')[1]) > maxBytes;
    const decodedBytes = truncated ? trimIncompleteTrailingUtf8(bytes) : bytes;
    if (!hasBinaryControlBytes(bytes)) {
      try {
        const text = utf8FatalDecoder.decode(decodedBytes);
        return { text, truncated, lossless: true, etag };
      } catch {
        // Fall through to lossy decode below.
      }
    }
    return {
      text: utf8LossyDecoder.decode(decodedBytes),
      truncated,
      lossless: false,
      etag,
    };
  };
}

function mediaHeaders(options?: import('../../core/facade/http-rest.js').HttpRestMediaOptions): Record<string, string> {
  return { ...(options?.ifNoneMatch === undefined ? {} : { 'if-none-match': options.ifNoneMatch }), ...(options?.range === undefined ? {} : { range: options.range }) };
}

function mediaMetadata(response: Response): Omit<import('../../core/facade/http-rest.js').HttpRestMediaReceipt, 'bytes'> {
  const mime = response.headers.get('content-type')?.split(';', 1)[0]?.trim() || 'application/octet-stream';
  const match = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/iu.exec(response.headers.get('content-disposition') ?? '');
  let name = match?.[1];
  if (name !== undefined) { try { name = decodeURIComponent(name); } catch {} }
  const contentRange = response.headers.get('content-range') ?? undefined;
  const length = contentRange?.match(/\/(\d+)$/u)?.[1] ?? response.headers.get('content-length');
  const total = length === null || length === undefined ? undefined : Number(length);
  return { mime, name, etag: response.headers.get('etag') ?? undefined, contentRange, totalBytes: total !== undefined && Number.isSafeInteger(total) && total >= 0 ? total : undefined, notModified: response.status === 304 };
}

const FS_READ_MAX_LENGTH_BYTES = 10_485_760;
const FS_READ_DEFAULT_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const FS_READ_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const FS_READ_ENVELOPE_OVERHEAD_BYTES = 64 * 1024;

function fsReadMaxResponseBytes(length: number | undefined): number {
  const clamped = Math.min(FS_READ_MAX_LENGTH_BYTES, Math.max(0, Math.trunc(length ?? 1_048_576)));
  const encoded = Math.ceil((clamped * 4) / 3) + FS_READ_ENVELOPE_OVERHEAD_BYTES;
  return Math.min(FS_READ_MAX_RESPONSE_BYTES, Math.max(FS_READ_DEFAULT_MAX_RESPONSE_BYTES, encoded));
}

async function consumeMedia(response: Response, sink: import('../../core/facade/http-rest.js').HttpRestMediaSink, signal?: AbortSignal, maxBytes = Infinity): Promise<import('../../core/facade/http-rest.js').HttpRestMediaReceipt> {
  const metadata = mediaMetadata(response);
  let bytes = 0;
  signal?.throwIfAborted();
  if (metadata.totalBytes !== undefined && metadata.totalBytes > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new Error('Media preview exceeds its byte budget');
  }
  if (response.body === null) return { ...metadata, bytes };
  const reader = response.body.getReader();
  const onAbort = () => { void reader.cancel(signal?.reason).catch(() => {}); };
  signal?.addEventListener('abort', onAbort, { once: true });
  let complete = false;
  try {
    for (;;) {
      signal?.throwIfAborted();
      const chunk = await reader.read();
      signal?.throwIfAborted();
      if (chunk.done) { complete = true; break; }
      for (let offset = 0; offset < chunk.value.byteLength; offset += 64 * 1024) {
        signal?.throwIfAborted();
        const value = chunk.value.subarray(offset, Math.min(chunk.value.byteLength, offset + 64 * 1024));
        bytes += value.byteLength;
        if (bytes > maxBytes) throw new Error('Media preview exceeds its byte budget');
        await sink(value, { ...metadata, bytes });
      }
    }
    return { ...metadata, bytes };
  } finally {
    signal?.removeEventListener('abort', onAbort);
    if (!complete) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function readBinary(
  transport: HttpRestTransport,
  path: string,
  options?: Pick<HttpRestJsonOptions, 'query' | 'signal' | 'timeoutMs' | 'expectBinary' | 'headers'>,
  maxBytes?: number,
) {
  return transport.raw(path, { ...options, method: 'GET', expectBinary: true }, async (response) => {
    if (maxBytes === undefined) return { ...mediaMetadata(response), bytes: new Uint8Array(await response.arrayBuffer()) };
    const chunks: Uint8Array[] = [];
    const receipt = await consumeMedia(response, (chunk) => { chunks.push(chunk); }, options?.signal, maxBytes);
    const bytes = new Uint8Array(receipt.bytes);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return { ...receipt, bytes };
  });
}
