import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { Klient } from '@kiki/klient';
import { createRebindableKlient, type HttpSocketDiagnostic } from '@kiki/klient/http';
import type {
  AntigravityLoginOutcomeResponse,
  AntigravityLoginRequest,
  AntigravityLoginStartResponse,
  AntigravityStatusResponse,
  ApprovalResolveRequest,
  ApprovalResolveResult,
  CreateSessionBranchRequest,
  CreateSessionBranchResponse,
  DiscardSessionBranchRequest,
  DiscardSessionBranchResponse,
  ExecutorModelCatalogResponse,
  FoldSessionBranchRequest,
  FoldSessionBranchResponse,
  GoalSnapshot,
  ListExecutorsResponse,
  ListModelsResponse,
  ListNamedAgentProfilesResponse,
  MessageContent,
  PromptAbortResponse,
  TurnAbortResponse,
  PromptMoveRequest,
  PromptMoveResult,
  PromptReplaceRequest,
  PromptReplaceResult,
  PromptSteerResult,
  PromptSubmission,
  PromptSubmitResult,
  PromptTimingRequest,
  PromptTimingResult,
  QuestionDismissResult,
  QuestionResolveRequest,
  QuestionResolveResult,
  PersonaSummary,
  Session,
  SessionStatusResponse,
  SetSessionBranchToolsLockRequest,
  SetSessionBranchToolsLockResponse,
  UpdateSessionProfileRequest,
} from '@kiki/protocol';

import {
  API_CODES,
  ApiError,
  type EditMessageRequest,
  type KikiForkSessionRequest,
  type RegenerateMessageRequest,
  type SessionTransport,
} from '@kiki/session-core/transport';

import { createSessionTransport } from '@kiki/session-core/session/klientTransport';
import type { DaemonConnection } from './discovery';

interface Envelope<T> {
  readonly code: number;
  readonly msg: string;
  readonly data: T;
  readonly request_id?: string;
}

export interface SessionAccessConfig {
  readonly version?: number;
  readonly enabled: boolean;
  readonly terminal_handoff: boolean;
  readonly terminal_control?: boolean;
  readonly server_id: string;
}

export interface SessionAccessPresence {
  readonly ready: Promise<void>;
  readonly closed: Promise<void>;
  close(): void;
}

export interface DaemonClientOptions extends DaemonConnection {
  readonly fetch?: typeof fetch;
  readonly WebSocket?: typeof WebSocket;
  readonly klient?: Klient;
  readonly onSocketDiagnostic?: (event: HttpSocketDiagnostic) => void;
}

export interface DaemonSessionSummary {
  readonly id: string;
  readonly title: string | undefined;
  readonly lastPrompt: string | undefined;
  readonly cwd: string;
  readonly updatedAt: number;
  readonly custom: Readonly<Record<string, unknown>>;
}

export interface DaemonSessionPage {
  readonly items: readonly DaemonSessionSummary[];
  readonly nextCursor: string | undefined;
}

export type DaemonPersonaSummary = PersonaSummary;

interface PersonaSessionCreateInput {
  readonly workDir: string;
  readonly ephemeral?: boolean;
  readonly additionalDirs?: readonly string[];
  readonly title?: string;
  readonly persona?: string;
}

export class DaemonClient implements SessionTransport {
  readonly klient: Klient;
  readonly sessions = createSessionTransport({ session: (id) => this.klient.session(id) });
  private url: string;
  private token: string;
  private readonly rebindKlient?: (connection: { endpoint: string; token: string }) => void;
  private readonly fetchImpl: typeof fetch;
  private readonly hasCustomFetch: boolean;

  constructor(options: DaemonClientOptions) {
    this.url = options.url.replace(/\/$/u, '');
    this.token = options.token;
    this.fetchImpl = options.fetch ?? fetch;
    this.hasCustomFetch = options.fetch !== undefined;
    if (options.klient !== undefined) {
      this.klient = options.klient;
    } else {
      const transport = createRebindableKlient({
        endpoint: this.url,
        token: this.token,
        WebSocket: options.WebSocket,
        fetch: options.fetch,
        onSocketDiagnostic: options.onSocketDiagnostic,
      });
      this.klient = transport.klient;
      this.rebindKlient = transport.rebind;
    }
  }

