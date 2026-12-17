import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { inspect } from 'node:util';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  Error2,
  ErrorCodes,
  SessionIndexBuildingError,
  IBootstrapService,
  IOAuthService,
  type Event2,
  type IOAuthService as IOAuthServiceType,
  type ISessionScopeHandle,
  IAgentConversationUndoService,
  IAgentContextMemoryService,
  IWireService,
  setSessionArchivedBatch,
  IAgentGoalService,
  IAgentLifecycleService,
  IAgentProfileService,
  IAgentUsageService,
  IBotService,
  IConfigService,
  IPersonaStore,
  IAppendLogStore,
  IAtomicDocumentStore,
  IEventBus,
  IEventService,
  IFileSystemStorageService,
  IWorkspaceInstanceManager,
  ISessionContext,
  ISessionActivityView,
  ISessionIndex,
  ISessionIndexMirror,
  ISessionInteractionService,
  ISessionAgentProfileCatalog,
  ISessionManager,
  ISessionMetadata,
  ISessionSkillCatalog,
  ISessionToolPolicy,
  IWorkspaceService,
  MAIN_AGENT_ID,
  SQLITE_QUERY_STORE_SUBDIR,
  closeSessionById,
  drainSessionMetadataWrites,
  getLiveSessionById,
  resumeSessionById,
  sessionDirOf,
  type ServiceIdentifier,
  type ScopeSeed,
  type SessionSummary,
} from '@kiki/agent-core-v2';
import { Event, type IWaitUntil } from '@kiki/agent-core-v2/_base/event';
import { TurnStarted } from '@kiki/agent-core-v2/agent/loop/turnEvents';
import { SessionMetaUpdated } from '@kiki/agent-core-v2/session/sessionMetadata/sessionMetaEvents';
import { AgentLifecycleService } from '@kiki/agent-core-v2/session/agentLifecycle/agentLifecycleService';
import { sessionWarningsResponseSchema } from '@kiki/agent-core-v2/app/sessionLegacy/sessionProtocol';
import { encodeLegacyWorkDirKey, encodeWorkDirKey } from '@kiki/agent-core-v2/_base/utils/workdir-slug';
import type { UsageAccountingSnapshot } from '@kiki/protocol';

import { type RunningServer, type ServerStartOptions, startServer } from '../src/start';
import { ensureMainAgent } from '../src/transport/mainAgent';
import { TEST_HOST_IDENTITY } from './helpers/hostIdentity';
import { authHeaders } from './helpers/auth';
import { createKlient as createMemoryKlient } from '@kiki/klient/memory';
import {
  SessionCreateReceiptStore,
  sessionCreateConnectionScope,
  sessionCreateReceiptFingerprint,
  sessionCreateReceiptHomeScope,
  sessionCreateReceiptIdentity,
  sessionCreateReceiptStorageScope,
} from '../src/services/sessionCreateReceipt';

interface Envelope<T> {
  code: number;
  msg: string;
  data: T;
  request_id: string;
  details?: { path: string; message: string }[];
  stack?: string;
}

interface SessionWire {
  id: string;
  workspace_id: string;
  title: string;
  created_at: string;
  updated_at: string;
  busy: boolean;
  main_turn_active: boolean;
  pending_interaction: 'none' | 'approval' | 'question';
  last_turn_reason?: 'completed' | 'cancelled' | 'failed';
  archived?: boolean;
  private?: boolean;
  ephemeral?: boolean;
  metadata: { cwd: string } & Record<string, unknown>;
  agent_config: { model: string; profile?: string };
  usage: {
    input_tokens: number;
    output_tokens: number;
    cache_read_tokens: number;
    cache_creation_tokens: number;
    total_cost_usd: number;
    tokens_by_model?: Record<string, number>;
    by_model?: Record<string, number>;
    cost_unknown_models?: string[];
    accounting?: UsageAccountingSnapshot;
    context_tokens: number;
    context_limit: number;
    turn_count: number;
  };
  usage_error?: 'read-failed' | 'agent-read-failed';
  permission_rules: unknown[];
  message_count: number;
  last_seq: number;
  attention_cursor?: { epoch: string; seq: number };
}

interface PageWire {
  items: SessionWire[];
  has_more: boolean;
  next_cursor?: string;
  busy_count?: number;
  ephemeral?: SessionWire[];
  ephemeral_has_more?: boolean;
  ephemeral_next_cursor?: string;
}

function agentRpc(
  service: ServiceIdentifier<unknown>,
  method: string,
  sessionId: string,
): string {
  return `/api/debug/session/${sessionId}/agent/main/${String(service)}/${method}`;
}

function goalContinuationStarts(events: readonly Event2<any>[]): readonly Event2<any>[] {
  return events.filter((event) => {
    if (event.type !== 'turn.started') return false;
    const { origin } = event as TurnStarted;
    return origin.kind === 'system_trigger' && origin.name === 'goal_continuation';
  });
}

function createSessionClient(getServer: () => RunningServer, getBase: () => string) {
  const postJson = async <T>(path: string, body?: unknown): Promise<{ status: number; body: Envelope<T> }> => {
    const hasBody = body !== undefined;
    const res = await fetch(`${getBase()}${path}`, {
      method: 'POST',
      headers: authHeaders(getServer(), hasBody ? { 'content-type': 'application/json' } : {}),
      body: hasBody ? JSON.stringify(body) : undefined,
    } as never);
    return { status: res.status, body: (await res.json()) as Envelope<T> };
  };
  const getJson = async <T>(path: string): Promise<{ status: number; body: Envelope<T> }> => {
    const res = await fetch(`${getBase()}${path}`, { headers: authHeaders(getServer()) } as never);
    return { status: res.status, body: (await res.json()) as Envelope<T> };
  };
  const patchJson = async <T>(path: string, body: unknown): Promise<{ status: number; body: Envelope<T> }> => {
    const res = await fetch(`${getBase()}${path}`, {
      method: 'PATCH',
      headers: authHeaders(getServer(), { 'content-type': 'application/json' }),
      body: JSON.stringify(body),
    } as never);
    return { status: res.status, body: (await res.json()) as Envelope<T> };
  };
  const deleteJson = async <T>(path: string): Promise<{ status: number; body: Envelope<T> }> => {
    const res = await fetch(`${getBase()}${path}`, {
      method: 'DELETE',
      headers: authHeaders(getServer()),
    } as never);
    return { status: res.status, body: (await res.json()) as Envelope<T> };
  };
  const postJsonWithSignal = async <T>(path: string, body: unknown, signal: AbortSignal): Promise<{ status: number; body: Envelope<T> }> => {
    const res = await fetch(`${getBase()}${path}`, {
      method: 'POST',
      headers: authHeaders(getServer(), { 'content-type': 'application/json' }),
      body: JSON.stringify(body),
      signal,
    } as never);
    return { status: res.status, body: (await res.json()) as Envelope<T> };
  };
  return { postJson, getJson, patchJson, deleteJson, postJsonWithSignal };
}

async function startSessionServer(
  home: string,
  extra?: Partial<ServerStartOptions>,
  enableSearch = false,
): Promise<{ server: RunningServer; base: string }> {
  if (!enableSearch) {
    const cfgPath = join(home, 'config.toml');
    const existing = await readFile(cfgPath, 'utf8').catch(() => '');
    if (!existing.includes('[search]')) {
      await writeFile(
        cfgPath,
        `${existing}${existing === '' || existing.endsWith('\n') ? '' : '\n'}[search]\nenabled = false\n[cron]\nmanualTick = true\n`,
        'utf8',
      );
    }
  }
  const srv = await startServer({
    hostIdentity: TEST_HOST_IDENTITY,
    host: '127.0.0.1',
    port: 0,
    homeDir: home,
    userSkillDir: join(home, 'isolated-skills'),
    logLevel: 'silent',
    debugEndpoints: true,
    ...extra,
  });
  return { server: srv, base: `http://127.0.0.1:${srv.port}` };
}

describe('server-v2 /api/sessions (shared host partition)', () => {
  let server: RunningServer;
  let home: string;
  let scratchRoot: string;
  let base = '';
  let seq = 0;
  const { postJson, getJson, deleteJson } = createSessionClient(() => server, () => base);

  beforeAll(async () => {
    home = await mkdtemp(join(tmpdir(), 'kimi-server-v2-sessions-shared-'));
    scratchRoot = await mkdtemp(join(tmpdir(), 'kimi-server-v2-sessions-ws-'));
    const booted = await startSessionServer(home);
    server = booted.server;
    base = booted.base;
  }, 30_000);

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  afterAll(async () => {
    await server?.close();
    await Promise.all([
      rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 } as never),
      rm(scratchRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 } as never),
    ]);
  }, 30_000);

  async function nextWorkspace(prefix = 'ws'): Promise<string> {
    seq += 1;
    const dir = join(scratchRoot, `${prefix}-${seq}`);
    await mkdir(dir, { recursive: true });
    return dir;
  }

  async function createStoppedGoalRig(status: 'paused' | 'blocked') {
    const cwd = await nextWorkspace(`goal-${status}`);
    const created = await postJson<SessionWire>('/api/sessions', { metadata: { cwd } });
    const id = created.body.data.id;
    await postJson<SessionWire>(`/api/sessions/${id}/profile`, { agent_config: { goal_objective: 'finish the migration' } });
    const session = getLiveSessionById(server.core.accessor, id)!;
    const agent = session.accessor.get(IAgentLifecycleService).get(MAIN_AGENT_ID)!;
    const eventBus = agent.accessor.get(IEventBus);
    const events: Event2<any>[] = [];
    const subscription = eventBus.subscribe((event) => events.push(event));
    const stopped = await postJson<{ status: string }>(
      agentRpc(IAgentGoalService, status === 'blocked' ? 'markBlocked' : 'pauseGoal', id),
      status === 'blocked' ? { reason: 'need credentials' } : {},
    );
    if (stopped.body.data.status !== status) throw new Error(`expected a ${status} goal`);
    return {
      id, eventBus, events,
      cancel: async () => {
        await subscription.dispose();
        await postJson<SessionWire>(`/api/sessions/${id}/profile`, { agent_config: { goal_control: 'cancel' } });
      },
    };
  }

  it('creates sessions, resolves workspace_id, lists created sessions, and gets by id', async () => {
    const cwd = await nextWorkspace('create');
    const { status, body } = await postJson<SessionWire>('/api/sessions', { title: 'hello', metadata: { cwd } });
    expect(status).toBe(200);
    expect(body).toMatchObject({
      code: 0,
      data: {
        title: 'hello', busy: false, main_turn_active: false, pending_interaction: 'none',
        agent_config: { model: '' }, permission_rules: [], message_count: 0, last_seq: expect.any(Number), metadata: { cwd },
      },
    });
    expect(Number.isNaN(Date.parse(body.data.created_at))).toBe(false);
    const second = await postJson<SessionWire>('/api/sessions', { workspace_id: body.data.workspace_id, metadata: { cwd } });
    expect(second.body.code).toBe(0);
    expect(second.body.data.workspace_id).toBe(body.data.workspace_id);
    expect(second.body.data.id).not.toBe(body.data.id);
    expect((await getJson<SessionWire>(`/api/sessions/${body.data.id}`)).body.data.id).toBe(body.data.id);
    expect((await getJson<PageWire>('/api/sessions')).body.data.items.some((s) => s.id === body.data.id)).toBe(true);
  });

  it('validates create, list, restore, title, children, warnings, profile, and action error envelopes', async () => {
    const cwd = await nextWorkspace('errors');
    const file = join(cwd, 'a-file.txt');
    await writeFile(file, 'hi', 'utf8');
    const first = await postJson<SessionWire>('/api/sessions', { metadata: { cwd } });
    const id = first.body.data.id;

    expect((await postJson('/api/sessions', { workspace_id: 'wd_missing_000000000000', metadata: { cwd: '/x' } })).body.code).toBe(40410);
    expect((await postJson('/api/sessions', { metadata: { cwd: file } })).body.code).toBe(40409);
    const mismatch = await postJson<null>('/api/sessions', { workspace_id: first.body.data.workspace_id, metadata: { cwd: '/definitely/elsewhere' } });
    expect(mismatch.body.code).toBe(40001);
    expect(mismatch.body.details?.[0]?.path).toBe('metadata.cwd');

    for (const [key, value] of [['system_prompt', 'custom prompt'], ['tools', ['Read']], ['mcp_servers', ['example']], ['not_a_field', 'x'], ['goal_objective', 'pause'], ['goal_control', 'pause']] as const) {
      expect((await postJson('/api/sessions', { metadata: { cwd }, agent_config: { [key]: value } })).body.code).toBe(40001);
    }
    for (const key of ['system_prompt', 'tools', 'mcp_servers', 'not_a_field']) {
      expect((await postJson(`/api/sessions/${id}/profile`, { agent_config: { [key]: 'x' } })).body.code).toBe(40001);
    }

    expect((await getJson('/api/sessions/nope')).body.code).toBe(40401);
    expect((await postJson('/api/sessions/sess_missing:restore')).body.code).toBe(40401);
    expect((await postJson('/api/sessions/sess_missing_title/title/generate')).body.code).toBe(40401);
    expect((await getJson('/api/sessions/sess_missing_parent/children')).body.code).toBe(40401);
    expect((await postJson('/api/sessions/sess_missing_parent/children', {})).body.code).toBe(40401);
    expect((await getJson('/api/sessions/sess_missing_warnings/warnings')).body.code).toBe(40401);
    expect((await postJson('/api/sessions/sess_missing_profile/profile', { title: 'nope' })).body.code).toBe(40401);
    expect((await postJson(`/api/sessions/${id}:restart`)).body.code).toBe(40001);
    expect((await postJson(`/api/sessions/${id}/title/generate`)).body.code).toBe(40923);
    expect((await postJson(`/api/sessions/${id}/ephemeral/end`, {})).body.code).toBe(40401);
    expect((await postJson(`/api/sessions/${id}/ephemeral/save`, {})).body.code).toBe(40401);
    expect((await getJson('/api/sessions?archived_only=true&include_archive=true')).body.code).toBe(40001);
    expect((await getJson('/api/sessions?workspace_id=not-a-workspace-id')).body.code).toBe(40001);
    expect((await getJson('/api/sessions?workspace_id=wd_missing_000000000000')).body.code).toBe(40410);

    const warnings = await getJson<{ warnings: unknown[] }>(`/api/sessions/${id}/warnings`);
    expect(warnings.body.code).toBe(0);
    expect(sessionWarningsResponseSchema.parse(warnings.body.data)).toEqual({ warnings: [] });
  });

  it('exports session ZIPs with Web/desktop logs, handles cancellation cleanup, and validates export inputs', async () => {
    const cwd = await nextWorkspace('export');
    const created = await postJson<SessionWire>('/api/sessions', { metadata: { cwd } });
    const id = created.body.data.id;
    const webLog = [JSON.stringify({ event: 'websocket.connected', time: 1 }), JSON.stringify({ event: 'prompt.submitted', time: 2 })].join('\n');

    const res = await fetch(`${base}/api/sessions/${id}/export`, {
      method: 'POST', headers: authHeaders(server, { 'content-type': 'application/json', connection: 'close' }),
      body: JSON.stringify({ web_log: webLog }),
    } as never);
    const archive = Buffer.from(await res.arrayBuffer());
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/zip');
    expect(res.headers.get('content-disposition')).toBe(`attachment; filename="kimi-session-${id}.zip"`);
    expect(res.headers.get('content-length')).toBe(String(archive.length));
    expect(res.headers.get('cache-control')).toBe('no-store');
    const entries = readZipEntries(archive);
    expect(entries.get('logs/kimi-web.jsonl')?.toString('utf8')).toBe(webLog);
    expect(JSON.parse(entries.get('manifest.json')!.toString('utf8'))).toMatchObject({
      sessionId: id, kimiCodeVersion: TEST_HOST_IDENTITY.version, webLogPath: 'logs/kimi-web.jsonl',
    });
    await expect.poll(() => listExportTempDirs(id)).toEqual([]);

    expect((await postJson('/api/sessions/sess_missing_export/export', {})).body.code).toBe(40401);
    await expect.poll(() => listExportTempDirs('sess_missing_export')).toEqual([]);
    const tooLarge = await postJson<null>(`/api/sessions/${id}/export`, { web_log: '你'.repeat(87_382) });
    expect(tooLarge.body.code).toBe(40001);
    expect(tooLarge.body.details?.[0]?.path).toBe('web_log');

    await mkdir(join(home, 'logs'), { recursive: true });
    await writeFile(join(home, 'logs', 'kimi-code-desktop.log'), '2026-07-27T00:00:00.000Z INFO  [renderer] hello\n', 'utf-8');
    const deskRes = await fetch(`${base}/api/sessions/${id}/export`, {
      method: 'POST', headers: authHeaders(server, { 'content-type': 'application/json', connection: 'close' }),
      body: JSON.stringify({ desktop: true }),
    } as never);
    const deskEntries = readZipEntries(Buffer.from(await deskRes.arrayBuffer()));
    expect(deskEntries.get('logs/kimi-desktop.log')?.toString('utf8')).toBe('2026-07-27T00:00:00.000Z INFO  [renderer] hello\n');
    expect(JSON.parse(deskEntries.get('manifest.json')!.toString('utf8'))).toMatchObject({
      desktopLogPath: 'logs/kimi-desktop.log', desktopVersion: TEST_HOST_IDENTITY.version,
    });

    const cancelCreated = await postJson<SessionWire>('/api/sessions', { metadata: { cwd } });
    const cancelId = cancelCreated.body.data.id;
    const sessionDir = sessionDirOf(server.core.accessor.get(IBootstrapService).homeDir, `sessions/${cancelCreated.body.data.workspace_id}`, cancelId);
    await writeFile(join(sessionDir, 'cancel-test.bin'), randomBytes(8 * 1024 * 1024));
    const cancelRes = await fetch(`${base}/api/sessions/${cancelId}/export`, {
      method: 'POST', headers: authHeaders(server, { 'content-type': 'application/json', connection: 'close' }), body: '{}',
    } as never);
    const reader = cancelRes.body!.getReader();
    expect((await reader.read()).done).toBe(false);
    await reader.cancel();
    await expect.poll(() => listExportTempDirs(cancelId)).toEqual([]);
  });

  it('applies create controls, status, permission, plan, and goal lifecycle controls', async () => {
    const cwd = await nextWorkspace('controls');
    const createdCtl = await postJson<SessionWire>('/api/sessions', {
      metadata: { cwd }, agent_config: { permission_mode: 'yolo', plan_mode: true },
    });
    expect(createdCtl.body.code).toBe(0);
    expect((await getJson(`/api/sessions/${createdCtl.body.data.id}/status`)).body.data).toMatchObject({ permission: 'yolo', plan_mode: true });
    expect((await getJson<{ session: SessionWire }>(`/api/sessions/${createdCtl.body.data.id}/snapshot`)).body.data.session.agent_config).toMatchObject({ permission_mode: 'yolo', plan_mode: true });

    const live = await postJson<SessionWire>('/api/sessions', { metadata: { cwd } });
    const id = live.body.data.id;
    const status0 = await getJson<{ busy: boolean; thinking_level: string; plan_mode: boolean; context_tokens: number; context_breakdown?: unknown }>(`/api/sessions/${id}/status`);
    expect(status0.body.data).toMatchObject({ busy: false, plan_mode: false, context_tokens: 0 });
    expect(status0.body.data.context_breakdown).toBeUndefined();

    expect((await postJson(`/api/sessions/${id}/profile`, { agent_config: { permission_mode: 'yolo' } })).body.code).toBe(0);
    expect((await postJson(`/api/sessions/${id}/profile`, { agent_config: { permission_mode: 'yolo', plan_mode: true } })).body.code).toBe(0);
    expect((await postJson(`/api/sessions/${id}/profile`, { agent_config: { plan_mode: true } })).body.code).toBe(0);
    expect((await getJson(`/api/sessions/${id}/status`)).body.data).toMatchObject({ plan_mode: true, permission: 'yolo' });

    expect((await getJson(`/api/sessions/${id}/goal`)).body.data).toBeNull();
    expect((await postJson(`/api/sessions/${id}/profile`, { agent_config: { goal_objective: 'fix all lint warnings' } })).body.code).toBe(0);
    expect((await postJson(`/api/sessions/${id}/profile`, { agent_config: { goal_objective: 'fix all lint warnings' } })).body.code).toBe(40913);
    expect((await getJson<{ objective: string; status: string }>(`/api/sessions/${id}/goal`)).body.data).toMatchObject({ objective: 'fix all lint warnings', status: 'active' });
    await postJson(`/api/sessions/${id}/profile`, { agent_config: { goal_control: 'pause' } });
    expect((await getJson<{ status: string }>(`/api/sessions/${id}/goal`)).body.data.status).toBe('paused');
    await postJson(`/api/sessions/${id}/profile`, { agent_config: { goal_control: 'cancel' } });
    expect((await getJson(`/api/sessions/${id}/goal`)).body.data).toBeNull();
    expect((await postJson(`/api/sessions/${id}/profile`, { agent_config: { goal_objective: 'complete via profile' } })).body.code).toBe(0);
    expect((await postJson(`/api/sessions/${id}/profile`, { agent_config: { goal_control: 'complete' } })).body.code).toBe(0);
    expect((await getJson(`/api/sessions/${id}/goal`)).body.data).toBeNull();
  });

  it('resumes blocked and paused goals with single continuations via Web profile', async () => {
    for (const kind of ['blocked', 'paused'] as const) {
      const rig = await createStoppedGoalRig(kind);
      try {
        const resumed = await postJson<SessionWire>(`/api/sessions/${rig.id}/profile`, { agent_config: { goal_control: 'resume' } });
        expect(resumed.body.code).toBe(0);
        expect(goalContinuationStarts(rig.events)).toHaveLength(1);
      } finally { await rig.cancel(); }
    }
    const refreshRig = await createStoppedGoalRig('blocked');
    try {
      refreshRig.eventBus.publish(new TurnStarted({ turnId: 999, origin: { kind: 'user' } }));
      await postJson<SessionWire>(`/api/sessions/${refreshRig.id}/profile`, { agent_config: { goal_control: 'resume' } });
      expect((await getJson<{ status: string }>(`/api/sessions/${refreshRig.id}/goal`)).body.data.status).toBe('active');
    } finally { await refreshRig.cancel(); }
  });

  it('handles archive, restore, cold-gone-workspace archive, cold undo, and busy undo', async () => {
    const cwd = await nextWorkspace('archive-undo');
    const created = await postJson<SessionWire>('/api/sessions', { metadata: { cwd } });
    const id = created.body.data.id;
    expect((await postJson<{ archived: boolean }>(`/api/sessions/${id}:archive`)).body.data).toEqual({ archived: true });
    expect((await getJson<SessionWire>(`/api/sessions/${id}`)).body.data.archived).toBe(true);
    const restored = await postJson<SessionWire>(`/api/sessions/${id}:restore`);
    expect(restored.body.data).toMatchObject({ id, archived: false });
    expect((await getJson<PageWire>(`/api/sessions?workspace_id=${encodeURIComponent(created.body.data.workspace_id)}`)).body.data.items.find((s) => s.id === id)?.archived).toBe(false);

    const goneCwd = await nextWorkspace('gone-ws');
    const goneCreated = await postJson<SessionWire>('/api/sessions', { metadata: { cwd: goneCwd } });
    const goneId = goneCreated.body.data.id;
    await closeSessionById(server.core.accessor, goneId);
    await server.core.accessor.get(IWorkspaceService).delete(encodeWorkDirKey(goneCwd));
    await rm(goneCwd, { recursive: true, force: true });
    await expect(resumeSessionById(server.core.accessor, goneId)).rejects.toThrow(/does not exist/);
    expect((await postJson<{ archived: boolean }>(`/api/sessions/${goneId}:archive`)).body.data).toEqual({ archived: true });
    expect((await getJson<SessionWire>(`/api/sessions/${goneId}`)).body.data.archived).toBe(true);

    await closeSessionById(server.core.accessor, id);
    const coldUndo = await postJson<{ messages: unknown }>(`/api/sessions/${id}:undo`, { count: 1 });
    expect(coldUndo.body.code).toBe(40911);
    expect(coldUndo.body.msg).toMatch(/not enough undoable turns|nothing to undo/i);

    const busyCreated = await postJson<SessionWire>('/api/sessions', { metadata: { cwd } });
    const busySession = getLiveSessionById(server.core.accessor, busyCreated.body.data.id)!;
    const busyAgent = await busySession.accessor.get(IAgentLifecycleService).create({ agentId: MAIN_AGENT_ID });
    busyAgent.accessor.get(IAgentContextMemoryService).append({
      role: 'user',
      origin: { kind: 'user' },
      content: [{ type: 'text', text: 'undoable busy turn' }],
      toolCalls: [],
    });
    const undoSpy = vi.spyOn(busyAgent.accessor.get(IAgentConversationUndoService), 'undo').mockRejectedValue(new Error2(ErrorCodes.SESSION_BUSY, 'session is busy'));
    try {
      expect((await postJson(`/api/sessions/${busyCreated.body.data.id}:undo`, { count: 1 })).body.code).toBe(40901);
    } finally { undoSpy.mockRestore(); }
  });

  it('manages child hierarchies, busy filters, and fork titleKind preservation', async () => {
    const cwd = await nextWorkspace('children-fork');
    const parent = await postJson<SessionWire>('/api/sessions', { title: 'parent-title', metadata: { cwd } });
    const parentId = parent.body.data.id;
    const defaultChild = await postJson<SessionWire>(`/api/sessions/${parentId}/children`, {});
    expect(defaultChild.body.data).toMatchObject({ title: 'Child: parent-title', metadata: { parent_session_id: parentId, child_session_kind: 'child', cwd } });
    const taggedChild = await postJson<SessionWire>(`/api/sessions/${parentId}/children`, { title: 'child-title', metadata: { branch: 'direct-child' } });
    expect(taggedChild.body.data).toMatchObject({ title: 'child-title', metadata: { parent_session_id: parentId, child_session_kind: 'child', branch: 'direct-child' } });
    const grandchild = await postJson<SessionWire>(`/api/sessions/${taggedChild.body.data.id}/children`, { metadata: { branch: 'grandchild' } });

    const parentChildren = (await getJson<PageWire>(`/api/sessions/${parentId}/children`)).body.data.items;
    expect(parentChildren.some((s) => s.id === taggedChild.body.data.id)).toBe(true);
    expect(parentChildren.some((s) => s.id === grandchild.body.data.id)).toBe(false);
    expect((await getJson<PageWire>(`/api/sessions/${taggedChild.body.data.id}/children`)).body.data.items.some((s) => s.id === grandchild.body.data.id)).toBe(true);
    expect((await getJson<PageWire>(`/api/sessions/${parentId}/children?busy=false`)).body.data.items.some((s) => s.id === taggedChild.body.data.id)).toBe(true);
    expect((await getJson<PageWire>(`/api/sessions/${parentId}/children?busy=true`)).body.data.items.some((s) => s.id === taggedChild.body.data.id)).toBe(false);
    expect((await getJson<PageWire>(`/api/sessions?workspace_id=${encodeURIComponent(parent.body.data.workspace_id)}&busy=false`)).body.data.items.some((s) => s.id === parentId)).toBe(true);
    expect((await getJson<PageWire>(`/api/sessions?workspace_id=${encodeURIComponent(parent.body.data.workspace_id)}&busy=true`)).body.data.items.some((s) => s.id === parentId)).toBe(false);

    const plainFork = await postJson<SessionWire>(`/api/sessions/${parentId}:fork`, {});
    expect((await getJson<PageWire>(`/api/sessions/${parentId}/children`)).body.data.items.some((s) => s.id === plainFork.body.data.id)).toBe(false);

    for (const kind of ['custom', 'generated', 'replaceable'] as const) {
      const src = getLiveSessionById(server.core.accessor, (await postJson<SessionWire>('/api/sessions', { metadata: { cwd } })).body.data.id)!;
      await src.accessor.get(ISessionMetadata).update({ title: 'Source title', titleKind: kind });
      const forked = await postJson<SessionWire>(`/api/sessions/${src.id}:fork`, {});
      const target = getLiveSessionById(server.core.accessor, forked.body.data.id)!;
      expect(await target.accessor.get(ISessionMetadata).read()).toMatchObject({ title: 'Fork: Source title', titleKind: kind });
      expect(JSON.parse(await readFile(join(home, 'sessions', forked.body.data.workspace_id, forked.body.data.id, 'state.json'), 'utf8')).titleKind).toBe(kind);
      await closeSessionById(server.core.accessor, target.id);
      const resumed = await resumeSessionById(server.core.accessor, target.id);
      expect(await resumed!.accessor.get(ISessionMetadata).read()).toMatchObject({ title: 'Fork: Source title', titleKind: kind });
    }
    const namedSrc = getLiveSessionById(server.core.accessor, (await postJson<SessionWire>('/api/sessions', { metadata: { cwd } })).body.data.id)!;
    await namedSrc.accessor.get(ISessionMetadata).update({ title: 'Source title', titleKind: 'replaceable' });
    const namedFork = await postJson<SessionWire>(`/api/sessions/${namedSrc.id}:fork`, { title: 'Named fork' });
    expect(await getLiveSessionById(server.core.accessor, namedFork.body.data.id)!.accessor.get(ISessionMetadata).read()).toMatchObject({ title: 'Named fork', titleKind: 'custom' });
  });

  it('updates titles, metadata, pin provenance, unregistered workspaces, and cold deleted-cwd profiles', async () => {
    const cwd = await nextWorkspace('profile-meta');
    const created = await postJson<SessionWire>('/api/sessions', { metadata: { cwd } });
    const id = created.body.data.id;

    const events: { type: string; payload: unknown }[] = [];
    const sub = server.core.accessor.get(IEventService).subscribe((e) => events.push(e as unknown as { type: string; payload: unknown }));
    expect((await postJson<SessionWire>(`/api/sessions/${id}/profile`, { title: 'renamed-via-profile' })).body.data.title).toBe('renamed-via-profile');
    await sub.dispose();
    expect((await getJson<SessionWire>(`/api/sessions/${id}`)).body.data.title).toBe('renamed-via-profile');
    expect(events.find((e) => e.type === 'session.meta.updated' && (e.payload as { sessionId?: string })?.sessionId === id)).toBeDefined();

    expect((await postJson<SessionWire>(`/api/sessions/${id}/profile`, { metadata: { foo: 'bar' } })).body.data.metadata).toMatchObject({ foo: 'bar', cwd });
    const replaced = (await postJson<SessionWire>(`/api/sessions/${id}/profile`, { metadata: { baz: 1 } })).body.data.metadata;
    expect(replaced['foo']).toBeUndefined();
    expect(replaced).toMatchObject({ baz: 1, cwd });

    const validFields = await postJson<SessionWire>(`/api/sessions/${id}/profile`, {
      title: 'updated', metadata: { accepted: true }, agent_config: { profile: 'agent' },
      permission_rules: [{ id: 'rule-1', tool_name: 'Read', decision: 'approved', created_at: '2026-01-01T00:00:00.000Z', created_by: 'user' }],
    });
    expect(validFields.body).toMatchObject({ code: 0, data: { title: 'updated', metadata: { accepted: true }, permission_rules: [] } });
    const unknownProf = await postJson<null>(`/api/sessions/${id}/profile`, { agent_config: { profile: 'no-such-profile' } });
    expect(unknownProf.body.code).not.toBe(0);
    expect(unknownProf.body.msg).toContain('Unknown agent profile');

    const promoSession = getLiveSessionById(server.core.accessor, id)!;
    const promotedFrom = { sessionId: 'source-session', agentId: 'research-agent', agentName: 'Researcher', profile: 'researcher', promotedAt: 123 };
    await promoSession.accessor.get(ISessionMetadata).update({ custom: { promoted_from: promotedFrom, 'kiki.pinned': true, pinned_at: 100, retained: 'drop' } });
    const unpinned = await postJson<SessionWire>(`/api/sessions/${id}/profile`, { metadata: { 'kiki.pinned': false } });
    expect(unpinned.body.data).toMatchObject({ promoted_from: { session_id: 'source-session', agent_id: 'research-agent' }, metadata: { 'kiki.pinned': false } });
    expect(unpinned.body.data.metadata).not.toHaveProperty('pinned_at');
    expect(unpinned.body.data.metadata).not.toHaveProperty('retained');
    const repinned = await postJson<SessionWire>(`/api/sessions/${id}/profile`, { metadata: { 'kiki.pinned': true, pinned_at: 200 } });
    expect(repinned.body.data).toMatchObject({ promoted_from: { session_id: 'source-session' }, metadata: { 'kiki.pinned': true, pinned_at: 200 } });

    const g3Cwd = await nextWorkspace('gap-g3');
    const g3 = await postJson<SessionWire>('/api/sessions', { title: 'g3', metadata: { cwd: g3Cwd } });
    expect((await deleteJson(`/api/workspaces/${g3.body.data.workspace_id}`)).body.code).toBe(0);
    expect((await getJson<PageWire>('/api/sessions')).body.data.items.find((s) => s.id === g3.body.data.id)?.metadata.cwd).toBe(g3Cwd);
    expect((await getJson<SessionWire>(`/api/sessions/${g3.body.data.id}`)).body.data.metadata.cwd).toBe(g3Cwd);
    expect((await getJson<SessionWire>(`/api/sessions/${g3.body.data.id}/profile`)).body.data.metadata.cwd).toBe(g3Cwd);

    const retiredCwd = await nextWorkspace('retired-worktree');
    const coldCreated = await postJson<SessionWire>('/api/sessions', { metadata: { cwd: retiredCwd } });
    const coldId = coldCreated.body.data.id;
    const core = server.core.accessor;
    const manager = core.get(ISessionManager);
    await manager.close(coldId);
    await core.get(IWorkspaceInstanceManager).close?.(coldCreated.body.data.workspace_id);
    await rm(retiredCwd, { recursive: true, force: true });
    const index = core.get(ISessionIndex);
    const originalUpdatedAt = (await index.get(coldId))!.updatedAt;
    const acquireSpy = vi.spyOn(core.get(IWorkspaceInstanceManager), 'acquire');
    try {
      expect((await postJson<SessionWire>(`/api/sessions/${coldId}/profile`, { title: 'cold-worktree-renamed' })).body.data).toMatchObject({ title: 'cold-worktree-renamed', metadata: { cwd: retiredCwd } });
      expect((await index.get(coldId))?.updatedAt).toBe(originalUpdatedAt);
      expect((await postJson<SessionWire>(`/api/sessions/${coldId}/profile`, { metadata: { 'kiki.pinned': true } })).body.data.metadata['kiki.pinned']).toBe(true);
      expect((await postJson<SessionWire>(`/api/sessions/${coldId}/profile`, { private: true })).body.data.private).toBe(true);
      expect((await postJson<SessionWire>(`/api/sessions/${coldId}/profile`, { private: false })).body.data.private).toBe(false);
      expect(manager.get(coldId)).toBeUndefined();
      expect(acquireSpy).not.toHaveBeenCalled();
    } finally { acquireSpy.mockRestore(); }
  });
});

