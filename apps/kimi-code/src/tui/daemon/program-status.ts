import { randomBytes } from 'node:crypto';
import { ApiError } from '@kiki/session-core/transport';
import type { SessionViewState } from '@kiki/session-core/session/transcript/types';
import { ProgramStatusReporter, type ProgramStatusReport } from '#/tui/utils/program-status';
import { TERMINAL_FOCUS_IN, TERMINAL_FOCUS_OUT } from '#/tui/constant/terminal';
import { PROGRAM_STATUS_PRESENCE_RETRY_MS, PROGRAM_STATUS_PRESENCE_RETRY_MAX_MS } from '#/tui/constant/program-status';
import type { DaemonClient, SessionAccessConfig, SessionAccessPresence } from './client';
import type { DaemonConnection } from './discovery';

const holderId = randomBytes(16).toString('base64url');

export class DaemonProgramStatus {
  readonly reporter: ProgramStatusReporter;
  private port: string | undefined;
  private attachedTurn = false;
  private config: SessionAccessConfig | undefined;
  private configRequest = 0;
  private presence: SessionAccessPresence | undefined;
  private presenceUsed = false;
  private presenceHadReady = false;
  private presenceRetry: ReturnType<typeof setTimeout> | undefined;
  private presenceFailures = 0;
  private sessionId: string | undefined;
  private sessionGeneration = 0;
  private sessionSwitch = Promise.resolve();
  private pendingSwitches = 0;
  private view: SessionViewState | undefined;
  private done = false;
  private authRequired: string | undefined;
  private stopped = false;
  private teardown: Promise<void> | undefined;

  constructor(
    private readonly client: Pick<DaemonClient, 'getSessionAccess' | 'openSessionAccessPresence' | 'requestSessionAccessTicket' | 'releaseSessionAccess'>,
    connection: DaemonConnection,
    write: (sequence: string) => void,
    private readonly focused: () => boolean,
    private readonly ephemeral: (sessionId: string) => boolean,
    private readonly env: NodeJS.ProcessEnv = process.env,
    reporter?: ProgramStatusReporter,
  ) {
    this.setConnection(connection);
    this.reporter = reporter ?? new ProgramStatusReporter(write, (challenge) => this.ticket(challenge), Date.now, () => this.canRequestTicket());
    this.reporter.setTicketHandler((challenge) => this.ticket(challenge), () => this.canRequestTicket());
  }

  private setConnection(connection: DaemonConnection): void {
    const url = new URL(connection.url);
    const local = connection.localOwner === true && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
      && !this.env['SSH_CONNECTION'] && !this.env['SSH_TTY'] && !this.env['SSH_CLIENT'];
    this.port = local ? url.port || (url.protocol === 'https:' ? '443' : '80') : undefined;
  }

  async reconnect(connection: DaemonConnection): Promise<void> {
    this.sessionGeneration += 1;
    this.reporter.discardQueuedTicket();
    this.closePresence();
    this.setConnection(connection);
    await this.refreshConfig();
  }

  start(): void {
    this.reporter.start();
    void this.refreshConfig();
  }

  input(data: string): ReturnType<ProgramStatusReporter['handleInput']> {
    const result = this.reporter.handleInput(data);
    if (result !== undefined && 'consume' in result) return result;
    const input = result?.data ?? data;
    if (input !== TERMINAL_FOCUS_OUT) {
      this.done = false;
      if (input === TERMINAL_FOCUS_IN || this.view !== undefined) this.report();
    }
    return result;
  }

  switchSession(sessionId: string): Promise<void> {
    this.sessionGeneration += 1;
    this.reporter.discardQueuedTicket();
    this.pendingSwitches += 1;
    const operation = this.sessionSwitch.then(async () => {
      if (this.presenceUsed && this.config?.enabled !== false && this.sessionId !== undefined) {
        try {
          await this.client.releaseSessionAccess(holderId, this.sessionId, AbortSignal.timeout(500));
        } catch {
          this.closePresence();
        }
      }
      this.sessionId = sessionId;
      this.view = undefined;
      this.attachedTurn = false;
      this.done = false;
      this.authRequired = undefined;
    }).finally(() => { this.pendingSwitches -= 1; });
    this.sessionSwitch = operation.catch(() => {});
    return operation;
  }

  update(view: SessionViewState): void {
    if (this.pendingSwitches > 0 || (this.sessionId !== undefined && view.sessionId !== this.sessionId)) return;
    const wasBusy = this.view?.busy === true;
    const completed = view.turnTail?.state === 'completed' && view.turnTail.turnId !== this.view?.turnTail?.turnId;
    if (view.busy || (this.view?.transcriptReady === true && view.turnTail !== undefined && view.turnTail.turnId !== this.view.turnTail?.turnId)) this.attachedTurn = true;
    if (wasBusy && !view.busy) this.done = completed && !this.focused();
    if (view.busy) {
      this.done = false;
      if (!wasBusy) this.authRequired = undefined;
    }
    this.view = view;
    this.report();
  }

  requireAuth(message: string | undefined): void {
    this.authRequired = message;
    this.report();
  }

  dispose(): Promise<void> {
    this.teardown ??= this.finishDispose();
    return this.teardown;
  }

  private async finishDispose(): Promise<void> {
    this.stopped = true;
    this.presenceHadReady = false;
    clearTimeout(this.presenceRetry);
    this.presenceRetry = undefined;
    if (this.presenceUsed) {
      await this.client.releaseSessionAccess(holderId, undefined, AbortSignal.timeout(500)).catch(() => {});
    }
    this.closePresence();
    this.reporter.clear();
  }

