// @vitest-environment jsdom

/**
 * Real end-to-end Multi-Space, Left Sidebar, SpaceSwitchSheet, and In-Place
 * Place Routing integration tests (ESC-20261122-004).
 *
 * Zero module mocks on connection state! Mounts the REAL `ConnectionProvider`,
 * REAL `NavScopeBoundary`, REAL `App` (`PlaceClientsProvider`, `Sidebar`,
 * `SpaceScopeControl`, `SpaceSwitchSheet`, `PlaceClientProvider`,
 * `SpaceViewState`, and `SessionRouteView`) against a real HTTP fetch router
 * serving Local Home A and brokered Remote Peers B & C via
 * `POST /api/remote-connections/<id>/call`.
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { CONNECTION_PROTOCOL, type MetaResponse, type RemoteConnection, type Session } from '@kiki/protocol';
import {
  readLayoutPreferences,
  resetLayoutPreferencesForTests,
  writeDesktopPrefs,
  writeLayoutPreferences,
  writeShownPinnedNavItems,
} from '@kiki/session-core/settings';
import { activeSpace, configureSpaceStorage } from '@kiki/session-core/storage';

import { App } from '../App';
import { composerInput } from '../components/composerInputTestUtils';
import { NavScopeBoundary } from '../components/NavScopeBoundary';
import { HostProvider, browserHost, type HostAdapter } from '../host';
import { I18nProvider } from '../i18n';
import { clearNavHistory } from '../lib/navHistory';
import { resetLaunchWindowMode } from '../lib/spaces';
import { ConnectionProvider } from './connection';

const LOCAL_ENDPOINT = 'http://local.example.test';
const LOCAL_TOKEN = 'local-test-token';
const LOCAL_HOME_ID = 'home-local-A';
const MAC_CONN_ID = '11111111-1111-4111-8111-111111111111';
const MAC_HOME_ID = 'home-mac-B';
const GPU_CONN_ID = '22222222-2222-4222-8222-222222222222';
const GPU_HOME_ID = 'home-gpu-C';
const SELF_CONN_ID = '33333333-3333-4333-8333-333333333333';

function makeSession(overrides: Partial<Session> & { id: string; title: string; workspace_id: string }): Session {
  const now = new Date().toISOString();
  return {
    id: overrides.id,
    title: overrides.title,
    workspace_id: overrides.workspace_id,
    created_at: overrides.created_at ?? now,
    updated_at: overrides.updated_at ?? now,
    own_updated_at: overrides.own_updated_at ?? now,
    metadata: overrides.metadata ?? { cwd: `/work/${overrides.workspace_id}` },
    archived: overrides.archived ?? false,
    busy: overrides.busy ?? false,
    executing: overrides.executing ?? overrides.busy ?? false,
    main_turn_active: overrides.main_turn_active ?? overrides.busy ?? false,
    pending_interaction: overrides.pending_interaction ?? 'none',
    last_seq: overrides.last_seq ?? 3,
    last_turn_reason: overrides.last_turn_reason ?? 'completed',
    agent_config: overrides.agent_config ?? {
      model: 'axon/test-model',
      thinking_effort: 'medium',
      permission_mode: 'manual',
      plan_mode: false,
    },
    ephemeral: overrides.ephemeral ?? false,
  } as Session;
}

const LOCAL_SESSIONS: readonly Session[] = [
  makeSession({ id: 'session-L1', title: 'Local Blender MMD Pipeline', workspace_id: 'ws-creator', busy: true }),
  makeSession({ id: 'session-L2', title: 'Local Nia Director Cut', workspace_id: 'ws-nia', busy: true }),
  makeSession({ id: 'session-L3', title: 'Local EasyAgent Triage', workspace_id: 'ws-easy', busy: false }),
];

const MAC_SESSIONS: readonly Session[] = [
  makeSession({ id: 'session-R1', title: 'Mac Swift Metal Shader', workspace_id: 'ws-mac-metal', busy: true }),
  makeSession({ id: 'session-R2', title: 'Mac Xcode Signing Fix', workspace_id: 'ws-mac-ios', busy: false }),
];

const GPU_SESSIONS: readonly Session[] = [
  makeSession({ id: 'session-G1', title: 'Dorm 3090 Ada Mesh Audit', workspace_id: 'ws-gpu-render', busy: true }),
];

const LOCAL_WORKSPACES = [
  { id: 'ws-creator', name: 'Creator', root: 'E:/Creator', pinned: false },
  { id: 'ws-nia', name: 'nia', root: 'E:/nia', pinned: false },
  { id: 'ws-easy', name: 'EasyAgent', root: 'C:/Programs/AI/EasyAgent', pinned: false },
];

const MAC_WORKSPACES = [
  { id: 'ws-mac-metal', name: 'MetalLab', root: '/Users/alice/MetalLab', pinned: false },
  { id: 'ws-mac-ios', name: 'XcodeApp', root: '/Users/alice/XcodeApp', pinned: false },
];

const SIYU_SPACE_ID = 'h-niatavern01';
const SIYU_SERVER_HOME_ID = 'home-siyu-D';
const SUBTEXT_SPACE_ID = 'h-subtext01';
const SUBTEXT_SERVER_HOME_ID = 'home-subtext-E';

const SIYU_SESSIONS: readonly Session[] = [
  makeSession({ id: 'session-S1', title: '妮娅 · 酒馆夜话', workspace_id: 'ws-siyu', busy: true }),
];

const SUBTEXT_SESSIONS: readonly Session[] = [
  makeSession({ id: 'session-SUB1', title: 'Subtext Gatekeeper Spec', workspace_id: 'ws-subtext', busy: false }),
];

const SIYU_WORKSPACES = [
  { id: 'ws-siyu', name: 'Tavern', root: 'E:/Tavern', pinned: false },
];

const SUBTEXT_WORKSPACES = [
  { id: 'ws-subtext', name: 'SubtextRepo', root: 'E:/Subtext', pinned: false },
];

const GPU_WORKSPACES = [
  { id: 'ws-gpu-render', name: 'RenderRig', root: 'D:/RenderRig', pinned: false },
];

const REMOTE_CONNECTIONS: readonly RemoteConnection[] = [
  {
    id: MAC_CONN_ID,
    label: 'MacBook Air',
    endpoint: 'https://mac.example.test:58627',
    target: { homeId: MAC_HOME_ID, hostId: 'host-mac', protocol: CONNECTION_PROTOCOL },
    credentialRef: MAC_CONN_ID,
    enabled: true,
    purposes: ['gui'],
    backgroundSummary: true,
    state: 'online',
    activeLeases: 0,
    rttMs: 38,
    summary: {
      value: { online: true, busy_sessions: 1, needs_you_sessions: 0, revision: 'r1', as_of: Date.now(), platform: 'darwin' },
      lastSeen: Date.now(),
      stale: false,
    },
  },
  {
    id: GPU_CONN_ID,
    label: 'Dorm 3090',
    endpoint: 'https://gpu.example.test:58627',
    target: { homeId: GPU_HOME_ID, hostId: 'host-gpu', protocol: CONNECTION_PROTOCOL },
    credentialRef: GPU_CONN_ID,
    enabled: true,
    purposes: ['gui'],
    backgroundSummary: true,
    state: 'online',
    activeLeases: 0,
    rttMs: 10,
    summary: {
      value: { online: true, busy_sessions: 1, needs_you_sessions: 0, revision: 'r1', as_of: Date.now(), platform: 'win32' },
      lastSeen: Date.now(),
      stale: false,
    },
  },
  // Self-loop record whose target.homeId equals LOCAL_HOME_ID — MUST be discarded!
  {
    id: SELF_CONN_ID,
    label: 'Self Loopback Ghost',
    endpoint: LOCAL_ENDPOINT,
    target: { homeId: LOCAL_HOME_ID, hostId: 'host-self', protocol: CONNECTION_PROTOCOL },
    credentialRef: SELF_CONN_ID,
    enabled: true,
    purposes: ['gui'],
    backgroundSummary: true,
    state: 'online',
    activeLeases: 0,
    rttMs: 1,
  },
];

function makeMeta(homeId: string, serverId: string): MetaResponse {
  return {
    server_id: serverId,
    server_home_id: homeId,
    server_instance_id: `${serverId}-inst`,
    current_space_id: 'main',
    version: '0.6.0-test',
    started_at: new Date().toISOString(),
    capabilities: { terminal: false },
  } as unknown as MetaResponse;
}

function envelope(data: unknown, status = 200): Response {
  return new Response(JSON.stringify({ code: 0, msg: 'ok', data, request_id: 'req-test' }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function notFound(msg = 'session_not_found'): Response {
  return new Response(JSON.stringify({ code: 40401, msg, data: null, request_id: 'req-test' }), {
    status: 404,
    headers: { 'content-type': 'application/json' },
  });
}

class MockWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;
  readyState = MockWebSocket.CONNECTING;
  url: string;
  onopen: ((ev: Event) => void) | null = null;
  onclose: ((ev: Event) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  private listeners = new Map<string, Set<EventListener>>();

  constructor(url: string) {
    this.url = url;
    queueMicrotask(() => {
      this.readyState = MockWebSocket.OPEN;
      const ev = new Event('open');
      this.onopen?.(ev);
      for (const fn of this.listeners.get('open') ?? []) fn(ev);
    });
  }

  addEventListener(type: string, listener: EventListener): void {
    let set = this.listeners.get(type);
    if (set === undefined) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: EventListener): void {
    this.listeners.get(type)?.delete(listener);
  }

  send(): void {}

  close(): void {
    this.readyState = MockWebSocket.CLOSED;
  }
}

interface RecordedBrokerPrompt {
  readonly connectionId: string;
  readonly sessionId: string;
  readonly body: Record<string, unknown>;
}

function createFakeServer(options?: {
  readonly subtextInitiallyCold?: boolean;
  readonly isolatedSpace?: {
    readonly id: string;
    readonly name: string;
    readonly color?: string;
    readonly path: string;
    readonly sessions: readonly Session[];
    readonly workspaces: ReadonlyArray<{ id: string; name: string; root: string; pinned: boolean }>;
  };
}) {
  let subtextHot = options?.subtextInitiallyCold !== true;
  const isolated = options?.isolatedSpace;
  const recordedBrokerPrompts: RecordedBrokerPrompt[] = [];
  const recordedLocalHomePrompts: Array<{ homeId: string; sessionId: string; body: Record<string, unknown> }> = [];
  const recordedBrokerCalls: Array<{ connectionId: string; operation: string; params?: Record<string, string>; body?: unknown }> = [];
  const recordedLocalCalls: Array<{ method: string; path: string; body?: unknown }> = [];

  const handleProcedure = (proc: { service?: string; method?: string } | undefined): unknown => {
    const svc = proc?.service ?? '';
    const m = proc?.method ?? '';
    if (svc === 'requestGovernance' && (m === 'getSnapshot' || m === 'snapshot')) {
      return { domainId: 'test', runtimeEpoch: 'e1', seq: 1, asOf: new Date().toISOString(), active: 0, queued: 0, rules: [], dimensions: [], waiting: [] };
    }
    if (m === 'listModels') return { items: [{ id: 'axon/test-model', provider_id: 'axon', remote_id: 'test-model', display_name: 'Test Model', max_context_size: 128000, support_efforts: ['medium'], default_effort: 'medium' }] };
    if (m === 'listProviders') return { items: [{ id: 'axon', type: 'openai', configured: true }] };
    if (m === 'listPlugins') return { plugins: [] };
    if (m === 'listMethods' || m === 'methods') return [];
    if (m === 'listModelSwitches') return { items: [] };
    if (m === 'listMcpSessionCapabilities') return { servers: [] };
    if (m === 'read') return { panels: [] };
    return {};
  };

  const handleDomainApi = (
    domain: 'local' | 'mac' | 'gpu' | 'siyu' | 'subtext',
    operationOrPath: string,
    method: string,
    body: unknown,
    params?: Record<string, string>,
  ): Response => {
    const sessions =
      domain === 'local'
        ? (isolated?.sessions ?? LOCAL_SESSIONS)
        : domain === 'mac'
          ? MAC_SESSIONS
          : domain === 'gpu'
            ? GPU_SESSIONS
            : domain === 'siyu'
              ? SIYU_SESSIONS
              : SUBTEXT_SESSIONS;
    const workspaces =
      domain === 'local'
        ? (isolated?.workspaces ?? LOCAL_WORKSPACES)
        : domain === 'mac'
          ? MAC_WORKSPACES
          : domain === 'gpu'
            ? GPU_WORKSPACES
            : domain === 'siyu'
              ? SIYU_WORKSPACES
              : SUBTEXT_WORKSPACES;
    const meta =
      domain === 'local'
        ? (isolated !== undefined
            ? { ...makeMeta(`home-${isolated.id}`, `srv-${isolated.id}`), current_space_id: isolated.id }
            : makeMeta(LOCAL_HOME_ID, 'srv-local'))
        : domain === 'mac'
          ? makeMeta(MAC_HOME_ID, 'srv-mac')
          : domain === 'gpu'
            ? makeMeta(GPU_HOME_ID, 'srv-gpu')
            : domain === 'siyu'
              ? makeMeta(SIYU_SERVER_HOME_ID, 'srv-siyu')
              : makeMeta(SUBTEXT_SERVER_HOME_ID, 'srv-subtext');

    if (operationOrPath === 'meta' || operationOrPath === '/api/meta') return envelope(meta);
    if (operationOrPath === 'sessions' || operationOrPath === '/api/sessions') {
      return envelope({ items: sessions, has_more: false });
    }
    if (operationOrPath === 'ephemeralSessions' || operationOrPath === '/api/sessions/ephemeral') {
      return envelope({ items: [], has_more: false });
    }
    if (operationOrPath === 'workspaces' || operationOrPath === '/api/workspaces/catalog' || operationOrPath === '/api/workspaces') {
      return envelope({ items: workspaces });
    }
    if (operationOrPath === 'rooms' || operationOrPath === 'roomItems' || operationOrPath === '/api/rooms/items' || operationOrPath === '/api/rooms' || operationOrPath === 'bots' || operationOrPath === '/api/bots') {
      return envelope([]);
    }
    if (operationOrPath === 'session') {
      const hit = sessions.find((s) => s.id === params?.['sessionId']);
      return hit !== undefined ? envelope(hit) : notFound();
    }
    if (operationOrPath === 'prompt' || (method === 'POST' && /^\/api\/sessions\/[^/]+\/prompts$/.test(operationOrPath))) {
      const sid =
        params?.['sessionId'] ??
        decodeURIComponent(/^\/api\/sessions\/([^/]+)\/prompts$/.exec(operationOrPath)?.[1] ?? '');
      const payload = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
      if (domain === 'mac' || domain === 'gpu') {
        recordedBrokerPrompts.push({
          connectionId: domain === 'mac' ? MAC_CONN_ID : GPU_CONN_ID,
          sessionId: sid,
          body: payload,
        });
      } else if (domain === 'siyu' || domain === 'subtext') {
        recordedLocalHomePrompts.push({
          homeId: domain === 'siyu' ? SIYU_SPACE_ID : SUBTEXT_SPACE_ID,
          sessionId: sid,
          body: payload,
        });
      }
      return envelope({
        prompt_id: (payload['prompt_id'] as string | undefined) ?? 'prompt-durable-1',
        user_message_id: 'msg-r1-durable-1',
        status: 'queued',
        admission: payload['admission'] === 'durable' ? 'admitted' : undefined,
        content: Array.isArray(payload['content']) ? payload['content'] : [{ type: 'text', text: '' }],
        created_at: new Date().toISOString(),
      });
    }
    if (operationOrPath === 'snapshot') {
      const sid = params?.['sessionId'] ?? '';
      const hit = sessions.find((s) => s.id === sid);
      return envelope({
        as_of_seq: 3,
        epoch: 'epoch-1',
        session: hit ?? makeSession({ id: sid, title: sid, workspace_id: workspaces[0]!.id }),
        messages: { items: [], has_more: false },
        in_flight_turn: null,
        subagents: [],
        pending_approvals: [],
        pending_questions: [],
      });
    }
    if (operationOrPath === 'transcript') {
      const sid = params?.['sessionId'] ?? '';
      return envelope({
        agent_id: 'main',
        session_id: sid,
        items: [],
        has_more: false,
        tasks: [],
        interactions: [],
        attachments: [],
        todos: [],
        prompts: [],
        meta: {},
        agents: [{ agentId: 'main', type: 'main' }],
        pending_interactions: [],
        seq: 3,
        cursor: { seq: 3, epoch: 'epoch-1' },
        coverage: { kind: 'full', hasMoreOlder: false },
        transcript_coverage_version: 2,
      });
    }
    if (
      operationOrPath === '/api/memory/settings' ||
      (operationOrPath === 'memoryEntries' && params?.['scope'] === 'settings')
    ) {
      return envelope({ enabled: true, approval: 'auto', budget: 2000, workspaces: {} });
    }
    if (
      operationOrPath === '/api/memory/authority' ||
      (operationOrPath === 'memoryEntries' && params?.['scope'] === 'authority')
    ) {
      return envelope({ backend: 'sqlite', writable: true, governed: true, migrating: false, read_only_recovery: false });
    }
    if (operationOrPath === '/api/memory/advisor' || operationOrPath.startsWith('/api/memory/advisor')) {
      return envelope({ mode: 'off', available: false });
    }
    if (
      operationOrPath === 'memoryEntries' ||
      operationOrPath === '/api/memory/global' ||
      operationOrPath.startsWith('/api/memory/workspace')
    ) {
      const isGlobal = operationOrPath === '/api/memory/global' || params?.['scope'] === 'global';
      const entry = isGlobal
        ? {
            id: `m-global-${domain}`,
            type: 'reference',
            title: `Global memory on ${domain}`,
            body: 'Global body',
            status: 'active',
            pinned: false,
            created: '2026-01-01T12:00:00Z',
            updated: '2026-01-01T12:00:00Z',
            source: { writer: 'user' },
            reason: 'Seed',
            revision: 'rev-1',
          }
        : {
            id: `m-ws-${domain}`,
            type: 'project',
            title: `Workspace memory on ${domain}`,
            body: 'Workspace body',
            status: 'active',
            pinned: false,
            created: '2026-01-01T12:00:00Z',
            updated: '2026-01-01T12:00:00Z',
            source: { writer: 'user' },
            reason: 'Seed',
            revision: 'rev-1',
          };
      return envelope({ items: [entry], coverage: { exhausted: true, complete: true, warnings: [] } });
    }
    if (operationOrPath === 'config' || operationOrPath === '/api/config') {
      return envelope({ default_model: 'axon/test-model', providers: {}, models: {} });
    }
    if (operationOrPath === 'models' || operationOrPath === '/api/models') {
      return envelope({ items: [{ alias: 'axon/test-model', id: 'test-model', provider: 'axon', label: 'Test Model', capabilities: ['thinking'] }] });
    }
    if (operationOrPath === 'providers' || operationOrPath === '/api/providers') {
      return envelope({ items: [] });
    }
    if (operationOrPath === 'profiles' || operationOrPath === '/api/profiles' || operationOrPath === 'agentProfiles' || operationOrPath === '/api/agent-profiles') {
      return envelope({ items: [] });
    }
    if (operationOrPath === 'personas' || operationOrPath === '/api/personas' || operationOrPath === 'oauthMethods' || operationOrPath === '/api/oauth/methods' || operationOrPath.includes('oauth/methods')) {
      return envelope([]);
    }
    if (operationOrPath === 'plugins' || operationOrPath === 'pluginUsage' || operationOrPath === '/api/plugins' || operationOrPath === '/api/plugins/ui' || operationOrPath.includes('plugin')) {
      return envelope({ plugins: [], items: [], panels: [], slots: [], capsules: [] });
    }
    if (operationOrPath === 'skills' || operationOrPath === '/api/skills') {
      return envelope({ items: [] });
    }
    if (operationOrPath === 'appearancePacks' || operationOrPath === '/api/appearance/packs') {
      return envelope({ items: [] });
    }
    if (operationOrPath === 'skins' || operationOrPath === '/api/skins') {
      return envelope({ items: [] });
    }
    if (operationOrPath === 'workPresets' || operationOrPath === '/api/work-presets') {
      return envelope({ enabled: false, items: [] });
    }
    if (operationOrPath === 'prompts') {
      return envelope({ active: null, queued: [] });
    }
    if (operationOrPath === 'requestGovernance' || operationOrPath === '/api/request-governance') {
      return envelope({ domainId: 'test', runtimeEpoch: 'e1', seq: 1, asOf: new Date().toISOString(), active: 0, queued: 0, rules: [], dimensions: [], waiting: [] });
    }
    if (operationOrPath === 'authMethods' || operationOrPath === '/api/auth/methods') {
      return envelope([]);
    }
    if (operationOrPath === 'approvals' || operationOrPath === 'questions' || operationOrPath === 'taskList' || operationOrPath === 'agentTaskList' || operationOrPath === 'subagents' || operationOrPath === 'terminals' || operationOrPath === 'userMessages' || operationOrPath === 'agentHooks' || operationOrPath === 'tools' || operationOrPath === '/api/tools' || operationOrPath === 'auth' || operationOrPath === '/api/auth' || operationOrPath === 'worktrees' || operationOrPath === '/api/worktrees') {
      return envelope({ items: [] });
    }
    if (operationOrPath === 'optionalCapabilities') {
      return envelope({ items: [] });
    }
    if (operationOrPath === 'goal') {
      return envelope(null);
    }
    if (operationOrPath === 'context' || operationOrPath === 'metrics') {
      return envelope({});
    }
    if (operationOrPath === 'procedure' || operationOrPath === '/api/klient/call') {
      const payload = (body && typeof body === 'object' ? body : {}) as { procedure?: { service?: string; method?: string } };
      return envelope(handleProcedure(payload.procedure));
    }
    if (operationOrPath === 'procedureBatch' || operationOrPath === '/api/klient/batch') {
      const payload = (body && typeof body === 'object' ? body : {}) as { calls?: Array<{ id: string; procedure?: { service?: string; method?: string } }> };
      return envelope({
        results: (payload.calls ?? []).map((call) => ({ id: call.id, ok: true, result: handleProcedure(call.procedure) })),
      });
    }
    if (operationOrPath.startsWith('/api/sessions/')) {
      const rest = operationOrPath.slice('/api/sessions/'.length).split('/').filter(Boolean);
      const sid = decodeURIComponent(rest[0] ?? '');
      if (rest.length === 1 && method === 'GET') {
        const hit = sessions.find((s) => s.id === sid);
        return hit !== undefined ? envelope(hit) : notFound();
      }
      const sub = rest[1];
      if (sub === 'prompts' && method === 'GET') {
        return envelope({ active: null, queued: [] });
      }
      if (sub === 'tasks' || sub === 'approvals' || sub === 'questions' || sub === 'subagents' || sub === 'terminals' || sub === 'agents' || sub === 'messages') {
        return envelope({ items: [] });
      }
      if (sub === 'snapshot') {
        const hit = sessions.find((s) => s.id === sid);
        return envelope({
          session: hit ?? makeSession({ id: sid, title: sid, workspace_id: workspaces[0]!.id }),
          agents: [{ id: 'main', label: 'Main', status: 'idle', is_main: true }],
          last_seq: 3,
          stream_epoch: 'epoch-1',
          turns: [],
          tasks: [],
          todos: [],
          approvals: [],
          questions: [],
          prompts: [],
          transcript: { items: [], has_more: false, head_seq: 3, epoch: 'epoch-1' },
        });
      }
    }
    return envelope({ items: [] });
  };

  const fetchImpl: typeof fetch = async (input, init) => {
    const rawUrl = input instanceof Request ? input.url : String(input);
    const url = new URL(rawUrl, LOCAL_ENDPOINT);
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const pathname = url.pathname;

    // Local control-plane endpoints
    if (pathname === '/api/remote-connections' && method === 'GET') {
      return envelope(isolated !== undefined ? [] : REMOTE_CONNECTIONS);
    }
    if (pathname === '/api/remote-connections/handshake' && method === 'GET') {
      return envelope({ targetLabel: isolated?.name ?? 'Workstation Win11', homeId: isolated ? `home-${isolated.id}` : LOCAL_HOME_ID });
    }
    if (pathname === '/api/homes' && method === 'GET') {
      if (isolated !== undefined) {
        return envelope({
          items: [
            {
              id: isolated.id,
              name: isolated.name,
              ...(isolated.color !== undefined ? { color: isolated.color } : {}),
              path: isolated.path,
              primary: false,
            },
          ],
        });
      }
      return envelope({
        items: [
          { id: 'main', name: 'Main space', path: 'C:/Users/example/.kiki', primary: true },
          { id: SIYU_SPACE_ID, name: '妮娅 · 私语酒馆', color: '#945439', path: 'C:/Users/example/.kiki-spaces/nia', primary: false },
          { id: SUBTEXT_SPACE_ID, name: 'Subtext', color: '#475569', path: 'C:/Users/example/.kiki-spaces/subtext', primary: false },
        ],
      });
    }
    if (pathname === '/api/local-homes/statuses' && method === 'GET') {
      if (isolated !== undefined) {
        return envelope({ items: [] });
      }
      return envelope({
        items: [
          { id: SIYU_SPACE_ID, hot: true, serverHomeId: SIYU_SERVER_HOME_ID, busyCount: 1, pendingCount: 0 },
          { id: SUBTEXT_SPACE_ID, hot: subtextHot, serverHomeId: SUBTEXT_SERVER_HOME_ID, busyCount: 0, pendingCount: 0 },
        ],
      });
    }
    const localHomeBrokerMatch = /^\/api\/local-homes\/([^/]+)(\/.*)$/.exec(pathname);
    if (localHomeBrokerMatch !== null && pathname !== '/api/local-homes/statuses') {
      const targetHomeId = decodeURIComponent(localHomeBrokerMatch[1]!);
      const rawSubpath = localHomeBrokerMatch[2]!;
      if (rawSubpath === '/api' || rawSubpath.startsWith('/api/')) {
        return notFound('double_api_prefix_forbidden');
      }
      if (targetHomeId === SUBTEXT_SPACE_ID && !subtextHot) {
        return new Response(
          JSON.stringify({ code: 50301, msg: 'local_home_daemon_cold', data: null, request_id: 'req-cold' }),
          { status: 503, headers: { 'content-type': 'application/json' } },
        );
      }
      const childDomain = targetHomeId === SIYU_SPACE_ID ? 'siyu' : targetHomeId === SUBTEXT_SPACE_ID ? 'subtext' : null;
      if (childDomain === null) return notFound('home_not_found');
      const innerPath = rawSubpath.startsWith('/media-preview/') ? rawSubpath : `/api${rawSubpath}`;
      const parsedChildBody = typeof init?.body === 'string' ? (() => { try { return JSON.parse(init.body) as unknown; } catch { return undefined; } })() : undefined;
      return handleDomainApi(childDomain, innerPath, method, parsedChildBody);
    }
    if (/^\/api\/homes\/[^/]+\/settings$/.test(pathname) && method === 'GET') {
      return envelope({
        space_id: 'main',
        items: [],
        preferences: { theme: 'light', locale: 'zh', skin: 'default' },
      });
    }
    if (/^\/api\/homes\/[^/]+\/settings\/import-preferences$/.test(pathname) && method === 'POST') {
      return envelope({
        imported: false,
        conflict: false,
        detail: { space_id: 'main', items: [], preferences: { theme: 'light', locale: 'zh', skin: 'default' } },
      });
    }
    if (pathname === '/api/plugin-navigation') {
      return envelope({ request: undefined });
    }
    if (pathname === '/api/auth/web-access/status') {
      return envelope({ authenticated: false });
    }

    // Brokered remote call: POST /api/remote-connections/<connectionId>/call
    const brokerMatch = /^\/api\/remote-connections\/([^/]+)\/call$/.exec(pathname);
    if (brokerMatch !== null && method === 'POST') {
      const connId = decodeURIComponent(brokerMatch[1]!);
      const payload = typeof init?.body === 'string'
        ? JSON.parse(init.body) as { operation: string; params?: Record<string, string>; body?: unknown }
        : { operation: '' };
      const domain = connId === MAC_CONN_ID ? 'mac' : connId === GPU_CONN_ID ? 'gpu' : null;
      if (domain === null) return notFound('connection_not_found');
      recordedBrokerCalls.push({ connectionId: connId, operation: payload.operation, params: payload.params, body: payload.body });
      return handleDomainApi(domain, payload.operation, 'POST', payload.body, payload.params);
    }

    const parsedBody = typeof init?.body === 'string' ? (() => { try { return JSON.parse(init.body) as unknown; } catch { return undefined; } })() : undefined;
    recordedLocalCalls.push({ method, path: pathname, body: parsedBody });
    return handleDomainApi('local', pathname, method, parsedBody);
  };

  return {
    fetchImpl,
    wakeSubtext: () => { subtextHot = true; },
    recordedBrokerPrompts,
    recordedLocalHomePrompts,
    recordedBrokerCalls,
    recordedLocalCalls,
  };
}

const env = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean };
let root: Root | undefined;
let container: HTMLDivElement | undefined;
let router: ReturnType<typeof createMemoryRouter> | undefined;
let originalFetch: typeof fetch;
let originalWebSocket: typeof WebSocket;

async function settle(ticks = 8): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
  }
}

beforeAll(() => {
  env.IS_REACT_ACT_ENVIRONMENT = true;
  originalFetch = globalThis.fetch;
  originalWebSocket = globalThis.WebSocket;
  vi.stubGlobal('__KIKI_PROXY_TARGET__', 'http://127.0.0.1:58627');
  vi.stubGlobal('navigator', { language: 'zh-CN', onLine: true });
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: query.includes('min-width: 1360px') || query.includes('min-width: 768px'),
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    })),
  });
});

afterAll(() => {
  env.IS_REACT_ACT_ENVIRONMENT = false;
  globalThis.fetch = originalFetch;
  globalThis.WebSocket = originalWebSocket;
  vi.unstubAllGlobals();
});

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  clearNavHistory();
  resetLayoutPreferencesForTests();
  resetLaunchWindowMode();
  configureSpaceStorage(null);
  writeDesktopPrefs({ windowMode: 'windows' });
  writeLayoutPreferences({ spaceScope: 'all', sidebarMode: 'sessions' });
  localStorage.setItem('kiki.connection', JSON.stringify({ url: LOCAL_ENDPOINT, token: LOCAL_TOKEN }));
});

afterEach(async () => {
  await act(async () => { root?.unmount(); });
  root = undefined;
  router?.dispose();
  router = undefined;
  container?.remove();
  container = undefined;
  globalThis.fetch = originalFetch;
  globalThis.WebSocket = originalWebSocket;
  configureSpaceStorage(null);
});

describe('Real ConnectionProvider + App multi-space & in-place place routing (zero connection mock)', () => {
  it('never duplicates local sessions under paired remote computers, keeps SpaceSwitchSheet clean, routes R1 to /p/<id>/s/R1 in-place, and submits durable prompts on first try', async () => {
    const server = createFakeServer();
    globalThis.fetch = server.fetchImpl;
    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    router = createMemoryRouter(
      [{ path: '*', element: <NavScopeBoundary><App /></NavScopeBoundary> }],
      { initialEntries: ['/new'] },
    );

    await act(async () => {
      root!.render(
        <HostProvider>
          <I18nProvider>
            <ConnectionProvider>
              <RouterProvider router={router!} />
            </ConnectionProvider>
          </I18nProvider>
        </HostProvider>,
      );
    });
    await settle(16);
    for (let attempt = 0; attempt < 40 && !document.querySelector('[data-primary-nav]'); attempt += 1) {
      await settle(4);
    }

    // 1. Verify cardless AppRail 3-button Global Aggregation Group (`设备与空间 -> 运行 -> 待办`) + `全部空间` in `[data-rail-spaces]` Slot 1 directly above `本机` + default-visible per-space `运行` (`usage`) in PrimaryNav!
    const appRail = document.querySelector<HTMLElement>('[data-app-rail]');
    expect(appRail).not.toBeNull();
    const aggGroup = appRail!.querySelector<HTMLElement>('[data-rail-aggregated-group]');
    expect(aggGroup).not.toBeNull();
    expect(aggGroup!.className).not.toContain('before:rounded-[12px]');
    const aggButtons = [...aggGroup!.querySelectorAll<HTMLButtonElement>('button')];
    expect(aggButtons).toHaveLength(3);
    expect(aggButtons[0]?.hasAttribute('data-rail-all-spaces')).toBe(true);
    expect(aggButtons[1]?.hasAttribute('data-rail-agg-usage')).toBe(true);
    expect(aggButtons[2]?.hasAttribute('data-rail-agg-inbox')).toBe(true);
    expect(aggGroup!.querySelector('[data-rail-all-conversations]')).toBeNull();
    expect(appRail!.querySelector('[data-rail-spaces] [data-rail-all-conversations]')?.getAttribute('aria-current')).toBe('page');
    expect(appRail!.querySelector('[data-rail-all-spaces]')?.getAttribute('aria-current')).toBeNull();
    expect(appRail!.querySelector('[data-rail-agg-inbox]')?.getAttribute('aria-current')).toBeNull();
    expect(appRail!.querySelector('[data-rail-agg-usage]')?.getAttribute('aria-current')).toBeNull();
    expect(
      Number(appRail!.querySelector('[data-rail-agg-usage] [data-rail-badge="muted"]')?.textContent),
    ).toBeGreaterThanOrEqual(4);
    expect(appRail!.querySelector('[data-rail-space="local:main"]')).not.toBeNull();
    expect(appRail!.querySelector(`[data-rail-space="remote:${MAC_CONN_ID}"]`)).not.toBeNull();
    expect(appRail!.querySelector(`[data-rail-space="remote:${GPU_CONN_ID}"]`)).not.toBeNull();
    expect(appRail!.querySelector(`[data-rail-space="space:${SIYU_SPACE_ID}"]`)).not.toBeNull();
    expect(appRail!.querySelector(`[data-rail-space="space:${SUBTEXT_SPACE_ID}"]`)).not.toBeNull();
    expect(appRail!.querySelector(`[data-rail-space="remote:${SELF_CONN_ID}"]`)).toBeNull();
    // Per t1167, `运行` (`usage`) is visible by default inside PrimaryNav (scoped to single space), while `待办` (`activity`) defaults to the leftmost rail!
    expect(document.querySelector('[data-primary-nav] [data-nav-memory]')).not.toBeNull();
    expect(document.querySelector('[data-primary-nav] [data-nav-personas]')).not.toBeNull();
    expect(document.querySelector('[data-primary-nav] [data-nav-usage]')).not.toBeNull();
    expect(document.querySelector('[data-primary-nav] [data-nav-activity]')).toBeNull();
    expect(document.querySelector('[data-sidebar-mode-switch]')).toBeNull();
    expect(document.querySelector('[data-sidebar-sessions-bar]')).not.toBeNull();
    expect(document.querySelector('[data-sidebar-space-origin-strip]')).not.toBeNull();
    expect(document.querySelector('[data-new-session-space-picker]')).not.toBeNull();

    const allSessionRowIds = [...document.querySelectorAll<HTMLElement>('[data-session-row]')].map((el) => el.dataset['sessionRow']);
    expect(allSessionRowIds).toEqual(expect.arrayContaining(['session-L1', 'session-L2', 'session-L3', 'session-R1', 'session-R2', 'session-G1']));
    expect(allSessionRowIds.filter((id) => id === 'session-L1')).toHaveLength(1);
    expect(allSessionRowIds.filter((id) => id === 'session-L2')).toHaveLength(1);

    // Clean space stamps in `全部空间` mode: `本机` rows omit redundant stamp; remote rows render dotless `Mac` / `3090` micro-tags!
    expect(document.querySelector('[data-session-row="session-L1"] [data-session-space-label]')).toBeNull();
    const macStamp = document.querySelector('[data-session-row="session-R1"] [data-session-space-label]');
    expect(macStamp?.textContent).toBe('Mac');
    expect(macStamp?.querySelector('[data-space-dot]')).toBeNull();
    const gpuStamp = document.querySelector('[data-session-row="session-G1"] [data-session-space-label]');
    expect(gpuStamp?.textContent).toBe('3090');
    expect(gpuStamp?.querySelector('[data-space-dot]')).toBeNull();

    const waitForDom = async (selector: string) => {
      for (let attempt = 0; attempt < 40 && !document.querySelector(selector); attempt += 1) {
        await settle(4);
      }
    };

    // 1b. Click top-left `◈` (`[data-rail-all-spaces]`) -> opens `/spaces` (`设备与空间` Fleet & Devices Hub)!
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-rail-all-spaces]')!.click();
    });
    await waitForDom('[data-spaces-overview-page]');
    expect(router!.state.location.pathname).toBe('/spaces');
    expect(document.querySelector('[data-rail-all-spaces]')?.getAttribute('aria-current')).toBe('page');
    const spacesOverview = document.querySelector<HTMLElement>('[data-spaces-overview-page]');
    expect(spacesOverview).not.toBeNull();
    expect(spacesOverview!.querySelector('[data-spaces-pair-device]')).not.toBeNull();
    expect(spacesOverview!.querySelector('[data-spaces-local-main]')).not.toBeNull();
    expect(spacesOverview!.querySelector(`[data-spaces-remote-row="${MAC_CONN_ID}"]`)?.textContent).toContain('MacBook Air');
    expect(spacesOverview!.querySelector(`[data-spaces-remote-row="${GPU_CONN_ID}"]`)?.textContent).toContain('Dorm 3090');
    expect(spacesOverview!.querySelector(`[data-spaces-remote-row="${SELF_CONN_ID}"]`)).toBeNull();
    expect(spacesOverview!.querySelector('[data-spaces-relay-strip]')).not.toBeNull();

    // 2. Click `🔔` (`[data-rail-agg-inbox]`) on AppRail while on `/spaces` -> restores conversation route (`/new`), switches ONLY the sidebar to in-place `inbox` mode with top chrome + shared origin strip intact!
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-rail-agg-inbox]')!.click();
    });
    await waitForDom('[data-sidebar-inbox]');
    await settle(4);
    expect(router!.state.location.pathname).toBe('/new');
    expect(readLayoutPreferences().spaceScope).toBe('all');
    expect(readLayoutPreferences().sidebarMode).toBe('inbox');
    expect(document.querySelector('[data-rail-agg-inbox]')?.getAttribute('aria-current')).toBe('page');
    expect(document.querySelector('[data-rail-all-conversations]')?.getAttribute('aria-current')).toBeNull();
    expect(document.querySelector('[data-sidebar-scope-heading]')?.textContent).toContain('全部空间');
    expect(document.querySelector('[data-primary-nav]')).not.toBeNull();
    expect(document.querySelector('[data-sidebar-inbox-bar]')).not.toBeNull();
    expect(document.querySelector('[data-sidebar-space-origin-strip]')).not.toBeNull();
    expect(document.querySelector('[data-activity-page]')).toBeNull();

    // Clicking `🔔` again toggles sidebar back to `sessions` in-place without changing route.
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-rail-agg-inbox]')!.click();
    });
    await settle(4);
    expect(router!.state.location.pathname).toBe('/new');
    expect(readLayoutPreferences().sidebarMode).toBe('sessions');
    expect(document.querySelector('[data-sidebar-sessions-bar]')).not.toBeNull();
    expect(document.querySelectorAll('[data-session-row]').length).toBeGreaterThanOrEqual(6);

    // 2b. Toggle per-space `待办` (`activity`) & `运行` (`usage`) ON in Settings (`railPinnedNavItems`) -> `待办` renders directly BELOW `运行` in PrimaryNav, clicking `运行` opens local `/usage`, and clicking `待办` switches sidebar in-place to `inbox` mode (restoring conversation route, never `/activity`)!
    await act(async () => {
      writeShownPinnedNavItems(['memory', 'personas', 'usage', 'activity'], { railActive: true });
    });
    await settle(4);
    const navButtons = [...document.querySelectorAll<HTMLButtonElement>('[data-primary-nav] > ul button')];
    const usageIdx = navButtons.findIndex((b) => b.hasAttribute('data-nav-usage'));
    const activityIdx = navButtons.findIndex((b) => b.hasAttribute('data-nav-activity'));
    expect(usageIdx).toBeGreaterThanOrEqual(0);
    expect(activityIdx).toBe(usageIdx + 1);
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-primary-nav] [data-nav-usage]')!.click();
    });
    await waitForDom('[data-usage-page]');
    await settle(4);
    expect(router!.state.location.pathname).toBe('/usage');
    expect(readLayoutPreferences().spaceScope).not.toBe('all');
    expect(document.querySelector('[data-page-space-stamp="local"]')).not.toBeNull();
    expect(document.querySelector('[data-governance-space-strip]')).toBeNull();
    expect(document.querySelector('[data-primary-nav] [data-nav-usage]')?.getAttribute('aria-current')).toBe('page');
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-primary-nav] [data-nav-activity]')!.click();
    });
    await settle(6);
    expect(router!.state.location.pathname).not.toBe('/activity');
    expect(readLayoutPreferences().sidebarMode).toBe('inbox');
    expect(document.querySelector('[data-primary-nav] [data-nav-activity]')?.getAttribute('aria-current')).toBe('page');
    expect(document.querySelector('[data-sidebar-inbox]')).not.toBeNull();

    // 3. Switch spaceScope to MacBook Air via AppRail -> resets sidebarMode to `sessions` and transitions to Mac's conversation (`C(Mac)`) in-place; clicking Mac's PrimaryNav `待办` toggles Mac's in-sidebar inbox while keeping `/p/<MAC_CONN_ID>/s/session-R1` untouched!
    await act(async () => {
      document.querySelector<HTMLButtonElement>(`[data-rail-space="remote:${MAC_CONN_ID}"]`)!.click();
    });
    await settle(6);
    expect(readLayoutPreferences().spaceScope).toBe(`remote:${MAC_CONN_ID}`);
    expect(readLayoutPreferences().sidebarMode).toBe('sessions');
    expect(router!.state.location.pathname).toBe(`/p/${MAC_CONN_ID}/s/session-R1`);
    // Root window connection stayed local — activeSpace() was NEVER mutated to `remote:...`!
    expect(activeSpace()).toBeNull();
    expect(document.querySelector('[data-sidebar-scope-heading]')?.textContent).toContain('MacBook Air');
    const macOnlyRows = [...document.querySelectorAll<HTMLElement>('[data-session-row]')].map((el) => el.dataset['sessionRow']);
    expect(macOnlyRows).toContain('session-R1');
    expect(macOnlyRows).toContain('session-R2');
    expect(macOnlyRows).not.toContain('session-L1');
    expect(macOnlyRows).not.toContain('session-L2');
    expect(macOnlyRows).not.toContain('session-G1');
    // Inside a single space's interior, redundant per-row SpaceStamps are omitted!
    expect(document.querySelector('[data-session-row="session-R1"] [data-session-space-label]')).toBeNull();

    // Clicking Mac's PrimaryNav `待办` switches ONLY Mac's sidebar to inbox (Mac items only, zero local items) while keeping `/p/<MAC_CONN_ID>/s/session-R1` in center!
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-primary-nav] [data-nav-activity]')!.click();
    });
    await settle(6);
    expect(router!.state.location.pathname).toBe(`/p/${MAC_CONN_ID}/s/session-R1`);
    expect(readLayoutPreferences().sidebarMode).toBe('inbox');
    expect(document.querySelector('[data-primary-nav] [data-nav-activity]')?.getAttribute('aria-current')).toBe('page');
    expect(document.querySelector('[data-sidebar-inbox] [data-inbox-row="session-R1"]')).not.toBeNull();
    expect(document.querySelector('[data-sidebar-inbox] [data-inbox-row="session-L1"]')).toBeNull();

    // 3b. Click `运行` in Mac's PrimaryNav -> opens `/p/<MAC_CONN_ID>/usage` scoped to Mac's PlaceClientProvider (no aggregated strip, `运行` highlighted)!
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-primary-nav] [data-nav-usage]')!.click();
    });
    await settle(6);
    expect(router!.state.location.pathname).toBe(`/p/${MAC_CONN_ID}/usage`);
    expect(document.querySelector('[data-primary-nav] [data-nav-usage]')?.getAttribute('aria-current')).toBe('page');
    expect(document.querySelector('[data-page-space-stamp="remote"]')?.textContent).toContain('MacBook Air');
    expect(document.querySelector('[data-governance-space-strip]')).toBeNull();
    // 3c. From remote Mac (`/p/<MAC_CONN_ID>/usage`), 1-click `[data-rail-agg-inbox]` restores conversation and switches sidebar in-place to aggregated `inbox` with `spaceScope === 'all'`!
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-rail-agg-inbox]')!.click();
    });
    await settle(6);
    expect(readLayoutPreferences().spaceScope).toBe('all');
    expect(readLayoutPreferences().sidebarMode).toBe('inbox');
    expect(router!.state.location.pathname).not.toBe('/activity');
    expect(document.querySelector('[data-rail-agg-inbox]')?.getAttribute('aria-current')).toBe('page');
    expect(document.querySelector('[data-rail-all-spaces]')?.getAttribute('aria-current')).toBeNull();
    expect(document.querySelector('[data-sidebar-inbox]')).not.toBeNull();
    expect(document.querySelector('[data-sidebar-space-origin-strip]')).not.toBeNull();

    // Switch back to remote Mac (`C(Mac)`), then 1-click `[data-rail-agg-usage]` -> jumps straight to aggregated `/usage` with `spaceScope === 'all'`!
    await act(async () => {
      document.querySelector<HTMLButtonElement>(`[data-rail-space="remote:${MAC_CONN_ID}"]`)!.click();
    });
    await settle(6);
    expect(readLayoutPreferences().spaceScope).toBe(`remote:${MAC_CONN_ID}`);
    expect(router!.state.location.pathname).toBe(`/p/${MAC_CONN_ID}/s/session-R1`);

    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-rail-agg-usage]')!.click();
    });
    await settle(6);
    expect(readLayoutPreferences().spaceScope).toBe('all');
    expect(router!.state.location.pathname).toBe('/usage');
    expect(document.querySelector('[data-rail-agg-usage]')?.getAttribute('aria-current')).toBe('page');
    expect(document.querySelector('[data-rail-all-spaces]')?.getAttribute('aria-current')).toBeNull();
    expect(document.querySelector('[data-governance-space-strip]')).not.toBeNull();

    // 4. Switch to This computer (`[data-rail-space="local:main"]`) via AppRail -> restores main's remembered conversation (`/s/session-L1`), only local sessions appear, and B1 regression: running count pill reflects the 2 local running sessions (L1, L2)!
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-rail-space="local:main"]')!.click();
    });
    await settle(6);
    expect(router!.state.location.pathname).toBe('/s/session-L1');
    const localOnlyRows = [...document.querySelectorAll<HTMLElement>('[data-session-row]')].map((el) => el.dataset['sessionRow']);
    expect(localOnlyRows).toContain('session-L1');
    expect(localOnlyRows).not.toContain('session-R1');
    const localRunningPill = document.querySelector<HTMLButtonElement>('[data-status-shortcut="running"]');
    expect(localRunningPill).not.toBeNull();
    expect(localRunningPill!.textContent?.trim()).toBe('2');

    // Verify bare `/activity` redirects to conversation + `sidebarMode: 'inbox'`, while `/activity?view=comms` keeps rendering cross-thread comms log.
    await act(async () => {
      await router!.navigate('/activity');
    });
    await settle(6);
    expect(router!.state.location.pathname).not.toBe('/activity');
    expect(readLayoutPreferences().sidebarMode).toBe('inbox');
    await act(async () => {
      await router!.navigate('/activity?view=comms');
    });
    await waitForDom('[data-activity-page]');
    expect(router!.state.location.pathname).toBe('/activity');
    expect(router!.state.location.search).toBe('?view=comms');
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-rail-all-conversations]')!.click();
    });
    await settle(6);
    expect(readLayoutPreferences().sidebarMode).toBe('sessions');

    // Return to `/spaces` via AppRail, then click `[data-rail-all-conversations]` (`全部空间`) -> unified multi-space Sessions list + running count = 5 (L1, L2, R1, G1, S1)!
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-rail-all-spaces]')!.click();
    });
    await settle(6);
    expect(router!.state.location.pathname).toBe('/spaces');
    expect(document.querySelector('[data-rail-all-spaces]')?.getAttribute('aria-current')).toBe('page');
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-rail-all-conversations]')!.click();
    });
    await settle(4);
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-new-session]')!.click();
    });
    await settle(6);
    expect(router!.state.location.pathname).toBe('/new');
    const allRunningPill = document.querySelector<HTMLButtonElement>('[data-status-shortcut="running"]');
    expect(Number(allRunningPill?.textContent?.trim())).toBeGreaterThanOrEqual(4);
    const sessionRowIds = [...document.querySelectorAll<HTMLElement>('[data-session-row]')].map((el) => el.dataset['sessionRow']);
    expect(sessionRowIds).toEqual(expect.arrayContaining(['session-L1', 'session-L2', 'session-L3', 'session-R1', 'session-R2', 'session-G1']));

    // B2 regression: /new HeroSpaceChip filters self-loop peers and routes in-place to /p/<id>/new (never mutating root connection)!
    const heroSpaceBtn = document.querySelector<HTMLButtonElement>('[data-hero-target-space]');
    expect(heroSpaceBtn).not.toBeNull();
    await act(async () => { heroSpaceBtn!.click(); });
    await settle(4);
    const heroMenu = document.querySelector<HTMLElement>('[data-hero-space-menu]');
    expect(heroMenu).not.toBeNull();
    expect(heroMenu!.textContent).not.toContain('Self Loopback Ghost');
    await act(async () => {
      heroMenu!.querySelector<HTMLButtonElement>(`[data-hero-space-option="remote:${MAC_CONN_ID}"]`)!.click();
    });
    await settle(8);
    expect(router!.state.location.pathname).toBe(`/p/${MAC_CONN_ID}/new`);
    expect(activeSpace()).toBeNull();
    // On /p/<MAC_CONN_ID>/new inside PlaceClientProvider, HeroSpaceChip MUST still
    // label itself "MacBook Air" (not "主空间") and still filter out Self Loopback Ghost!
    const remoteHeroSpaceBtn = document.querySelector<HTMLButtonElement>('[data-hero-target-space]');
    expect(remoteHeroSpaceBtn).not.toBeNull();
    expect(remoteHeroSpaceBtn!.textContent).toContain('MacBook Air');
    await act(async () => { remoteHeroSpaceBtn!.click(); });
    await settle(4);
    const remoteHeroMenu = document.querySelector<HTMLElement>('[data-hero-space-menu]');
    expect(remoteHeroMenu).not.toBeNull();
    expect(remoteHeroMenu!.textContent).toContain('MacBook Air');
    expect(remoteHeroMenu!.textContent).not.toContain('Self Loopback Ghost');
    // Switch back to local /new via HeroSpaceChip without legacy scope handoff.
    await act(async () => {
      remoteHeroMenu!.querySelector<HTMLButtonElement>('[data-hero-space-option="local:main"]')!.click();
    });
    await settle(6);
    expect(router!.state.location.pathname).toBe('/new');
    expect(activeSpace()).toBeNull();

    // B3 regression: remote session row context menu keeps remote-safe actions (pin/rename/private/copy-link/archive)
    // and suppresses local-only actions (branch/fork/more/open-folder/join-room) so no remote ID misroutes locally!
    const r1RowEl = document.querySelector<HTMLElement>('[data-session-row="session-R1"]');
    expect(r1RowEl).not.toBeNull();
    await act(async () => {
      r1RowEl!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 40, clientY: 80 }));
    });
    await settle(4);
    const r1Menu = document.querySelector<HTMLElement>('[data-session-menu]');
    expect(r1Menu).not.toBeNull();
    expect(r1Menu!.querySelector('[data-menu-item="pin"]')).not.toBeNull();
    expect(r1Menu!.querySelector('[data-menu-item="rename"]')).not.toBeNull();
    expect(r1Menu!.querySelector('[data-menu-item="private"]')).not.toBeNull();
    expect(r1Menu!.querySelector('[data-menu-item="copy-link"]')).not.toBeNull();
    expect(r1Menu!.querySelector('[data-menu-item="archive"]')).not.toBeNull();
    expect(r1Menu!.querySelector('[data-menu-item="branch"]')).toBeNull();
    expect(r1Menu!.querySelector('[data-menu-item="fork"]')).toBeNull();
    expect(r1Menu!.querySelector('[data-menu-item="more"]')).toBeNull();
    expect(r1Menu!.querySelector('[data-menu-item="open-folder"]')).toBeNull();
    expect(r1Menu!.querySelector('[data-menu-item="join-room"]')).toBeNull();
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await settle(2);

    // 4. Click Mac session R1 -> opens `/p/<MAC_CONN_ID>/s/session-R1` in-place via PlaceClientProvider!
    const r1Button = document.querySelector<HTMLButtonElement>('[data-session-row="session-R1"] button')!;
    await act(async () => { r1Button.click(); });
    await settle(10);

    expect(router!.state.location.pathname).toBe(`/p/${MAC_CONN_ID}/s/session-R1`);
    // Active highlight in unified Sessions tab matches `/p/<MAC_CONN_ID>/s/session-R1`!
    expect(document.querySelector('[data-session-row="session-R1"] button')?.getAttribute('aria-current')).toBe('page');
    // Root local storage was NEVER polluted with `remote:<id>`!
    expect(activeSpace()).toBeNull();

    // 5. Submit a prompt in remote session R1 -> MUST send `admission: 'durable'` on the FIRST try!
    const input = composerInput(container!);
    await act(async () => {
      input.focus();
      input.value = 'Check Metal shader compile status';
    });
    await settle(6);
    const sendBtn = document.querySelector<HTMLButtonElement>('button[data-send-ready]');
    expect(sendBtn).not.toBeNull();
    expect(sendBtn!.disabled).toBe(false);
    await act(async () => { sendBtn!.click(); });
    await settle(10);

    expect(server.recordedBrokerPrompts).toHaveLength(1);
    const firstPrompt = server.recordedBrokerPrompts[0]!;
    expect(firstPrompt.connectionId).toBe(MAC_CONN_ID);
    expect(firstPrompt.sessionId).toBe('session-R1');
    expect(firstPrompt.body['admission']).toBe('durable');

    // 6. Single-Space Fallback (`?singleSpace=1`) -> 52px AppRail collapses to 0px, SpaceScopeControl (`kiki •`) returns, PrimaryNav restores `待办` & `运行` by default, and remote rows/stamps hide!
    await act(async () => {
      writeLayoutPreferences({ railPinnedNavItems: undefined });
      await router!.navigate('/new?singleSpace=1');
    });
    await settle(8);
    expect(document.querySelector('[data-app-rail]')).toBeNull();
    expect(document.querySelector('[data-space-switcher]')).not.toBeNull();
    expect(document.querySelector('[data-primary-nav] [data-nav-activity]')).not.toBeNull();
    expect(document.querySelector('[data-primary-nav] [data-nav-usage]')).not.toBeNull();
    expect(document.querySelectorAll('[data-session-space-label]')).toHaveLength(0);
    const singleSpaceSessionIds = [...document.querySelectorAll<HTMLElement>('[data-session-row]')].map((el) => el.dataset['sessionRow']);
    expect(singleSpaceSessionIds).toEqual(expect.arrayContaining(['session-L1', 'session-L2', 'session-L3']));
    expect(singleSpaceSessionIds).not.toContain('session-R1');
  }, 60_000);

  it('executes the discriminating 7-step transition contract (`main chat -> Mac -> 全部空间 -> 私语 -> 待办 -> 运行 -> 运行 again (Ret) -> 本机`) + cold Subtext wake + t1167 child 运行', async () => {
    resetLaunchWindowMode();
    writeDesktopPrefs({ windowMode: 'switch' });
    writeLayoutPreferences({ spaceScope: 'all', sidebarMode: 'sessions' });

    const server = createFakeServer({ subtextInitiallyCold: true });
    globalThis.fetch = server.fetchImpl;
    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;

    const ensuredHomes: string[] = [];
    const subtextWakeGate = Promise.withResolvers<void>();
    const openSpaceSpy = vi.fn(async () => undefined);
    const ensureSpaceReadySpy = vi.fn(async (homeId: string) => {
      ensuredHomes.push(homeId);
      if (homeId === SUBTEXT_SPACE_ID) {
        await subtextWakeGate.promise;
        server.wakeSubtext();
      }
      return { homeId, ready: true };
    });
    const desktopSwitchHost = {
      ...browserHost,
      openSpace: openSpaceSpy,
      ensureSpaceReady: ensureSpaceReadySpy,
    } as unknown as HostAdapter;

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    router = createMemoryRouter(
      [{ path: '*', element: <NavScopeBoundary><App /></NavScopeBoundary> }],
      { initialEntries: ['/s/session-L1'] },
    );

    await act(async () => {
      root!.render(
        <HostProvider host={desktopSwitchHost}>
          <I18nProvider>
            <ConnectionProvider>
              <RouterProvider router={router!} />
            </ConnectionProvider>
          </I18nProvider>
        </HostProvider>,
      );
    });
    await settle(16);

    const assertIntactRosterOrder = () => {
      const tiles = [...document.querySelectorAll<HTMLElement>('[data-rail-spaces] [data-rail-space]')].map(
        (el) => el.dataset['railSpace'],
      );
      expect(tiles).toEqual([
        'all',
        'local:main',
        `remote:${MAC_CONN_ID}`,
        `remote:${GPU_CONN_ID}`,
        `space:${SIYU_SPACE_ID}`,
        `space:${SUBTEXT_SPACE_ID}`,
      ]);
    };

    // Step 0: main chat `/s/session-L1` in `全部空间` -> `[data-rail-all-conversations]` is active!
    assertIntactRosterOrder();
    expect(router!.state.location.pathname).toBe('/s/session-L1');
    expect(document.querySelector('[data-rail-all-conversations]')?.getAttribute('aria-current')).toBe('page');

    // Step 1: Click Mac tile -> focuses `remote:<MAC>` AND transitions center stage to `/p/<MAC>/s/session-R1`!
    await act(async () => {
      document.querySelector<HTMLButtonElement>(`[data-rail-space="remote:${MAC_CONN_ID}"]`)!.click();
    });
    await settle(8);
    assertIntactRosterOrder();
    expect(readLayoutPreferences().spaceScope).toBe(`remote:${MAC_CONN_ID}`);
    expect(router!.state.location.pathname).toBe(`/p/${MAC_CONN_ID}/s/session-R1`);
    expect(document.querySelector(`[data-rail-space="remote:${MAC_CONN_ID}"]`)?.getAttribute('aria-current')).toBe('page');

    // Step 2: Click `全部空间` -> switches sidebar lens to `'all'` while keeping `/p/<MAC>/s/session-R1` undisturbed!
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-rail-all-conversations]')!.click();
    });
    await settle(6);
    expect(readLayoutPreferences().spaceScope).toBe('all');
    expect(router!.state.location.pathname).toBe(`/p/${MAC_CONN_ID}/s/session-R1`);
    expect(document.querySelector('[data-rail-all-conversations]')?.getAttribute('aria-current')).toBe('page');
    expect(document.querySelector(`[data-rail-space="remote:${MAC_CONN_ID}"]`)?.getAttribute('aria-current')).toBeNull();

    // Step 2b (t1200): Clicking `记忆` while in `全部空间` lens on `/p/<MAC>/s/session-R1` MUST stay in Mac's place with Mac's workspace (`?workspace=ws-mac-metal`) and scope `spaceScope` to Mac — NEVER jump to `main`'s global `/memory`!
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-primary-nav] [data-nav-memory]')!.click();
    });
    for (let attempt = 0; attempt < 40 && !document.querySelector('[data-memory-scope-kind]'); attempt += 1) {
      await settle(4);
    }
    expect(readLayoutPreferences().spaceScope).toBe(`remote:${MAC_CONN_ID}`);
    expect(router!.state.location.pathname).toBe(`/p/${MAC_CONN_ID}/memory`);
    expect(router!.state.location.search).toBe('?workspace=ws-mac-metal');
    expect(document.querySelector('[data-memory-scope-kind]')?.getAttribute('data-memory-scope-kind')).toBe('workspace');
    expect(document.querySelector('[data-memory-source="global"]')).toBeNull();

    // Step 3: Click `私语` tile (`space:h-niatavern01`) -> routes in-SPA to `/h/h-niatavern01/s/session-S1` with zero reload and intact roster!
    await act(async () => {
      document.querySelector<HTMLButtonElement>(`[data-rail-space="space:${SIYU_SPACE_ID}"]`)!.click();
    });
    await settle(10);
    assertIntactRosterOrder();
    expect(openSpaceSpy).not.toHaveBeenCalled();
    expect(readLayoutPreferences().spaceScope).toBe(`local:${SIYU_SPACE_ID}`);
    expect(router!.state.location.pathname).toBe(`/h/${SIYU_SPACE_ID}/s/session-S1`);
    expect(document.querySelector(`[data-rail-space="space:${SIYU_SPACE_ID}"]`)?.getAttribute('aria-current')).toBe('page');
    expect(document.querySelector('[data-sidebar-scope-heading]')?.textContent).toContain('妮娅 · 私语酒馆');

    // Step 3a (t1200): Clicking `记忆` inside `私语` routes to `/h/h-niatavern01/memory?workspace=ws-siyu` and shows strictly `ws-siyu` workspace memory (zero `global` group mixed in)!
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-primary-nav] [data-nav-memory]')!.click();
    });
    await settle(10);
    expect(router!.state.location.pathname).toBe(`/h/${SIYU_SPACE_ID}/memory`);
    expect(router!.state.location.search).toBe('?workspace=ws-siyu');
    expect(document.querySelector('[data-memory-scope-kind]')?.getAttribute('data-memory-scope-kind')).toBe('workspace');
    expect(document.querySelector('[data-memory-source="global"]')).toBeNull();
    expect(document.querySelector('[data-memory-row="m-ws-siyu"]')).not.toBeNull();
    expect(document.querySelector('[data-memory-row="m-global-siyu"]')).toBeNull();

    // Verify t1167 inside `私语`: inner Sidebar `运行` opens `/h/h-niatavern01/usage` scoped strictly to `私语`, keeping `私语` tile lit and AppRail `📊` unlit!
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-primary-nav] [data-nav-usage]')!.click();
    });
    await settle(6);
    expect(router!.state.location.pathname).toBe(`/h/${SIYU_SPACE_ID}/usage`);
    expect(document.querySelector('[data-primary-nav] [data-nav-usage]')?.getAttribute('aria-current')).toBe('page');
    expect(document.querySelector('[data-rail-agg-usage]')?.getAttribute('aria-current')).toBeNull();
    expect(document.querySelector(`[data-rail-space="space:${SIYU_SPACE_ID}"]`)?.getAttribute('aria-current')).toBe('page');
    expect(document.querySelector('[data-governance-space-strip]')).toBeNull();

    // Return to `私语` chat `/h/h-niatavern01/s/session-S1` via `私语` tile, then Step 4 -> Step 5 -> Step 6 (`待办 -> 运行 -> 运行 again` restores Ret!).
    await act(async () => {
      document.querySelector<HTMLButtonElement>(`[data-rail-space="space:${SIYU_SPACE_ID}"]`)!.click();
    });
    await settle(6);
    expect(router!.state.location.pathname).toBe(`/h/${SIYU_SPACE_ID}/s/session-S1`);

    // Step 4: Click `待办` (`[data-rail-agg-inbox]`) -> switches ONLY the sidebar to aggregated in-place `inbox` mode while keeping `/h/h-niatavern01/s/session-S1` untouched in the center stage!
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-rail-agg-inbox]')!.click();
    });
    await settle(6);
    expect(router!.state.location.pathname).toBe(`/h/${SIYU_SPACE_ID}/s/session-S1`);
    expect(readLayoutPreferences().spaceScope).toBe('all');
    expect(readLayoutPreferences().sidebarMode).toBe('inbox');
    expect(document.querySelector('[data-rail-agg-inbox]')?.getAttribute('aria-current')).toBe('page');
    expect(document.querySelector('[data-sidebar-inbox]')).not.toBeNull();

    // Return to `私语` tile so Step 5-6 test reversible Ret across `/spaces -> /usage -> Ret`!
    await act(async () => {
      document.querySelector<HTMLButtonElement>(`[data-rail-space="space:${SIYU_SPACE_ID}"]`)!.click();
    });
    await settle(6);
    expect(readLayoutPreferences().sidebarMode).toBe('sessions');
    expect(readLayoutPreferences().spaceScope).toBe(`local:${SIYU_SPACE_ID}`);

    // Step 5: Hop `/spaces` -> `/usage` (`[data-rail-all-spaces]` -> `[data-rail-agg-usage]`) -> preserves Ret without overwriting!
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-rail-all-spaces]')!.click();
    });
    await settle(6);
    expect(router!.state.location.pathname).toBe('/spaces');
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-rail-agg-usage]')!.click();
    });
    await settle(6);
    expect(router!.state.location.pathname).toBe('/usage');
    expect(document.querySelector('[data-rail-agg-usage]')?.getAttribute('aria-current')).toBe('page');

    // Step 6: Click `运行` (`[data-rail-agg-usage]`) a second time -> restores Ret (`local:h-niatavern01` + `/h/h-niatavern01/s/session-S1`)!
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-rail-agg-usage]')!.click();
    });
    await settle(8);
    expect(readLayoutPreferences().spaceScope).toBe(`local:${SIYU_SPACE_ID}`);
    expect(router!.state.location.pathname).toBe(`/h/${SIYU_SPACE_ID}/s/session-S1`);
    expect(document.querySelector(`[data-rail-space="space:${SIYU_SPACE_ID}"]`)?.getAttribute('aria-current')).toBe('page');

    // Step 7: Click `本机` (`[data-rail-space="local:main"]`) -> restores main's remembered conversation `/s/session-L1`!
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-rail-space="local:main"]')!.click();
    });
    await settle(6);
    expect(readLayoutPreferences().spaceScope).toBe('local:main');
    expect(router!.state.location.pathname).toBe('/s/session-L1');
    expect(document.querySelector('[data-rail-space="local:main"]')?.getAttribute('aria-current')).toBe('page');

    // Step 8: Click cold `Subtext` tile (`space:h-subtext01`):
    // - Coalesces concurrent stage + sidebar mounts into a SINGLE `ensureSpaceReady('h-subtext01')` call;
    // - Shows `[data-place-waking]` ONLY in the center stage (never inside `[data-sidebar]`), keeping Sidebar `PrimaryNav` intact;
    // - Once wake resolves, mounts `/h/h-subtext01/new` in-place with zero global storage mutation!
    await act(async () => {
      document.querySelector<HTMLButtonElement>(`[data-rail-space="space:${SUBTEXT_SPACE_ID}"]`)!.click();
    });
    await settle(4);
    expect(ensureSpaceReadySpy).toHaveBeenCalledTimes(1);
    expect(document.querySelectorAll(`[data-place-waking="${SUBTEXT_SPACE_ID}"]`)).toHaveLength(1);
    expect(document.querySelector('[data-session-sidebar] [data-place-waking]')).toBeNull();
    expect(document.querySelector('[data-session-sidebar] [data-primary-nav] [data-nav-usage]')).not.toBeNull();

    subtextWakeGate.resolve();
    await settle(14);
    expect(ensureSpaceReadySpy).toHaveBeenCalledTimes(1);
    expect(ensuredHomes).toEqual([SUBTEXT_SPACE_ID]);
    expect(document.querySelector(`[data-place-waking="${SUBTEXT_SPACE_ID}"]`)).toBeNull();
    expect(router!.state.location.pathname).toBe(`/h/${SUBTEXT_SPACE_ID}/new`);
    expect(activeSpace()).toBeNull();
  }, 60_000);

  it('cold-boots an isolated unregistered child space anchored on itself without falling into all-spaces or calling readMainFleet', async () => {
    const CTF_SPACE_ID = 'h-ctf';
    const CTF_SESSION = makeSession({
      id: 'session-ctf-1',
      title: 'CTF Binary Exploit Lab',
      workspace_id: 'ws-ctf',
    });

    // Simulate fresh isolated userDataDir with NO persisted spaceScope in localStorage.
    localStorage.clear();
    sessionStorage.clear();
    resetLayoutPreferencesForTests();
    configureSpaceStorage({ homeId: CTF_SPACE_ID, name: 'CTF', color: '#8a5a44' });
    localStorage.setItem('kiki.connection', JSON.stringify({ url: LOCAL_ENDPOINT, token: LOCAL_TOKEN }));

    const readMainFleetSpy = vi.fn(async () => ({
      mainHomeId: 'main' as const,
      remoteConnections: REMOTE_CONNECTIONS,
    }));

    const server = createFakeServer({
      isolatedSpace: {
        id: CTF_SPACE_ID,
        name: 'CTF',
        color: '#8a5a44',
        path: 'D:/Spaces/ctf',
        sessions: [CTF_SESSION],
        workspaces: [{ id: 'ws-ctf', name: 'CTF', root: 'D:/Spaces/ctf', pinned: false }],
      },
    });
    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
    globalThis.fetch = server.fetchImpl;

    const desktopHost = {
      ...browserHost,
      activeSpace: async () => ({ homeId: CTF_SPACE_ID, name: 'CTF', color: '#8a5a44' }),
      readMainFleet: readMainFleetSpy,
      spaceStatuses: async () => [],
    } as unknown as HostAdapter;

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    router = createMemoryRouter(
      [{ path: '*', element: <NavScopeBoundary><App /></NavScopeBoundary> }],
      { initialEntries: ['/new'] },
    );

    await act(async () => {
      root!.render(
        <HostProvider host={desktopHost}>
          <I18nProvider>
            <ConnectionProvider>
              <RouterProvider router={router!} />
            </ConnectionProvider>
          </I18nProvider>
        </HostProvider>,
      );
    });
    await settle(16);
    for (
      let attempt = 0;
      attempt < 40 && (!document.querySelector('[data-app-rail]') || !document.querySelector('[data-session-sidebar]'));
      attempt += 1
    ) {
      await settle(4);
    }

    // Isolated space stays anchored on itself: no `all` tile, no `local:main` tile, no `readMainFleet` call.
    expect(document.querySelector('[data-app-rail]')).not.toBeNull();
    expect(readMainFleetSpy).not.toHaveBeenCalled();
    expect(document.querySelector('[data-rail-space="all"]')).toBeNull();
    expect(document.querySelector('[data-rail-space="local:main"]')).toBeNull();
    expect(document.querySelector(`[data-rail-space="space:${CTF_SPACE_ID}"]`)?.getAttribute('aria-current')).toBe('page');

    // Sidebar displays the isolated space's own title and session without any main-space leakage.
    const sidebar = document.querySelector<HTMLElement>('[data-session-sidebar]');
    expect(sidebar).not.toBeNull();
    expect(sidebar!.textContent).toContain('CTF');
    expect(sidebar!.textContent).toContain('CTF Binary Exploit Lab');
    expect(document.querySelector('[data-session-row="session-L1"]')).toBeNull();

    // Clicking Inbox & Usage keeps spaceScope anchored to `local:h-ctf` and self remains recoverable.
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-rail-agg-inbox]')!.click();
    });
    await settle(6);
    expect(readLayoutPreferences().spaceScope).toBe(`local:${CTF_SPACE_ID}`);
    await act(async () => {
      document.querySelector<HTMLButtonElement>(`[data-rail-space="space:${CTF_SPACE_ID}"]`)!.click();
    });
    await settle(6);
    expect(readLayoutPreferences().spaceScope).toBe(`local:${CTF_SPACE_ID}`);
    expect(readLayoutPreferences().sidebarMode).toBe('sessions');
    expect(document.querySelector(`[data-rail-space="space:${CTF_SPACE_ID}"]`)?.getAttribute('aria-current')).toBe('page');
  }, 30_000);

  it.each(['local:main', 'local:h-removed-sibling'] as const)(
    'clamps stale stored spaceScope (%s) to the isolated child root so its rail tile and sessions stay visible (S1)',
    async (staleScope) => {
      const CTF_SPACE_ID = 'h-ctf';
      const CTF_SESSION = makeSession({
        id: 'session-ctf-1',
        title: 'CTF Binary Exploit Lab',
        workspace_id: 'ws-ctf',
      });

      localStorage.clear();
      sessionStorage.clear();
      resetLayoutPreferencesForTests();
      configureSpaceStorage({ homeId: CTF_SPACE_ID, name: 'CTF', color: '#8a5a44' });
      writeLayoutPreferences({ spaceScope: staleScope });
      localStorage.setItem('kiki.connection', JSON.stringify({ url: LOCAL_ENDPOINT, token: LOCAL_TOKEN }));

      const server = createFakeServer({
        isolatedSpace: {
          id: CTF_SPACE_ID,
          name: 'CTF',
          color: '#8a5a44',
          path: 'D:/Spaces/ctf',
          sessions: [CTF_SESSION],
          workspaces: [{ id: 'ws-ctf', name: 'CTF', root: 'D:/Spaces/ctf', pinned: false }],
        },
      });
      globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
      globalThis.fetch = server.fetchImpl;

      const desktopHost = {
        ...browserHost,
        activeSpace: async () => ({ homeId: CTF_SPACE_ID, name: 'CTF', color: '#8a5a44' }),
        readMainFleet: vi.fn(async () => ({ mainHomeId: 'main' as const, remoteConnections: REMOTE_CONNECTIONS })),
        spaceStatuses: async () => [],
      } as unknown as HostAdapter;

      container = document.createElement('div');
      document.body.append(container);
      root = createRoot(container);
      router = createMemoryRouter(
        [{ path: '*', element: <NavScopeBoundary><App /></NavScopeBoundary> }],
        { initialEntries: ['/new'] },
      );

      await act(async () => {
        root!.render(
          <HostProvider host={desktopHost}>
            <I18nProvider>
              <ConnectionProvider>
                <RouterProvider router={router!} />
              </ConnectionProvider>
            </I18nProvider>
          </HostProvider>,
        );
      });
      await settle(16);
      for (
        let attempt = 0;
        attempt < 40 && (!document.querySelector('[data-app-rail]') || !document.querySelector('[data-session-row="session-ctf-1"]'));
        attempt += 1
      ) {
        await settle(4);
      }

      expect(document.querySelector('[data-rail-space="all"]')).toBeNull();
      expect(document.querySelector('[data-rail-space="local:main"]')).toBeNull();
      expect(document.querySelector(`[data-rail-space="space:${CTF_SPACE_ID}"]`)?.getAttribute('aria-current')).toBe('page');
      const sidebar = document.querySelector<HTMLElement>('[data-session-sidebar]');
      expect(sidebar).not.toBeNull();
      expect(sidebar!.textContent).toContain('CTF');
      expect(sidebar!.textContent).toContain('CTF Binary Exploit Lab');
      expect(document.querySelector('[data-session-row="session-ctf-1"]')).not.toBeNull();
    },
    30_000,
  );
});