describe('server-v2 /api/sessions', () => {
  let server: RunningServer | undefined;
  let home: string | undefined;
  let base: string;
  const { postJson, getJson, patchJson, deleteJson, postJsonWithSignal } = createSessionClient(() => server as RunningServer, () => base);

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'kimi-server-v2-sessions-'));
    const booted = await startSessionServer(home);
    server = booted.server;
    base = booted.base;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (server !== undefined) {
      await server.close();
      server = undefined;
    }
    if (home !== undefined) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 } as never);
      home = undefined;
    }
  });

  it('reads archived messages without restore and permanently deletes only the attached archived family', async () => {
    const core = server!.core.accessor;
    const manager = core.get(ISessionManager);
    const root = await manager.create({ sessionId: 'archive-readable', workDir: home! });
    const agent = await root.accessor.get(IAgentLifecycleService).create({ agentId: 'main' });
    agent.accessor.get(IAgentContextMemoryService).append({ role: 'user', origin: { kind: 'user' }, content: [{ type: 'text', text: 'Saved archive message' }], toolCalls: [] });
    await agent.accessor.get(IWireService).flush();
    const attached = await manager.create({ sessionId: 'archive-attached', workDir: home! });
    const promoted = await manager.create({ sessionId: 'archive-independent', workDir: home! });
    const neighbor = await manager.create({ sessionId: 'archive-unarchived', workDir: home! });
    for (const handle of [attached, promoted, neighbor]) await handle.accessor.get(ISessionMetadata).update({ custom: { created_by_session_id: root.id } });
    await postJson(`/api/sessions/${root.id}:archive`, { include_attached: true, exclude_session_ids: [promoted.id, neighbor.id] });
    await manager.archive(promoted.id);
    const restore = vi.spyOn(manager, 'restore');
    const messages = await getJson<{ items: { content: unknown }[] }>(`/api/sessions/${root.id}/messages`);
    expect(messages.body.code).toBe(0);
    expect(JSON.stringify(messages.body.data)).toContain('Saved archive message');
    expect((await core.get(ISessionIndex).get(root.id))?.archived).toBe(true);
    expect(restore).not.toHaveBeenCalled();
    const deleted = await postJson<import('@kiki/protocol').DeleteArchivedSessionsResponse>(`/api/sessions/${root.id}:delete-archived`, { exclude_session_ids: [promoted.id] });
    expect(deleted.body.code).toBe(0);
    expect(deleted.body.data.deleted_ids.toSorted()).toEqual([root.id, attached.id].toSorted());
    expect(deleted.body.data.failed).toEqual([]);
    expect(await core.get(ISessionIndex).get(root.id)).toBeUndefined();
    expect(await core.get(ISessionIndex).get(promoted.id)).toMatchObject({ archived: true });
    expect(await core.get(ISessionIndex).get(neighbor.id)).toMatchObject({ archived: false });
    const refused = await postJson<import('@kiki/protocol').DeleteArchivedSessionsResponse>(`/api/sessions/${neighbor.id}:delete-archived`, {});
    expect(refused.body.data.failed).toHaveLength(1);
    expect(await core.get(ISessionIndex).get(neighbor.id)).toBeDefined();
  });

  it('deletes every archived page with partial failure and preserves restored and newly created unarchived sessions', async () => {
    const core = server!.core.accessor;
    const manager = core.get(ISessionManager);
    const index = core.get(ISessionIndex);
    const registry = core.get(IWorkspaceService);
    const workspace = await registry.createOrTouch(home!);
    const docs = core.get(IAtomicDocumentStore);
    for (let i = 0; i < 105; i++) await docs.set(`sessions/${workspace.id}/archive-page-${i}`, 'state.json', {
      version: 2, id: `archive-page-${i}`, cwd: home, title: `Saved ${i}`, createdAt: i + 1, updatedAt: i + 1, archived: true,
    });
    await index.prepare();
    const page = await getJson<PageWire>('/api/sessions?archived_only=true&page_size=50');
    expect(page.body.data.items).toHaveLength(50);
    expect(page.body.data.has_more).toBe(true);
    const searched = await getJson<PageWire>('/api/sessions?archived_only=true&q=Saved%20104');
    expect(searched.body.data.items.map((item) => item.id)).toEqual(['archive-page-104']);
    const original = manager.withLifecycleSerialization.bind(manager);
    vi.spyOn(manager, 'withLifecycleSerialization').mockImplementation((id, work) => original(id, async (lifecycle) => {
      if (id === 'archive-page-10') throw new Error('fixture deletion blocked');
      if (id === 'archive-page-11') await lifecycle.restore();
      return work(lifecycle);
    }));
    await manager.create({ sessionId: 'archive-new-active', workDir: home! });
    const result = await postJson<import('@kiki/protocol').DeleteArchivedSessionsResponse>('/api/sessions:delete-archived', {});
    expect(result.body.code).toBe(0);
    expect(result.body.data.deleted_ids).toHaveLength(103);
    expect(result.body.data.failed.map((item) => item.id).toSorted()).toEqual(['archive-page-10', 'archive-page-11']);
    expect(await index.get('archive-new-active')).toMatchObject({ archived: false });
    expect(await index.get('archive-page-11')).toMatchObject({ archived: false });
    const fresh = await getJson<PageWire>('/api/sessions?archived_only=true');
    expect(fresh.body.data.items.map((item) => item.id)).toEqual(['archive-page-10']);
  });

  it('archives the authoritative attached family across cold pages and workspaces while preserving promoted subtrees', async () => {
    const core = server!.core.accessor;
    const manager = core.get(ISessionManager);
    const index = core.get(ISessionIndex);
    await index.prepare();
    const root = await manager.create({ sessionId: 'family-root', workDir: home! });
    const rootDir = root.accessor.get(ISessionContext).sessionDir;
    const workspaceId = root.accessor.get(ISessionContext).workspaceId;
    const docs = core.get(IAtomicDocumentStore);
    const scope = (id: string, workspace = workspaceId) => `sessions/${workspace}/${id}`;
    const put = (id: string, custom: Record<string, unknown>, workspace = workspaceId, archived = false) => docs.set(scope(id, workspace), 'state.json', {
      version: 2, id, cwd: home, createdAt: 1, updatedAt: 1, archived, archivedAt: archived ? 7 : undefined, custom,
      agents: { main: { model: 'fixture-model', personaId: 'fixture-persona' } },
      worktree: { worktreeId: 'fixture-worktree', branch: 'fixture-branch', sourceRoot: home, baseRef: 'HEAD' },
    });
    for (let i = 0; i < 105; i++) await put(`family-child-${i}`, { created_by_session_id: root.id });
    await put('family-deep', { child_session_kind: 'child', parent_session_id: 'family-child-104' }, 'other-workspace');
    await put('family-promoted', { created_by_session_id: root.id });
    await put('family-promoted-child', { created_by_session_id: 'family-promoted' });
    await put('family-fork', { parent_session_id: root.id });
    await put('family-sibling', { created_by_session_id: 'other-root' });
    await put('family-historical-archived', { created_by_session_id: root.id }, workspaceId, true);
    const events: string[] = [];
    const subscription = core.get(IEventService).onDidPublish((event) => { if (event.type === 'event.session.archived') events.push((event as unknown as { payload: { sessionId: string } }).payload.sessionId); });
    const body = { include_attached: true, exclude_session_ids: ['family-promoted', root.id] };
    try {
      const first = await postJson<{ archived: boolean; outcomes: { id: string; ok: boolean }[] }>(`/api/sessions/${root.id}:archive`, body);
      expect(first.body.code).toBe(0);
      expect(first.body.data.archived).toBe(true);
      expect(first.body.data.outcomes).toHaveLength(108);
      expect(first.body.data.outcomes.every((item) => item.ok)).toBe(true);
      expect(JSON.parse(await readFile(join(rootDir, 'state.json'), 'utf8')).archived).toBe(true);
      expect(await docs.get(scope('family-deep', 'other-workspace'), 'state.json')).toMatchObject({ archived: true });
      for (const id of ['family-promoted', 'family-promoted-child', 'family-fork', 'family-sibling']) {
        expect(await docs.get(scope(id), 'state.json')).toMatchObject({ archived: false });
      }
      expect(await index.get('family-child-104')).toMatchObject({ archived: true, personaId: 'fixture-persona', worktree: { worktreeId: 'fixture-worktree' } });
      expect(events).toHaveLength(107);
      const defaultList = await getJson<PageWire>('/api/sessions');
      expect(defaultList.body.data.items.map((item) => item.id).toSorted()).toEqual(['family-fork', 'family-promoted', 'family-promoted-child', 'family-sibling']);
      let archivedList = await getJson<PageWire>('/api/sessions?archived_only=true&page_size=100');
      expect(archivedList.body.data.has_more).toBe(true);
      const archivedIds = archivedList.body.data.items.map((item) => item.id);
      while (archivedList.body.data.has_more) {
        const cursor = archivedList.body.data.items.at(-1)!.id;
        archivedList = await getJson<PageWire>(`/api/sessions?archived_only=true&page_size=100&before_id=${cursor}`);
        archivedIds.push(...archivedList.body.data.items.map((item) => item.id));
      }
      expect(archivedIds.toSorted()).toEqual(first.body.data.outcomes.map((item) => item.id).toSorted());
      const retry = await postJson<{ archived: boolean }>(`/api/sessions/${root.id}:archive`, body);
      expect(retry.body.data.archived).toBe(true);
      expect(events).toHaveLength(107);
      expect(await docs.get(scope('family-historical-archived'), 'state.json')).toMatchObject({ archivedAt: 7 });
      const promoted = await postJson<{ archived: boolean; outcomes: { id: string }[] }>('/api/sessions/family-promoted:archive', body);
      expect(promoted.body.data.outcomes.map((item) => item.id).toSorted()).toEqual(['family-promoted', 'family-promoted-child']);
      expect(promoted.body.data.archived).toBe(true);
      const restored = await postJson<SessionWire>(`/api/sessions/${root.id}:restore`);
      expect(restored.body.data.archived).toBe(false);
      expect(await docs.get(scope('family-child-0'), 'state.json')).toMatchObject({ archived: true });
    } finally { subscription.dispose(); }
  });

  it('reports unfinished family items, keeps fresh lists and safely retries concurrent archive requests', async () => {
    const core = server!.core.accessor;
    await core.get(ISessionIndex).prepare();
    const manager = core.get(ISessionManager);
    const root = await manager.create({ sessionId: 'retry-family-root', workDir: home! });
    const child = await manager.create({ sessionId: 'retry-family-child', workDir: home! });
    await child.accessor.get(ISessionMetadata).update({ custom: { created_by_session_id: root.id } });
    const childDir = child.accessor.get(ISessionContext).sessionDir;
    await manager.close(child.id);
    const docs = core.get(IAtomicDocumentStore);
    const set = docs.set.bind(docs);
    let failed = false;
    const writing = vi.spyOn(docs, 'set').mockImplementation(async (scope, key, value) => {
      if (!failed && scope.endsWith(`/${child.id}`) && (value as { archived?: boolean }).archived) { failed = true; throw new Error('injected child archive write failure'); }
      await set(scope, key, value);
    });
    const first = await postJson<{ archived: boolean; outcomes: unknown[] }>(`/api/sessions/${root.id}:archive`, { include_attached: true });
    expect(first.body.code).toBe(0);
    expect(first.body.data.archived).toBe(false);
    expect(first.body.data.outcomes).toContainEqual({ id: child.id, ok: false, reason: 'error', message: 'injected child archive write failure' });
    expect(JSON.parse(await readFile(join(childDir, 'state.json'), 'utf8')).archived).toBe(false);
    const fresh = await getJson<PageWire>('/api/sessions');
    expect(fresh.body.data.items.map((item) => item.id)).toEqual([child.id]);
    writing.mockRestore();
    const retries = await Promise.all([1, 2].map(() => postJson<{ archived: boolean }>(`/api/sessions/${root.id}:archive`, { include_attached: true })));
    expect(retries.map((item) => item.body.data.archived)).toEqual([true, true]);
    expect(JSON.parse(await readFile(join(childDir, 'state.json'), 'utf8')).archived).toBe(true);
    expect((await getJson<PageWire>('/api/sessions')).body.data.items).toEqual([]);
    expect(manager.residencyReport?.()).toMatchObject({ lifecycleOperations: 0 });
  });

  it('fails family discovery before mutation when authoritative metadata is unreadable', async () => {
    const core = server!.core.accessor;
    const manager = core.get(ISessionManager);
    const root = await manager.create({ sessionId: 'unreadable-family-root', workDir: home! });
    const child = await manager.create({ sessionId: 'unreadable-family-child', workDir: home! });
    await child.accessor.get(ISessionMetadata).update({ custom: { created_by_session_id: root.id } });
    const docs = core.get(IAtomicDocumentStore);
    const get = docs.get.bind(docs);
    vi.spyOn(docs, 'get').mockImplementation(async (scope, key) => {
      if (scope.endsWith(`/${child.id}`) && key === 'state.json') throw new Error('injected unreadable metadata');
      return get(scope, key);
    });
    const result = await postJson<unknown>(`/api/sessions/${root.id}:archive`, { include_attached: true });
    expect(result.body.code).not.toBe(0);
    expect(result.body.msg).toContain(child.id);
    expect((await root.accessor.get(ISessionMetadata).read()).archived).toBe(false);
    expect((await child.accessor.get(ISessionMetadata).read()).archived).toBe(false);
  });

  it('creates an opt-in worktree session and removes its archived checkout through REST', async () => {
    const cwd = join(home as string, 'repository');
    await mkdir(cwd);
    const { execFileSync } = await import('node:child_process');
    const git = (...args: string[]) => execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    git('init');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'Test');
    git('config', 'commit.gpgsign', 'false');
    await writeFile(join(cwd, 'file.txt'), 'original\n');
    git('add', 'file.txt');
    git('commit', '-m', 'initial');

    const normal = await postJson<SessionWire>('/api/sessions', { metadata: { cwd } });
    expect(normal.body.code).toBe(0);
    expect(normal.body.data).not.toHaveProperty('worktree');

    type IsolatedWire = SessionWire & {
      worktree: { worktree_id: string; branch: string; source_root: string; base_ref: string };
    };
    const isolated = await postJson<IsolatedWire>('/api/sessions', {
      metadata: { cwd }, isolation: { kind: 'worktree' },
    });
    expect(isolated.body.code).toBe(0);
    const session = isolated.body.data;
    expect(session.workspace_id).toBe(normal.body.data.workspace_id);
    expect(session.worktree.source_root).toBe(cwd);
    expect(session.worktree.branch).toMatch(/^kiki\//);
    expect(session.metadata.cwd).not.toBe(cwd);
    expect((await getJson<IsolatedWire>(`/api/sessions/${session.id}`)).body.data.worktree).toEqual(session.worktree);
    const sessions = await getJson<{ items: IsolatedWire[] }>(`/api/sessions?workspace_id=${session.workspace_id}`);
    expect(sessions.body.data.items.find((item) => item.id === session.id)?.worktree).toEqual(session.worktree);
    const listed = await getJson<{ worktrees: { id: string; path: string }[] }>('/api/worktrees');
    expect(listed.body.data.worktrees).toEqual(expect.arrayContaining([expect.objectContaining({ id: session.worktree.worktree_id, path: session.metadata.cwd })]));
    const record = await getJson<{ id: string; branch: string }>(`/api/worktrees/${session.worktree.worktree_id}`);
    expect(record.body.data).toMatchObject({ id: session.worktree.worktree_id, branch: session.worktree.branch });
    const inspection = await postJson<{ failed: boolean }>(`/api/worktrees/${session.worktree.worktree_id}:inspect`, {});
    expect(inspection.body.data.failed).toBe(false);
    expect((await postJson<{ outcome: string }>(`/api/worktrees/${session.worktree.worktree_id}:remove`, {})).body.data.outcome)
      .toBe('retained_in_use');
    expect((await postJson<{ candidates: unknown[] }>('/api/worktrees:gc', { dryRun: true })).body.data.candidates).toEqual([]);

    expect((await postJson<{ archived: boolean }>(`/api/sessions/${session.id}:archive`)).body.data.archived).toBe(true);
    const removal = await postJson<{ outcome: string }>(`/api/worktrees/${session.worktree.worktree_id}:remove`, {});
    expect(removal.body.data.outcome).toBe('removed');
    await expect(stat(session.metadata.cwd)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await getJson<{ worktrees: { state: string }[] }>('/api/worktrees?state=ready')).toMatchObject({ body: { data: { worktrees: [] } } });
  }, 30000);

  it('shares a durable in-flight creation across a timed-out waiter and replays its completion', async () => {
    const creationId = '4e2c2d72-2d24-4d7e-9f5e-8d7c0a1b2c3d';
    const body = { creation_id: creationId, title: 'in-flight', metadata: { cwd: home as string } };
    const manager = (server as RunningServer).core.accessor.get(ISessionManager);
    const originalCreate = manager.create.bind(manager);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
    const create = vi.spyOn(manager, 'create').mockImplementation(async (options) => {
      if (options.sessionId === `session_${creationId}`) {
        entered();
        await gate;
      }
      return originalCreate(options);
    });
    const controller = new AbortController();
    const first = postJsonWithSignal<SessionWire>('/api/sessions', body, controller.signal).catch((error: unknown) => error);
    try {
      await enteredPromise;
      const pending = await getJson<import('@kiki/protocol').SessionCreationStatus>(`/api/sessions/creation/${creationId}`);
      expect(pending.body).toMatchObject({ code: 0, data: { creation_id: creationId, session_id: `session_${creationId}`, status: 'pending' } });
      expect(create).toHaveBeenCalledTimes(1);
      const second = postJson<SessionWire>('/api/sessions', body);
      controller.abort();
      expect(await first).toBeInstanceOf(Error);
      release();
      const replayed = await second;
      expect(replayed.body.code, JSON.stringify(replayed.body)).toBe(0);
      expect(replayed.body.data.id).toBe(`session_${creationId}`);
      expect(create).toHaveBeenCalledTimes(1);
      const lateReplay = await postJson<SessionWire>('/api/sessions', body);
      expect(lateReplay.body.code).toBe(0);
      expect(lateReplay.body.data).toEqual(replayed.body.data);
      const completed = await getJson<import('@kiki/protocol').SessionCreationStatus>(`/api/sessions/creation/${creationId}`);
      expect(completed.body).toMatchObject({ code: 0, data: { status: 'completed', session: { id: replayed.body.data.id } } });
      const missing = await getJson<import('@kiki/protocol').SessionCreationStatus>('/api/sessions/creation/48d489f0-ecad-4f70-a3d3-7e4f772e6110');
      expect(missing.body).toMatchObject({ code: 0, data: { status: 'missing' } });
      expect(create).toHaveBeenCalledTimes(1);
    } finally {
      release();
      create.mockRestore();
    }
  });

  it('returns a 40948 business conflict when a creation_id is reused with another body', async () => {
    const creationId = '4e2c2d72-2d24-4d7e-9f5e-8d7c0a1b2c3e';
    const first = await postJson<SessionWire>('/api/sessions', {
      creation_id: creationId,
      title: 'first body',
      metadata: { cwd: home as string },
    });
    expect(first.body.code).toBe(0);
    const conflict = await postJson<null>('/api/sessions', {
      creation_id: creationId.toUpperCase(),
      title: 'different body',
      metadata: { cwd: home as string },
    });
    expect(conflict.body.code).toBe(40948);
    expect(conflict.body.details).toEqual({ creation_id: creationId, reason: 'body_mismatch' });
  });

  it('replays a durable creation failure instead of retrying lifecycle side effects', async () => {
    const creationId = '4e2c2d72-2d24-4d7e-9f5e-8d7c0a1b2c3a';
    const body = {
      creation_id: creationId,
      metadata: { cwd: home as string },
      agent_config: { profile: 'missing-profile' },
    };
    const first = await postJson<null>('/api/sessions', body);
    expect(first.body.code).toBe(40001);
    const second = await postJson<null>('/api/sessions', body);
    expect(second.body.code).toBe(first.body.code);
    expect(second.body.msg).toBe(first.body.msg);
    expect((server as RunningServer).core.accessor.get(ISessionManager).list()).toEqual([]);
  });

  it('replays a completed receipt after a server restart without creating again', async () => {
    const creationId = '4e2c2d72-2d24-4d7e-9f5e-8d7c0a1b2c3f';
    const body = { creation_id: creationId, title: 'restart replay', metadata: { cwd: home as string } };
    const first = await postJson<SessionWire>('/api/sessions', body);
    expect(first.body.code).toBe(0);
    await server!.close();
    ({ server, base } = await startSessionServer(home as string));
    const manager = server.core.accessor.get(ISessionManager);
    const create = vi.spyOn(manager, 'create');
    const replay = await postJson<SessionWire>('/api/sessions', body);
    expect(replay.body.code).toBe(0);
    expect(replay.body.data).toEqual(first.body.data);
    expect(create).not.toHaveBeenCalled();
    create.mockRestore();
  });

  it('releases the receipt lock when a raced read finds a completed receipt', async () => {
    const creationId = '4e2c2d72-2d24-4d7e-9f5e-8d7c0a1b2c44';
    const body = { creation_id: creationId, title: 'terminal race', metadata: { cwd: home as string } };
    const first = await postJson<SessionWire>('/api/sessions', body);
    expect(first.body.code).toBe(0);
    const core = (server as RunningServer).core.accessor;
    const bootstrap = core.get(IBootstrapService);
    const docs = core.get(IAtomicDocumentStore);
    const receiptScope = sessionCreateReceiptStorageScope(
      bootstrap.scope('store'),
      sessionCreateReceiptHomeScope(bootstrap.homeDir, bootstrap.spaceId),
      sessionCreateConnectionScope({}),
    );
    const get = docs.get.bind(docs);
    let firstRead = true;
    const read = vi.spyOn(docs, 'get').mockImplementation(async (scope, key) => {
      if (firstRead && scope === receiptScope && key === `${creationId}.json`) {
        firstRead = false;
        return undefined;
      }
      return get(scope, key);
    });
    const storage = core.get(IFileSystemStorageService);
    const acquireLock = storage.acquireLock.bind(storage);
    const lockCalls: { scope: string; key: string }[] = [];
    const lockSpy = vi.spyOn(storage, 'acquireLock').mockImplementation(async (scope, key, options) => {
      if (scope.includes('/session-create-locks/') && key === `${creationId}.lock`) lockCalls.push({ scope, key });
      return acquireLock(scope, key, options);
    });
    const manager = core.get(ISessionManager);
    const create = vi.spyOn(manager, 'create');
    const raced = await postJson<SessionWire>('/api/sessions', body);
    expect(raced.body.data).toEqual(first.body.data);
    const racedLock = lockCalls.at(-1);
    expect(racedLock).toBeDefined();
    const proofLock = await acquireLock(racedLock!.scope, racedLock!.key, { waitForMs: 0 });
    await proofLock.release();
    lockSpy.mockRestore();
    read.mockRestore();
    const replay = await postJson<SessionWire>('/api/sessions', body);
    expect(replay.body.data).toEqual(first.body.data);
    expect(create).not.toHaveBeenCalled();
    create.mockRestore();
  });

  it('releases the receipt lock when a raced read resolves a pending receipt to unknown', async () => {
    const creationId = '4e2c2d72-2d24-4d7e-9f5e-8d7c0a1b2c45';
    const body = { creation_id: creationId, title: 'unknown race', metadata: { cwd: home as string } };
    const core = (server as RunningServer).core.accessor;
    const bootstrap = core.get(IBootstrapService);
    const docs = core.get(IAtomicDocumentStore);
    const homeScope = sessionCreateReceiptHomeScope(bootstrap.homeDir, bootstrap.spaceId);
    const connectionScope = sessionCreateConnectionScope({});
    const receiptScope = sessionCreateReceiptStorageScope(bootstrap.scope('store'), homeScope, connectionScope);
    const identity = sessionCreateReceiptIdentity(homeScope, connectionScope);
    await docs.set(receiptScope, `${creationId}.json`, {
      version: 1, scope: identity, creation_id: creationId, session_id: `session_${creationId}`,
      fingerprint: sessionCreateReceiptFingerprint(body), body, status: 'pending',
    });
    const get = docs.get.bind(docs);
    let firstRead = true;
    const read = vi.spyOn(docs, 'get').mockImplementation(async (scope, key) => {
      if (firstRead && scope === receiptScope && key === `${creationId}.json`) {
        firstRead = false;
        return undefined;
      }
      return get(scope, key);
    });
    const storage = core.get(IFileSystemStorageService);
    const acquireLock = storage.acquireLock.bind(storage);
    const lockCalls: { scope: string; key: string }[] = [];
    const lockSpy = vi.spyOn(storage, 'acquireLock').mockImplementation(async (scope, key, options) => {
      if (scope.includes('/session-create-locks/') && key === `${creationId}.lock`) lockCalls.push({ scope, key });
      return acquireLock(scope, key, options);
    });
    try {
      const first = await postJson<null>('/api/sessions', body);
      expect(first.body.code).toBe(50006);
      expect(first.body.details).toEqual({
        creation_id: creationId,
        session_id: `session_${creationId}`,
        evidence: 'session_absent',
      });
      const racedLock = lockCalls.at(-1);
      expect(racedLock).toBeDefined();
      const proofLock = await acquireLock(racedLock!.scope, racedLock!.key, { waitForMs: 0 });
      await proofLock.release();
    } finally {
      lockSpy.mockRestore();
      read.mockRestore();
    }
    const replay = await postJson<null>('/api/sessions', body);
    expect(replay.body.code).toBe(50006);
    expect(replay.body.details).toEqual({
      creation_id: creationId,
      session_id: `session_${creationId}`,
      evidence: 'session_absent',
    });
  });

  it('lets separate receipt-store instances join an existing durable flight', async () => {
    const creationId = '4e2c2d72-2d24-4d7e-9f5e-8d7c0a1b2c46';
    const body = { creation_id: creationId, metadata: { cwd: home as string } };
    const seed = await postJson<SessionWire>('/api/sessions', { metadata: { cwd: home as string } });
    const result = seed.body.data as unknown as import('@kiki/protocol').Session;
    const store1 = new SessionCreateReceiptStore((server as RunningServer).core);
    const store2 = new SessionCreateReceiptStore((server as RunningServer).core);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
    const operation = async () => {
      entered();
      await gate;
      return result;
    };
    const mapError = (error: unknown) => ({ code: 50001, message: error instanceof Error ? error.message : String(error) });
    const probe = async () => 'absent' as const;
    const first = store1.run('local', body, operation, mapError, probe);
    await enteredPromise;
    const second = store2.run('local', body, async () => { throw new Error('second store executed side effects'); }, mapError, probe);
    release();
    await expect(first).resolves.toEqual(result);
    await expect(second).resolves.toEqual(result);
  });

  it('marks pending partial and absent receipts unknown instead of recreating a session', async () => {
    const core = (server as RunningServer).core.accessor;
    const bootstrap = core.get(IBootstrapService);
    const docs = core.get(IAtomicDocumentStore);
    const homeScope = sessionCreateReceiptHomeScope(bootstrap.homeDir, bootstrap.spaceId);
    const connectionScope = sessionCreateConnectionScope({});
    const receiptScope = sessionCreateReceiptStorageScope(bootstrap.scope('store'), homeScope, connectionScope);
    const identity = sessionCreateReceiptIdentity(homeScope, connectionScope);
    const partialId = '4e2c2d72-2d24-4d7e-9f5e-8d7c0a1b2c40';
    const partialBody = { creation_id: partialId, title: 'partial', metadata: { cwd: home as string } };
    await core.get(ISessionManager).create({ sessionId: `session_${partialId}`, workDir: home as string });
    await docs.set(receiptScope, `${partialId}.json`, {
      version: 1, scope: identity, creation_id: partialId, session_id: `session_${partialId}`,
      fingerprint: sessionCreateReceiptFingerprint(partialBody), body: partialBody, status: 'pending',
    });
    const absentId = '4e2c2d72-2d24-4d7e-9f5e-8d7c0a1b2c41';
    const absentBody = { creation_id: absentId, title: 'absent', metadata: { cwd: home as string } };
    await docs.set(receiptScope, `${absentId}.json`, {
      version: 1, scope: identity, creation_id: absentId, session_id: `session_${absentId}`,
      fingerprint: sessionCreateReceiptFingerprint(absentBody), body: absentBody, status: 'pending',
    });

    await server!.close();
    ({ server, base } = await startSessionServer(home as string));
    const manager = server.core.accessor.get(ISessionManager);
    const create = vi.spyOn(manager, 'create');
    const partial = await postJson<null>('/api/sessions', partialBody);
    expect(partial.body.code).toBe(50006);
    expect(partial.body.details).toEqual({
      creation_id: partialId,
      session_id: `session_${partialId}`,
      evidence: 'session_present_without_completion',
    });
    const absent = await postJson<null>('/api/sessions', absentBody);
    expect(absent.body.code).toBe(50006);
    expect(absent.body.details).toEqual({
      creation_id: absentId,
      session_id: `session_${absentId}`,
      evidence: 'session_absent',
    });
    expect(create).not.toHaveBeenCalled();
    expect(await server.core.accessor.get(ISessionIndex).get(`session_${partialId}`)).toBeDefined();
    create.mockRestore();
  });

  it('distinguishes an unreadable receipt from a missing receipt', async () => {
    const missingId = '4e2c2d72-2d24-4d7e-9f5e-8d7c0a1b2c42';
    const missing = await postJson<SessionWire>('/api/sessions', {
      creation_id: missingId,
      metadata: { cwd: home as string },
    });
    expect(missing.body.code).toBe(0);

    const unreadableId = '4e2c2d72-2d24-4d7e-9f5e-8d7c0a1b2c43';
    const unreadableBody = { creation_id: unreadableId, metadata: { cwd: home as string } };
    const bootstrap = (server as RunningServer).core.accessor.get(IBootstrapService);
    const receiptScope = sessionCreateReceiptStorageScope(
      bootstrap.scope('store'),
      sessionCreateReceiptHomeScope(bootstrap.homeDir, bootstrap.spaceId),
      sessionCreateConnectionScope({}),
    );
    const docs = (server as RunningServer).core.accessor.get(IAtomicDocumentStore);
    const get = docs.get.bind(docs);
    const read = vi.spyOn(docs, 'get').mockImplementation(async (scope, key) => {
      if (scope === receiptScope && key === `${unreadableId}.json`) throw new Error('receipt read failed');
      return get(scope, key);
    });
    const manager = (server as RunningServer).core.accessor.get(ISessionManager);
    const create = vi.spyOn(manager, 'create');
    const unreadable = await postJson<null>('/api/sessions', unreadableBody);
    expect(unreadable.body.code).toBe(50006);
    expect(unreadable.body.details).toEqual({
      creation_id: unreadableId,
      session_id: `session_${unreadableId}`,
      evidence: 'receipt_read_error',
    });
    expect(unreadable.body.msg).toContain('receipt read failed');
    expect(create).not.toHaveBeenCalled();
    create.mockRestore();
    read.mockRestore();
  });

  it('returns persisted thread creators in paged and unpaged session lists without attributing forks', async () => {
    const parent = await postJson<SessionWire>('/api/sessions', { metadata: { cwd: home as string } });
    const created = await postJson<SessionWire>('/api/sessions', { metadata: { cwd: home as string } });
    expect(parent.body.code).toBe(0);
    expect(created.body.code).toBe(0);
    const source = getLiveSessionById((server as RunningServer).core.accessor, created.body.data.id);
    if (source === undefined) throw new Error('expected a live session');
    await source.accessor.get(ISessionMetadata).update({
      custom: { created_by_session_id: parent.body.data.id, created_by_agent_id: 'main' },
    });

    for (const path of ['/api/sessions', '/api/sessions?page_size=20']) {
      const listed = await getJson<PageWire>(path);
      expect(listed.body.code).toBe(0);
      expect(listed.body.data.items.find((item) => item.id === created.body.data.id)?.metadata)
        .toMatchObject({ created_by_session_id: parent.body.data.id, created_by_agent_id: 'main' });
      expect(listed.body.data.items.find((item) => item.id === parent.body.data.id)?.metadata)
        .not.toHaveProperty('created_by_session_id');
    }
    const fetched = await getJson<SessionWire>(`/api/sessions/${created.body.data.id}`);
    expect(fetched.body.data.metadata['created_by_session_id']).toBe(parent.body.data.id);

    const forked = await postJson<SessionWire>(`/api/sessions/${created.body.data.id}:fork`, {});
    expect(forked.body.code).toBe(0);
    expect(forked.body.data.metadata).not.toHaveProperty('created_by_session_id');
    expect(forked.body.data.metadata).not.toHaveProperty('created_by_agent_id');
  });

  it('allows the create profile/model/thinking capability combination', async () => {
    await (server as RunningServer).close();
    server = undefined;
    await writeFile(
      join(home as string, 'config.toml'),
      [
        'default_model = "stub"',
        '',
        '[providers.stub]',
        'type = "openai"',
        'base_url = "http://127.0.0.1:9999"',
        'api_key = "stub"',
        '',
        '[models.stub]',
        'provider = "stub"',
        'model = "stub"',
        'max_context_size = 1000',
        'capabilities = ["thinking"]',
        'support_efforts = ["low", "medium", "high"]',
        'default_effort = "high"',
        ''
      ].join('\n'),
      'utf8',
    );
    ({ server, base } = await startSessionServer(home as string));

    const created = await postJson<SessionWire>('/api/sessions', {
      metadata: { cwd: home as string },
      agent_config: { profile: 'agent', model: 'stub', thinking: 'high' },
    });
    expect(created.body.code, JSON.stringify(created.body)).toBe(0);
    expect(created.body.data.agent_config).toEqual({ model: 'stub', profile: 'agent' });

    const status = await getJson<{ model: string; thinking_level: string }>(
      `/api/sessions/${created.body.data.id}/status`,
    );
    expect(status.body.code).toBe(0);
    expect(status.body.data).toMatchObject({ model: 'stub', thinking_level: 'high' });

    const updated = await postJson<SessionWire>(
      `/api/sessions/${created.body.data.id}/profile`,
      { agent_config: { model: 'stub', thinking: 'low' } },
    );
    expect(updated.body.code).toBe(0);
    const updatedStatus = await getJson<{ model: string; thinking_level: string }>(
      `/api/sessions/${created.body.data.id}/status`,
    );
    expect(updatedStatus.body.data).toMatchObject({ model: 'stub', thinking_level: 'low' });
  });

  it('lets lifecycle creation reject an unknown profile without announcing a session', async () => {
    const manager = (server as RunningServer).core.accessor.get(ISessionManager);
    let announcements = 0;
    const subscription = manager.onDidCreateSession?.(() => { announcements += 1; });
    const created = await postJson<null>('/api/sessions', {
      metadata: { cwd: home as string },
      agent_config: { profile: 'missing-profile' },
    });
    subscription?.dispose();

    expect(created.body.code).toBe(40001);
    expect(created.body.msg).toContain('Unknown agent profile');
    expect(announcements).toBe(0);
    expect(manager.list()).toEqual([]);
    const sessions = await getJson<PageWire>('/api/sessions');
    expect(sessions.body.data.items).toEqual([]);
  });

  it.each([false, true])('maps inactive profile tool patterns on create to request invalid (pending append=%s)', async (pendingAppend) => {
    await (server as RunningServer).close();
    server = undefined;
    await writeFile(
      join(home as string, 'config.toml'),
      [
        'default_model = "stub"',
        '',
        '[providers.stub]',
        'type = "openai"',
        'base_url = "http://127.0.0.1:9999"',
        'api_key = "stub"',
        '',
        '[models.stub]',
        'provider = "stub"',
        'model = "stub"',
        'max_context_size = 1000',
        '',
      ].join('\n'),
      'utf8',
    );
    const agentsDir = join(home as string, 'agents');
    await mkdir(agentsDir, { recursive: true });
    await writeFile(
      join(agentsDir, 'inactive-tools.md'),
      [
        '---',
        'name: inactive-tools',
        'description: Profile with an inactive denylist',
        'disallowedTools: [DefinitelyMissingTool]',
        '---',
        '',
        'Reject an unavailable tool.',
        '',
      ].join('\n'),
      'utf8',
    );
    await writeFile(
      join(agentsDir, 'active-tools.md'),
      [
        '---',
        'name: active-tools',
        'description: Profile with an available denylist',
        'disallowedTools: [Read]',
        '---',
        '',
        'Reject file reads.',
        '',
      ].join('\n'),
      'utf8',
    );
    ({ server, base } = await startSessionServer(home as string));

    const manager = server.core.accessor.get(ISessionManager);
    const create = manager.create.bind(manager);
    let failure: unknown;
    vi.spyOn(manager, 'create').mockImplementation(async (options) => {
      try {
        return await create(options);
      } catch (error) {
        failure = error;
        throw error;
      }
    });
    const announcements: string[] = [];
    const sessionDirs: string[] = [];
    let releaseAppend!: () => void;
    let markAppend!: () => void;
    let markCleanup!: () => void;
    const appendGate = new Promise<void>((resolve) => { releaseAppend = resolve; });
    const appendEntered = new Promise<void>((resolve) => { markAppend = resolve; });
    const cleanupEntered = new Promise<void>((resolve) => { markCleanup = resolve; });
    const storage = server.core.accessor.get(IFileSystemStorageService);
    const append = storage.append.bind(storage);
    if (pendingAppend) vi.spyOn(storage, 'append').mockImplementation(async (scope, key, content, options) => {
      if (key === 'wire.jsonl' && Buffer.from(content).includes('pending-profile-create')) {
        markAppend();
        await appendGate;
      }
      return append(scope, key, content, options);
    });
    const onCreated = manager.onDidCreateSession?.(({ sessionId }) => announcements.push(sessionId));
    const onMaterialized = manager.onWillCreateSession?.((event) => {
      sessionDirs.push(event.readSeed(ISessionContext).sessionDir);
    });
    const createAgent = AgentLifecycleService.prototype.create;
    if (pendingAppend) vi.spyOn(AgentLifecycleService.prototype, 'create').mockImplementation(async function (this: AgentLifecycleService, options) {
      const subscription = this.onWillCreate((agent) => {
        const wire = agent.accessor.get(IWireService);
        const dispose = agent.dispose.bind(agent);
        vi.spyOn(agent, 'dispose').mockImplementation(async () => {
          markCleanup();
          await dispose();
        });
        const profile = agent.accessor.get(IAgentProfileService);
        const bind = profile.bind.bind(profile);
        vi.spyOn(profile, 'bind').mockImplementation(async (input) => {
          wire.appendRecord({ type: 'warning.issued', code: 'pending-profile-create', message: 'Creation cleanup barrier' });
          await bind(input);
        });
      });
      try {
        return await createAgent.call(this, options);
      } finally {
        subscription.dispose();
      }
    });
    let creationReturned = false;
    const creating = postJson<null>('/api/sessions', {
      metadata: { cwd: home as string },
      agent_config: { profile: 'inactive-tools' },
    }).then((result) => { creationReturned = true; return result; });
    let created: Awaited<typeof creating>;
    try {
      if (pendingAppend) {
        await appendEntered;
        const reachedCleanup = await Promise.race([cleanupEntered.then(() => true), creating.then(() => false)]);
        expect(reachedCleanup, 'rejected creation must drain its wire before returning to session rollback').toBe(true);
        expect(announcements).toEqual([]);
        expect(sessionDirs).toHaveLength(1);
        await expect(stat(sessionDirs[0]!)).resolves.toBeDefined();
        expect(creationReturned).toBe(false);
      }
    } finally {
      releaseAppend();
      created = await creating;
      onCreated?.dispose();
      onMaterialized?.dispose();
    }

    expect(created.body.code, `${JSON.stringify(created.body)}\n${inspect(failure, { depth: 6 })}`).toBe(40001);
    expect(failure).toMatchObject({ name: 'ProfileError', code: 'profile.tool_pattern_inactive' });
    expect(created.body.msg).toBe((failure as Error).message);
    expect(created.body.msg).toContain('DefinitelyMissingTool');
    expect(created.body.msg).toContain('disallowedTools');
    expect(announcements).toEqual([]);
    expect(manager.list()).toEqual([]);
    expect(sessionDirs).toHaveLength(1);
    for (const dir of sessionDirs) await expect(stat(dir)).rejects.toMatchObject({ code: 'ENOENT' });
    const sessions = await getJson<PageWire>('/api/sessions');
    expect(sessions.body.data.items).toEqual([]);

    const valid = await postJson<SessionWire>('/api/sessions', {
      metadata: { cwd: home as string },
      agent_config: { profile: 'active-tools' },
    });
    expect(valid.body.code, JSON.stringify(valid.body)).toBe(0);
    const main = manager.get(valid.body.data.id)?.accessor.get(IAgentLifecycleService).get('main');
    expect(main?.accessor.get(IAgentProfileService).data()).toMatchObject({
      profileName: 'active-tools',
      disallowedTools: ['Read'],
    });
  });

  it('creates and registers a new directory for each session without a workspace target', async () => {
    const first = await postJson<SessionWire>('/api/sessions', { title: 'No workspace selected' });
    const second = await postJson<SessionWire>('/api/sessions', {});
    expect(first.status).toBe(200);
    expect(first.body.code, JSON.stringify(first.body)).toBe(0);
    expect(second.body.code, JSON.stringify(second.body)).toBe(0);
    expect(first.body.data.title).toBe('No workspace selected');
    expect(first.body.data.workspace_id).not.toBe(second.body.data.workspace_id);

    const workspaces = await getJson<{
      items: { id: string; name: string; root: string }[];
    }>('/api/workspaces');
    expect(workspaces.body.code).toBe(0);
    expect(workspaces.body.data.items).toHaveLength(2);
    for (const session of [first.body.data, second.body.data]) {
      const workspace = workspaces.body.data.items.find((item) => item.id === session.workspace_id);
      expect(workspace).toBeDefined();
      expect(workspace?.name).toMatch(/^Untitled workspace /);
      expect(workspace?.root).toBe(session.metadata.cwd);
      expect(workspace?.root.startsWith(join(home as string, 'workspaces'))).toBe(true);
      expect((await stat(session.metadata.cwd)).isDirectory()).toBe(true);
    }
  });

  it('rolls back an automatically allocated workspace after a rejected session profile', async () => {
    const created = await postJson<null>('/api/sessions', {
      agent_config: { profile: 'missing-profile' },
    });
    expect(created.body.code).toBe(40001);
    expect(created.body.msg).toContain('Unknown agent profile');

    const workspaces = await getJson<{ items: unknown[] }>('/api/workspaces');
    expect(workspaces.body.code).toBe(0);
    expect(workspaces.body.data.items).toEqual([]);
    expect(await readdir(join(home as string, 'workspaces'))).toEqual([]);
    const sessions = await getJson<PageWire>('/api/sessions');
    expect(sessions.body.data.items).toEqual([]);
  });

  it('removes a created session when automatic workspace registration fails', async () => {
    const core = (server as RunningServer).core.accessor;
    const manager = core.get(ISessionManager);
    const announced: string[] = [];
    let sessionDir: string | undefined;
    const events: Event2[] = [];
    const onCreated = manager.onDidCreateSession?.(({ sessionId, handle }) => {
      announced.push(sessionId);
      sessionDir = handle.accessor.get(ISessionContext).sessionDir;
    });
    const onEvent = core.get(IEventService).subscribe((event) => events.push(event));
    const instancesDir = join(home as string, 'server', 'instances');
    const backupDir = join(home as string, 'server', 'instances-backup');
    await rename(instancesDir, backupDir);
    let failed: Awaited<ReturnType<typeof postJson<null>>>;
    try {
      failed = await postJson<null>('/api/sessions', {});
    } finally {
      await rename(backupDir, instancesDir);
      onCreated?.dispose();
      await onEvent.dispose();
    }

    expect(failed.status).toBe(200);
    expect(failed.body.code).toBe(50001);
    expect(announced).toHaveLength(1);
    expect(manager.list()).toEqual([]);
    expect(sessionDir).toBeDefined();
    await expect(stat(sessionDir!)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await core.get(ISessionIndex).get(announced[0]!)).toBeUndefined();
    expect(events.filter((event) => event.type === 'event.session.created')).toEqual([]);
    const sessions = await getJson<PageWire>('/api/sessions');
    expect(sessions.body.code).toBe(0);
    expect(sessions.body.data.items).toEqual([]);
    const workspaces = await getJson<{ items: unknown[] }>('/api/workspaces');
    expect(workspaces.body.code).toBe(0);
    expect(workspaces.body.data.items).toEqual([]);
    expect(await readdir(join(home as string, 'workspaces'))).toEqual([]);
  });

  it('keeps an automatic workspace adopted by a concurrent session before the first creation fails', async () => {
    const manager = (server as RunningServer).core.accessor.get(ISessionManager);
    let resolveStarted!: () => void;
    const started = new Promise<void>((resolve) => { resolveStarted = resolve; });
    let releaseFailure!: () => void;
    const paused = new Promise<void>((resolve) => { releaseFailure = resolve; });
    vi.spyOn(manager, 'create').mockImplementationOnce(async () => {
      resolveStarted();
      await paused;
      throw new Error('failed after another session adopted the workspace');
    });

    const pending = postJson<null>('/api/sessions', {});
    await started;
    let adopted: SessionWire;
    try {
      const workspaces = await getJson<{ items: { id: string; root: string }[] }>('/api/workspaces');
      expect(workspaces.body.data.items).toHaveLength(1);
      const created = await postJson<SessionWire>('/api/sessions', {
        workspace_id: workspaces.body.data.items[0]!.id,
      });
      expect(created.body.code).toBe(0);
      adopted = created.body.data;
    } finally {
      releaseFailure();
    }
    const failed = await pending;
    expect(failed.body.code).not.toBe(0);
    const sessions = await getJson<PageWire>('/api/sessions');
    expect(sessions.body.data.items).toHaveLength(1);
    const workspaces = await getJson<{ items: { id: string; root: string }[] }>('/api/workspaces');
    expect(workspaces.body.data.items).toHaveLength(1);
    expect(workspaces.body.data.items[0]?.id).toBe(adopted.workspace_id);
    expect(workspaces.body.data.items[0]?.root).toBe(adopted.metadata.cwd);
    expect((await stat(adopted.metadata.cwd)).isDirectory()).toBe(true);
  });

  it('keeps files written into a new workspace even when session creation fails', async () => {
    const manager = (server as RunningServer).core.accessor.get(ISessionManager);
    vi.spyOn(manager, 'create').mockImplementationOnce(async (options) => {
      await writeFile(join(options.workDir, 'saved.txt'), 'keep this');
      throw new Error('failure after workspace content was written');
    });

    const failed = await postJson<null>('/api/sessions', {});
    expect(failed.body.code).not.toBe(0);
    const workspaces = await getJson<{ items: { root: string }[] }>('/api/workspaces');
    expect(workspaces.body.data.items).toHaveLength(1);
    expect(await readFile(join(workspaces.body.data.items[0]!.root, 'saved.txt'), 'utf8')).toBe('keep this');
  });

  it('rejects create when metadata.cwd does not exist (40409)', async () => {
    const missing = join(home as string, 'never-created');
    const { body } = await postJson<null>('/api/sessions', { metadata: { cwd: missing } });
    expect(body.code).toBe(40409);

    const workspaces = await getJson<{ items: unknown[] }>('/api/workspaces');
    expect(workspaces.body.data.items).toEqual([]);
    const sessions = await getJson<PageWire>('/api/sessions');
    expect(sessions.body.data.items).toEqual([]);
  });

  it('retains a monotonic last_seq across point reads, list polling, live snapshots, and cold restarts', async () => {
    const cwd = home as string;
    const created = await postJson<SessionWire>('/api/sessions', { metadata: { cwd } });
    expect(created.body.code).toBe(0);
    const id = created.body.data.id;

    const pointBefore = await getJson<SessionWire>(`/api/sessions/${id}`);
    expect(pointBefore.body.data.last_seq).toBeGreaterThan(0);
    const listBefore = await getJson<PageWire>('/api/sessions');
    expect(listBefore.body.data.items.find((item) => item.id === id)?.last_seq).toBe(pointBefore.body.data.last_seq);
    const liveSnapshot = await getJson<{ as_of_seq: number; session: SessionWire }>(`/api/sessions/${id}/snapshot`);
    expect(liveSnapshot.body.data.session.last_seq).toBe(liveSnapshot.body.data.as_of_seq);
    expect(liveSnapshot.body.data.session.last_seq).toBe(pointBefore.body.data.last_seq);

    await postJson<SessionWire>(`/api/sessions/${id}/profile`, { title: 'Updated title' });
    const pointAfterRename = await getJson<SessionWire>(`/api/sessions/${id}`);
    expect(pointAfterRename.body.data.last_seq).toBe(pointBefore.body.data.last_seq);

    const session = getLiveSessionById((server as RunningServer).core.accessor, id);
    if (session === undefined) throw new Error('expected a live session');
    const lifecycle = session.accessor.get(IAgentLifecycleService);
    const main = lifecycle.get(MAIN_AGENT_ID) ?? (await lifecycle.create({ agentId: MAIN_AGENT_ID }));
    main.accessor.get(IEventBus).publish({
      type: 'turn.started',
      turnId: 0,
      origin: { kind: 'user' },
    } as unknown as Event2);
    main.accessor.get(IEventBus).publish({
      type: 'turn.ended',
      turnId: 0,
      reason: 'completed',
    } as unknown as Event2);
    await new Promise((resolve) => setTimeout(resolve, 20));

    const pointAfter = await getJson<SessionWire>(`/api/sessions/${id}`);
    expect(pointAfter.body.data.last_seq).toBeGreaterThan(pointBefore.body.data.last_seq);
    const listAfter = await getJson<PageWire>('/api/sessions');
    expect(listAfter.body.data.items.find((item) => item.id === id)?.last_seq).toBe(pointAfter.body.data.last_seq);

    await new Promise((resolve) => setTimeout(resolve, 1_100));
    const pointAfterDeferredRecency = await getJson<SessionWire>(`/api/sessions/${id}`);
    expect(pointAfterDeferredRecency.body.data.last_seq).toBe(pointAfter.body.data.last_seq);

    await closeSessionById((server as RunningServer).core.accessor, id);
    const pointAfterClose = await getJson<SessionWire>(`/api/sessions/${id}`);
    const coldList = await getJson<PageWire>('/api/sessions');
    expect(coldList.body.data.items.find((item) => item.id === id)?.last_seq).toBe(pointAfterClose.body.data.last_seq);
    expect(coldList.body.data.items.find((item) => item.id === id)?.last_seq).toBeGreaterThanOrEqual(pointAfter.body.data.last_seq);
  });

  it('keeps every canonical sidebar ID reachable under preview pressure and does not resolve missing prefixes', async () => {
    const metadata = { cwd: home, coverUrl: 'u'.repeat(70000), ...Object.fromEntries(Array.from({ length: 36 }, (_, index) => [`p${index}`, 'body'.repeat(1000)])) };
    const ids: string[] = [];
    for (let index = 0; index < 3; index++) {
      const created = await postJson<SessionWire>('/api/sessions', { title: `Session ${index}`, metadata });
      expect(created.body.code).toBe(0);
      expect(created.body.data.id).toHaveLength(44);
      ids.push(created.body.data.id);
    }
    const source = server!.core.accessor.get(ISessionIndex);
    for (let visit = 0; visit < 2; visit++) {
      const page = await getJson<PageWire>('/api/sessions?page_size=2');
      expect(page.body.code).toBe(0);
      expect(Buffer.byteLength(JSON.stringify(page.body))).toBeLessThan(64 * 1024);
      expect(page.body.data.items).toHaveLength(2);
      expect(page.body.data.has_more).toBe(true);
      const older = await getJson<PageWire>(`/api/sessions?page_size=2&before_id=${encodeURIComponent(page.body.data.next_cursor!)}`);
      expect(older.body.code).toBe(0);
      const rows = [...page.body.data.items, ...older.body.data.items];
      expect(rows.map((row) => row.id).toSorted()).toEqual(ids.toSorted());
      for (const row of rows) {
        expect((await source.get(row.id))?.id).toBe(row.id);
        const opened = await getJson<SessionWire>(`/api/sessions/${row.id}`);
        expect(opened.body.code).toBe(0);
        expect(opened.body.data.id).toBe(row.id);
      }
    }
    for (const id of [ids[0]!.slice(0, 30), 'session_', 'session_00000000-0000-4000-8000-000000000000']) {
      const missing = await getJson<null>(`/api/sessions/${id}`);
      expect(missing.body.code).toBe(40401);
    }
  });

  it('serves and drains the sidebar without global workspace discovery', async () => {
    const created = (await postJson<SessionWire>('/api/sessions', { metadata: { cwd: home } })).body.data;
    const discovery = vi.spyOn(server!.core.accessor.get(IWorkspaceService), 'list').mockRejectedValue(new Error('Global discovery is unavailable'));
    const rows: SessionSummary[] = Array.from({ length: 75 }, (_, index) => ({
      id: `catalog-sidebar-${index}`, workspaceId: index % 2 === 0 ? created.workspace_id : 'wd_legacy_000000000001',
      cwd: index % 2 === 0 ? undefined : home,
      createdAt: 1, updatedAt: 1000 - index, archived: false,
    }));
    const index = server!.core.accessor.get(ISessionIndex);
    vi.spyOn(index, 'count').mockImplementation(async (query) => rows.filter((row) => query.workspaceIds === undefined || query.workspaceIds.includes(row.workspaceId)).length);
    vi.spyOn(index, 'listRecent').mockImplementation(async (query) => {
      const before = query.before === undefined ? -1 : rows.findIndex((row) => row.id === query.before);
      const candidates = rows.slice(before + 1).filter((row) => query.workspaceIds === undefined || query.workspaceIds.includes(row.workspaceId));
      const items = candidates.slice(0, query.limit);
      return { items, nextCursor: items.length < candidates.length ? items.at(-1)?.id : undefined };
    });
    const first = (await getJson<PageWire>('/api/sessions?page_size=50')).body;
    expect(first.code).toBe(0);
    expect(first.data.items).toHaveLength(50);
    expect(first.data.items.every((row) => row.metadata.cwd === home)).toBe(true);
    expect(first.data.has_more).toBe(true);
    const second = (await getJson<PageWire>(`/api/sessions?page_size=50&before_id=${first.data.next_cursor}`)).body;
    expect(second.code).toBe(0);
    expect(second.data.has_more).toBe(false);
    expect([...first.data.items, ...second.data.items].map((row) => row.id)).toEqual(rows.map((row) => row.id));
    const filtered = (await getJson<PageWire>(`/api/sessions?workspace_id=${created.workspace_id}`)).body;
    expect(filtered.code).toBe(0);
    expect(filtered.data.items.map((row) => row.id)).toEqual(rows.filter((row) => row.workspaceId === created.workspace_id).map((row) => row.id));
    const legacy = (await getJson<PageWire>('/api/sessions?workspace_id=wd_legacy_000000000001')).body;
    expect(legacy.code).toBe(0);
    expect(legacy.data.items.map((row) => row.id)).toEqual(rows.filter((row) => row.workspaceId === 'wd_legacy_000000000001').map((row) => row.id));
    expect(discovery).not.toHaveBeenCalled();
  });

  it('stops filtered list paging when its HTTP reader disconnects', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const index = server!.core.accessor.get(ISessionIndex);
    const original = index.listRecent.bind(index);
    let routePages = 0;
    vi.spyOn(index, 'listRecent').mockImplementation(async (query) => {
      if (query.limit !== 51 || query.includeArchived === true) return original(query);
      routePages += 1;
      await gate;
      return { items: [{ id: 'filtered-row', workspaceId: 'wd_example_000000000001', cwd: home, title: 'unmatched', createdAt: 1, updatedAt: 1, archived: false }], nextCursor: routePages < 3 ? 'filtered-row' : undefined };
    });
    const controller = new AbortController();
    const request = fetch(`${base}/api/sessions?q=absent`, { headers: authHeaders(server!), signal: controller.signal }).catch((error: unknown) => error);
    try {
      await vi.waitFor(() => expect(routePages).toBe(1));
      controller.abort();
      expect(await request).toBeInstanceOf(Error);
      await new Promise((resolve) => setTimeout(resolve, 25));
      release();
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(routePages).toBe(1);
    } finally { release(); }
  });

  it('projects cold sidebar personas from summaries without replaying agent wires', async () => {
    const created = (await postJson<SessionWire>('/api/sessions', { metadata: { cwd: home } })).body.data;
    const rows: SessionSummary[] = Array.from({ length: 50 }, (_, index) => ({
      id: `cold-sidebar-${index}`, workspaceId: created.workspace_id, cwd: home,
      personaId: index === 0 ? 'summary-persona' : undefined,
      custom: index === 1 ? { bot_persona_id: 'legacy-persona' } : undefined,
      createdAt: 1, updatedAt: 1000 - index, archived: false,
    }));
    vi.spyOn(server!.core.accessor.get(ISessionIndex), 'listRecent').mockResolvedValue({ items: rows, nextCursor: undefined });
    const read = vi.spyOn(server!.core.accessor.get(IAppendLogStore), 'read').mockImplementation(() => {
      throw new Error('Sidebar must not replay an agent wire');
    });
    const { body } = await getJson<PageWire>('/api/sessions?page_size=50');
    expect(body.code).toBe(0);
    expect(body.data.items).toHaveLength(50);
    expect(body.data.items[0]?.agent_config).toMatchObject({ persona: { id: 'summary-persona' } });
    expect(body.data.items[1]?.agent_config).toMatchObject({ persona: { id: 'legacy-persona' } });
    expect(read).not.toHaveBeenCalled();
  });

  it('filters personas from live profiles or indexed metadata without replaying agent wires', async () => {
    const core = server!.core.accessor;
    await writeFile(join(home!, 'config.toml'), [
      'default_model = "stub"', '[search]', 'enabled = false',
      '[providers.stub]', 'type = "openai"', 'base_url = "http://127.0.0.1:9999"', 'api_key = "YOUR_API_KEY"',
      '[models.stub]', 'provider = "stub"', 'model = "stub"', 'max_context_size = 4000',
    ].join('\n'));
    await core.get(IConfigService).reload();
    const livePersonaId = 'live-explicit-persona';
    await core.get(IPersonaStore).put({ id: livePersonaId, name: 'Live explicit persona', description: 'A test persona.' });
    const createdLive = await postJson<SessionWire>('/api/sessions', { persona: livePersonaId, metadata: { cwd: home } });
    expect(createdLive.body.code, createdLive.body.msg).toBe(0);
    const live = createdLive.body.data;
    const fallback = await core.get(ISessionManager).create({ sessionId: 'live-persona-fallback', workDir: home! });
    await fallback.accessor.get(IAgentLifecycleService).create({ agentId: MAIN_AGENT_ID });
    const workspaceId = fallback.accessor.get(ISessionContext).workspaceId;
    const rows: SessionSummary[] = [
      { id: live.id, workspaceId, cwd: home, personaId: 'target-persona', createdAt: 1, updatedAt: 5000, archived: false },
      { id: fallback.id, workspaceId, cwd: home, custom: { bot_persona_id: '', room_persona_id: 'target-persona' }, createdAt: 1, updatedAt: 4000, archived: false },
      { id: 'cold-persona-filter', workspaceId, cwd: home, personaId: 'target-persona', createdAt: 1, updatedAt: 3000, archived: false },
      { id: 'legacy-persona-filter', workspaceId, cwd: home, custom: { bot_persona_id: 'malformed id', room_persona_id: 'target-persona' }, createdAt: 1, updatedAt: 2000, archived: false },
      { id: 'custom-persona-filter', workspaceId, cwd: home, custom: { persona_id: 'target-persona' }, createdAt: 1, updatedAt: 1500, archived: false },
      { id: 'malformed-persona-filter', workspaceId, cwd: home, custom: { bot_persona_id: 'malformed id' }, createdAt: 1, updatedAt: 1000, archived: false },
    ];
    const index = core.get(ISessionIndex);
    vi.spyOn(index, 'listRecent').mockResolvedValue({ items: rows, nextCursor: undefined });
    const read = vi.spyOn(core.get(IAppendLogStore), 'read').mockImplementation(() => {
      throw new Error('Persona filtering must not replay an agent wire');
    });
    const personaGet = vi.spyOn(core.get(IPersonaStore), 'get');
    const belongs = vi.spyOn(core.get(IBotService), 'sessionBelongsToPersona').mockImplementation(async () => {
      throw new Error('Persona filtering must not call BotService');
    });
    const { body } = await getJson<PageWire>('/api/sessions?persona=target-persona&page_size=50');
    expect(body.code).toBe(0);
    expect(body.data.items.map((row) => row.id)).toEqual([fallback.id, 'cold-persona-filter', 'legacy-persona-filter', 'custom-persona-filter']);
    for (const row of body.data.items) {
      expect(row.agent_config).toMatchObject({ persona: { id: 'target-persona' } });
    }
    expect(personaGet).not.toHaveBeenCalledWith('malformed id');
    expect(read).not.toHaveBeenCalled();
    expect(belongs).not.toHaveBeenCalled();
  });

  it('batches persona-filtered list scans over large cold indexes', async () => {
    const created = (await postJson<SessionWire>('/api/sessions', { metadata: { cwd: home } })).body.data;
    const rows: SessionSummary[] = Array.from({ length: 2000 }, (_, index) => ({
      id: index === 1999 ? 'persona-batch-target' : `persona-batch-${index}`,
      workspaceId: created.workspace_id,
      cwd: home,
      custom: index === 1999 ? { bot_persona_id: 'target-persona' } : undefined,
      createdAt: 1,
      updatedAt: 2000 - index,
      archived: false,
    }));
    const index = server!.core.accessor.get(ISessionIndex);
    const list = vi.spyOn(index, 'listRecent').mockImplementation(async (query) => {
      const start = query.before === undefined ? 0 : rows.findIndex((row) => row.id === query.before) + 1;
      const items = rows.slice(start, start + (query.limit ?? rows.length));
      return { items, nextCursor: start + items.length < rows.length ? items.at(-1)?.id : undefined };
    });
    const { body } = await getJson<PageWire>('/api/sessions?persona=target-persona&page_size=1');
    expect(body.code).toBe(0);
    expect(body.data.items.map((row) => row.id)).toEqual(['persona-batch-target']);
    expect(list.mock.calls).toHaveLength(4);
    expect(list.mock.calls.every(([query]) => query.limit === 500)).toBe(true);
  });

  it('bounds default list bytes, drains every ID, preserves an after range, and filters busy before paging', async () => {
    const created = (await postJson<SessionWire>('/api/sessions', { metadata: { cwd: home } })).body.data;
    const handle = getLiveSessionById(server!.core.accessor, created.id)!;
    const activity = handle.accessor.get(ISessionActivityView);
    vi.spyOn(activity, 'state').mockReturnValue({ ...activity.state(), busy: true });
    const rows: SessionSummary[] = Array.from({ length: 75 }, (_, index) => ({ id: index === 60 ? created.id : `bounded-list-${index}`, workspaceId: created.workspace_id, cwd: home, title: 'title😀'.repeat(1000), lastPrompt: 'prompt正文😀'.repeat(1000), custom: { body: 'metadata😀'.repeat(1000) }, createdAt: 1, updatedAt: 1000 - index, archived: false }));
    const index = server!.core.accessor.get(ISessionIndex);
    vi.spyOn(index, 'get').mockImplementation(async (id) => rows.find((row) => row.id === id));
    const list = vi.spyOn(index, 'listRecent').mockImplementation(async (query) => {
      const before = query.before === undefined ? -1 : rows.findIndex((row) => row.id === query.before);
      const after = query.after === undefined ? rows.length : rows.findIndex((row) => row.id === query.after);
      const candidates = rows.slice(before + 1, after);
      const items = candidates.slice(0, query.limit);
      return { items, nextCursor: items.length < candidates.length ? items.at(-1)?.id : undefined };
    });
    const drain = async (initial: string): Promise<string[]> => {
      const ids: string[] = [];
      let path = initial;
      while (true) {
        const { body } = await getJson<PageWire>(path);
        expect(body.code).toBe(0);
        expect(Buffer.byteLength(JSON.stringify(body))).toBeLessThan(64 * 1024);
        expect(body.data.items.length).toBeLessThanOrEqual(50);
        ids.push(...body.data.items.map((row) => row.id));
        if (!body.data.has_more) break;
        expect(body.data.next_cursor).toBeDefined();
        path = `/api/sessions?before_id=${encodeURIComponent(body.data.next_cursor!)}&page_size=50`;
      }
      return ids;
    };
    expect(await drain('/api/sessions')).toEqual(rows.map((row) => row.id));
    expect(list.mock.calls[0]![0].limit).toBe(51);
    expect(await drain(`/api/sessions?after_id=${rows[65]!.id}`)).toEqual(rows.slice(0, 65).map((row) => row.id));
    const busy = (await getJson<PageWire>('/api/sessions?busy=true&page_size=1')).body;
    expect(busy.data.items.map((row) => row.id)).toEqual([created.id]);
    expect(busy.data.has_more).toBe(false);
    expect(busy.data.busy_count).toBe(1);
  });

  it('bounds ephemeral directories and keeps included temporary-session pages reachable', async () => {
    const created = (await postJson<SessionWire>('/api/sessions', { metadata: { cwd: home }, ephemeral: true })).body.data;
    const manager = server!.core.accessor.get(ISessionManager);
    const original = manager.listEphemeral()[0]!;
    const metadata = original.accessor.get(ISessionMetadata);
    const meta = await metadata.read();
    const handles = Array.from({ length: 65 }, (_, index) => ({ ...original, id: `temporary-${String(index).padStart(3, '0')}`, accessor: { get: (service: ServiceIdentifier<unknown>) => service === ISessionMetadata ? { read: async () => ({ ...meta, id: `temporary-${String(index).padStart(3, '0')}`, title: '临时😀'.repeat(1000) }) } : original.accessor.get(service) } })) as unknown as ReturnType<typeof manager.listEphemeral>;
    vi.spyOn(manager, 'listEphemeral').mockReturnValue(handles);
    const grouped = (await getJson<PageWire>('/api/sessions?include_ephemeral=true')).body;
    expect(grouped.code).toBe(0);
    expect(Buffer.byteLength(JSON.stringify(grouped))).toBeLessThan(64 * 1024);
    expect(grouped.data.ephemeral_has_more).toBe(true);
    expect(grouped.data.ephemeral_next_cursor).toBeDefined();
    const ids = grouped.data.ephemeral!.map((row) => row.id);
    let cursor = grouped.data.ephemeral_next_cursor;
    while (cursor !== undefined) {
      const page = (await getJson<PageWire>(`/api/sessions/ephemeral?before_id=${encodeURIComponent(cursor)}`)).body;
      expect(page.code).toBe(0);
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(64 * 1024);
      expect(page.data.items.length).toBeLessThanOrEqual(50);
      ids.push(...page.data.items.map((row) => row.id));
      cursor = page.data.next_cursor;
      expect(page.data.has_more).toBe(cursor !== undefined);
    }
    expect(ids).toEqual(handles.map((handle) => handle.id));
    expect(created.ephemeral).toBe(true);
  });

  it('maps session index building to the retryable list business code', async () => {
    const index = (server as RunningServer).core.accessor.get(ISessionIndex);
    const listRecent = index.listRecent.bind(index);
    vi.spyOn(index, 'listRecent').mockImplementation(async (options) => {
      if (options.limit === 101) throw new SessionIndexBuildingError();
      return listRecent(options);
    });

    const { status, body } = await getJson<null>('/api/sessions?page_size=100');

    expect(status).toBe(200);
    expect(body.code).toBe(40939);
    expect(body.data).toBeNull();
  });

  it('reports the journaled event watermark as last_seq', async () => {
    const cwd = home as string;
    const created = await postJson<SessionWire>('/api/sessions', { metadata: { cwd } });
    const id = created.body.data.id;

    await expect.poll(async () => (await getJson<SessionWire>(`/api/sessions/${id}`)).body.data.last_seq).toBeGreaterThanOrEqual(1);
    const baseline = (await getJson<SessionWire>(`/api/sessions/${id}`)).body.data.last_seq;

    const renamed = await postJson<SessionWire>(`/api/sessions/${id}/profile`, {
      title: 'watermark probe',
    });
    expect(renamed.body.code).toBe(0);
    expect((await getJson<SessionWire>(`/api/sessions/${id}`)).body.data.last_seq).toBe(baseline);

    const session = getLiveSessionById((server as RunningServer).core.accessor, id)!;
    const main = await session.accessor.get(IAgentLifecycleService).create({ agentId: MAIN_AGENT_ID });
    main.accessor.get(IEventBus).publish(new TurnStarted({ turnId: 1, origin: { kind: 'user' } }));

    await expect.poll(async () => (await getJson<SessionWire>(`/api/sessions/${id}`)).body.data.last_seq).toBeGreaterThan(baseline);
  });

  it('supports exclude_empty when listing sessions', async () => {
    const cwd = home as string;
    const created = await postJson<SessionWire>('/api/sessions', { metadata: { cwd } });

    const all = await getJson<PageWire>('/api/sessions');
    expect(all.body.data.items.some((s) => s.id === created.body.data.id)).toBe(true);

    const filtered = await getJson<PageWire>('/api/sessions?exclude_empty=true');
    expect(filtered.body.code).toBe(0);
    expect(filtered.body.data.items.some((s) => s.id === created.body.data.id)).toBe(false);
  });

  it('lists pinned sessions beyond the first recency page with the pinned filter', async () => {
    const cwd = home as string;
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const pinned = (await postJson<SessionWire>('/api/sessions', { metadata: { cwd } })).body.data.id;
    await postJson<SessionWire>(`/api/sessions/${pinned}/profile`, { metadata: { 'kiki.pinned': true } });
    const archived = (await postJson<SessionWire>('/api/sessions', { metadata: { cwd } })).body.data.id;
    await postJson<SessionWire>(`/api/sessions/${archived}/profile`, { metadata: { 'kiki.pinned': true } });
    await postJson<SessionWire>(`/api/sessions/${archived}:archive`, {});
    const newer: string[] = [];
    for (let i = 0; i < 4; i++) {
      await sleep(5);
      newer.push((await postJson<SessionWire>('/api/sessions', { metadata: { cwd } })).body.data.id);
    }

    const head = await getJson<PageWire>('/api/sessions?page_size=3');
    expect(head.body.data.items.map((s) => s.id)).not.toContain(pinned);

    const only = await getJson<PageWire>('/api/sessions?page_size=3&pinned=true');
    expect(only.body.code).toBe(0);
    expect(only.body.data.items.map((s) => s.id)).toEqual([pinned]);
    expect(only.body.data.items[0]!.metadata['kiki.pinned']).toBe(true);
    expect(only.body.data.has_more).toBe(false);

    const unpinned = await getJson<PageWire>('/api/sessions?page_size=100&pinned=false');
    expect(unpinned.body.data.items.map((s) => s.id)).toEqual(expect.arrayContaining(newer));
    expect(unpinned.body.data.items.map((s) => s.id)).not.toContain(pinned);
  });

  it('paginates sessions with before_id and terminates on the last page', async () => {
    const cwd = home as string;
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const ids: string[] = [];
    for (let i = 0; i < 7; i++) {
      const { body } = await postJson<SessionWire>('/api/sessions', { metadata: { cwd } });
      expect(body.code).toBe(0);
      ids.push(body.data.id);
      await sleep(5);
    }

    const page1 = await getJson<PageWire>('/api/sessions?page_size=3');
    expect(page1.body.code).toBe(0);
    expect(page1.body.data.items.map((s) => s.id)).toEqual(ids.slice(4).toReversed());
    expect(page1.body.data.has_more).toBe(true);

    const cursor1 = page1.body.data.items.at(-1)!.id;
    const page2 = await getJson<PageWire>(
      `/api/sessions?page_size=3&before_id=${encodeURIComponent(cursor1)}`,
    );
    expect(page2.body.data.items.map((s) => s.id)).toEqual(ids.slice(1, 4).toReversed());
    expect(page2.body.data.has_more).toBe(true);

    const cursor2 = page2.body.data.items.at(-1)!.id;
    const page3 = await getJson<PageWire>(
      `/api/sessions?page_size=3&before_id=${encodeURIComponent(cursor2)}`,
    );
    expect(page3.body.data.items.map((s) => s.id)).toEqual([ids[0]]);
    expect(page3.body.data.has_more).toBe(false);

    const seen = [
      ...page1.body.data.items,
      ...page2.body.data.items,
      ...page3.body.data.items,
    ].map((s) => s.id);
    expect(new Set(seen).size).toBe(7);
    expect(new Set(seen)).toEqual(new Set(ids));

    const last = await getJson<PageWire>(
      `/api/sessions?page_size=3&before_id=${encodeURIComponent(ids[0]!)}`,
    );
    expect(last.body.data.items).toEqual([]);
    expect(last.body.data.has_more).toBe(false);
  });

  it('returns an empty terminal page for an unknown before_id cursor', async () => {
    const cwd = home as string;
    await postJson<SessionWire>('/api/sessions', { metadata: { cwd } });
    const { body } = await getJson<PageWire>(
      '/api/sessions?page_size=3&before_id=sess_does_not_exist',
    );
    expect(body.code).toBe(0);
    expect(body.data.items).toEqual([]);
    expect(body.data.has_more).toBe(false);
  });

  it('makes no managed title request without an explicit model even with an OAuth login and prompts', async () => {
    await server?.close();
    server = undefined;
    await writeFile(
      join(home as string, 'config.toml'),
      [
        'default_model = "stub"',
        '',
        '[providers.stub]',
        'type = "openai"',
        'base_url = "http://127.0.0.1:9999"',
        'api_key = "stub"',
        '',
        '[models.stub]',
        'provider = "stub"',
        'model = "stub"',
        'max_context_size = 1000',
        '',
        '[providers."managed:kimi-code"]',
        'type = "kimi"',
        'base_url = "https://api.example.test/coding/v1"',
        '',
        '[providers."managed:kimi-code".oauth]',
        'storage = "file"',
        'key = "kimi-code"',
        '',
        '[experimental]',
        'auto_session_title = true',
        '',
      ].join('\n'),
      'utf-8',
    );

    const oauth: IOAuthServiceType = {
      _serviceBrand: undefined,
      startLogin: async () => {
        throw new Error('unused');
      },
      getFlow: () => undefined,
      cancelLogin: async () => {
        throw new Error('unused');
      },
      logout: async () => {
        throw new Error('unused');
      },
      status: async () => ({ loggedIn: true, provider: 'managed:kimi-code' }),
      refreshOAuthProviderModels: async () => ({ changed: [], unchanged: [], failed: [] }),
      getManagedUsage: async () => ({ kind: 'error', message: 'unused' }),
      getManagedUserInfo: async () => ({ kind: 'error', message: 'unused' }),
      resolveTokenProvider: () => ({ getAccessToken: async () => 'test-token' }),
      getCachedAccessToken: async () => 'test-token',
      getRegion: () => 'mainland-cn',
      listMethods: async () => [],
      probeOriginal: async () => { throw new Error('unused'); },
      connectOriginal: async () => { throw new Error('unused'); },
    };
    ({ server, base } = await startSessionServer(home as string, {
      seeds: [[IOAuthService, oauth]] as ScopeSeed,
      debugEndpoints: false,
    }));

    let toolsRequest: { method: string; params: { chat_content: string } } | undefined;
    const actualFetch = globalThis.fetch.bind(globalThis);
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === 'https://api.example.test/coding/v1/tools') {
        const body = init?.body;
        if (typeof body !== 'string') {
          throw new TypeError('expected a string request body');
        }
        toolsRequest = JSON.parse(body) as typeof toolsRequest;
        return new Response(JSON.stringify({ title: 'generated from REST' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return actualFetch(input, init);
    });

    const created = await postJson<SessionWire>('/api/sessions', {
      metadata: { cwd: home as string },
    });
    const id = created.body.data.id;
    for (const text of ['first REST prompt', 'second REST prompt', 'third REST prompt']) {
      const submitted = await postJson<{ prompt_id: string }>(
        `/api/sessions/${id}/prompts`,
        { content: [{ type: 'text', text }] },
      );
      expect(submitted.body.code).toBe(0);
    }

    for (const body of [{}, { force: true }, { force: true, source: 'digest' }]) {
      const generated = await postJson<null>(`/api/sessions/${id}/title/generate`, body);
      expect(generated.body.code).toBe(40923);
      expect(generated.body.msg).toContain('session_title.model');
    }
    expect(toolsRequest).toBeUndefined();
    await postJson<SessionWire>(`/api/sessions/${id}/profile`, { title: 'custom title' });
    const forcedCustom = await postJson<null>(`/api/sessions/${id}/title/generate`, { force: true });
    expect(forcedCustom.body.code).toBe(40923);
    expect((await getJson<SessionWire>(`/api/sessions/${id}`)).body.data.title).toBe('custom title');
  });

  it('projects live main-agent usage onto session reads', async () => {
    const cwd = home as string;
    const created = await postJson<SessionWire>('/api/sessions', { metadata: { cwd } });
    const id = created.body.data.id;
    const session = getLiveSessionById((server as RunningServer).core.accessor, id);
    if (session === undefined) throw new Error('expected a live session');
    const lifecycle = session.accessor.get(IAgentLifecycleService);
    const main = lifecycle.get(MAIN_AGENT_ID) ?? (await lifecycle.create({ agentId: MAIN_AGENT_ID }));

    main.accessor.get(IAgentUsageService).record('example-model', {
      inputOther: 11,
      output: 7,
      inputCacheRead: 5,
      inputCacheCreation: 3,
    });
    main.accessor.get(IEventBus).publish({
      type: 'turn.started',
      turnId: 0,
      origin: { kind: 'user' },
    } as unknown as Event2);
    main.accessor.get(IEventBus).publish({
      type: 'turn.ended',
      turnId: 0,
      reason: 'completed',
    } as unknown as Event2);

    const expected = {
      input_tokens: 11,
      output_tokens: 7,
      cache_read_tokens: 5,
      cache_creation_tokens: 3,
      total_cost_usd: 0,
      turn_count: 1,
    };
    const got = await getJson<SessionWire>(`/api/sessions/${id}`);
    expect(got.body.data.usage).toMatchObject(expected);
    expect(got.body.data.usage_error).toBeUndefined();
    const listed = await getJson<PageWire>('/api/sessions');
    expect(listed.body.data.items.find((item) => item.id === id)?.usage).toMatchObject(expected);
    expect(listed.body.data.items.find((item) => item.id === id)?.usage_error).toBeUndefined();

    const metadata = session.accessor.get(ISessionMetadata);
    expect(metadata.usage()?.wireComplete).toBeUndefined();
    const archived = await postJson<{ archived: boolean }>(`/api/sessions/${id}:archive`);
    expect(archived.body.code).toBe(0);
    expect(metadata.usage()?.wireComplete).toBe(true);
  });

  it('includes subagent usage while keeping turn_count on the main agent', async () => {
    const cwd = home as string;
    const created = await postJson<SessionWire>('/api/sessions', { metadata: { cwd } });
    const id = created.body.data.id;
    const session = getLiveSessionById((server as RunningServer).core.accessor, id);
    if (session === undefined) throw new Error('expected a live session');
    const lifecycle = session.accessor.get(IAgentLifecycleService);
    const main = lifecycle.get(MAIN_AGENT_ID) ?? (await lifecycle.create({ agentId: MAIN_AGENT_ID }));
    const child = await lifecycle.create({ agentId: 'worker-1' });

    main.accessor.get(IAgentUsageService).record('example-model', {
      inputOther: 11,
      output: 7,
      inputCacheRead: 5,
      inputCacheCreation: 3,
    });
    child.accessor.get(IAgentUsageService).record('example-model', {
      inputOther: 4,
      output: 6,
      inputCacheRead: 8,
      inputCacheCreation: 10,
    });
    main.accessor.get(IEventBus).publish({
      type: 'turn.started',
      turnId: 0,
      origin: { kind: 'user' },
    } as unknown as Event2);
    main.accessor.get(IEventBus).publish({
      type: 'turn.ended',
      turnId: 0,
      reason: 'completed',
    } as unknown as Event2);
    child.accessor.get(IEventBus).publish({
      type: 'turn.started',
      turnId: 8,
      origin: { kind: 'user' },
    } as unknown as Event2);
    child.accessor.get(IEventBus).publish({
      type: 'turn.ended',
      turnId: 8,
      reason: 'completed',
    } as unknown as Event2);

    const expected = {
      input_tokens: 15,
      output_tokens: 13,
      cache_read_tokens: 13,
      cache_creation_tokens: 13,
      total_cost_usd: 0,
      turn_count: 1,
    };
    const got = await getJson<SessionWire>(`/api/sessions/${id}`);
    expect(got.body.data.usage).toMatchObject(expected);
    const listed = await getJson<PageWire>('/api/sessions');
    expect(listed.body.data.items.map((item) => item.id)).toContain(id);
    expect(listed.body.data.items.find((item) => item.id === id)?.usage).toMatchObject(expected);
  });

  it('prices by-model usage across agents and reports partially unknown cost', async () => {
    const cwd = home as string;
    const created = await postJson<SessionWire>('/api/sessions', { metadata: { cwd } });
    const id = created.body.data.id;
    const session = getLiveSessionById((server as RunningServer).core.accessor, id);
    if (session === undefined) throw new Error('expected a live session');
    const lifecycle = session.accessor.get(IAgentLifecycleService);
    const main = lifecycle.get(MAIN_AGENT_ID) ?? (await lifecycle.create({ agentId: MAIN_AGENT_ID }));
    const child = await lifecycle.create({ agentId: 'pricing-worker' });

    main.accessor.get(IAgentUsageService).record('claude-sonnet-4-5', {
      inputOther: 10,
      output: 2,
      inputCacheRead: 4,
      inputCacheCreation: 1,
    });
    child.accessor.get(IAgentUsageService).record('claude-sonnet-4-5', {
      inputOther: 1,
      output: 1,
      inputCacheRead: 0,
      inputCacheCreation: 0,
    });
    child.accessor.get(IAgentUsageService).record('dashscope/qwen3-max', {
      inputOther: 100,
      output: 20,
      inputCacheRead: 0,
      inputCacheCreation: 0,
    });

    const got = await getJson<SessionWire>(`/api/sessions/${id}`);
    expect(got.body.data.usage.total_cost_usd).toBeCloseTo(0.00008295, 12);
    expect(Object.keys(got.body.data.usage.by_model ?? {})).toEqual(['claude-sonnet-4-5']);
    expect(got.body.data.usage.by_model?.['claude-sonnet-4-5']).toBeCloseTo(0.00008295, 12);
    expect(got.body.data.usage.cost_unknown_models).toEqual(['dashscope/qwen3-max']);
  });

  it('returns persisted aggregate usage and pricing for a cold session', async () => {
    const cwd = home as string;
    const created = await postJson<SessionWire>('/api/sessions', { metadata: { cwd } });
    const id = created.body.data.id;
    const session = getLiveSessionById((server as RunningServer).core.accessor, id);
    if (session === undefined) throw new Error('expected a live session');
    const lifecycle = session.accessor.get(IAgentLifecycleService);
    const main = lifecycle.get(MAIN_AGENT_ID) ?? (await lifecycle.create({ agentId: MAIN_AGENT_ID }));
    const child = await lifecycle.create({ agentId: 'cold-usage-worker' });

    main.accessor.get(IAgentUsageService).record('claude-sonnet-4-5', {
      inputOther: 10,
      output: 2,
      inputCacheRead: 4,
      inputCacheCreation: 1,
    });
    child.accessor.get(IAgentUsageService).record('claude-sonnet-4-5', {
      inputOther: 1,
      output: 1,
      inputCacheRead: 0,
      inputCacheCreation: 0,
    });
    child.accessor.get(IAgentUsageService).record('dashscope/qwen3-max', {
      inputOther: 100,
      output: 20,
      inputCacheRead: 0,
      inputCacheCreation: 0,
    });

    await closeSessionById((server as RunningServer).core.accessor, id);
    expect(getLiveSessionById((server as RunningServer).core.accessor, id)).toBeUndefined();

    const got = await getJson<SessionWire>(`/api/sessions/${id}`);
    expect(got.body.data.usage).toMatchObject({
      input_tokens: 111,
      output_tokens: 23,
      cache_read_tokens: 4,
      cache_creation_tokens: 1,
      context_tokens: 0,
      context_limit: 0,
      turn_count: 0,
      cost_unknown_models: ['dashscope/qwen3-max'],
    });
    expect(got.body.data.usage.total_cost_usd).toBeCloseTo(0.00008295, 12);
    expect(got.body.data.usage.by_model?.['claude-sonnet-4-5']).toBeCloseTo(0.00008295, 12);
    expect(got.body.data.usage.accounting).toMatchObject({ complete: false, freshness: 'unverified' });

    const legacyUsage = { ...got.body.data.usage };
    delete legacyUsage.accounting;
    const settled = await getJson<UsageAccountingSnapshot>(`/api/usage/sessions/${id}/accounting`);
    expect(settled.body.code).toBe(0);
    expect(settled.body.data).toMatchObject({
      version: 2,
      subject: { scope: 'session', session_id: id },
      tokens: { input_other: 111, output: 23, input_cache_read: 4, input_cache_creation: 1 },
      tokens_unknown: false,
      cost_unknown: true,
      complete: true,
      covered_at: expect.any(Number),
    });
    expect(settled.body.data.cost_usd_estimated).toBeCloseTo(0.00008295, 12);
    expect(settled.body.data.source_revision).toContain('main:');
    expect(settled.body.data.source_revision).toContain('cold-usage-worker:');
    const published = await getJson<SessionWire>(`/api/sessions/${id}`);
    expect(published.body.data.usage.accounting).toEqual(settled.body.data);
    const publishedLegacyUsage = { ...published.body.data.usage };
    delete publishedLegacyUsage.accounting;
    expect(publishedLegacyUsage).toEqual(legacyUsage);
    const listed = await getJson<PageWire>('/api/sessions');
    expect(listed.body.data.items.find((item) => item.id === id)?.usage).toEqual(legacyUsage);
  });

  it('keeps subagent usage in cold and resumed session projections after restart', async () => {
    const cwd = home as string;
    const created = await postJson<SessionWire>('/api/sessions', { metadata: { cwd } });
    const id = created.body.data.id;
    const session = getLiveSessionById((server as RunningServer).core.accessor, id);
    if (session === undefined) throw new Error('expected a live session');
    const lifecycle = session.accessor.get(IAgentLifecycleService);
    const main = lifecycle.get(MAIN_AGENT_ID) ?? (await lifecycle.create({ agentId: MAIN_AGENT_ID }));
    const child = await lifecycle.create({ agentId: 'restart-usage-worker' });

    main.accessor.get(IAgentUsageService).record('example-model', {
      inputOther: 11,
      output: 7,
      inputCacheRead: 5,
      inputCacheCreation: 3,
    });
    child.accessor.get(IAgentUsageService).record('claude-sonnet-4-5', {
      inputOther: 4,
      output: 6,
      inputCacheRead: 8,
      inputCacheCreation: 10,
    });
    await drainSessionMetadataWrites();
    await (server as RunningServer).close();
    server = undefined;

    ({ server, base } = await startSessionServer(cwd));

    const listed = await getJson<PageWire>('/api/sessions');
    const coldUsage = listed.body.data.items.find((item) => item.id === id)?.usage;
    expect(coldUsage).toMatchObject({
      input_tokens: 15,
      output_tokens: 13,
      cache_read_tokens: 13,
      cache_creation_tokens: 13,
      context_tokens: 0,
      context_limit: 0,
      turn_count: 0,
      cost_unknown_models: ['example-model'],
    });
    expect(coldUsage?.tokens_by_model).toMatchObject({
      'example-model': 26,
      'claude-sonnet-4-5': 28,
    });
    expect(coldUsage?.total_cost_usd).toBeGreaterThan(0);
    expect(coldUsage?.by_model?.['claude-sonnet-4-5']).toBeGreaterThan(0);

    expect(coldUsage?.accounting).toBeUndefined();
    const settled = await getJson<UsageAccountingSnapshot>(`/api/usage/sessions/${id}/accounting`);
    expect(settled.body.code).toBe(0);
    expect(settled.body.data).toMatchObject({
      version: 2,
      subject: { scope: 'session', session_id: id },
      tokens: { input_other: 15, output: 13, input_cache_read: 13, input_cache_creation: 13 },
      tokens_unknown: false,
      cost_unknown: true,
      complete: true,
      covered_at: expect.any(Number),
    });
    expect(settled.body.data.cost_usd_estimated).toBeCloseTo(0.0001419, 12);
    expect(settled.body.data.source_revision).toContain('main:');
    expect(settled.body.data.source_revision).toContain('restart-usage-worker:');
    const snapshot = await getJson<{ session: SessionWire }>(`/api/sessions/${id}/snapshot`);
    expect(snapshot.body.data.session.usage.accounting).toEqual(settled.body.data);
    const snapshotLegacyUsage = { ...snapshot.body.data.session.usage };
    delete snapshotLegacyUsage.accounting;
    expect(snapshotLegacyUsage).toEqual(coldUsage);
    const browse = await getJson<{ session: SessionWire }>(`/api/klient/session-view/${id}/snapshot`);
    expect(browse.body.data.session.usage.accounting).toBeUndefined();
    const browseLegacyUsage = { ...browse.body.data.session.usage };
    delete browseLegacyUsage.accounting;
    expect(browseLegacyUsage).toEqual(coldUsage);
    const warmListed = await getJson<PageWire>('/api/sessions');
    expect(warmListed.body.data.items.find((item) => item.id === id)?.usage).toEqual(coldUsage);
  });

  it('skips unreadable subagent usage during session projection', async () => {
    const cwd = home as string;
    const created = await postJson<SessionWire>('/api/sessions', { metadata: { cwd } });
    const id = created.body.data.id;
    const session = getLiveSessionById((server as RunningServer).core.accessor, id);
    if (session === undefined) throw new Error('expected a live session');
    const lifecycle = session.accessor.get(IAgentLifecycleService);
    const main = lifecycle.get(MAIN_AGENT_ID) ?? (await lifecycle.create({ agentId: MAIN_AGENT_ID }));
    const materialized = lifecycle.list();
    vi.spyOn(lifecycle, 'list').mockReturnValue([
      ...materialized,
      {
        id: 'partial-worker',
        accessor: {
          get: () => {
            throw new Error('usage unavailable');
          },
        },
      } as never,
    ]);
    main.accessor.get(IAgentUsageService).record('example-model', {
      inputOther: 3,
      output: 2,
      inputCacheRead: 1,
      inputCacheCreation: 4,
    });

    const got = await getJson<SessionWire>(`/api/sessions/${id}`);
    expect(got.body.code).toBe(0);
    expect(got.body.data.usage).toMatchObject({
      input_tokens: 3,
      output_tokens: 2,
      cache_read_tokens: 1,
      cache_creation_tokens: 4,
    });
    expect(got.body.data.usage_error).toBeUndefined();
  });

  it('reports a failed usage read instead of an empty one', async () => {
    const cwd = home as string;
    const created = await postJson<SessionWire>('/api/sessions', { metadata: { cwd } });
    const id = created.body.data.id;
    const session = getLiveSessionById((server as RunningServer).core.accessor, id);
    if (session === undefined) throw new Error('expected a live session');
    const lifecycle = session.accessor.get(IAgentLifecycleService);
    const main = lifecycle.get(MAIN_AGENT_ID) ?? (await lifecycle.create({ agentId: MAIN_AGENT_ID }));
    const usageService = main.accessor.get(IAgentUsageService);
    usageService.record('example-model', {
      inputOther: 11,
      output: 7,
      inputCacheRead: 5,
      inputCacheCreation: 3,
    });
    vi.spyOn(usageService, 'status').mockImplementation(() => {
      throw new Error('usage store offline');
    });

    const got = await getJson<SessionWire>(`/api/sessions/${id}`);
    expect(got.body.code).toBe(0);
    expect(got.body.data.usage_error).toBe('read-failed');
    expect(got.body.data.usage).toMatchObject({
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
      turn_count: 0,
    });
    const listed = await getJson<PageWire>('/api/sessions');
    expect(listed.body.data.items.find((item) => item.id === id)?.usage_error).toBe('read-failed');
  });

  it('keeps a source overlay resident until its owner releases it, including replacements', async () => {
    await (server as RunningServer).close();
    vi.stubEnv('KIKI_EXPERIMENTAL_SESSION_IDLE_EVICTION', 'true');
    await writeFile(join(home as string, 'config.toml'), '[session_residency]\nidle_ttl_ms = 0\nmin_idle_ms = 0\nsweep_interval_ms = 300000\n');
    ({ server, base } = await startSessionServer(home as string));
    const agentFile = join(home as string, 'pinned-overlay-agent.md');
    await writeFile(agentFile, '---\nname: pinned-overlay-agent\ndescription: leased\n---\n\nLeased.\n');
    const created = await postJson<SessionWire>('/api/sessions', { metadata: { cwd: home as string } });
    const id = created.body.data.id;
    const manager = server.core.accessor.get(ISessionManager);
    const lease = await postJson<{ lease_id: string }>('/api/leases', {});
    const body = { lease_id: lease.body.data.lease_id, agent_files: [agentFile], skill_dirs: [] };
    expect((await postJson(`/api/sessions/${id}/source-overlay`, body)).body.code).toBe(0);
    expect(await manager.evictIfIdle!(id)).toBe(false);
    expect((await postJson(`/api/sessions/${id}/source-overlay`, body)).body.code).toBe(0);
    expect(await manager.evictIfIdle!(id)).toBe(false);
    expect((await postJson(`/api/sessions/${id}/source-overlay`, { ...body, agent_files: [] })).body.code).toBe(0);
    expect(await manager.evictIfIdle!(id)).toBe(true);
  });

  it('isolates explicit source overlays by active lease and releases them independently', async () => {
    const cwd = home as string;
    const overlayRoot = join(cwd, 'session-overlays');
    const skillsA = join(overlayRoot, 'skills-a');
    const skillsB = join(overlayRoot, 'skills-b');
    await mkdir(join(skillsA, 'skill-a'), { recursive: true });
    await mkdir(join(skillsB, 'skill-b'), { recursive: true });
    const agentA = join(overlayRoot, 'agent-a.md');
    const agentB = join(overlayRoot, 'agent-b.md');
    await writeFile(agentA, '---\nname: overlay-agent-a\ndescription: owner a\n---\n\nOwner A.\n');
    await writeFile(agentB, '---\nname: overlay-agent-b\ndescription: owner b\n---\n\nOwner B.\n');
    await writeFile(
      join(skillsA, 'skill-a', 'SKILL.md'),
      '---\nname: overlay-skill-a\ndescription: owner a\n---\n\nOwner A.\n',
    );
    await writeFile(
      join(skillsB, 'skill-b', 'SKILL.md'),
      '---\nname: overlay-skill-b\ndescription: owner b\n---\n\nOwner B.\n',
    );
    const created = await postJson<SessionWire>('/api/sessions', { metadata: { cwd } });
    const id = created.body.data.id;
    const unauthorized = await postJson<null>(`/api/sessions/${id}/source-overlay`, {
      lease_id: 'arbitrary-owner',
      agent_files: [agentA],
      skill_dirs: [skillsA],
    });
    expect(unauthorized.body.code).toBe(40001);

    const leases: string[] = [];
    for (const [agent, skills] of [
      [agentA, skillsA],
      [agentB, skillsB],
    ] as const) {
      const lease = await postJson<{ lease_id: string }>('/api/leases', {});
      leases.push(lease.body.data.lease_id);
      const response = await postJson<{ profiles: number; skills: number }>(
        `/api/sessions/${id}/source-overlay`,
        { lease_id: lease.body.data.lease_id, agent_files: [agent], skill_dirs: [skills] },
      );
      expect(response.body.code, JSON.stringify(response.body)).toBe(0);
    }

    const session = getLiveSessionById((server as RunningServer).core.accessor, id);
    if (session === undefined) throw new Error('expected a live session');
    const profiles = session.accessor.get(ISessionAgentProfileCatalog);
    const skills = session.accessor.get(ISessionSkillCatalog);
    expect(profiles.get('overlay-agent-a')).toBeDefined();
    expect(profiles.get('overlay-agent-b')).toBeDefined();
    expect((await skills.list()).map((skill) => skill.name)).toEqual(
      expect.arrayContaining(['overlay-skill-a', 'overlay-skill-b']),
    );

    await postJson(`/api/sessions/${id}/source-overlay`, {
      lease_id: leases[0],
      agent_files: [],
      skill_dirs: [],
    });
    expect(profiles.get('overlay-agent-a')).toBeUndefined();
    expect(profiles.get('overlay-agent-b')).toBeDefined();
    expect((await skills.list()).map((skill) => skill.name)).not.toContain('overlay-skill-a');
    expect((await skills.list()).map((skill) => skill.name)).toContain('overlay-skill-b');

    await (server as RunningServer).core.accessor.get(ISessionManager).close(id);
    expect(profiles.get('overlay-agent-b')).toBeUndefined();
    expect((await skills.list()).map((skill) => skill.name)).not.toContain('overlay-skill-b');
  });

  it('removes a session source overlay when its owner lease expires', async () => {
    await (server as RunningServer).close();
    ({ server, base } = await startSessionServer(home as string, { leaseTtlMs: 300 }));
    const agentFile = join(home as string, 'leased-agent.md');
    await writeFile(
      agentFile,
      '---\nname: leased-agent\ndescription: leased\n---\n\nLeased.\n',
    );
    const created = await postJson<SessionWire>('/api/sessions', {
      metadata: { cwd: home as string },
    });
    const lease = await postJson<{ lease_id: string }>('/api/leases', {});
    await postJson(`/api/sessions/${created.body.data.id}/source-overlay`, {
      lease_id: lease.body.data.lease_id,
      agent_files: [agentFile],
      skill_dirs: [],
    });
    const session = getLiveSessionById(
      (server as RunningServer).core.accessor,
      created.body.data.id,
    );
    if (session === undefined) throw new Error('expected a live session');
    const profiles = session.accessor.get(ISessionAgentProfileCatalog);
    expect(profiles.get('leased-agent')).toBeDefined();

    await vi.waitFor(() => expect(profiles.get('leased-agent')).toBeUndefined(), { timeout: 2_000 });
  });

  it('defaults hidden-persona sessions to private and filters private sessions before list pagination', async () => {
    const core = server!.core.accessor;
    await writeFile(join(home!, 'config.toml'), [
      'default_model = "stub"', '[search]', 'enabled = false',
      '[providers.stub]', 'type = "openai"', 'base_url = "http://127.0.0.1:9999"', 'api_key = "YOUR_API_KEY"',
      '[models.stub]', 'provider = "stub"', 'model = "stub"', 'max_context_size = 4000',
      'default_effort = "medium"', 'support_efforts = ["low", "medium", "high"]', 'capabilities = ["thinking"]',
    ].join('\n'));
    await core.get(IConfigService).reload();
    const personaId = 'hidden-session-persona';
    await core.get(IPersonaStore).put({ id: personaId, name: 'Hidden session persona', description: 'A test persona.' });
    const hidden = await patchJson(`/api/personas/${personaId}/state`, { hidden: true });
    expect(hidden.body.code).toBe(0);

    const hiddenOlder = await postJson<SessionWire>('/api/sessions', { persona: personaId, metadata: { cwd: home } });
    const hiddenNewer = await postJson<SessionWire>('/api/sessions', { persona: personaId, metadata: { cwd: home } });
    const visibleOverride = await postJson<SessionWire>('/api/sessions', { persona: personaId, private: false, metadata: { cwd: home } });
    const ordinary = await postJson<SessionWire>('/api/sessions', { metadata: { cwd: home } });
    expect(hiddenOlder.body.code, hiddenOlder.body.msg).toBe(0);
    expect(hiddenNewer.body.code, hiddenNewer.body.msg).toBe(0);
    expect(visibleOverride.body.code, visibleOverride.body.msg).toBe(0);
    expect(ordinary.body.code, ordinary.body.msg).toBe(0);
    expect(hiddenOlder.body.data.private).toBe(true);
    expect(hiddenNewer.body.data.private).toBe(true);
    expect(visibleOverride.body.data.private).toBe(false);
    expect(ordinary.body.data.private).toBe(false);

    const defaultList = await getJson<PageWire>('/api/sessions');
    expect(defaultList.body.data.items.map((session) => session.id)).toContain(ordinary.body.data.id);
    expect(defaultList.body.data.items.map((session) => session.id)).toContain(visibleOverride.body.data.id);
    expect(defaultList.body.data.items.map((session) => session.id)).not.toContain(hiddenOlder.body.data.id);
    expect(defaultList.body.data.items.map((session) => session.id)).not.toContain(hiddenNewer.body.data.id);

    const personaList = await getJson<PageWire>(`/api/sessions?persona=${personaId}`);
    expect(personaList.body.data.items.map((session) => session.id).toSorted()).toEqual([
      hiddenOlder.body.data.id, hiddenNewer.body.data.id, visibleOverride.body.data.id,
    ].toSorted());
    const personaPublic = await getJson<PageWire>(`/api/sessions?persona=${personaId}&include_private=false`);
    expect(personaPublic.body.data.items.map((session) => session.id)).toEqual([visibleOverride.body.data.id]);

    const firstPrivate = await getJson<PageWire>(`/api/sessions?persona=${personaId}&private_only=true&page_size=1`);
    expect(firstPrivate.body.code).toBe(0);
    expect(firstPrivate.body.data.items).toHaveLength(1);
    expect(firstPrivate.body.data.items[0]?.private).toBe(true);
    expect(firstPrivate.body.data.has_more).toBe(true);
    const secondPrivate = await getJson<PageWire>(
      `/api/sessions?persona=${personaId}&private_only=true&page_size=1&before_id=${firstPrivate.body.data.items[0]!.id}`,
    );
    expect(secondPrivate.body.data.items).toHaveLength(1);
    expect(secondPrivate.body.data.items[0]?.private).toBe(true);
    expect(secondPrivate.body.data.items[0]?.id).not.toBe(firstPrivate.body.data.items[0]?.id);
    expect(secondPrivate.body.data.has_more).toBe(false);

    const conflict = await getJson<null>(`/api/sessions?private_only=true&include_private=false`);
    expect(conflict.body.code).toBe(40001);
    const includeAll = await getJson<PageWire>('/api/sessions?include_private=true');
    expect(includeAll.body.data.items.map((session) => session.id)).toContain(hiddenOlder.body.data.id);

    const ephemeralPrivate = await postJson<SessionWire>('/api/sessions', {
      persona: personaId, ephemeral: true, metadata: { cwd: home },
    });
    const ephemeralPrivate2 = await postJson<SessionWire>('/api/sessions', {
      persona: personaId, ephemeral: true, metadata: { cwd: home },
    });
    const ephemeralPublic = await postJson<SessionWire>('/api/sessions', {
      persona: personaId, ephemeral: true, private: false, metadata: { cwd: home },
    });
    expect(ephemeralPrivate.body.data.private).toBe(true);
    expect(ephemeralPrivate2.body.data.private).toBe(true);
    expect(ephemeralPublic.body.data.private).toBe(false);
    const normalEphemeral = await getJson<PageWire>('/api/sessions/ephemeral');
    expect(normalEphemeral.body.data.items.map((session) => session.id)).toEqual([ephemeralPublic.body.data.id]);
    const onlyPrivateEphemeral = await getJson<PageWire>('/api/sessions/ephemeral?private_only=true&page_size=1');
    expect(onlyPrivateEphemeral.body.data.items).toHaveLength(1);
    expect(onlyPrivateEphemeral.body.data.items[0]?.private).toBe(true);
    expect(onlyPrivateEphemeral.body.data.has_more).toBe(true);
    const secondPrivateEphemeral = await getJson<PageWire>(
      `/api/sessions/ephemeral?private_only=true&page_size=1&before_id=${onlyPrivateEphemeral.body.data.items[0]!.id}`,
    );
    expect(secondPrivateEphemeral.body.data.items).toHaveLength(1);
    expect(secondPrivateEphemeral.body.data.items[0]?.private).toBe(true);
    expect(secondPrivateEphemeral.body.data.has_more).toBe(false);
    const ephemeralConflict = await getJson<null>('/api/sessions/ephemeral?private_only=true&include_private=false');
    expect(ephemeralConflict.body.code).toBe(40001);
    const personaEphemeral = await getJson<PageWire>(`/api/sessions/ephemeral?persona=${personaId}`);
    expect(personaEphemeral.body.data.items.map((session) => session.id).toSorted()).toEqual([
      ephemeralPrivate.body.data.id, ephemeralPrivate2.body.data.id, ephemeralPublic.body.data.id,
    ].toSorted());
    const mergedEphemeral = await getJson<PageWire>('/api/sessions?include_ephemeral=true&private_only=true');
    expect(mergedEphemeral.body.data.ephemeral?.map((session) => session.id).toSorted()).toEqual([
      ephemeralPrivate.body.data.id, ephemeralPrivate2.body.data.id,
    ].toSorted());

    const events: { type: string; payload: unknown }[] = [];
    const subscription = core.get(IEventService).subscribe((event) => events.push(event as unknown as { type: string; payload: unknown }));
    const updated = await postJson<SessionWire>(`/api/sessions/${visibleOverride.body.data.id}/profile`, { private: true });
    await subscription.dispose();
    expect(updated.body.code).toBe(0);
    expect(updated.body.data.private).toBe(true);
    expect(updated.body.data.usage).toMatchObject({ input_tokens: 0, output_tokens: 0, turn_count: 0 });
    const updatedHandle = core.get(ISessionManager).get(visibleOverride.body.data.id);
    expect(updatedHandle).toBeDefined();
    expect((await updatedHandle!.accessor.get(ISessionMetadata).read()).private).toBe(true);
    const meta = events.find((event) => event.type === 'session.meta.updated');
    expect(meta?.payload).toMatchObject({ patch: { private: true } });
  });

  it('lists only archived sessions with archived_only', async () => {
    const cwd = home as string;
    const a = await postJson<SessionWire>('/api/sessions', { metadata: { cwd } });
    const b = await postJson<SessionWire>('/api/sessions', { metadata: { cwd } });
    expect(a.body.code).toBe(0);
    expect(b.body.code).toBe(0);
    const archivedId = a.body.data.id;
    const liveId = b.body.data.id;

    const archived = await postJson<{ archived: boolean }>(
      `/api/sessions/${archivedId}:archive`,
    );
    expect(archived.body.code).toBe(0);

    const normal = await getJson<PageWire>('/api/sessions');
    expect(normal.body.data.items.some((s) => s.id === liveId)).toBe(true);
    expect(normal.body.data.items.some((s) => s.id === archivedId)).toBe(false);

    const onlyArchived = await getJson<PageWire>('/api/sessions?archived_only=true');
    expect(onlyArchived.body.code).toBe(0);
    expect(onlyArchived.body.data.items.some((s) => s.id === archivedId)).toBe(true);
    expect(onlyArchived.body.data.items.some((s) => s.id === liveId)).toBe(false);

    const all = await getJson<PageWire>('/api/sessions?include_archive=true');
    expect(all.body.data.items.some((s) => s.id === liveId)).toBe(true);
    expect(all.body.data.items.some((s) => s.id === archivedId)).toBe(true);
  });

  it('paginates archived_only without returning empty filtered pages', async () => {
    const cwd = home as string;
    const archivedOlder = await postJson<SessionWire>('/api/sessions', { metadata: { cwd } });
    await postJson<{ archived: boolean }>(
      `/api/sessions/${archivedOlder.body.data.id}:archive`,
    );

    const archivedNewer = await postJson<SessionWire>('/api/sessions', { metadata: { cwd } });
    await postJson<{ archived: boolean }>(
      `/api/sessions/${archivedNewer.body.data.id}:archive`,
    );

    await postJson<SessionWire>('/api/sessions', { metadata: { cwd } });
    await postJson<SessionWire>('/api/sessions', { metadata: { cwd } });

    const first = await getJson<PageWire>('/api/sessions?archived_only=true&page_size=1');
    expect(first.body.code).toBe(0);
    expect(first.body.data.items).toHaveLength(1);
    expect(first.body.data.items[0]).toMatchObject({
      id: archivedNewer.body.data.id,
      archived: true,
    });
    expect(first.body.data.has_more).toBe(true);

    const second = await getJson<PageWire>(
      `/api/sessions?archived_only=true&page_size=1&before_id=${archivedNewer.body.data.id}`,
    );
    expect(second.body.code).toBe(0);
    expect(second.body.data.items).toHaveLength(1);
    expect(second.body.data.items[0]).toMatchObject({
      id: archivedOlder.body.data.id,
      archived: true,
    });
    expect(second.body.data.has_more).toBe(false);
  });

  it('keeps the after_id lower bound while a filtered drain pages for more candidates', async () => {
    const cwd = home as string;
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

    const archivedOlder = await postJson<SessionWire>('/api/sessions', { metadata: { cwd } });
    await postJson<{ archived: boolean }>(`/api/sessions/${archivedOlder.body.data.id}:archive`);
    await sleep(5);
    for (let i = 0; i < 3; i++) {
      const { body } = await postJson<SessionWire>('/api/sessions', { metadata: { cwd } });
      expect(body.code).toBe(0);
      await sleep(5);
    }
    const archivedNewer = await postJson<SessionWire>('/api/sessions', { metadata: { cwd } });
    await postJson<{ archived: boolean }>(`/api/sessions/${archivedNewer.body.data.id}:archive`);

    const page = await getJson<PageWire>(
      `/api/sessions?archived_only=true&page_size=2&after_id=${archivedOlder.body.data.id}`,
    );
    expect(page.body.code).toBe(0);
    expect(page.body.data.items.map((s) => s.id)).toEqual([archivedNewer.body.data.id]);
    expect(page.body.data.has_more).toBe(false);
  });

  it('returns a terminal empty page when archived_only busy filtering finds no match', async () => {
    const cwd = home as string;
    const first = await postJson<SessionWire>('/api/sessions', { metadata: { cwd } });
    const second = await postJson<SessionWire>('/api/sessions', { metadata: { cwd } });

    await postJson<{ archived: boolean }>(`/api/sessions/${first.body.data.id}:archive`);
    await postJson<{ archived: boolean }>(`/api/sessions/${second.body.data.id}:archive`);

    const page = await getJson<PageWire>(
      '/api/sessions?archived_only=true&busy=true&page_size=1',
    );
    expect(page.body.code).toBe(0);
    expect(page.body.data).toEqual({ items: [], has_more: false, busy_count: 0 });
  });

  it('lists the union of legacy split buckets for one workspace, in recency order', async () => {
    await (server as RunningServer).close();
    server = undefined;
    const typedRoot = 'C:\\Users\\Foo\\Proj';
    const lowerRoot = 'c:\\users\\foo\\proj';
    const typedId = encodeLegacyWorkDirKey(typedRoot);
    const lowerId = encodeWorkDirKey(lowerRoot);
    expect(typedId).not.toBe(lowerId);
    await writeFile(
      join(home as string, 'workspaces.json'),
      JSON.stringify({
        version: 1,
        workspaces: {
          [typedId]: {
            root: typedRoot,
            name: 'proj',
            created_at: '2024-01-01T00:00:00.000Z',
            last_opened_at: '2024-01-01T00:00:00.000Z',
          },
          [lowerId]: {
            root: lowerRoot,
            name: 'proj',
            created_at: '2024-01-01T00:00:00.000Z',
            last_opened_at: '2024-01-01T00:00:00.000Z',
          },
        },
      }),
      'utf8',
    );
    const seedBucket = async (wsId: string, sid: string, updatedAt: number): Promise<void> => {
      const dir = join(home as string, 'sessions', wsId, sid);
      await mkdir(dir, { recursive: true });
      await writeFile(
        join(dir, 'state.json'),
        JSON.stringify({ version: 2, cwd: typedRoot, createdAt: 1, updatedAt }),
        'utf8',
      );
    };
    await seedBucket(typedId, 's-typed', 50);
    await seedBucket(lowerId, 's-lower', 60);
    ({ server, base } = await startSessionServer(home!));

    const workspaces = await getJson<{ items: { id: string }[] }>('/api/workspaces');
    const rep = workspaces.body.data.items[0]?.id as string;
    expect([typedId, lowerId]).toContain(rep);

    for (const id of [typedId, lowerId]) {
      const listed = await getJson<PageWire>(`/api/sessions?workspace_id=${encodeURIComponent(id)}`);
      expect(listed.body.code).toBe(0);
      expect(listed.body.data.items.map((s) => s.id)).toEqual(['s-lower', 's-typed']);
    }
    expect((await getJson<PageWire>('/api/sessions?workspace_id=wd_unknown_000000000000')).body.code).toBe(40410);

    const page1 = await getJson<PageWire>(
      `/api/sessions?workspace_id=${encodeURIComponent(rep)}&page_size=1`,
    );
    expect(page1.body.data.items.map((s) => s.id)).toEqual(['s-lower']);
    expect(page1.body.data.has_more).toBe(true);
    const page2 = await getJson<PageWire>(
      `/api/sessions?workspace_id=${encodeURIComponent(rep)}&page_size=1&before_id=s-lower`,
    );
    expect(page2.body.data.items.map((s) => s.id)).toEqual(['s-typed']);
    expect(page2.body.data.has_more).toBe(false);
  });

  it('rebinds the main agent when agent_config.profile changes', async () => {
    await (server as RunningServer).close();
    server = undefined;
    await writeFile(
      join(home as string, 'config.toml'),
      [
        'default_model = "stub"',
        '',
        '[providers.stub]',
        'type = "openai"',
        'base_url = "http://127.0.0.1:9999"',
        'api_key = "stub"',
        '',
        '[models.stub]',
        'provider = "stub"',
        'model = "stub"',
        'max_context_size = 1000',
        'capabilities = ["thinking"]',
        'support_efforts = ["low", "medium", "high"]',
        'default_effort = "high"',
        ''
      ].join('\n'),
      'utf8',
    );
    ({ server, base } = await startSessionServer(home as string));

    const created = await postJson<SessionWire>('/api/sessions', {
      metadata: { cwd: home as string },
      agent_config: { profile: 'agent' },
    });
    expect(created.body.code, JSON.stringify(created.body)).toBe(0);
    expect(created.body.data.agent_config.profile).toBe('agent');

    const updated = await postJson<SessionWire>(
      `/api/sessions/${created.body.data.id}/profile`,
      { agent_config: { profile: 'explore' } },
    );
    expect(updated.body.code, JSON.stringify(updated.body)).toBe(0);

    const snapshot = await getJson<{ session: SessionWire }>(
      `/api/sessions/${created.body.data.id}/snapshot`,
    );
    expect(snapshot.body.code, JSON.stringify(snapshot.body)).toBe(0);
    expect(snapshot.body.data.session.agent_config.profile).toBe('explore');
  });

  it('keeps temporary sessions outside normal index and list and deletes them on end', async () => {
    await server!.close();
    await rm(join(home!, 'config.toml'), { force: true });
    ({ server, base } = await startSessionServer(home!, undefined, true));
    const created = await postJson<SessionWire>('/api/sessions', {
      metadata: { cwd: home }, ephemeral: true, title: 'ephemeral needle',
    });
    expect(created.body.code).toBe(0);
    expect(created.body.data.ephemeral).toBe(true);
    const id = created.body.data.id;
    const dir = join(home!, 'ephemeral', created.body.data.workspace_id, id);
    expect((await stat(dir)).isDirectory()).toBe(true);
    expect((await getJson<{ items: SessionWire[] }>('/api/sessions/ephemeral')).body.data.items.map((item) => item.id)).toContain(id);
    expect((await getJson<PageWire>('/api/sessions')).body.data.items.map((item) => item.id)).not.toContain(id);
    const grouped = await getJson<PageWire & { ephemeral: SessionWire[] }>('/api/sessions?include_ephemeral=true');
    expect(grouped.body.data.ephemeral.map((item) => item.id)).toContain(id);
    expect(grouped.body.data.items.map((item) => item.id)).not.toContain(id);
    expect(await server!.core.accessor.get(ISessionIndex).get(id)).toBeUndefined();
    const indexFile = await readFile(join(home!, 'session_index.jsonl'), 'utf8').catch(() => '');
    expect(indexFile).not.toContain(id);
    const search = await postJson<{ items: { session_id: string }[] }>('/api/search', { query: 'ephemeral needle' });
    expect(search.body.data.items.map((item) => item.session_id)).not.toContain(id);
    const ended = await postJson<{ ended: boolean }>(`/api/sessions/${id}/ephemeral/end`, {});
    expect(ended.body.data).toEqual({ ended: true });
    await expect(stat(dir)).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await getJson<{ items: SessionWire[] }>('/api/sessions/ephemeral')).body.data.items).toEqual([]);
    expect((await getJson<PageWire>('/api/sessions')).body.data.items.map((item) => item.id)).not.toContain(id);
    expect(await readFile(join(home!, 'session_index.jsonl'), 'utf8').catch(() => '')).not.toContain(id);
    const endedSearch = await postJson<{ items: { session_id: string }[] }>('/api/search', { query: 'ephemeral needle' });
    expect(endedSearch.body.data.items.map((item) => item.session_id)).not.toContain(id);
  });

  it.each([{ dirty: false, keep: false }, { dirty: true, keep: false }, { dirty: true, keep: true }])(
    'ends an isolated temporary session safely (dirty=$dirty, keep=$keep)', async ({ dirty, keep }) => {
    const cwd = join(home!, 'temporary-repo');
    await mkdir(cwd);
    const { execFileSync } = await import('node:child_process');
    const git = (...args: string[]) => execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    git('init');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'Test');
    git('config', 'commit.gpgsign', 'false');
    await writeFile(join(cwd, 'file.txt'), 'original\n');
    git('add', 'file.txt');
    git('commit', '-m', 'initial');
    const created = await postJson<SessionWire & { worktree: { worktree_id: string } }>('/api/sessions', {
      metadata: { cwd }, ephemeral: true, isolation: { kind: 'worktree' },
    });
    expect(created.body.code).toBe(0);
    const { id, metadata, worktree } = created.body.data;
    if (dirty) await writeFile(join(metadata.cwd, 'file.txt'), 'unsaved changes\n');
    const ended = await postJson<{ ended: boolean; worktree: { id: string; outcome: string } }>(
      `/api/sessions/${id}/ephemeral/end`, keep ? { worktree: 'keep' } : {},
    );
    expect(ended.body.code).toBe(0);
    expect(ended.body.data.worktree).toEqual({
      id: worktree.worktree_id, outcome: keep ? 'kept' : dirty ? 'retained_dirty' : 'removed',
    });
    if (dirty) expect(await readFile(join(metadata.cwd, 'file.txt'), 'utf8')).toBe('unsaved changes\n');
    else await expect(stat(metadata.cwd)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(join(home!, 'ephemeral', created.body.data.workspace_id, id)))
      .rejects.toMatchObject({ code: 'ENOENT' });
  }, 30_000);

  it('removes a clean temporary worktree during graceful backend shutdown', async () => {
    const cwd = join(home!, 'temporary-shutdown-repo');
    await mkdir(cwd);
    const { execFileSync } = await import('node:child_process');
    const git = (...args: string[]) => execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    git('init');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'Test');
    git('config', 'commit.gpgsign', 'false');
    await writeFile(join(cwd, 'file.txt'), 'original\n');
    git('add', 'file.txt');
    git('commit', '-m', 'initial');
    const created = await postJson<SessionWire>('/api/sessions', {
      metadata: { cwd }, ephemeral: true, isolation: { kind: 'worktree' },
    });
    expect(created.body.code).toBe(0);
    const checkout = created.body.data.metadata.cwd;
    const sessionDir = join(home!, 'ephemeral', created.body.data.workspace_id, created.body.data.id);
    await server!.close();
    server = undefined;
    await expect(stat(checkout)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(sessionDir)).rejects.toMatchObject({ code: 'ENOENT' });
  }, 30_000);

  it('saves an idle temporary session into the searchable normal sessions scope', async () => {
    await server!.close();
    await rm(join(home!, 'config.toml'), { force: true });
    ({ server, base } = await startSessionServer(home!, undefined, true));
    const created = await postJson<SessionWire>('/api/sessions', {
      metadata: { cwd: home }, ephemeral: true, title: 'savedneedle',
    });
    expect(created.body.code).toBe(0);
    const { id, workspace_id: workspaceId } = created.body.data;
    const saved = await postJson<SessionWire>(`/api/sessions/${id}/ephemeral/save`, {});
    expect(saved.body.code).toBe(0);
    expect(saved.body.data.ephemeral).toBeUndefined();
    expect((await getJson<PageWire>('/api/sessions')).body.data.items.map((item) => item.id)).toContain(id);
    expect(await readFile(join(home!, 'session_index.jsonl'), 'utf8')).toContain(id);
    await expect(stat(join(home!, 'ephemeral', workspaceId, id))).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await stat(join(home!, 'sessions', workspaceId, id))).isDirectory()).toBe(true);
    await vi.waitFor(async () => {
      const indexed = await postJson<{ items: { session_id: string }[] }>('/api/search', { query: 'savedneedle' });
      expect(indexed.body.code).toBe(0);
      expect(indexed.body.data.items.map((item) => item.session_id)).toContain(id);
    }, { timeout: 10_000, interval: 250 });
  });

  it('queues saving a busy temporary session and saves it automatically when idle', async () => {
    const created = await postJson<SessionWire>('/api/sessions', {
      metadata: { cwd: home }, ephemeral: true, title: 'busy-ephemeral-save',
    });
    expect(created.body.code).toBe(0);
    const { id, workspace_id: workspaceId } = created.body.data;
    const manager = server!.core.accessor.get(ISessionManager);
    const handle = manager.get(id)!;
    const interactions = handle.accessor.get(ISessionInteractionService);
    const pending = interactions.enqueue({ kind: 'question', payload: { questions: [] } });

    const queued = await postJson<SessionWire & { save_status?: string; ephemeral_save_pending?: boolean }>(
      `/api/sessions/${id}/ephemeral/save`,
      {},
    );
    expect(queued.body.code, JSON.stringify(queued.body)).toBe(0);
    expect(queued.body.data.save_status).toBe('queued');
    expect(queued.body.data.ephemeral).toBe(true);
    expect(queued.body.data.ephemeral_save_pending).toBe(true);
    expect(manager.isEphemeral(id)).toBe(true);
    expect(manager.isEphemeralSavePending?.(id)).toBe(true);

    interactions.respond(pending.id, { cancelled: true, reason: 'user' });
    await vi.waitFor(async () => {
      expect(manager.isEphemeral(id)).toBe(false);
      expect(manager.isEphemeralSavePending?.(id)).toBe(false);
      expect((await stat(join(home!, 'sessions', workspaceId, id))).isDirectory()).toBe(true);
    }, { timeout: 10_000 });
    expect((await getJson<PageWire>('/api/sessions')).body.data.items.map((item) => item.id)).toContain(id);
  });

  it('does not delete a promoted temporary session when manager.close races during deferred auto-save', async () => {
    const created = await postJson<SessionWire>('/api/sessions', {
      metadata: { cwd: home }, ephemeral: true, title: 'busy-ephemeral-close-race',
    });
    expect(created.body.code).toBe(0);
    const { id, workspace_id: workspaceId } = created.body.data;
    const manager = server!.core.accessor.get(ISessionManager);
    const handle = manager.get(id)!;
    const interactions = handle.accessor.get(ISessionInteractionService);
    const pending = interactions.enqueue({ kind: 'question', payload: { questions: [] } });

    const queued = await postJson<SessionWire & { save_status?: string }>(`/api/sessions/${id}/ephemeral/save`, {});
    expect(queued.body.code).toBe(0);
    expect(queued.body.data.save_status).toBe('queued');

    let racingClose: Promise<void> | undefined;
    const sub = manager.onWillCloseSession?.((event) => {
      if (event.sessionId === id && racingClose === undefined) {
        racingClose = manager.close(id);
      }
    });
    try {
      interactions.respond(pending.id, { cancelled: true, reason: 'user' });
      await vi.waitFor(async () => {
        expect(manager.isEphemeral(id)).toBe(false);
        expect(racingClose).toBeDefined();
      }, { timeout: 10_000 });
      await racingClose;
      expect((await stat(join(home!, 'sessions', workspaceId, id))).isDirectory()).toBe(true);
      const fetched = await getJson<SessionWire>(`/api/sessions/${id}`);
      expect(fetched.status).toBe(200);
      expect(fetched.body.code).toBe(0);
      expect(fetched.body.data.id).toBe(id);
    } finally {
      sub?.dispose();
    }
  });

  it('retains save protection, exposes error, and allows retry when deferred save moveDirectory fails once', async () => {
    const created = await postJson<SessionWire>('/api/sessions', {
      metadata: { cwd: home }, ephemeral: true, title: 'ephemeral-save-retry',
    });
    expect(created.body.code).toBe(0);
    const { id, workspace_id: workspaceId } = created.body.data;
    const manager = server!.core.accessor.get(ISessionManager);
    const handle = manager.get(id)!;
    const interactions = handle.accessor.get(ISessionInteractionService);
    const pending = interactions.enqueue({ kind: 'question', payload: { questions: [] } });

    const queued = await postJson<SessionWire & { save_status?: string }>(`/api/sessions/${id}/ephemeral/save`, {});
    expect(queued.body.code).toBe(0);
    expect(queued.body.data.save_status).toBe('queued');

    const storage = server!.core.accessor.get(IFileSystemStorageService);
    const moveSpy = vi.spyOn(storage, 'moveDirectory').mockRejectedValueOnce(new Error('EPERM: simulated transient lock'));
    try {
      interactions.respond(pending.id, { cancelled: true, reason: 'user' });
      await vi.waitFor(() => {
        expect(manager.ephemeralSaveError?.(id)).toContain('EPERM: simulated transient lock');
      }, { timeout: 10_000 });
      expect(manager.isEphemeral(id)).toBe(true);
      expect(manager.isEphemeralSavePending?.(id)).toBe(false);
      const inspected = await getJson<SessionWire & { ephemeral_save_error?: string }>(`/api/sessions/${id}`);
      expect(inspected.body.code).toBe(0);
      expect(inspected.body.data.ephemeral).toBe(true);
      expect(inspected.body.data.ephemeral_save_error).toContain('EPERM: simulated transient lock');

      const retried = await postJson<SessionWire & { save_status?: string }>(`/api/sessions/${id}/ephemeral/save`, {});
      expect(retried.body.code, JSON.stringify(retried.body)).toBe(0);
      expect(retried.body.data.save_status).toBe('saved');
      expect(manager.isEphemeral(id)).toBe(false);
      expect((await stat(join(home!, 'sessions', workspaceId, id))).isDirectory()).toBe(true);
    } finally {
      moveSpy.mockRestore();
    }

    const createdForClose = await postJson<SessionWire>('/api/sessions', {
      metadata: { cwd: home }, ephemeral: true, title: 'ephemeral-save-close-protected',
    });
    const closeId = createdForClose.body.data.id;
    const closeWs = createdForClose.body.data.workspace_id;
    const closeHandle = manager.get(closeId)!;
    const closeInteraction = closeHandle.accessor.get(ISessionInteractionService).enqueue({ kind: 'question', payload: { questions: [] } });
    expect((await postJson(`/api/sessions/${closeId}/ephemeral/save`, {})).body.code).toBe(0);
    const failOnceForClose = vi.spyOn(storage, 'moveDirectory').mockRejectedValueOnce(new Error('EPERM: lock before close'));
    try {
      closeHandle.accessor.get(ISessionInteractionService).respond(closeInteraction.id, { cancelled: true, reason: 'user' });
      await vi.waitFor(() => {
        expect(manager.ephemeralSaveError?.(closeId)).toContain('EPERM: lock before close');
      }, { timeout: 10_000 });
      await manager.close(closeId);
      expect(manager.isEphemeral(closeId)).toBe(false);
      expect((await stat(join(home!, 'sessions', closeWs, closeId))).isDirectory()).toBe(true);
      expect((await getJson<SessionWire>(`/api/sessions/${closeId}`)).body.code).toBe(0);
    } finally {
      failOnceForClose.mockRestore();
    }
  });

  it('F3a: keeps single moved directory and closes stale ephemeral handle across post-move save failure, resync, retry, and profile edit', async () => {
    const created = await postJson<SessionWire>('/api/sessions', {
      metadata: { cwd: home }, ephemeral: true, title: 'f3a-initial-title',
    });
    expect(created.body.code).toBe(0);
    const { id, workspace_id: workspaceId } = created.body.data;
    const manager = server!.core.accessor.get(ISessionManager);
    const handle = manager.get(id)!;
    const agents = handle.accessor.get(IAgentLifecycleService);
    const main = agents.get(MAIN_AGENT_ID) ?? await agents.create({ agentId: MAIN_AGENT_ID });
    main.accessor.get(IAgentContextMemoryService).append({
      role: 'user',
      origin: { kind: 'user' },
      content: [{ type: 'text', text: 'f3a real conversation turn' }],
      toolCalls: [],
    });
    await main.accessor.get(IWireService).flush();
    const appendLog = server!.core.accessor.get(IAppendLogStore);

    const interactions = handle.accessor.get(ISessionInteractionService);
    const pending = interactions.enqueue({ kind: 'question', payload: { questions: [] } });
    const queued = await postJson<SessionWire & { save_status?: string; ephemeral_save_pending?: boolean }>(
      `/api/sessions/${id}/ephemeral/save`,
      {},
    );
    expect(queued.body.code).toBe(0);
    expect(queued.body.data.save_status).toBe('queued');
    expect(queued.body.data.ephemeral_save_pending).toBe(true);

    const origFlush = appendLog.flush.bind(appendLog);
    let failedOnce = false;
    const flushSpy = vi.spyOn(appendLog, 'flush').mockImplementation(async (scope?: string, key?: string) => {
      if (!failedOnce && scope === '' && key === 'session_index.jsonl') {
        failedOnce = true;
        throw new Error('simulated post-move session_index flush failure');
      }
      return origFlush(scope as never, key as never);
    });
    try {
      interactions.respond(pending.id, { cancelled: true, reason: 'user' });
      await vi.waitFor(() => {
        expect(manager.ephemeralSaveError?.(id)).toContain('simulated post-move session_index flush failure');
      }, { timeout: 10_000 });
      expect(manager.isEphemeral(id)).toBe(true);
      expect(manager.isEphemeralSavePending?.(id)).toBe(false);
      await expect(stat(join(home!, 'ephemeral', workspaceId, id))).rejects.toMatchObject({ code: 'ENOENT' });
      expect((await stat(join(home!, 'sessions', workspaceId, id))).isDirectory()).toBe(true);

      const duringFailure = await getJson<SessionWire & { ephemeral_save_error?: string }>(`/api/sessions/${id}`);
      expect(duringFailure.status).toBe(200);
      expect(duringFailure.body.code).toBe(0);
      expect(duringFailure.body.data.ephemeral).toBe(true);
      expect(duringFailure.body.data.ephemeral_save_error).toContain('simulated post-move session_index flush failure');

      const resyncedHandle = await manager.resume(id);
      if (resyncedHandle !== undefined) {
        expect(resyncedHandle.accessor.get(ISessionContext).metaScope).toBe(`sessions/${workspaceId}/${id}`);
        expect(resyncedHandle.accessor.get(ISessionContext).ephemeral).toBe(true);
        await vi.waitFor(() => {
          expect(resyncedHandle.accessor.get(ISessionActivityView).state().busy).toBe(false);
        }, { timeout: 5_000 });
      }
      await expect(stat(join(home!, 'ephemeral', workspaceId, id))).rejects.toMatchObject({ code: 'ENOENT' });

      const retried = await postJson<SessionWire & { save_status?: string }>(`/api/sessions/${id}/ephemeral/save`, {});
      expect(retried.body.code, JSON.stringify(retried.body)).toBe(0);
      expect(retried.body.data.save_status).toBe('saved');
      expect(manager.isEphemeral(id)).toBe(false);
      expect(manager.get(id)).toBeUndefined();

      const patched = await postJson<SessionWire>(`/api/sessions/${id}/profile`, {
        title: 'saved title after retry',
      });
      expect(patched.body.code, JSON.stringify(patched.body)).toBe(0);
      expect(patched.body.data.title).toBe('saved title after retry');
      expect(patched.body.data.ephemeral).toBeUndefined();

      const durableHandle = await manager.resume(id);
      expect(durableHandle).toBeDefined();
      expect(durableHandle!.accessor.get(ISessionContext).ephemeral).toBe(false);
      expect(durableHandle!.accessor.get(ISessionContext).metaScope).toBe(`sessions/${workspaceId}/${id}`);
      expect(
        durableHandle!.accessor.get(IAgentLifecycleService).get(MAIN_AGENT_ID)
          ?.accessor.get(IAgentContextMemoryService).get()
          .some((m) => m.content.some((p) => p.type === 'text' && p.text === 'f3a real conversation turn')),
      ).toBe(true);
      await durableHandle!.accessor.get(ISessionMetadata).drain();
      await manager.close(id);

      await expect(stat(join(home!, 'ephemeral', workspaceId, id))).rejects.toMatchObject({ code: 'ENOENT' });
      const diskState = JSON.parse(await readFile(join(home!, 'sessions', workspaceId, id, 'state.json'), 'utf8')) as { title?: string };
      expect(diskState.title).toBe('saved title after retry');
      const coldRead = await getJson<SessionWire>(`/api/sessions/${id}`);
      expect(coldRead.status).toBe(200);
      expect(coldRead.body.code).toBe(0);
      expect(coldRead.body.data.ephemeral).toBeUndefined();
      expect(coldRead.body.data.title).toBe('saved title after retry');
    } finally {
      flushSpy.mockRestore();
    }
  });

  it('F3b: keeps GET /sessions/:id, cold snapshots, and ephemeral list consistent after post-move publish failure with no live handle', async () => {
    const created = await postJson<SessionWire>('/api/sessions', {
      metadata: { cwd: home }, ephemeral: true, title: 'f3b-cold-ephemeral-consistency',
    });
    expect(created.body.code).toBe(0);
    const { id, workspace_id: workspaceId } = created.body.data;
    const manager = server!.core.accessor.get(ISessionManager);
    const handle = manager.get(id)!;
    const agents = handle.accessor.get(IAgentLifecycleService);
    if (agents.get(MAIN_AGENT_ID) === undefined) {
      await agents.create({ agentId: MAIN_AGENT_ID });
    }
    await vi.waitFor(() => {
      expect(handle.accessor.get(ISessionActivityView).state().busy).toBe(false);
    }, { timeout: 5_000 });

    const storage = server!.core.accessor.get(IFileSystemStorageService);
    const moveSpy = vi.spyOn(storage, 'moveDirectory');
    const appendLog = server!.core.accessor.get(IAppendLogStore);
    const origFlush = appendLog.flush.bind(appendLog);
    let failedOnce = false;
    const flushSpy = vi.spyOn(appendLog, 'flush').mockImplementation(async (scope?: string, key?: string) => {
      if (!failedOnce && scope === '' && key === 'session_index.jsonl') {
        failedOnce = true;
        throw new Error('simulated f3b post-move index flush failure');
      }
      return origFlush(scope as never, key as never);
    });
    try {
      const failed = await postJson<unknown>(`/api/sessions/${id}/ephemeral/save`, {});
      expect(failed.body.code).not.toBe(0);
      expect(moveSpy).toHaveBeenCalledTimes(1);
      expect(manager.get(id)).toBeUndefined();
      expect(manager.isEphemeral(id)).toBe(true);
      expect(manager.isEphemeralSavePending?.(id)).toBe(false);
      expect(manager.ephemeralSaveError?.(id)).toContain('simulated f3b post-move index flush failure');

      const getRes = await getJson<SessionWire & { ephemeral_save_pending?: boolean; ephemeral_save_error?: string }>(`/api/sessions/${id}`);
      expect(getRes.status).toBe(200);
      expect(getRes.body.code).toBe(0);
      expect(getRes.body.data.ephemeral).toBe(true);
      expect(getRes.body.data.ephemeral_save_pending).toBeUndefined();
      expect(getRes.body.data.ephemeral_save_error).toContain('simulated f3b post-move index flush failure');

      const coldSnap = await getJson<{ session: SessionWire & { ephemeral_save_pending?: boolean; ephemeral_save_error?: string } }>(
        `/api/sessions/${id}/snapshot`,
      );
      expect(coldSnap.status).toBe(200);
      expect(coldSnap.body.code).toBe(0);
      expect(coldSnap.body.data.session.ephemeral).toBe(true);
      expect(coldSnap.body.data.session.ephemeral_save_pending).toBeUndefined();
      expect(coldSnap.body.data.session.ephemeral_save_error).toContain('simulated f3b post-move index flush failure');

      const browseSnap = await getJson<{ session: SessionWire & { ephemeral_save_pending?: boolean; ephemeral_save_error?: string } }>(
        `/api/klient/session-view/${id}/snapshot`,
      );
      expect(browseSnap.status).toBe(200);
      expect(browseSnap.body.code).toBe(0);
      expect(browseSnap.body.data.session.ephemeral).toBe(true);
      expect(browseSnap.body.data.session.ephemeral_save_pending).toBeUndefined();
      expect(browseSnap.body.data.session.ephemeral_save_error).toContain('simulated f3b post-move index flush failure');

      const ephList = await getJson<{ items: (SessionWire & { ephemeral_save_error?: string })[] }>('/api/sessions/ephemeral');
      expect(ephList.body.code).toBe(0);
      const listed = ephList.body.data.items.find((item) => item.id === id);
      expect(listed).toBeDefined();
      expect(listed?.ephemeral).toBe(true);
      expect(listed?.ephemeral_save_error).toContain('simulated f3b post-move index flush failure');

      const durableList = await getJson<PageWire>('/api/sessions');
      expect(durableList.body.code).toBe(0);
      expect(durableList.body.data.items.map((item) => item.id)).not.toContain(id);

      const retried = await postJson<SessionWire & { save_status?: string }>(`/api/sessions/${id}/ephemeral/save`, {});
      expect(retried.body.code, JSON.stringify(retried.body)).toBe(0);
      expect(retried.body.data.save_status).toBe('saved');
      expect(moveSpy).toHaveBeenCalledTimes(1);
      expect(manager.isEphemeral(id)).toBe(false);
      const afterRetry = await getJson<SessionWire & { ephemeral_save_error?: string }>(`/api/sessions/${id}`);
      expect(afterRetry.body.code).toBe(0);
      expect(afterRetry.body.data.ephemeral).toBeUndefined();
      expect(afterRetry.body.data.ephemeral_save_error).toBeUndefined();
      expect((await stat(join(home!, 'sessions', workspaceId, id))).isDirectory()).toBe(true);
    } finally {
      flushSpy.mockRestore();
      moveSpy.mockRestore();
    }
  });

  it('F3c: exits pending state, publishes error, protects directory, and allows retry when pre-move ISessionMetadata.drain fails', async () => {
    const created = await postJson<SessionWire>('/api/sessions', {
      metadata: { cwd: home }, ephemeral: true, title: 'f3c-drain-failure',
    });
    expect(created.body.code).toBe(0);
    const { id, workspace_id: workspaceId } = created.body.data;
    const manager = server!.core.accessor.get(ISessionManager);
    const handle = manager.get(id)!;
    const metadata = handle.accessor.get(ISessionMetadata);
    const metaUpdates: Array<{ ephemeral?: boolean; ephemeralSavePending?: boolean; ephemeralSaveError?: string | null }> = [];
    const sub = server!.core.accessor.get(IEventService).subscribe((event) => {
      if (event instanceof SessionMetaUpdated && event.payload.sessionId === id && event.payload.patch !== undefined) {
        metaUpdates.push({
          ephemeral: event.payload.patch.ephemeral,
          ephemeralSavePending: event.payload.patch.ephemeralSavePending,
          ephemeralSaveError: event.payload.patch.ephemeralSaveError,
        });
      }
    });
    const drainSpy = vi.spyOn(metadata, 'drain').mockRejectedValueOnce(new Error('simulated metadata drain failure'));
    try {
      const failed = await postJson<unknown>(`/api/sessions/${id}/ephemeral/save`, {});
      expect(failed.body.code).not.toBe(0);
      expect(manager.isEphemeral(id)).toBe(true);
      expect(manager.isEphemeralSavePending?.(id)).toBe(false);
      expect(manager.ephemeralSaveError?.(id)).toContain('simulated metadata drain failure');
      expect(metaUpdates).toContainEqual({
        ephemeral: true,
        ephemeralSavePending: false,
        ephemeralSaveError: 'simulated metadata drain failure',
      });
      expect((await stat(join(home!, 'ephemeral', workspaceId, id))).isDirectory()).toBe(true);

      const inspected = await getJson<SessionWire & { ephemeral_save_pending?: boolean; ephemeral_save_error?: string }>(`/api/sessions/${id}`);
      expect(inspected.body.code).toBe(0);
      expect(inspected.body.data.ephemeral).toBe(true);
      expect(inspected.body.data.ephemeral_save_pending).toBeUndefined();
      expect(inspected.body.data.ephemeral_save_error).toContain('simulated metadata drain failure');

      const retried = await postJson<SessionWire & { save_status?: string }>(`/api/sessions/${id}/ephemeral/save`, {});
      expect(retried.body.code, JSON.stringify(retried.body)).toBe(0);
      expect(retried.body.data.save_status).toBe('saved');
      expect(manager.isEphemeral(id)).toBe(false);
      expect((await stat(join(home!, 'sessions', workspaceId, id))).isDirectory()).toBe(true);
      await expect(stat(join(home!, 'ephemeral', workspaceId, id))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await sub.dispose();
      drainSpy.mockRestore();
    }
  });

  it('counts ended temporary usage without publishing its title or session id', async () => {
    const created = await postJson<SessionWire>('/api/sessions', {
      metadata: { cwd: home }, ephemeral: true, title: 'secret-title-for-usage',
    });
    expect(created.body.code).toBe(0);
    const { id, workspace_id: workspaceId } = created.body.data;
    const append = server!.core.accessor.get(IAppendLogStore);
    append.append(`ephemeral/${workspaceId}/${id}/agents/main`, 'wire.jsonl', {
      type: 'usage.record', time: Date.now(), model: 'local-model',
      usage: { inputOther: 3, output: 4, inputCacheRead: 0, inputCacheCreation: 0 },
    });
    await append.flush();
    expect((await postJson(`/api/sessions/${id}/ephemeral/end`, {})).body.code).toBe(0);
    const data = (await getJson<{ summary: { tokens: { input_other: number; output: number }; session_count: number }; sessions: { items: { id: string }[] } }>('/api/usage?granularity=day')).body.data;
    expect(data.summary.tokens).toMatchObject({ input_other: 3, output: 4 });
    expect(data.summary.session_count).toBe(0);
    expect(data.sessions.items).toEqual([]);
    const retained = await readFile(join(home!, 'store', 'ephemeral-totals-v1.jsonl'), 'utf8');
    expect(retained).not.toMatch(/secret-title-for-usage|session_/);
  });

  it('clears orphaned temporary directories on backend restart', async () => {
    await server!.close();
    server = undefined;
    const dir = join(home!, 'ephemeral', 'ws-after-crash', 'session_orphan');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'state.json'), '{"id":"session_orphan"}');
    ({ server, base } = await startSessionServer(home!));
    await vi.waitFor(async () => {
      await expect(stat(dir)).rejects.toMatchObject({ code: 'ENOENT' });
    }, { timeout: 5_000 });
    expect((await getJson<PageWire>('/api/sessions')).body.data.items).toEqual([]);
  });

  it('derives the session title from the first prompt submitted via /api', async () => {
    const cwd = home as string;
    await writeFile(join(cwd, 'config.toml'), [
      'default_model = "stub"', '', '[providers.stub]', 'type = "openai"',
      'base_url = "http://127.0.0.1:9999"', 'api_key = "stub"', '',
      '[models.stub]', 'provider = "stub"', 'model = "stub"', 'max_context_size = 1000', '',
    ].join('\n'), 'utf-8');
    const created = await postJson<SessionWire>('/api/sessions', { metadata: { cwd } });
    const id = created.body.data.id;
    expect(created.body.data.title).toBe('');

    const events: { type: string; payload: unknown }[] = [];
    const sub = (server as RunningServer).core.accessor
      .get(IEventService)
      .subscribe((event) => events.push(event as unknown as { type: string; payload: unknown }));

    const submitted = await postJson<{ prompt_id: string; status: string }>(
      `/api/sessions/${id}/prompts`,
      { content: [{ type: 'text', text: 'hello web title' }] },
    );
    expect(submitted.body.code).toBe(0);
    await sub.dispose();

    const got = await getJson<SessionWire>(`/api/sessions/${id}`);
    expect(got.body.code).toBe(0);
    expect(got.body.data.title).toBe('hello web title');

    const meta = events.find((e) => e.type === 'session.meta.updated');
    expect(meta).toBeDefined();
    expect((meta?.payload as { title?: string } | undefined)?.title).toBe('hello web title');
  });
});