  rebind(connection: DaemonConnection): void {
    if (this.rebindKlient === undefined) throw new Error('This client does not support daemon replacement');
    this.url = connection.url.replace(/\/$/u, '');
    this.token = connection.token;
    this.rebindKlient({ endpoint: this.url, token: this.token });
  }

  async listSessions(limit = 50, before?: string): Promise<DaemonSessionPage> {
    const page = await this.klient.global.sessions.list({ limit, before, includeArchived: false });
    return {
      items: page.items.map((session) => ({
        id: session.id,
        title: session.title,
        lastPrompt: session.lastPrompt,
        cwd: session.cwd ?? '',
        updatedAt: session.updatedAt,
        custom: session.custom ?? {},
      })),
      nextCursor: page.nextCursor,
    };
  }

  async createSession(input: PersonaSessionCreateInput): Promise<{ readonly id: string }> {
    return this.klient.global.sessions.create(input);
  }

  listPersonas(): Promise<readonly DaemonPersonaSummary[]> {
    return this.klient.global.personas.list();
  }

  endEphemeralSession(sessionId: string): Promise<{ ended: true }> {
    return this.request('POST', `/sessions/${encodeURIComponent(sessionId)}/ephemeral/end`, {});
  }

  listModels(): Promise<ListModelsResponse> {
    return this.request('GET', '/models');
  }

  listExecutors(): Promise<ListExecutorsResponse> {
    return this.request('GET', '/executors');
  }

  getExecutorModels(executorId: string): Promise<ExecutorModelCatalogResponse> {
    return this.request('GET', `/executors/${encodeURIComponent(executorId)}/models`);
  }

  getAntigravityBinaries(options?: {
    readonly instance_id?: string;
    readonly check_updates?: boolean;
    readonly refresh_models?: boolean;
  }): Promise<AntigravityStatusResponse> {
    return this.request('GET', '/executors/antigravity-acp/binaries', undefined, {
      instance_id: options?.instance_id,
      check_updates: options?.check_updates === undefined ? undefined : String(options.check_updates),
      refresh_models: options?.refresh_models === undefined ? undefined : String(options.refresh_models),
    });
  }

  startAntigravityLogin(body: AntigravityLoginRequest): Promise<AntigravityLoginStartResponse> {
    return this.request('POST', '/executors/antigravity-acp/login/start', body);
  }

  completeAntigravityLogin(body: {
    readonly handle: string;
    readonly code_or_url?: string;
    readonly redirect_url?: string;
    readonly instance_id?: string;
  }): Promise<AntigravityLoginOutcomeResponse> {
    return this.request('POST', '/executors/antigravity-acp/login/complete', body);
  }

  cancelAntigravityLogin(handle: string, instanceId?: string): Promise<{ readonly cancelled: true }> {
    return this.request(
      'POST',
      '/executors/antigravity-acp/login/cancel',
      instanceId === undefined ? { handle } : { handle, instance_id: instanceId },
    );
  }

  logoutAntigravity(instanceId?: string): Promise<{ readonly signed_out: true }> {
    return this.request(
      'POST',
      '/executors/antigravity-acp/logout',
      instanceId === undefined ? {} : { instance_id: instanceId },
    );
  }

  listAgentProfiles(workspaceId?: string): Promise<ListNamedAgentProfilesResponse> {
    return this.request('GET', '/agents', undefined, workspaceId === undefined
      ? { expand: 'true' }
      : { workspace_id: workspaceId, effective: 'true' });
  }

  listSkills(sessionId: string): Promise<{
    readonly skills: readonly {
      readonly name: string;
      readonly description: string;
      readonly source: 'project' | 'user' | 'extra' | 'builtin';
      readonly path: string;
      readonly type?: string;
      readonly prompt_command?: boolean;
      readonly argument_hint?: string;
    }[];
  }> {
    return this.request('GET', `/sessions/${encodeURIComponent(sessionId)}/skills`);
  }