  async refreshConfig(): Promise<void> {
    const request = ++this.configRequest;
    if (this.port === undefined || this.stopped) return;
    const previous = this.config;
    const config = await this.client.getSessionAccess().catch(() => undefined);
    if (this.stopped || request !== this.configRequest) return;
    this.config = config;
    const changed = previous?.server_id !== config?.server_id || previous?.enabled !== config?.enabled || previous?.terminal_handoff !== config?.terminal_handoff;
    if (changed) {
      this.sessionGeneration += 1;
      this.reporter.discardQueuedTicket();
      this.closePresence();
    }
    if (this.presenceUsed && this.enabled() && this.presence === undefined) this.openPresence();
    this.report();
  }

  private enabled(): boolean {
    return this.port !== undefined && this.config?.enabled === true && this.config.terminal_handoff;
  }

  private canRequestTicket(): boolean {
    return !this.stopped && this.pendingSwitches === 0 && this.enabled() && this.sessionId !== undefined
      && this.view?.sessionId === this.sessionId && this.view.loaded && !this.ephemeral(this.sessionId) && this.view.session?.ephemeral !== true;
  }

  private report(force = false): void {
    if (this.pendingSwitches > 0) return;
    const view = this.view;
    const approval = view?.blocks.find((block) => block.kind === 'approval' && block.resolution === undefined);
    const question = view?.blocks.find((block) => block.kind === 'question' && block.outcome === undefined);
    let status: ProgramStatusReport;
    if (approval?.kind === 'approval' || view?.pendingInteraction === 'approval') {
      status = { state: 'blocked', kind: 'permission', msg: approval?.kind === 'approval' ? `${approval.request.tool_name} · ${approval.request.action.replace(/^Running:\s*/iu, '')}` : 'Permission approval required' };
    } else if (question?.kind === 'question' || view?.pendingInteraction === 'question') {
      status = { state: 'blocked', kind: 'question', msg: question?.kind === 'question' ? question.request.questions.map((item) => item.question).join(' ') : 'Answer a question to continue' };
    } else if (this.authRequired !== undefined) {
      status = { state: 'blocked', kind: 'auth', msg: this.authRequired };
    } else if (view?.busy) {
      status = { state: 'working' };
    } else if (this.attachedTurn && view?.turnTail?.state === 'failed') {
      status = { state: 'error', msg: view.turnTail?.error ?? 'Turn failed' };
    } else {
      status = { state: this.done ? 'done' : 'idle' };
    }
    this.reporter.update({
      ...status,
      title: view?.session?.title ?? undefined,
      ephemeral: this.sessionId !== undefined && (this.ephemeral(this.sessionId) || view?.session?.ephemeral === true),
      handoff: this.enabled() ? {
        session: this.sessionId !== undefined && !this.ephemeral(this.sessionId) && view?.session?.ephemeral !== true ? this.sessionId : undefined,
        port: this.port!,
        server: this.config!.server_id,
      } : undefined,
    }, force);
  }

  private closePresence(): void {
    clearTimeout(this.presenceRetry);
    this.presenceRetry = undefined;
    const presence = this.presence;
    this.presence = undefined;
    presence?.close();
  }

  private openPresence(): SessionAccessPresence {
    clearTimeout(this.presenceRetry);
    this.presenceRetry = undefined;
    this.presenceUsed = true;
    const presence = this.client.openSessionAccessPresence(holderId);
    this.presence = presence;
    void presence.ready.then(() => {
      if (this.presence !== presence || this.stopped) return;
      const reconnected = this.presenceHadReady;
      this.presenceHadReady = true;
      this.presenceFailures = 0;
      if (reconnected) this.report(true);
    }, (error) => {
      if (this.presence === presence && error instanceof ApiError && error.reason === 'session_access_disabled') void this.refreshConfig();
    });
    void presence.closed.then(() => {
      if (this.presence !== presence) return;
      this.presence = undefined;
      if (this.stopped || !this.enabled()) return;
      const delay = Math.min(PROGRAM_STATUS_PRESENCE_RETRY_MAX_MS, PROGRAM_STATUS_PRESENCE_RETRY_MS * 2 ** this.presenceFailures++);
      this.presenceRetry = setTimeout(() => { this.openPresence(); }, delay);
      this.presenceRetry.unref();
    });
    return presence;
  }

  private async ticket(challenge: string): Promise<string | undefined> {
    const sessionId = this.sessionId;
    const generation = this.sessionGeneration;
    if (!this.canRequestTicket() || sessionId === undefined) return undefined;
    const presence = this.presence ?? this.openPresence();
    await presence.ready;
    if (this.stopped || this.sessionGeneration !== generation || !this.enabled()) return undefined;
    let ticket: string;
    try {
      ({ ticket } = await this.client.requestSessionAccessTicket(sessionId, challenge, holderId));
    } catch (error) {
      if (error instanceof ApiError && error.reason === 'session_access_disabled') await this.refreshConfig();
      throw error;
    }
    if (this.stopped || this.sessionGeneration !== generation || !this.enabled()) {
      await this.client.releaseSessionAccess(holderId, sessionId, AbortSignal.timeout(500)).catch(() => {});
      return undefined;
    }
    return ticket;
  }
}