async function listExportTempDirs(sessionId: string): Promise<string[]> {
  const prefix = `kimi-session-export-${sessionId}-`;
  return (await readdir(tmpdir())).filter((entry) => entry.startsWith(prefix)).toSorted();
}

function readZipEntries(archive: Buffer): Map<string, Buffer> {
  const endSignature = Buffer.from([0x50, 0x4b, 0x05, 0x06]);
  const endOffset = archive.lastIndexOf(endSignature);
  if (endOffset < 0) throw new Error('ZIP end record not found');

  const entryCount = archive.readUInt16LE(endOffset + 10);
  let centralOffset = archive.readUInt32LE(endOffset + 16);
  const entries = new Map<string, Buffer>();

  for (let index = 0; index < entryCount; index += 1) {
    if (archive.readUInt32LE(centralOffset) !== 0x02014b50) {
      throw new Error('Invalid ZIP central directory entry');
    }
    const method = archive.readUInt16LE(centralOffset + 10);
    const compressedSize = archive.readUInt32LE(centralOffset + 20);
    const nameLength = archive.readUInt16LE(centralOffset + 28);
    const extraLength = archive.readUInt16LE(centralOffset + 30);
    const commentLength = archive.readUInt16LE(centralOffset + 32);
    const localOffset = archive.readUInt32LE(centralOffset + 42);
    const name = archive
      .subarray(centralOffset + 46, centralOffset + 46 + nameLength)
      .toString('utf8');

    if (archive.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error('Invalid ZIP local entry');
    }
    const localNameLength = archive.readUInt16LE(localOffset + 26);
    const localExtraLength = archive.readUInt16LE(localOffset + 28);
    const dataOffset = localOffset + 30 + localNameLength + localExtraLength;
    const compressed = archive.subarray(dataOffset, dataOffset + compressedSize);
    if (method === 0) entries.set(name, Buffer.from(compressed));
    else if (method === 8) entries.set(name, inflateRawSync(compressed));
    else throw new Error(`Unsupported ZIP compression method: ${method}`);

    centralOffset += 46 + nameLength + extraLength + commentLength;
  }

  return entries;
}