  activateSkill(
    sessionId: string,
    name: string,
    args?: string,
    attachments?: readonly MessageContent[],
  ): Promise<{ readonly activated: true; readonly skill_name: string }> {
    return this.request(
      'POST',
      `/sessions/${encodeURIComponent(sessionId)}/skills/${encodeURIComponent(name)}:activate`,
      { args, attachments },
    );
  }

  updateSessionProfile(sessionId: string, body: UpdateSessionProfileRequest): Promise<Session> {
    return this.request('POST', `/sessions/${encodeURIComponent(sessionId)}/profile`, body);
  }

  setModel(sessionId: string, model: string, thinking?: string): Promise<Session> {
    return this.updateSessionProfile(sessionId, { agent_config: { model, thinking } });
  }

  setPermission(sessionId: string, mode: 'manual' | 'auto' | 'review' | 'yolo'): Promise<Session> {
    return this.updateSessionProfile(sessionId, { agent_config: { permission_mode: mode } });
  }

  setProfile(sessionId: string, profile: string): Promise<Session> {
    return this.updateSessionProfile(sessionId, { agent_config: { profile } });
  }

  setThinking(sessionId: string, thinking: string): Promise<Session> {
    return this.updateSessionProfile(sessionId, { agent_config: { thinking } });
  }

  setPlanMode(sessionId: string, planMode: boolean): Promise<Session> {
    return this.updateSessionProfile(sessionId, { agent_config: { plan_mode: planMode } });
  }

  setTitle(sessionId: string, title: string): Promise<Session> {
    return this.updateSessionProfile(sessionId, { title });
  }

  runShellCommand(sessionId: string, command: string) {
    return this.klient.session(sessionId).agent('main').runShellCommand({ command });
  }

  listAgents(sessionId: string) {
    return this.klient.session(sessionId).agents();
  }

  getSession(sessionId: string): Promise<Session> {
    return this.sessions.getSession(sessionId);
  }

  getSessionStatus(sessionId: string): Promise<SessionStatusResponse> {
    return this.request('GET', `/sessions/${encodeURIComponent(sessionId)}/status`);
  }

  getGoal(sessionId: string): Promise<GoalSnapshot | null> {
    return this.request('GET', `/sessions/${encodeURIComponent(sessionId)}/goal`);
  }

  getSessionAccess(): Promise<SessionAccessConfig> {
    return this.request('GET', '/session-access');
  }

  requestSessionAccessTicket(session_id: string, challenge: string, holder_id: string): Promise<{ ticket: string }> {
    return this.request('POST', '/session-access/tickets', { session_id, challenge, holder_id });
  }

  releaseSessionAccess(holder_id: string, session_id?: string, signal?: AbortSignal): Promise<{ revoked: number }> {
    return this.request('POST', '/session-access/release', { holder_id, session_id }, undefined, undefined, signal);
  }