describe('server-v2 /api/sessions status context window', () => {
  let server: RunningServer | undefined;
  let home: string | undefined;
  let base: string;
  const { postJson, getJson } = createSessionClient(() => server as RunningServer, () => base);

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'kimi-server-v2-status-'));
    await writeFile(
      join(home, 'config.toml'),
      [
        'default_model = "k2"',
        '[providers.kimi]',
        'type = "kimi"',
        'api_key = "sk-test"',
        'base_url = "https://api.example.test/v1"',
        '[models.k2]',
        'provider = "kimi"',
        'model = "kimi-k2"',
        'max_context_size = 131072',
        'display_name = "Kimi K2"',
      ].join('\n'),
      'utf-8',
    );
    ({ server, base } = await startSessionServer(home));
  });

  afterEach(async () => {
    if (server !== undefined) {
      await server.close();
      server = undefined;
    }
    if (home !== undefined) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 } as never);
      home = undefined;
    }
  });

  it('reports the default model context window before any model is bound', async () => {
    const cwd = home as string;
    const created = await postJson<SessionWire>('/api/sessions', { metadata: { cwd } });
    const { body } = await getJson<{
      status: string;
      model?: string;
      context_tokens: number;
      max_context_tokens: number;
      context_usage: number;
    }>(`/api/sessions/${created.body.data.id}/status`);
    expect(body.code).toBe(0);
    expect(body.data.max_context_tokens).toBe(131072);
    expect(body.data.context_tokens).toBe(0);
    expect(body.data.context_usage).toBe(0);
  });
});