  openSessionAccessPresence(holderId: string): SessionAccessPresence {
    const controller = new AbortController();
    let markReady!: () => void;
    let rejectReady!: (error: unknown) => void;
    let readySettled = false;
    const ready = new Promise<void>((resolve, reject) => {
      markReady = () => {
        if (readySettled) return;
        readySettled = true;
        resolve();
      };
      rejectReady = (error: unknown) => {
        if (readySettled) return;
        readySettled = true;
        reject(error);
      };
    });
    const endpoint = `${this.url}/api/session-access/holders/${encodeURIComponent(holderId)}/presence`;
    const headers = { Accept: 'text/event-stream', Authorization: `Bearer ${this.token}` };
    const consumeSseChunk = (buffer: string, chunk: string): string => {
      let next = buffer + chunk.replaceAll('\r\n', '\n');
      let end: number;
      while ((end = next.indexOf('\n\n')) !== -1) {
        const event = next.slice(0, end);
        next = next.slice(end + 2);
        const lines = event.split('\n').filter((line) => line.length > 0 && !line.startsWith(':'));
        if (lines.includes('event: ready')) markReady();
      }
      return next;
    };

    const closed = (this.hasCustomFetch
      ? (async () => {
          const response = await this.fetchImpl(endpoint, { headers, signal: controller.signal });
          if (!response.ok) {
            const envelope = await response.json() as Envelope<unknown>;
            throw new ApiError({ ...envelope, reason: response.status === 403 ? envelope.msg : undefined });
          }
          if (response.body === null) throw new Error('Session hand-off presence refused');
          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let buffer = '';
          try {
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              buffer = consumeSseChunk(buffer, decoder.decode(value, { stream: true }));
            }
            throw new Error('Session hand-off presence closed');
          } finally {
            reader.releaseLock();
          }
        })()
      : new Promise<void>((resolve, reject) => {
          const target = new URL(endpoint);
          const requestFn = target.protocol === 'https:' ? httpsRequest : httpRequest;
          const req = requestFn(target, { method: 'GET', headers });
          req.setTimeout(0);
          let settled = false;
          const finish = (error?: unknown) => {
            if (settled) return;
            settled = true;
            clearTimeout(headersTimer);
            controller.signal.removeEventListener('abort', onAbort);
            if (error === undefined) resolve();
            else reject(error);
          };
          const headersTimer = setTimeout(() => {
            req.destroy(new Error('Session hand-off presence headers timeout'));
          }, 30_000);
          headersTimer.unref();
          const onAbort = () => {
            req.destroy();
            finish(new DOMException('The operation was aborted.', 'AbortError'));
          };
          if (controller.signal.aborted) {
            onAbort();
            return;
          }
          controller.signal.addEventListener('abort', onAbort, { once: true });
          req.on('error', (error) => finish(error));
          req.on('response', (res) => {
            clearTimeout(headersTimer);
            res.setTimeout(0);
            const status = res.statusCode ?? 0;
            if (status < 200 || status >= 300) {
              const chunks: Buffer[] = [];
              res.on('data', (chunk: Buffer | string) => {
                chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
              });
              res.on('error', (error) => finish(error));
              res.on('end', () => {
                const raw = Buffer.concat(chunks).toString('utf8');
                try {
                  const envelope = JSON.parse(raw) as Envelope<unknown>;
                  finish(new ApiError({ ...envelope, reason: status === 403 ? envelope.msg : undefined }));
                } catch {
                  finish(new Error(`Session hand-off presence failed with status ${String(status)}`));
                }
              });
              return;
            }
            const decoder = new TextDecoder();
            let buffer = '';
            res.on('data', (chunk: Buffer | string) => {
              const text = typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
              buffer = consumeSseChunk(buffer, text);
            });
            res.on('error', (error) => finish(error));
            res.on('end', () => finish(new Error('Session hand-off presence closed')));
            res.on('close', () => finish(new Error('Session hand-off presence closed')));
          });
          req.end();
        })
    ).catch((error: unknown) => { rejectReady(error); });
    return { ready, closed, close: () => controller.abort() };
  }

  renewServerLease(leaseId?: string): Promise<{
    readonly lease_id: string;
    readonly expires_at: number;
  }> {
    return this.request('POST', '/leases', { lease_id: leaseId });
  }

  updateSessionSourceOverlay(
    sessionId: string,
    body: {
      readonly lease_id: string;
      readonly agent_files: readonly string[];
      readonly skill_dirs: readonly string[];
    },
  ): Promise<{ readonly profiles: number; readonly skills: number }> {
    return this.request('POST', `/sessions/${encodeURIComponent(sessionId)}/source-overlay`, body);
  }

  submitPrompt(sessionId: string, body: PromptSubmission): Promise<PromptSubmitResult> {
    return this.sessions.submitPrompt(sessionId, body);
  }

  listDurableIngress(sessionId: string, options?: { readonly agentId?: string; readonly cursor?: string }) {
    return this.klient.rest!.sessions.listPrompts(sessionId, {
      admission: 'durable', agent_id: options?.agentId, cursor: options?.cursor,
    });
  }

  getDurableIngress(sessionId: string, promptId: string, agentId?: string) {
    return this.klient.rest!.sessions.getPrompt(sessionId, promptId, { admission: 'durable', agent_id: agentId });
  }

  editMessage(sessionId: string, messageId: string, body: EditMessageRequest): Promise<PromptSubmitResult> {
    return this.sessions.editMessage(sessionId, messageId, body);
  }

  regenerateMessage(sessionId: string, messageId: string, body: RegenerateMessageRequest): Promise<PromptSubmitResult> {
    return this.sessions.regenerateMessage(sessionId, messageId, body);
  }

  forkSession(sessionId: string, body: KikiForkSessionRequest): Promise<Session> {
    return this.sessions.forkSession(sessionId, body);
  }

  createBranch(sessionId: string, body: CreateSessionBranchRequest = {}): Promise<CreateSessionBranchResponse> {
    return this.sessions.createBranch!(sessionId, body);
  }

  foldBranch(sessionId: string, body: FoldSessionBranchRequest): Promise<FoldSessionBranchResponse> {
    return this.sessions.foldBranch!(sessionId, body);
  }

  discardBranch(sessionId: string, body: DiscardSessionBranchRequest): Promise<DiscardSessionBranchResponse> {
    return this.sessions.discardBranch!(sessionId, body);
  }

  setBranchToolsLock(sessionId: string, body: SetSessionBranchToolsLockRequest): Promise<SetSessionBranchToolsLockResponse> {
    return this.sessions.setBranchToolsLock!(sessionId, body);
  }

  undoSession(sessionId: string, count = 1): Promise<unknown> {
    const safeCount = Math.max(1, Math.trunc(count));
    return this.request('POST', `/sessions/${encodeURIComponent(sessionId)}:undo`, { count: safeCount });
  }

  abortPrompt(sessionId: string, promptId: string, agentId?: string, queuedOnly?: boolean): Promise<PromptAbortResponse> {
    return this.sessions.abortPrompt(sessionId, promptId, agentId, queuedOnly);
  }

  abortTurn(sessionId: string, turnId: number): Promise<TurnAbortResponse> {
    return this.sessions.abortTurn(sessionId, turnId);
  }

  movePrompt(sessionId: string, promptId: string, body: PromptMoveRequest): Promise<PromptMoveResult> {
    return this.sessions.movePrompt(sessionId, promptId, body);
  }

  replacePrompt(sessionId: string, promptId: string, body: PromptReplaceRequest): Promise<PromptReplaceResult> {
    return this.sessions.replacePrompt(sessionId, promptId, body);
  }

  timingPrompt(sessionId: string, promptId: string, body: PromptTimingRequest): Promise<PromptTimingResult> {
    return this.sessions.timingPrompt(sessionId, promptId, body);
  }

  steerPrompt(sessionId: string, promptId: string): Promise<PromptSteerResult> {
    return this.sessions.steerPrompt(sessionId, promptId);
  }

  resolveApproval(sessionId: string, approvalId: string, body: ApprovalResolveRequest): Promise<ApprovalResolveResult> {
    return this.sessions.resolveApproval(sessionId, approvalId, body);
  }

  resolveQuestion(sessionId: string, questionId: string, body: QuestionResolveRequest): Promise<QuestionResolveResult> {
    return this.sessions.resolveQuestion(sessionId, questionId, body);
  }

  dismissQuestion(sessionId: string, questionId: string): Promise<QuestionDismissResult> {
    return this.sessions.dismissQuestion(sessionId, questionId);
  }

  cancelTask(sessionId: string, taskId: string): Promise<{ cancelled: boolean }> {
    return this.sessions.cancelTask(sessionId, taskId);
  }

  close(): Promise<void> {
    return this.klient.close();
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    query?: Record<string, string | number | undefined>,
    okCodes: readonly number[] = [API_CODES.SUCCESS],
    signal?: AbortSignal,
  ): Promise<T> {
    const url = new URL(`${this.url}/api${path}`);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    const headers: Record<string, string> = {
      Accept: 'application/json',
      Authorization: `Bearer ${this.token}`,
    };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await this.fetchImpl(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
    const envelope = (await response.json()) as Envelope<T>;
    if (!okCodes.includes(envelope.code)) throw new ApiError({ ...envelope, reason: response.status === 403 ? envelope.msg : undefined });
    return envelope.data;
  }
}