describe('server-v2 /api/sessions (SQLite read model)', () => {
  let server: RunningServer | undefined;
  let home: string | undefined;
  let base: string;
  const { postJson, getJson } = createSessionClient(() => server as RunningServer, () => base);

  const READ_MODEL_ENV = 'KIKI_EXPERIMENTAL_PERSISTENCE_MINIDB_READMODEL';

  const READ_MODEL_CONFIG = [
    'default_model = "stub"',
    '[providers.stub]',
    'type = "openai"',
    'base_url = "http://127.0.0.1:9999"',
    'api_key = "stub"',
    '[models.stub]',
    'provider = "stub"',
    'model = "stub"',
    'max_context_size = 1000',
  ].join('\n');

  beforeEach(async () => {
    process.env[READ_MODEL_ENV] = '1';
    home = await mkdtemp(join(tmpdir(), 'kimi-server-v2-sessions-rm-'));
    await writeFile(join(home, 'config.toml'), READ_MODEL_CONFIG, 'utf8');
    ({ server, base } = await startSessionServer(home));
  });

  afterEach(async () => {
    process.env[READ_MODEL_ENV] = 'false';
    if (server !== undefined) {
      await server.close();
      server = undefined;
    }
    if (home !== undefined) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 } as never);
      home = undefined;
    }
  });

  it('warms the read model after listen before serving root reads', { timeout: 20_000 }, async () => {
    const initialStatus = await getJson<{ state: string; generation?: number }>(
      '/api/debug/sessionIndex/status',
    );
    expect(initialStatus.body.code).toBe(0);
    expect(['uninitialized', 'preparing', 'ready']).toContain(initialStatus.body.data.state);

    await vi.waitFor(
      async () => {
        const status = await getJson<{ state: string }>('/api/debug/sessionIndex/status');
        expect(status.body.data.state).toBe('ready');
      },
      { timeout: 10_000 },
    );

    const created = await postJson<SessionWire>('/api/sessions', {
      metadata: { cwd: home as string },
    });
    const id = created.body.data.id;

    await vi.waitFor(
      async () => {
        const listed = await getJson<PageWire>('/api/sessions');
        expect(listed.body.data.items.some((s) => s.id === id)).toBe(true);

        const workspaces = await getJson<{ items: { session_count: number }[] }>(
          '/api/workspaces',
        );
        expect(workspaces.body.data.items[0]?.session_count).toBe(1);

        const paged = await getJson<PageWire>(`/api/sessions?page_size=1&before_id=${id}`);
        expect(paged.body.data.items).toEqual([]);
        expect(paged.body.data.has_more).toBe(false);
      },
      { timeout: 10_000 },
    );

    await postJson<{ archived: boolean }>(`/api/sessions/${id}:archive`);
    const archivedOnly = await getJson<PageWire>('/api/sessions?archived_only=true');
    expect(archivedOnly.body.data.items.map((s) => s.id)).toEqual([id]);

    await (server as RunningServer).close();
    ({ server, base } = await startSessionServer(home!));
    const relisted = await getJson<PageWire>('/api/sessions?include_archive=true');
    expect(relisted.body.data.items.map((s) => s.id)).toEqual([id]);
  });

  it('rolls back a new-session materialization failure after metadata is durable', async () => {
    const running = server as RunningServer;
    const manager = running.core.accessor.get(ISessionManager);
    const index = running.core.accessor.get(ISessionIndex);
    const mirror = running.core.accessor.get(ISessionIndexMirror);
    await index.prepare();
    const source = await postJson<SessionWire>('/api/sessions', {
      metadata: { cwd: home as string },
    });
    const targetId = 'session_materialize_rollback';
    const targetDir = sessionDirOf(
      running.core.accessor.get(IBootstrapService).homeDir,
      `sessions/${source.body.data.workspace_id}`,
      targetId,
    );

    let rejectPolicy: (reason?: unknown) => void = () => {};
    let notifyPolicyRead: (() => void) | undefined;
    const policyRead = new Promise<void>((resolve) => {
      notifyPolicyRead = resolve;
    });
    const policyGate = new Promise<void>((_resolve, reject) => {
      rejectPolicy = reject;
    });
    const subscription = manager.onWillCreateSession?.((event) => {
      if (event.sessionId !== targetId) return;
      event.contributeSeed(ISessionToolPolicy, {
        _serviceBrand: undefined,
        get ready(): Promise<void> {
          notifyPolicyRead?.();
          return policyGate;
        },
        onDidChange: Event.None as Event<IWaitUntil>,
        disabledTools: () => [],
        setDisabledTools: async () => {},
      });
    });
    const record = vi.spyOn(mirror, 'record');

    const creating = manager.create({
      sessionId: targetId,
      workspaceId: source.body.data.workspace_id,
      workDir: home as string,
    });
    await policyRead;
    expect(record.mock.calls.some(([summary]) => summary.id === targetId)).toBe(true);
    await expect(readdir(targetDir)).resolves.toBeDefined();
    rejectPolicy(new Error('injected post-metadata materialization failure'));
    await expect(creating).rejects.toThrow('injected post-metadata materialization failure');
    subscription?.dispose();
    await expect(readdir(targetDir)).rejects.toBeDefined();

    const before = {
      got: await index.get(targetId),
      ids: (await index.listRecent({ includeArchived: true })).items.map((item) => item.id),
      count: await index.count({ includeArchived: true }),
    };
    await mirror.drain();
    const after = {
      got: await index.get(targetId),
      ids: (await index.listRecent({ includeArchived: true })).items.map((item) => item.id),
      count: await index.count({ includeArchived: true }),
    };
    expect(before).toEqual({ got: undefined, ids: [source.body.data.id], count: 1 });
    expect(after).toEqual(before);
  });

  it('waits for an in-flight metadata write before rollback deletes authority', async () => {
    const running = server as RunningServer;
    const manager = running.core.accessor.get(ISessionManager);
    const index = running.core.accessor.get(ISessionIndex);
    const documents = running.core.accessor.get(IAtomicDocumentStore);
    await index.prepare();
    const source = await postJson<SessionWire>('/api/sessions', {
      metadata: { cwd: home as string },
    });
    const sessionId = 'session_metadata_drain';
    const handle = await manager.create({
      sessionId,
      workspaceId: source.body.data.workspace_id,
      workDir: home as string,
    });
    const sessionDir = sessionDirOf(
      running.core.accessor.get(IBootstrapService).homeDir,
      `sessions/${source.body.data.workspace_id}`,
      sessionId,
    );
    const metadata = handle.accessor.get(ISessionMetadata);
    const realSet = documents.set.bind(documents);
    let releaseWrite: () => void = () => {};
    let notifyWrite: (() => void) | undefined;
    const writeEntered = new Promise<void>((resolve) => {
      notifyWrite = resolve;
    });
    const writeGate = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    const set = vi.spyOn(documents, 'set').mockImplementation(async (scope, key, value) => {
      if (scope.endsWith(`/${sessionId}`) && key === 'state.json') {
        notifyWrite?.();
        await writeGate;
      }
      return realSet(scope, key, value);
    });

    metadata.recordUsage('stub', {
      inputOther: 1,
      output: 1,
      inputCacheRead: 0,
      inputCacheCreation: 0,
    });
    await writeEntered;
    type RollbackController = {
      rollbackSession(
        id: string,
        target: ISessionScopeHandle | undefined,
        dir: string | undefined,
        error: unknown,
      ): Promise<never>;
    };
    const managerState = manager as unknown as {
      owners: Map<string, RollbackController>;
      sessions: Map<string, ISessionScopeHandle>;
    };
    const controller = managerState.owners.get(sessionId)!;
    const rollingBack = controller.rollbackSession(
      sessionId,
      handle,
      sessionDir,
      new Error('injected rollback'),
    );
    let settled = false;
    void rollingBack.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await new Promise((resolve) => setTimeout(resolve, 25));
    const crossedWrite = settled;
    const directoryStillExists = await readdir(sessionDir).then(
      () => true,
      () => false,
    );
    releaseWrite();
    await expect(rollingBack).rejects.toThrow('injected rollback');
    expect(crossedWrite).toBe(false);
    expect(directoryStillExists).toBe(true);
    await drainSessionMetadataWrites();
    set.mockRestore();
    managerState.sessions.delete(sessionId);
    managerState.owners.delete(sessionId);
    await expect(readdir(sessionDir)).rejects.toBeDefined();
    await expect(index.get(sessionId)).resolves.toBeUndefined();
    await expect(index.listRecent({ includeArchived: true })).resolves.toMatchObject({
      items: [{ id: source.body.data.id }],
    });
    await expect(index.count({ includeArchived: true })).resolves.toBe(1);
  });

  it('preserves an existing session when resume materialization fails', async () => {
    const running = server as RunningServer;
    const manager = running.core.accessor.get(ISessionManager);
    const index = running.core.accessor.get(ISessionIndex);
    await index.prepare();
    const created = await postJson<SessionWire>('/api/sessions', {
      metadata: { cwd: home as string },
    });
    const sessionId = created.body.data.id;
    const sessionDir = sessionDirOf(
      running.core.accessor.get(IBootstrapService).homeDir,
      `sessions/${created.body.data.workspace_id}`,
      sessionId,
    );
    await closeSessionById(running.core.accessor, sessionId);

    let rejectPolicy: (reason?: unknown) => void = () => {};
    let notifyPolicyRead: (() => void) | undefined;
    const policyRead = new Promise<void>((resolve) => {
      notifyPolicyRead = resolve;
    });
    const policyGate = new Promise<void>((_resolve, reject) => {
      rejectPolicy = reject;
    });
    const subscription = manager.onWillCreateSession?.((event) => {
      if (event.sessionId !== sessionId) return;
      event.contributeSeed(ISessionToolPolicy, {
        _serviceBrand: undefined,
        get ready(): Promise<void> {
          notifyPolicyRead?.();
          return policyGate;
        },
        onDidChange: Event.None as Event<IWaitUntil>,
        disabledTools: () => [],
        setDisabledTools: async () => {},
      });
    });

    const resuming = manager.resume(sessionId);
    await policyRead;
    rejectPolicy(new Error('injected resume materialization failure'));
    await expect(resuming).rejects.toThrow('injected resume materialization failure');
    subscription?.dispose();

    await expect(readdir(sessionDir)).resolves.toBeDefined();
    await expect(index.get(sessionId)).resolves.toMatchObject({ id: sessionId });
    await expect(manager.resume(sessionId)).resolves.toBeDefined();
  });

  it('invalidates the index when managed creation rolls back after metadata is durable', async () => {
    const running = server as RunningServer;
    await running.core.accessor.get(ISessionIndex).prepare();
    const source = await postJson<SessionWire>('/api/sessions', {
      metadata: { cwd: home as string },
    });
    const targetId = 'session_create_rollback';
    await expect(
      running.core.accessor.get(ISessionManager).create({
        sessionId: targetId,
        workspaceId: source.body.data.workspace_id,
        workDir: home as string,
        mainAgentBinding: { profile: 'missing-profile' },
      }),
    ).rejects.toThrow();
    await running.core.accessor.get(ISessionIndexMirror).drain();

    const fetched = await getJson<null>(`/api/sessions/${targetId}`);
    expect(fetched.body.code).toBe(40401);
    const listed = await getJson<PageWire>('/api/sessions?include_archive=true');
    expect(listed.body.data.items.map((item) => item.id)).toEqual([source.body.data.id]);
  });

  it('invalidates the index when fork rolls back after target metadata is durable', async () => {
    const running = server as RunningServer;
    await running.core.accessor.get(ISessionIndex).prepare();
    const source = await postJson<SessionWire>('/api/sessions', {
      metadata: { cwd: home as string },
    });
    const appendLog = running.core.accessor.get(IAppendLogStore);
    const realFlush = appendLog.flush.bind(appendLog);
    let fail = true;
    const flush = vi.spyOn(appendLog, 'flush').mockImplementation(async () => {
      if (fail) {
        fail = false;
        throw new Error('injected fork index failure');
      }
      return realFlush();
    });
    const targetId = 'session_fork_rollback';
    await expect(
      running.core.accessor.get(ISessionManager).fork({
        sourceSessionId: source.body.data.id,
        newSessionId: targetId,
      }),
    ).rejects.toThrow('injected fork index failure');
    flush.mockRestore();
    await running.core.accessor.get(ISessionIndexMirror).drain();

    const fetched = await getJson<null>(`/api/sessions/${targetId}`);
    expect(fetched.body.code).toBe(40401);
    const listed = await getJson<PageWire>('/api/sessions?include_archive=true');
    expect(listed.body.data.items.map((item) => item.id)).toEqual([source.body.data.id]);
  });

  it.each([false, true])('preserves saved history after rejected duplicate create (live=%s)', async (live) => {
    const core = server!.core.accessor;
    await core.get(ISessionIndex).prepare();
    const manager = core.get(ISessionManager);
    const old = await manager.create({ sessionId: 'duplicate-create', workDir: home! });
    await old.accessor.get(ISessionMetadata).setTitle('Existing conversation');
    const dir = old.accessor.get(ISessionContext).sessionDir;
    const agent = await old.accessor.get(IAgentLifecycleService).create({ agentId: MAIN_AGENT_ID });
    agent.accessor.get(IAgentContextMemoryService).append({
      role: 'user', id: 'saved-history', toolCalls: [],
      content: [{ type: 'text', text: 'Saved history must survive rejected creation' }],
    });
    await agent.accessor.get(IWireService).flush();
    expect(await readFile(join(dir, 'agents/main/wire.jsonl'), 'utf8')).toContain('Saved history');
    if (!live) await manager.close(old.id);
    const beforeMeta = await readFile(join(dir, 'state.json'), 'utf8');
    const beforeWire = await readFile(join(dir, 'agents/main/wire.jsonl'), 'utf8');
    const remove = vi.spyOn(core.get(ISessionIndex), 'remove');
    await expect(manager.create({
      sessionId: old.id, workDir: home!, mainAgentBinding: { profile: 'missing-profile' },
    })).rejects.toMatchObject({ code: ErrorCodes.SESSION_ALREADY_EXISTS });
    expect(remove).not.toHaveBeenCalled();
    expect(await readFile(join(dir, 'state.json'), 'utf8')).toBe(beforeMeta);
    expect(await readFile(join(dir, 'agents/main/wire.jsonl'), 'utf8')).toBe(beforeWire);
    expect(await core.get(ISessionIndex).get(old.id)).toMatchObject({ id: old.id, title: 'Existing conversation' });
    if (live) {
      expect(manager.get(old.id)).toBe(old);
      await manager.close(old.id);
    }
    const restored = await manager.resume(old.id);
    expect(restored?.accessor.get(IAgentLifecycleService).get(MAIN_AGENT_ID)?.accessor.get(IAgentContextMemoryService).get()).toEqual([
      expect.objectContaining({ id: 'saved-history', content: [{ type: 'text', text: 'Saved history must survive rejected creation' }] }),
    ]);
    await manager.close(old.id);
    expect(manager.get(old.id)).toBeUndefined();
  });

  it.each([false, true])('preserves both lifecycle identities after rejected duplicate fork (same=%s)', async (same) => {
    const core = server!.core.accessor;
    await core.get(ISessionIndex).prepare();
    const manager = core.get(ISessionManager);
    const source = await manager.create({ sessionId: 'fork-source', workDir: home! });
    const target = same ? source : await manager.create({ sessionId: 'fork-target', workDir: home! });
    const owners = (manager as unknown as {
      owners: Map<string, { get(id: string): ISessionScopeHandle | undefined; sessionLocks: Map<string, unknown> }>;
    }).owners;
    const controller = owners.get(target.id)!;
    const lock = controller.sessionLocks.get(target.id);
    expect(lock).toBeDefined();
    const remove = vi.spyOn(core.get(ISessionIndex), 'remove');
    await expect(manager.fork({ sourceSessionId: source.id, newSessionId: target.id })).rejects.toMatchObject({
      code: ErrorCodes.SESSION_ALREADY_EXISTS,
    });
    expect(remove).not.toHaveBeenCalled();
    for (const handle of new Set([source, target])) {
      expect(manager.get(handle.id)).toBe(handle);
      expect(owners.get(handle.id)?.get(handle.id)).toBe(handle);
      expect(await core.get(ISessionIndex).get(handle.id)).toMatchObject({ id: handle.id });
    }
    expect(controller.sessionLocks.get(target.id)).toBe(lock);
    await manager.close(target.id);
    expect(manager.get(target.id)).toBeUndefined();
    expect(controller.get(target.id)).toBeUndefined();
    expect(controller.sessionLocks.has(target.id)).toBe(false);
    if (!same) await manager.close(source.id);
    expect(manager.residencyReport?.().liveSessions).toBe(0);
  });

  it.each([true, false])('terminates archive and resume in lifecycle order (archive first=%s)', async (archiveFirst) => {
    const core = server!.core.accessor;
    await core.get(ISessionIndex).prepare();
    const manager = core.get(ISessionManager);
    const old = await manager.create({ sessionId: 'archive-resume-order', workDir: home! });
    const dir = old.accessor.get(ISessionContext).sessionDir;
    await manager.close(old.id);
    const first = archiveFirst ? setSessionArchivedBatch(core, [old.id], true) : manager.resume(old.id);
    const second = archiveFirst ? manager.resume(old.id) : setSessionArchivedBatch(core, [old.id], true);
    const results = await Promise.all([first, second]);
    expect(results[archiveFirst ? 0 : 1]).toEqual([{ id: old.id, ok: true }]);
    expect(results[archiveFirst ? 1 : 0]).toMatchObject({ id: old.id });
    expect(JSON.parse(await readFile(join(dir, 'state.json'), 'utf8')).archived).toBe(true);
    expect(manager.get(old.id) !== undefined).toBe(archiveFirst);
    expect(manager.residencyReport?.()).toMatchObject({ pendingRestores: 0, lifecycleOperations: 0 });
    const restored = await manager.restore(old.id);
    expect((await restored?.accessor.get(ISessionMetadata).read())?.archived).toBe(false);
    await manager.close(old.id);
    expect(manager.residencyReport?.()).toMatchObject({ liveSessions: 0, pendingRestores: 0, lifecycleOperations: 0 });
  });

  it.each(['manager', 'shared facade'])('persists cold archive without materializing through %s', async (entry) => {
    const core = server!.core.accessor;
    await core.get(ISessionIndex).prepare();
    const manager = core.get(ISessionManager);
    const old = await manager.create({ sessionId: 'cold-public-archive', workDir: home! });
    const dir = old.accessor.get(ISessionContext).sessionDir;
    await manager.close(old.id);
    const materialized: string[] = [];
    const subscription = manager.onWillCreateSession?.((event) => materialized.push(event.sessionId));
    const client = createMemoryKlient({ scope: server!.core });
    const acquireWorkspace = vi.spyOn(core.get(IWorkspaceInstanceManager), 'acquire').mockRejectedValue(new Error('cold archive must not acquire a workspace'));
    try {
      if (entry === 'manager') await manager.archive(old.id);
      else await client.session(old.id).archive();
      expect(JSON.parse(await readFile(join(dir, 'state.json'), 'utf8')).archived).toBe(true);
      expect(await core.get(ISessionIndex).get(old.id)).toMatchObject({ id: old.id, archived: true });
      expect(materialized).toEqual([]);
      expect(manager.get(old.id)).toBeUndefined();
      await expect(manager.archive('missing-archive')).resolves.toBeUndefined();
      expect(acquireWorkspace).not.toHaveBeenCalled();
      acquireWorkspace.mockRestore();
      const temporary = await manager.create({ sessionId: 'temporary-archive', workDir: home!, ephemeral: true });
      await expect(manager.archive(temporary.id)).rejects.toMatchObject({ code: ErrorCodes.REQUEST_INVALID });
      expect(manager.get(temporary.id)).toBe(temporary);
      await manager.close(temporary.id);
      const restored = await manager.restore(old.id);
      expect((await restored?.accessor.get(ISessionMetadata).read())?.archived).toBe(false);
    } finally {
      acquireWorkspace.mockRestore();
      subscription?.dispose();
      await client.close();
    }
  });

  it('cold archives after a failed predecessor resume and drains the lifecycle chain', async () => {
    const core = server!.core.accessor;
    await core.get(ISessionIndex).prepare();
    const manager = core.get(ISessionManager);
    const old = await manager.create({ sessionId: 'archive-after-failed-resume', workDir: home! });
    await manager.close(old.id);
    const subscription = manager.onWillCreateSession?.((event) => {
      event.contributeSeed(ISessionToolPolicy, {
        _serviceBrand: undefined,
        get ready(): Promise<void> { return Promise.reject(new Error('injected predecessor resume failure')); },
        onDidChange: Event.None as Event<IWaitUntil>,
        disabledTools: () => [],
        setDisabledTools: async () => {},
      });
    });
    const resuming = manager.resume(old.id);
    const rejected = expect(resuming).rejects.toThrow('injected predecessor resume failure');
    const archiving = setSessionArchivedBatch(core, [old.id], true);
    await rejected;
    subscription?.dispose();
    expect(await archiving).toEqual([{ id: old.id, ok: true }]);
    expect(await core.get(ISessionIndex).get(old.id)).toMatchObject({ archived: true });
    expect(manager.residencyReport?.()).toMatchObject({ liveSessions: 0, pendingRestores: 0, lifecycleOperations: 0 });
  });

  it.each(['create', 'fork'])('preserves a target found under the existing lock before %s writes', async (operation) => {
    const core = server!.core.accessor;
    await core.get(ISessionIndex).prepare();
    const manager = core.get(ISessionManager);
    const source = await manager.create({ sessionId: 'lock-check-source', workDir: home! });
    const targetId = 'lock-check-target';
    const targetDir = join(dirname(source.accessor.get(ISessionContext).sessionDir), targetId);
    const storage = core.get(IFileSystemStorageService);
    const acquireLock = storage.acquireLock.bind(storage);
    const released = vi.fn();
    const locking = vi.spyOn(storage, 'acquireLock').mockImplementation(async (scope, key, options) => {
      const lock = await acquireLock(scope, key, options);
      if (options?.owner?.['sessionId'] === targetId) {
        const release = lock.release.bind(lock);
        vi.spyOn(lock, 'release').mockImplementation(async () => {
          await release();
          released();
        });
        await mkdir(targetDir, { recursive: true });
        await writeFile(join(targetDir, 'saved-history.txt'), 'Existing target history');
      }
      return lock;
    });
    const remove = vi.spyOn(core.get(ISessionIndex), 'remove');
    try {
      const attempt = operation === 'create'
        ? manager.create({ sessionId: targetId, workDir: home! })
        : manager.fork({ sourceSessionId: source.id, newSessionId: targetId });
      await expect(attempt).rejects.toMatchObject({ code: ErrorCodes.SESSION_ALREADY_EXISTS });
      expect(await readFile(join(targetDir, 'saved-history.txt'), 'utf8')).toBe('Existing target history');
      expect(remove).not.toHaveBeenCalled();
      expect(released).toHaveBeenCalledOnce();
      expect(manager.get(targetId)).toBeUndefined();
      expect(manager.get(source.id)).toBe(source);
    } finally {
      locking.mockRestore();
    }
  });

  it('keeps point reads authoritative when the read model cannot open', async () => {
    await (server as RunningServer).core.accessor.get(ISessionIndex).prepare();
    const created = await postJson<SessionWire>('/api/sessions', {
      metadata: { cwd: home as string },
    });
    expect(created.body.code).toBe(0);
    const id = created.body.data.id;

    await (server as RunningServer).close();
    server = undefined;
    await rm(join(home as string, 'cache', SQLITE_QUERY_STORE_SUBDIR), { recursive: true, force: true });
    await writeFile(join(home as string, 'cache', SQLITE_QUERY_STORE_SUBDIR), 'sabotage', 'utf8');

    ({ server, base } = await startSessionServer(home!));

    await vi.waitFor(async () => {
      const status = await getJson<{ state: string; reason?: string; degradedCount: number }>(
        '/api/debug/sessionIndex/status',
      );
      expect(status.body.data.state).toBe('degraded');
      expect(status.body.data.degradedCount).toBeGreaterThan(0);
    }, { timeout: 10_000 });

    const listed = await getJson<null>('/api/sessions');
    expect(listed.body.code).toBe(40939);
    const workspaces = await getJson<null>('/api/workspaces');
    expect(workspaces.body.code).toBe(40939);
    const fetched = await getJson<{ id: string }>(`/api/sessions/${id}`);
    expect(fetched.body.code).toBe(0);
    expect(fetched.body.data.id).toBe(id);
  });

  it('restores and deletes archived cold sessions without materializing live session scopes', async () => {
    const created = await postJson<SessionWire>('/api/sessions', {
      metadata: { cwd: home as string },
    });
    expect(created.body.code).toBe(0);
    const id = created.body.data.id;
    const archived = await postJson<{ archived: boolean }>(`/api/sessions/${id}:archive`, {});
    expect(archived.body.code).toBe(0);

    await (server as RunningServer).close();
    server = await startServer({
      hostIdentity: TEST_HOST_IDENTITY,
      host: '127.0.0.1',
      port: 0,
      homeDir: home,
      logLevel: 'silent',
    });
    base = `http://127.0.0.1:${server.port}`;
    const manager = server.core.accessor.get(ISessionManager);
    expect(manager.get(id)).toBeUndefined();

    const restored = await postJson<SessionWire>(`/api/sessions/${id}:restore`, {});
    expect(restored.body.code).toBe(0);
    expect(restored.body.data.archived).toBe(false);
    expect(manager.get(id)).toBeUndefined();

    const rearchived = await postJson<{ archived: boolean }>(`/api/sessions/${id}:archive`, {});
    expect(rearchived.body.code).toBe(0);
    expect(manager.get(id)).toBeUndefined();

    const deleted = await postJson<import('@kiki/protocol').DeleteArchivedSessionsResponse>(`/api/sessions/${id}:delete-archived`, {});
    expect(deleted.body.code).toBe(0);
    expect(deleted.body.data.deleted_ids).toContain(id);
    expect(deleted.body.data.failed).toEqual([]);
    expect(await server.core.accessor.get(ISessionIndex).get(id)).toBeUndefined();
  });

  it('uses authoritative get for caller-supplied sessionIds and creation_id probes while keeping generated UUIDs sweep-free', async () => {
    const running = server as RunningServer;
    const index = running.core.accessor.get(ISessionIndex);
    const manager = running.core.accessor.get(ISessionManager);
    const storage = running.core.accessor.get(IFileSystemStorageService);
    await index.prepare();
    await manager.create({ workDir: home as string });

    const listSpy = vi.spyOn(storage, 'list');
    try {
      const fresh = await manager.create({ workDir: home as string });
      expect(fresh.id).toMatch(/^session_/);
      expect(listSpy.mock.calls.filter(([scope]) => scope === 'sessions')).toHaveLength(0);
    } finally {
      listSpy.mockRestore();
    }

    const seedUnindexedSession = async (sessionId: string) => {
      const metaDir = join(home as string, 'sessions', 'unindexed-other-ws', sessionId, 'session-meta');
      await mkdir(metaDir, { recursive: true });
      await writeFile(
        join(metaDir, 'state.json'),
        JSON.stringify({
          schemaVersion: 1,
          id: sessionId,
          createdAt: 1_000,
          updatedAt: 2_000,
          agents: {},
        }),
        'utf8',
      );
    };

    const directLegacyId = 'legacy-unindexed-caller-id';
    await seedUnindexedSession(directLegacyId);
    await expect(
      manager.create({ sessionId: directLegacyId, workDir: home as string }),
    ).rejects.toMatchObject({ code: ErrorCodes.SESSION_ALREADY_EXISTS });

    const creationUuid = '22222222-2222-4222-8222-222222222222';
    await seedUnindexedSession(`session_${creationUuid}`);
    const conflict = await postJson<null>('/api/sessions', {
      creation_id: creationUuid,
      metadata: { cwd: home as string },
    });
    expect(conflict.body.code).not.toBe(0);
    expect(conflict.body.details).toMatchObject({
      creation_id: creationUuid,
      reason: 'session_id_exists',
    });
  });

  it('returns consistent attention_cursor on create, list, get, fork, and cold reads without advancing on metadata updates', async () => {
    const running = server as RunningServer;
    const created = await postJson<SessionWire>('/api/sessions', {
      title: 'Attention Check',
      metadata: { cwd: home as string },
    });
    expect(created.body.code).toBe(0);
    const id = created.body.data.id;
    expect(created.body.data.attention_cursor).toEqual({
      epoch: expect.stringMatching(/^ep_/),
      seq: 0,
    });
    const epoch = created.body.data.attention_cursor!.epoch;

    const live = getLiveSessionById(running.core.accessor, id)!;
    const main = await ensureMainAgent(live);
    const bus = main.accessor.get(IEventBus);
    bus.publish({ type: 'turn.started', turnId: 1 } as unknown as Event2<any>);
    bus.publish({ type: 'turn.ended', turnId: 1, reason: 'completed' } as unknown as Event2<any>);

    const pointLive = await getJson<SessionWire>(`/api/sessions/${id}`);
    expect(pointLive.body.code).toBe(0);
    const turn1AttentionSeq = pointLive.body.data.attention_cursor?.seq ?? 0;
    expect(pointLive.body.data.attention_cursor).toEqual({ epoch, seq: turn1AttentionSeq });
    expect(turn1AttentionSeq).toBeGreaterThan(0);

    const updated = await postJson<SessionWire>(`/api/sessions/${id}/profile`, {
      title: 'Attention Check Renamed',
    });
    expect(updated.body.code).toBe(0);
    expect(updated.body.data.attention_cursor).toEqual({ epoch, seq: turn1AttentionSeq });

    const listedLive = await getJson<{ items: SessionWire[] }>('/api/sessions');
    expect(listedLive.body.code).toBe(0);
    const listedRow = listedLive.body.data.items.find((item) => item.id === id);
    expect(listedRow?.attention_cursor).toEqual({ epoch, seq: turn1AttentionSeq });

    const forked = await postJson<SessionWire>(`/api/sessions/${id}:fork`, { title: 'Forked Attention' });
    expect(forked.body.code).toBe(0);
    expect(forked.body.data.attention_cursor).toEqual({
      epoch: expect.stringMatching(/^ep_/),
      seq: 0,
    });

    await closeSessionById(running.core.accessor, id);
    const pointCold = await getJson<SessionWire>(`/api/sessions/${id}`);
    expect(pointCold.body.code).toBe(0);
    expect(pointCold.body.data.attention_cursor).toEqual({ epoch, seq: turn1AttentionSeq });

    const listedCold = await getJson<{ items: SessionWire[] }>('/api/sessions');
    expect(listedCold.body.code).toBe(0);
    const coldRow = listedCold.body.data.items.find((item) => item.id === id);
    expect(coldRow?.attention_cursor).toEqual({ epoch, seq: turn1AttentionSeq });
  });
});
