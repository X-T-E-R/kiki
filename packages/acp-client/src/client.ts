import { Readable, Transform, Writable } from 'node:stream';

import {
  client,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
  type AgentCapabilities,
  type ClientConnection,
  type InitializeRequest,
  type InitializeResponse,
  type NewSessionRequest,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionConfigOption,
  type SetSessionConfigOptionRequest,
} from '@agentclientprotocol/sdk';
import { z } from 'zod';

import { AsyncQueue, type AsyncQueueReservation } from '#/async-queue';
import { AcpClientError, AcpClientErrorCode, AcpProtocolError } from '#/errors';
import {
  antigravityClientFileReads,
  antigravityClientName,
  antigravityCommandOutlivesPrompt,
  antigravityIsScheduleToolCall,
  antigravitySessionMeta,
  antigravitySupportsLogout,
  antigravitySupportsPromptSteering,
  classifyAntigravitySubagentToolCall,
  isCopilotLostSessionError,
  makeAntigravityReadRepair,
  makeAntigravityUpdateStepsPlans,
  normalizeAntigravitySessionUpdate,
  readAntigravityTextFile,
} from '#/antigravity';
import {
  GrokAcpInputMerger,
  mapAcpSessionNotification,
  type NormalizedExecutorEvent,
} from '#/events';
/** Optional foreground timeout and correlated late-settlement observer for ACP steering RPCs. */
export interface AcpSteerObserver {
  readonly foregroundTimeoutMs?: number;
  readonly onReceipt?: (decision: 'delivered' | 'not_delivered') => void;
}

const DEFAULT_ACP_STEER_FOREGROUND_TIMEOUT_MS = 10_000;
const ACP_STEER_DEFINITE_REFUSAL_CODES = new Set<number>([-32601, -32600, -32602]);

function isDefiniteAcpSteerRefusal(error: unknown): boolean {
  return error instanceof RequestError && ACP_STEER_DEFINITE_REFUSAL_CODES.has(error.code);
}

function classifyAcpSteerResponse(response: unknown): 'injected' | 'startedNewTurn' | 'promptRequired' | 'unknown' {
  const outcome = objectValue(response)?.['outcome'];
  if (outcome === 'injected' || outcome === 'startedNewTurn' || outcome === 'promptRequired') {
    return outcome;
  }
  return 'unknown';
}

import { normalizeDevinSessionUpdate } from '#/flavors';
import { parseExecutorSessionRefEnvelope } from '#/session-ref';
import { airSessionFailure } from '#/session-failure';
import { StderrRingBuffer } from '#/stderr-ring';
import type {
  AcpClientOptions,
  AcpClientState,
  AcpClientStatus,
  AcpConfigureSessionOptions,
  AcpOpenSessionOptions,
  AcpOpenSessionResult,
  AcpProcessDescriptor,
  AcpSessionConfigSelection,
  AcpSessionOpenMode,
  AcpTurnHandle,
  AcpTurnRequest,
  AcpTurnResult,
  ExecutorSessionRefEnvelope,
  HostProcessLike,
  HostProcessServiceLike,
} from '#/types';

const permissionToolKind = z.enum([
  'read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch', 'switch_mode', 'other',
]).nullish();
const permissionToolLocations = z.array(z.object({
  path: z.string(),
  line: z.number().nullish(),
  _meta: z.record(z.string(), z.unknown()).nullish(),
}).passthrough()).nullish();

const DEFAULT_STARTUP_TIMEOUT_MS = 70_000;
const DEFAULT_CANCEL_GRACE_MS = 3_000;
const DEFAULT_SHUTDOWN_GRACE_MS = 3_000;
const DEFAULT_STDERR_MAX_BYTES = 64 * 1024;
const DEFAULT_AGY_BUSY_RETRY_MS = 1_000;
const DEFAULT_AGY_TERMINAL_DEBOUNCE_MS = 3_000;
const DEFAULT_AGY_OPEN_REPLY_SILENCE_MS = 120_000;
const DEFAULT_AGY_SILENT_COMMAND_CAP_MS = 1_800_000;
const DEFAULT_AGY_SUBAGENT_POLL_MS = 2_000;
const MAX_EVENT_BACKLOG = 1024;
const SESSION_REF_VERSION = 1;
const TERMINAL_TOOL_STATUSES = new Set(['completed', 'failed', 'cancelled']);
const UNKNOWN_UPDATE_METHOD = '_kiki/session_update_unknown';
const KNOWN_UPDATE_TYPES = new Set([
  'user_message_chunk',
  'agent_message_chunk',
  'agent_thought_chunk',
  'tool_call',
  'tool_call_update',
  'plan',
  'plan_update',
  'plan_removed',
  'available_commands_update',
  'current_mode_update',
  'config_option_update',
  'session_info_update',
  'usage_update',
]);

type PromptUsage = NonNullable<import('@agentclientprotocol/sdk').PromptResponse['usage']>;

interface TrackedToolMeta {
  readonly kind?: RequestPermissionRequest['toolCall']['kind'];
  readonly locations?: RequestPermissionRequest['toolCall']['locations'];
  readonly title?: string;
  readonly rawInput?: unknown;
  readonly meta?: unknown;
}

interface ActiveTurn {
  readonly queue: AsyncQueue<NormalizedExecutorEvent>;
  readonly toolCalls: Map<string, TrackedToolMeta>;
  readonly requestController: AbortController;
  readonly signal: AbortSignal;
  readonly settled: Promise<void>;
  readonly session: AcpOpenSessionResult;
  readonly connection: ClientConnection;
  readonly sessionMeta?: Record<string, unknown>;
  readonly promptUsages: Map<number, PromptUsage>;
  readonly outlivingCommands: Set<string>;
  readonly outlivingSchedules: Set<string>;
  readonly subagentCalls: Set<string>;
  readonly openSubagentCalls: Set<string>;
  promptSequence: number;
  latestResponse?: import('@agentclientprotocol/sdk').PromptResponse;
  finished: boolean;
  holding: boolean;
  holdGeneration: number;
  replyActive: boolean;
  lastProgressAt: number;
  unknownChildHoldSince?: number;
  debounceTimer?: NodeJS.Timeout;
  openReplyTimer?: NodeJS.Timeout;
  silentCommandTimer?: NodeJS.Timeout;
  subagentPollTimer?: NodeJS.Timeout;
  resolveTurn(result: AcpTurnResult): void;
  rejectTurn(error: unknown): void;
  resolveSettled(): void;
  cancellation?: Promise<void>;
}

interface OpenResponse {
  readonly sessionId: string;
  readonly mode: Exclude<AcpSessionOpenMode, 'live'>;
  readonly configOptions: readonly SessionConfigOption[];
  readonly currentModeId?: string;
  readonly availableModes?: readonly string[];
  readonly sessionMeta?: Readonly<Record<string, unknown>>;
  readonly requestMeta?: Readonly<Record<string, unknown>>;
}

interface LoadReplayGate {
  readonly sessionId: string;
  candidateConfigOptions?: readonly SessionConfigOption[];
}

class LineBuffer {
  readonly #pending: Uint8Array[] = [];

  push(chunk: Uint8Array): Uint8Array[] {
    const lines: Uint8Array[] = [];
    let start = 0;
    let newline = chunk.indexOf(0x0a, start);
    while (newline !== -1) {
      lines.push(this.#takeLine(chunk.subarray(start, newline)));
      start = newline + 1;
      newline = chunk.indexOf(0x0a, start);
    }
    if (start < chunk.byteLength) {
      this.#pending.push(start === 0 ? chunk : new Uint8Array(chunk.subarray(start)));
    }
    return lines;
  }

  flush(): Uint8Array | undefined {
    if (this.#pending.length === 0) return undefined;
    return this.#takeLine(new Uint8Array(0));
  }

  #takeLine(tail: Uint8Array): Uint8Array {
    if (this.#pending.length === 0) return tail;
    let total = tail.byteLength;
    for (const part of this.#pending) total += part.byteLength;
    const line = new Uint8Array(total);
    let offset = 0;
    for (const part of this.#pending) {
      line.set(part, offset);
      offset += part.byteLength;
    }
    line.set(tail, offset);
    this.#pending.length = 0;
    return line;
  }
}

class ValidatedNdjsonInput extends Transform {
  readonly #decoder = new TextDecoder();
  readonly #lines = new LineBuffer();
  readonly #onProtocolError: (error: AcpProtocolError) => void;
  readonly #beforeFrame: ((line: string) => Promise<void>) | undefined;
  #callback: ((error?: Error | null) => void) | undefined;

  constructor(
    onProtocolError: (error: AcpProtocolError) => void,
    beforeFrame?: (line: string) => Promise<void>,
  ) {
    super();
    this.#onProtocolError = onProtocolError;
    this.#beforeFrame = beforeFrame;
  }

  override _transform(
    chunk: Buffer | string,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    this.#callback = callback;
    void this.#consume(typeof chunk === 'string' ? Buffer.from(chunk) : chunk).then(
      () => this.#finishTransform(),
      (error: unknown) => this.#failTransform(error, 'ACP stdout contained malformed NDJSON'),
    );
  }

  override _flush(callback: (error?: Error | null) => void): void {
    this.#callback = callback;
    void this.#finish().then(
      () => this.#finishTransform(),
      (error: unknown) => this.#failTransform(error, 'ACP stdout ended with malformed NDJSON'),
    );
  }

  async #finish(): Promise<void> {
    await this.#consume(new Uint8Array(0));
    const tail = this.#lines.flush();
    if (tail === undefined) return;
    await this.#emitLine(this.#decoder.decode(tail), false);
  }

  async #consume(value: Uint8Array): Promise<void> {
    for (const line of this.#lines.push(value)) {
      await this.#emitLine(this.#decoder.decode(line), true);
    }
  }

  async #emitLine(line: string, terminated: boolean): Promise<void> {
    const validated = this.#validatedLine(line);
    const output = terminated ? `${validated}\n` : validated;
    await this.#beforeFrame?.(output);
    this.push(output);
  }

  #finishTransform(): void {
    const callback = this.#callback;
    this.#callback = undefined;
    callback?.();
  }

  #failTransform(error: unknown, message: string): void {
    const protocolError =
      error instanceof AcpProtocolError
        ? error
        : new AcpProtocolError(message, { cause: error });
    this.#onProtocolError(protocolError);
    const callback = this.#callback;
    this.#callback = undefined;
    callback?.(protocolError);
  }

  #validatedLine(line: string): string {
    if (line.trim().length === 0) return line;
    const message = JSON.parse(line) as unknown;
    if (typeof message !== 'object' || message === null || Array.isArray(message)) {
      return line;
    }
    const record = message as Record<string, unknown>;
    if (record['method'] !== methods.client.session.update) return line;
    const params = record['params'];
    if (typeof params !== 'object' || params === null || Array.isArray(params)) {
      throw new AcpProtocolError('session/update params must be an object');
    }
    const update = (params as Record<string, unknown>)['update'];
    if (typeof update !== 'object' || update === null || Array.isArray(update)) {
      throw new AcpProtocolError('session/update update must be an object');
    }
    const updateType = (update as Record<string, unknown>)['sessionUpdate'];
    if (typeof updateType !== 'string') {
      throw new AcpProtocolError('session/update discriminator must be a string');
    }
    if (KNOWN_UPDATE_TYPES.has(updateType)) {
      mapAcpSessionNotification(params);
      return line;
    }
    return JSON.stringify({ ...record, method: UNKNOWN_UPDATE_METHOD });
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function waitWithinGrace(waitPromise: Promise<unknown>, graceMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      waitPromise.then(() => true, () => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), graceMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new Error('Operation aborted');
}

function isRetiredSessionError(error: unknown): boolean {
  if (error instanceof RequestError) {
    const adapterCode = objectValue(error.data)?.['adapterCode'];
    if (adapterCode === 'AGY_SESSION_RETIRED') return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /AGY_SESSION_RETIRED|native session is retired/i.test(message);
}

function isFallbackSessionError(error: unknown, allowRetired = false): boolean {
  if (allowRetired && isRetiredSessionError(error)) return true;
  if (error instanceof RequestError) {
    return error.code === -32601 || error.code === -32002;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /method.?not.?found|unknown session|session.+not found/i.test(message);
}

function sessionIdFromEnvelope(
  envelope: ExecutorSessionRefEnvelope,
  executorId: string,
  sourceId?: string,
): string {
  const parsed = parseExecutorSessionRefEnvelope(envelope);
  const sameExecutor = parsed.executorId === executorId || (sourceId !== undefined && parsed.executorId === sourceId);
  if (!sameExecutor || parsed.version !== SESSION_REF_VERSION) {
    throw new AcpClientError(
      AcpClientErrorCode.InvalidSessionRef,
      'Executor session ref does not match this ACP executor',
    );
  }
  const sessionId = parsed.ref['sessionId'];
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    throw new AcpClientError(
      AcpClientErrorCode.InvalidSessionRef,
      'Executor session ref is missing sessionId',
    );
  }
  return sessionId;
}

export class AcpProcessClient {
  readonly #processService: HostProcessServiceLike;
  readonly #descriptor: AcpProcessDescriptor;
  readonly #options: AcpClientOptions;
  readonly #stderr: StderrRingBuffer;
  readonly #platform: NodeJS.Platform;
  readonly #intentionalExit = new WeakSet<HostProcessLike>();

  #state: AcpClientState = 'cold';
  #openingMode: Exclude<AcpSessionOpenMode, 'live'> | undefined;
  #process: HostProcessLike | undefined;
  readonly #exitedProcesses = new Set<HostProcessLike>();
  #connection: ClientConnection | undefined;
  #capabilities: AgentCapabilities = {};
  #openResult: AcpOpenSessionResult | undefined;
  #observedModeId: string | undefined;
  #modeWaiter: ((mode: string) => void) | undefined;
  #grokMcpSetupObserved = false;
  readonly #grokMcpReadySessions = new Set<string>();
  #grokMcpReadyWaiter: ((sessionId: string) => void) | undefined;
  #activeTurn: ActiveTurn | undefined;
  #pendingEventReservations: Array<{
    readonly active: ActiveTurn;
    readonly reservation: AsyncQueueReservation<NormalizedExecutorEvent>;
  }> = [];
  #startupInFlight = false;
  #loadReplayCount = 0;
  #loadReplayGate: LoadReplayGate | undefined;
  #configOptionsWaiter: (() => void) | undefined;
  #latestConfigOptions: readonly SessionConfigOption[] | undefined;
  #copilotLostSession = false;
  #protocolFailure: AcpProtocolError | undefined;
  #steeringDetached = false;
  #advertisedCommands: readonly string[] = [];
  readonly #antigravityReadRepair = makeAntigravityReadRepair();
  #antigravityUpdateStepsPlans = makeAntigravityUpdateStepsPlans();
  readonly #grokInputMerger = new GrokAcpInputMerger();

  constructor(
    processService: HostProcessServiceLike,
    descriptor: AcpProcessDescriptor,
    options: AcpClientOptions = {},
  ) {
    this.#processService = processService;
    this.#descriptor = descriptor;
    this.#options = options;
    this.#platform = options.platform ?? process.platform;
    this.#stderr = new StderrRingBuffer(
      descriptor.stderrMaxBytes ?? DEFAULT_STDERR_MAX_BYTES,
    );
  }

  #isAntigravity(): boolean {
    return (this.#descriptor.sourceId ?? this.#descriptor.id) === 'antigravity-acp';
  }

  status(): AcpClientStatus {
    return {
      state: this.#state,
      openingMode: this.#openingMode,
      pid: this.#process?.pid,
      sessionId: this.#openResult?.sessionId,
    };
  }

  stderrTail(): string {
    const text = this.#stderr.toString();
    return this.#descriptor.redactDiagnostic?.(text) ?? text;
  }

  sessionRef(): ExecutorSessionRefEnvelope | undefined {
    return this.#openResult?.sessionRef;
  }

  supportsPromptSteering(): boolean {
    return this.#isAntigravity() &&
      this.#openResult !== undefined &&
      antigravitySupportsPromptSteering(this.#openResult.initialize);
  }

  advertisedCommands(): readonly string[] {
    return this.#advertisedCommands;
  }

  async logout(signal?: AbortSignal): Promise<boolean> {
    const connection = this.#connection;
    const session = this.#openResult;
    if (connection === undefined || connection.signal.aborted || session === undefined) {
      return false;
    }
    if (!antigravitySupportsLogout(session.initialize)) {
      return false;
    }
    const closed = connection.closed.then(() => {
      throw this.#disconnectError('ACP connection closed during logout');
    });
    void closed.catch(() => undefined);
    await Promise.race([
      connection.agent.request('logout', {}, signal === undefined ? undefined : { cancellationSignal: signal }),
      closed,
    ]);
    return true;
  }

  async retireSession(reason: unknown = new Error('ACP session retired')): Promise<void> {
    if (this.#state === 'closed') return;
    try {
      if (this.#activeTurn !== undefined) await this.cancel(reason);
    } finally {
      await this.#cleanupTransport(false);
      this.#openResult = undefined;
      this.#observedModeId = undefined;
      this.#advertisedCommands = [];
      this.#latestConfigOptions = undefined;
      this.#steeringDetached = false;
      this.#antigravityReadRepair.reset();
      this.#antigravityUpdateStepsPlans = makeAntigravityUpdateStepsPlans();
      this.#setState('cold');
    }
  }

  async openSession(options: AcpOpenSessionOptions): Promise<AcpOpenSessionResult> {
    if (this.#state === 'closed' || this.#state === 'closing') {
      throw new AcpClientError(AcpClientErrorCode.Closed, 'ACP client is closed');
    }
    if (this.#state === 'prompting' || this.#startupInFlight) {
      throw new AcpClientError(AcpClientErrorCode.Busy, 'ACP client is busy');
    }
    if (this.#copilotLostSession) {
      this.#copilotLostSession = false;
      await this.#cleanupTransport(false);
      this.#setState('cold');
    }
    if (
      this.#state === 'ready' &&
      this.#process !== undefined &&
      this.#process.exitCode === null &&
      this.#connection !== undefined &&
      !this.#connection.signal.aborted &&
      this.#openResult !== undefined
    ) {
      return { ...this.#openResult, mode: 'live' };
    }

    this.#startupInFlight = true;
    const deadline =
      Date.now() +
      (this.#descriptor.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS);
    let lastError: unknown;
    const persistFork = options.onFork;
    const onFork = async (ref: ExecutorSessionRefEnvelope): Promise<void> => {
      try { await persistFork?.(ref); }
      catch (error) { throw new AcpClientError(AcpClientErrorCode.InvalidSessionRef, 'Cannot persist the forked ACP session reference', { cause: error }); }
      options = { ...options, sessionRef: ref };
    };
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        if (options.signal?.aborted === true) {
          throw new AcpClientError(
            AcpClientErrorCode.Cancelled,
            'ACP startup was cancelled',
            { cause: abortReason(options.signal) },
          );
        }
        try {
          return await this.#startOnce({ ...options, onFork }, deadline);
        } catch (error) {
          lastError = error;
          await this.#cleanupTransport(false);
          if (
            attempt === 1 ||
            error instanceof AcpClientError &&
              (error.code === AcpClientErrorCode.Cancelled ||
                error.code === AcpClientErrorCode.StartupTimeout ||
                error.code === AcpClientErrorCode.InvalidSessionRef)
          ) {
            break;
          }
          this.#setState('cold');
        }
      }
      this.#setState('broken');
      throw this.#decorateError(lastError, AcpClientErrorCode.SessionOpenFailed);
    } finally {
      this.#startupInFlight = false;
    }
  }

  async configureSession(
    options: AcpConfigureSessionOptions,
  ): Promise<AcpOpenSessionResult> {
    if (this.#state !== 'ready' || this.#connection === undefined || this.#openResult === undefined) {
      throw new AcpClientError(
        AcpClientErrorCode.SessionOpenFailed,
        'ACP session must be ready before it can be configured',
      );
    }
    const connection = this.#connection;
    const deadline =
      Date.now() + (this.#descriptor.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS);
    this.#setState('configuring');
    try {
      let configOptions = [...this.#openResult.configOptions];
      for (const selection of options.configOptions ?? []) {
        configOptions = await this.#configureSelection(
          connection,
          this.#openResult.sessionId,
          configOptions,
          selection,
          deadline,
          options.signal,
        );
      }
      this.#openResult = { ...this.#openResult, configOptions };
      if (options.modeId !== undefined) {
        this.#observedModeId = undefined;
        const observed = new Promise<string>((resolve) => { this.#modeWaiter = resolve; });
        try {
          await this.#requestDuringStartup(
            connection.agent.request(methods.agent.session.setMode, {
              sessionId: this.#openResult.sessionId,
              modeId: options.modeId,
            }),
            deadline,
            options.signal,
          );
          if (this.#observedModeId === undefined) {
            await Promise.race([observed, new Promise<void>((resolve) => { setTimeout(resolve, 500); })]);
          }
        } finally {
          this.#modeWaiter = undefined;
        }
      }
      const currentModeId = options.modeId === undefined
        ? this.#observedModeId ?? this.#openResult.currentModeId
        : this.#observedModeId ?? (options.modeId === this.#openResult.currentModeId ? this.#openResult.currentModeId : undefined);
      this.#openResult = { ...this.#openResult, currentModeId };
      this.#setState('ready');
      return this.#openResult;
    } catch (error) {
      if (this.#connection === connection && !connection.signal.aborted) {
        this.#setState('ready');
      } else {
        this.#setState('broken');
      }
      throw this.#decorateError(error, AcpClientErrorCode.SessionOpenFailed);
    }
  }

  async #awaitConfigOptionsReady(
    initial: readonly SessionConfigOption[],
    selections: readonly AcpSessionConfigSelection[] | undefined,
    deadline: number,
    signal: AbortSignal | undefined,
  ): Promise<SessionConfigOption[]> {
    let current = [...initial];
    const missing = () => selections?.some((selection) => !current.some((option) => option.id === selection.configId)) === true;
    while (missing()) {
      let timer: NodeJS.Timeout | undefined;
      const notified = new Promise<true>((resolve) => { this.#configOptionsWaiter = () => resolve(true); });
      const quiet = new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), 100); });
      try {
        const arrived = await this.#requestDuringStartup(Promise.race([notified, quiet]), deadline, signal);
        if (this.#latestConfigOptions !== undefined) current = [...this.#latestConfigOptions];
        if (!arrived) break;
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        this.#configOptionsWaiter = undefined;
      }
    }
    return current;
  }

  async #configureSelection(
    connection: ClientConnection,
    sessionId: string,
    configOptions: readonly SessionConfigOption[],
    selection: AcpSessionConfigSelection,
    deadline: number,
    signal: AbortSignal | undefined,
  ): Promise<SessionConfigOption[]> {
    const option = configOptions.find((candidate) => candidate.id === selection.configId);
    const transport = option?._meta?.['kiki.transport'];
    if (transport === 'session/set_model') {
      const modelOption = configOptions.find((candidate) =>
        candidate.category === 'model' && candidate._meta?.['kiki.transport'] === transport);
      const modelId = selection.configId === modelOption?.id
        ? String(selection.value)
        : typeof modelOption?.currentValue === 'string'
          ? modelOption.currentValue
          : undefined;
      if (modelId === undefined) {
        throw new AcpProtocolError('Synthetic session/set_model transport has no selected model');
      }
      await this.#requestDuringStartup(
        connection.agent.request('session/set_model', {
          sessionId,
          modelId,
          _meta: option?.category === 'thought_level'
            ? { reasoningEffort: selection.value }
            : undefined,
        }),
        deadline,
        signal,
      );
      const updated = configOptions.map((candidate) =>
        candidate.id === selection.configId
          ? { ...candidate, currentValue: selection.value } as SessionConfigOption
          : candidate,
      );
      return option?.category === 'model' ? grokModelOptions(updated, modelOption?._meta?.['kiki.models']) : updated;
    }
    const configRequest: SetSessionConfigOptionRequest =
      typeof selection.value === 'boolean'
        ? {
            sessionId,
            configId: selection.configId,
            type: 'boolean',
            value: selection.value,
          }
        : {
            sessionId,
            configId: selection.configId,
            value: selection.value,
          };
    const response = await this.#requestDuringStartup(
      connection.agent.request(methods.agent.session.setConfigOption, configRequest),
      deadline,
      signal,
    );
    return response.configOptions;
  }

  async startTurn(
    request: AcpTurnRequest,
  ): Promise<AcpTurnHandle<NormalizedExecutorEvent>> {
    if (request.signal.aborted) {
      throw new AcpClientError(AcpClientErrorCode.Cancelled, 'ACP turn was cancelled', {
        cause: abortReason(request.signal),
      });
    }
    if (this.#activeTurn !== undefined || this.#state === 'prompting') {
      throw new AcpClientError(AcpClientErrorCode.Busy, 'An ACP prompt is already active');
    }

    let session = await this.openSession({
      ...request.session,
      signal: request.signal,
    });
    const connection = this.#connection;
    if (request.session.requireResume && request.session.sessionRef !== undefined &&
        session.sessionId !== sessionIdFromEnvelope(request.session.sessionRef, this.#descriptor.id, this.#descriptor.sourceId)) {
      throw new AcpClientError(AcpClientErrorCode.InvalidSessionRef, 'ACP opened a different session before prompt');
    }
    await request.prepareSession?.(session);
    if (request.signal.aborted) {
      throw new AcpClientError(AcpClientErrorCode.Cancelled, 'ACP turn was cancelled', { cause: abortReason(request.signal) });
    }
    if (connection === undefined || this.#connection !== connection || connection.signal.aborted ||
        this.#process?.exitCode !== null || this.#state !== 'ready' || this.#openResult?.sessionId !== session.sessionId) {
      throw new AcpClientError(
        AcpClientErrorCode.Disconnected,
        'ACP connection closed or changed before prompt',
      );
    }
    session = { ...this.#openResult, mode: session.mode };

    for (const attachment of request.attachments ?? []) {
      if (attachment.type === 'image' && session.capabilities.promptCapabilities?.image !== true && (this.#descriptor.sourceId ?? this.#descriptor.id) !== 'grok-acp') {
        throw new AcpProtocolError('ACP harness does not support image attachments');
      }
      if (attachment.type === 'audio' && session.capabilities.promptCapabilities?.audio !== true) {
        throw new AcpProtocolError('ACP harness does not support audio attachments');
      }
      if ((attachment.type === 'resource' || attachment.type === 'resource_link') && session.capabilities.promptCapabilities?.embeddedContext !== true) {
        throw new AcpProtocolError('ACP harness does not support embedded context attachments');
      }
    }
    const queue = new AsyncQueue<NormalizedExecutorEvent>(MAX_EVENT_BACKLOG);
    const requestController = new AbortController();
    let resolveSettled!: () => void;
    const settled = new Promise<void>((resolve) => {
      resolveSettled = resolve;
    });
    let resolveTurn!: (result: AcpTurnResult) => void;
    let rejectTurn!: (error: unknown) => void;
    const turnDone = new Promise<AcpTurnResult>((resolve, reject) => {
      resolveTurn = resolve;
      rejectTurn = reject;
    });
    const active: ActiveTurn = {
      queue,
      toolCalls: new Map(),
      requestController,
      signal: request.signal,
      settled,
      session,
      connection,
      sessionMeta: request.session?.sessionMeta,
      promptUsages: new Map(),
      outlivingCommands: new Set(),
      outlivingSchedules: new Set(),
      subagentCalls: new Set(),
      openSubagentCalls: new Set(),
      promptSequence: 1,
      finished: false,
      holding: false,
      holdGeneration: 0,
      replyActive: false,
      lastProgressAt: Date.now(),
      resolveTurn,
      rejectTurn,
      resolveSettled,
    };
    this.#activeTurn = active;
    this.#setState('prompting');

    const onAbort = (): void => {
      void this.cancel(abortReason(request.signal));
    };
    request.signal.addEventListener('abort', onAbort, { once: true });

    const onConnectionClosed = (): void => {
      if (!active.finished) {
        this.#failTurn(active, this.#disconnectError('ACP connection closed during prompt'));
      }
    };
    void connection.closed.then(onConnectionClosed, onConnectionClosed);

    const completion = (async (): Promise<AcpTurnResult> => {
      try {
        if (this.#isAntigravity()) {
          this.#antigravityReadRepair.reset();
          this.#antigravityUpdateStepsPlans = makeAntigravityUpdateStepsPlans();
        }
        request.onDeliveryAttempt?.();
        const promptBlocks: import('@agentclientprotocol/sdk').ContentBlock[] = [
          { type: 'text', text: request.prompt },
          ...request.attachments ?? [],
        ];
        void this.#runTurnPrompt(active, 1, promptBlocks, false);
        return await turnDone;
      } finally {
        this.#clearHoldTimers(active);
        request.signal.removeEventListener('abort', onAbort);
        active.resolveSettled();
        if (this.#activeTurn === active) this.#activeTurn = undefined;
      }
    })();

    void completion.catch(() => {});
    return {
      events: queue,
      completion,
      cancel: (reason?: unknown) => this.cancel(reason),
    };
  }

  async #runTurnPrompt(
    active: ActiveTurn,
    sequence: number,
    promptBlocks: readonly import('@agentclientprotocol/sdk').ContentBlock[],
    allowBusyRetry: boolean,
  ): Promise<void> {
    const connection = active.connection;
    const sendOnce = () => connection.agent.request(
      methods.agent.session.prompt,
      {
        sessionId: active.session.sessionId,
        prompt: [...promptBlocks],
        _meta: active.sessionMeta,
      },
      { cancellationSignal: active.requestController.signal },
    );

    try {
      let response: import('@agentclientprotocol/sdk').PromptResponse;
      try {
        response = await sendOnce();
      } catch (error) {
        if (
          allowBusyRetry &&
          isAntigravityBusyError(error) &&
          !active.finished &&
          !active.signal.aborted &&
          active.cancellation === undefined &&
          active.promptSequence === sequence
        ) {
          const retryMs = this.#options.antigravityHooks?.timing?.busyRetryMs ?? DEFAULT_AGY_BUSY_RETRY_MS;
          await delay(retryMs);
          if (
            active.finished ||
            active.signal.aborted ||
            active.cancellation !== undefined ||
            active.promptSequence !== sequence
          ) {
            return;
          }
          response = await sendOnce();
        } else {
          throw error;
        }
      }

      if (active.finished) return;
      if (response.usage !== undefined && response.usage !== null) {
        active.promptUsages.set(sequence, response.usage);
      }
      if (active.promptSequence !== sequence) {
        return;
      }
      const sessionFailure = airSessionFailure(response._meta);
      if (sessionFailure !== undefined) {
        this.#failTurn(active, sessionFailure);
        return;
      }
      active.latestResponse = response;
      if (
        this.#isAntigravity() &&
        !active.signal.aborted &&
        active.cancellation === undefined &&
        response.stopReason !== 'cancelled' &&
        await this.#shouldHoldAfterSettle(active, sequence)
      ) {
        if (active.finished || active.promptSequence !== sequence) return;
        active.holding = true;
        active.lastProgressAt = Date.now();
        active.holdGeneration += 1;
        await this.#evaluateHold(active);
        return;
      }
      if (active.finished || active.promptSequence !== sequence) return;
      this.#finalizeTurn(active, sequence);
    } catch (error) {
      if (active.finished) return;
      if (active.promptSequence !== sequence && !connection.signal.aborted) {
        return;
      }
      this.#failTurn(active, error);
    }
  }

  async #shouldHoldAfterSettle(active: ActiveTurn, sequence: number): Promise<boolean> {
    if (
      active.outlivingCommands.size > 0 ||
      active.outlivingSchedules.size > 0 ||
      active.openSubagentCalls.size > 0
    ) {
      return true;
    }
    const hooks = this.#options.antigravityHooks;
    if (active.subagentCalls.size > 0 && hooks?.childrenAtWork !== undefined) {
      const work = await hooks.childrenAtWork(active.session.sessionId, [...active.subagentCalls])
        .catch(() => ({ activeToolCallIds: [], incomplete: false }));
      if (active.finished || active.promptSequence !== sequence) return false;
      if (work.activeToolCallIds.length > 0) {
        active.unknownChildHoldSince = undefined;
        return true;
      }
      if (work.incomplete) {
        active.unknownChildHoldSince ??= Date.now();
        return true;
      }
      active.unknownChildHoldSince = undefined;
    }
    if (hooks?.hasPendingReply !== undefined) {
      const pending = await hooks.hasPendingReply(active.session.sessionId).catch(() => false);
      if (active.finished || active.promptSequence !== sequence) return false;
      if (pending) return true;
    }
    return false;
  }

  async #evaluateHold(active: ActiveTurn): Promise<void> {
    if (active.finished || !active.holding || active.signal.aborted || active.cancellation !== undefined) {
      return;
    }
    const generation = active.holdGeneration;
    const sequence = active.promptSequence;
    const timing = this.#options.antigravityHooks?.timing;
    const debounceMs = timing?.terminalDebounceMs ?? DEFAULT_AGY_TERMINAL_DEBOUNCE_MS;
    const openReplyMs = timing?.openReplySilenceMs ?? DEFAULT_AGY_OPEN_REPLY_SILENCE_MS;
    const silentCommandMs = timing?.silentCommandCapMs ?? DEFAULT_AGY_SILENT_COMMAND_CAP_MS;
    const pollMs = timing?.subagentPollIntervalMs ?? DEFAULT_AGY_SUBAGENT_POLL_MS;

    let detachedActive = false;
    let unknownChildRemainingMs: number | undefined;
    const hooks = this.#options.antigravityHooks;
    if (active.subagentCalls.size > 0 && hooks?.childrenAtWork !== undefined) {
      const work = await hooks.childrenAtWork(active.session.sessionId, [...active.subagentCalls])
        .catch(() => ({ activeToolCallIds: [], incomplete: false }));
      if (active.finished || active.holdGeneration !== generation || active.promptSequence !== sequence) {
        return;
      }
      if (work.activeToolCallIds.length > 0) {
        detachedActive = true;
        active.unknownChildHoldSince = undefined;
      } else if (work.incomplete) {
        active.unknownChildHoldSince ??= Date.now();
        const remaining = openReplyMs - (Date.now() - active.unknownChildHoldSince);
        if (remaining > 0) {
          unknownChildRemainingMs = remaining;
        }
      } else {
        active.unknownChildHoldSince = undefined;
      }
    }

    const hasWork =
      active.outlivingCommands.size > 0 ||
      active.outlivingSchedules.size > 0 ||
      active.openSubagentCalls.size > 0 ||
      detachedActive;

    if (!hasWork && !active.replyActive && unknownChildRemainingMs === undefined) {
      if (hooks?.hasPendingReply !== undefined) {
        const pending = await hooks.hasPendingReply(active.session.sessionId).catch(() => false);
        if (active.finished || active.holdGeneration !== generation || active.promptSequence !== sequence) {
          return;
        }
        if (pending) {
          const remaining = openReplyMs - (Date.now() - active.lastProgressAt);
          if (remaining <= 0) {
            this.#finalizeTurn(active, sequence);
            return;
          }
          this.#armOpenReplyTimer(active, generation, sequence, remaining);
          this.#armSubagentPollTimer(active, generation, sequence, Math.min(pollMs, remaining));
          return;
        }
      }
      if (active.openReplyTimer !== undefined) {
        clearTimeout(active.openReplyTimer);
        active.openReplyTimer = undefined;
      }
      if (active.silentCommandTimer !== undefined) {
        clearTimeout(active.silentCommandTimer);
        active.silentCommandTimer = undefined;
      }
      if (active.subagentPollTimer !== undefined) {
        clearTimeout(active.subagentPollTimer);
        active.subagentPollTimer = undefined;
      }
      if (active.debounceTimer === undefined) {
        active.debounceTimer = setTimeout(() => {
          active.debounceTimer = undefined;
          if (!active.finished && active.holdGeneration === generation && active.promptSequence === sequence) {
            this.#finalizeTurn(active, sequence);
          }
        }, debounceMs);
      }
      return;
    }

    if (active.debounceTimer !== undefined) {
      clearTimeout(active.debounceTimer);
      active.debounceTimer = undefined;
    }
    if (active.replyActive) {
      const remaining = openReplyMs - (Date.now() - active.lastProgressAt);
      if (remaining <= 0) {
        this.#finalizeTurn(active, sequence);
        return;
      }
      this.#armOpenReplyTimer(active, generation, sequence, remaining);
    } else if (unknownChildRemainingMs !== undefined && !hasWork) {
      this.#armOpenReplyTimer(active, generation, sequence, unknownChildRemainingMs);
      this.#armSubagentPollTimer(active, generation, sequence, Math.min(pollMs, unknownChildRemainingMs));
      return;
    }
    if (hasWork) {
      const remainingSilent = silentCommandMs - (Date.now() - active.lastProgressAt);
      if (remainingSilent <= 0) {
        this.#finalizeTurn(active, sequence);
        return;
      }
      this.#armSilentCommandTimer(active, generation, sequence, remainingSilent);
    }
    if (detachedActive || unknownChildRemainingMs !== undefined) {
      this.#armSubagentPollTimer(active, generation, sequence, pollMs);
    }
  }

  #armOpenReplyTimer(active: ActiveTurn, generation: number, sequence: number, timeoutMs: number): void {
    if (active.openReplyTimer !== undefined) clearTimeout(active.openReplyTimer);
    active.openReplyTimer = setTimeout(() => {
      active.openReplyTimer = undefined;
      if (!active.finished && active.holdGeneration === generation && active.promptSequence === sequence) {
        this.#finalizeTurn(active, sequence);
      }
    }, Math.max(1, timeoutMs));
  }

  #armSilentCommandTimer(active: ActiveTurn, generation: number, sequence: number, timeoutMs: number): void {
    if (active.silentCommandTimer !== undefined) clearTimeout(active.silentCommandTimer);
    active.silentCommandTimer = setTimeout(() => {
      active.silentCommandTimer = undefined;
      if (!active.finished && active.holdGeneration === generation && active.promptSequence === sequence) {
        this.#finalizeTurn(active, sequence);
      }
    }, Math.max(1, timeoutMs));
  }

  #armSubagentPollTimer(active: ActiveTurn, generation: number, sequence: number, intervalMs: number): void {
    if (active.subagentPollTimer !== undefined) clearTimeout(active.subagentPollTimer);
    active.subagentPollTimer = setTimeout(() => {
      active.subagentPollTimer = undefined;
      if (!active.finished && active.holdGeneration === generation && active.promptSequence === sequence) {
        void this.#evaluateHold(active);
      }
    }, Math.max(1, intervalMs));
  }

  #clearHoldTimers(active: ActiveTurn): void {
    if (active.debounceTimer !== undefined) {
      clearTimeout(active.debounceTimer);
      active.debounceTimer = undefined;
    }
    if (active.openReplyTimer !== undefined) {
      clearTimeout(active.openReplyTimer);
      active.openReplyTimer = undefined;
    }
    if (active.silentCommandTimer !== undefined) {
      clearTimeout(active.silentCommandTimer);
      active.silentCommandTimer = undefined;
    }
    if (active.subagentPollTimer !== undefined) {
      clearTimeout(active.subagentPollTimer);
      active.subagentPollTimer = undefined;
    }
  }

  #finalizeTurn(active: ActiveTurn, expectedSequence?: number): void {
    if (active.finished) return;
    if (expectedSequence !== undefined && active.promptSequence !== expectedSequence) return;
    active.finished = true;
    active.holding = false;
    this.#clearHoldTimers(active);
    const baseResponse = active.latestResponse ?? { stopReason: 'end_turn' as const };
    const aggregatedUsage = this.#isAntigravity()
      ? aggregatePromptUsages(active.promptUsages)
      : baseResponse.usage;
    const response = aggregatedUsage === undefined
      ? baseResponse
      : { ...baseResponse, usage: aggregatedUsage };
    const promptUsages = active.promptUsages.size > 0
      ? [...active.promptUsages.entries()]
          .toSorted(([left], [right]) => left - right)
          .map(([, usage]) => usage)
      : undefined;
    active.queue.close();
    if (
      this.#state === 'prompting' &&
      this.#connection === active.connection &&
      !active.connection.signal.aborted
    ) {
      this.#setState('ready');
    }
    active.resolveTurn({
      response,
      promptUsages,
      session: active.session,
      stderrTail: this.stderrTail(),
    });
  }

  #failTurn(active: ActiveTurn, error: unknown): void {
    if (active.finished) return;
    active.finished = true;
    active.holding = false;
    this.#clearHoldTimers(active);
    if ((this.#descriptor.sourceId ?? this.#descriptor.id) === 'copilot-acp' && isCopilotLostSessionError(error)) {
      this.#copilotLostSession = true;
    }
    const failure =
      error instanceof AcpClientError
        ? error
        : active.connection.signal.aborted
          ? this.#disconnectError('ACP connection closed during prompt', error)
          : this.#decorateError(error, AcpClientErrorCode.ProtocolError);
    active.queue.fail(failure);
    this.#releasePendingEventReservations(active);
    if (this.#state === 'prompting') this.#setState('broken');
    active.rejectTurn(failure);
  }

  async steer(
    prompt: readonly import('@agentclientprotocol/sdk').ContentBlock[],
    observer?: AcpSteerObserver,
  ): Promise<boolean | 'unknown'> {
    const active = this.#activeTurn;
    const connection = this.#connection;
    const session = this.#openResult;
    if (
      active === undefined ||
      active.finished ||
      active.signal.aborted ||
      active.cancellation !== undefined ||
      connection === undefined ||
      connection.signal.aborted ||
      session === undefined
    ) {
      return false;
    }
    if (this.#isAntigravity() && antigravitySupportsPromptSteering(session.initialize)) {
      for (const block of prompt) {
        if (block.type === 'image' && session.capabilities.promptCapabilities?.image !== true) {
          throw new AcpProtocolError('ACP harness does not support image attachments');
        }
        if (block.type === 'audio' && session.capabilities.promptCapabilities?.audio !== true) {
          throw new AcpProtocolError('ACP harness does not support audio attachments');
        }
        if ((block.type === 'resource' || block.type === 'resource_link') && session.capabilities.promptCapabilities?.embeddedContext !== true) {
          throw new AcpProtocolError('ACP harness does not support embedded context attachments');
        }
      }
      const nextSequence = active.promptSequence + 1;
      active.promptSequence = nextSequence;
      active.holding = false;
      active.replyActive = false;
      active.lastProgressAt = Date.now();
      active.unknownChildHoldSince = undefined;
      active.holdGeneration += 1;
      this.#clearHoldTimers(active);
      void this.#runTurnPrompt(active, nextSequence, prompt, true);
      return true;
    }
    const steering = objectValue(session.initialize._meta?.['steering']);
    if (steering?.['supported'] !== true || this.#steeringDetached) return false;
    let foregroundSettled = false;
    let foregroundOutcome: boolean | 'unknown' = 'unknown';
    let lateDecisionEmitted = false;
    const emitLate = (decision: 'delivered' | 'not_delivered'): void => {
      if (!foregroundSettled || foregroundOutcome !== 'unknown' || lateDecisionEmitted) return;
      lateDecisionEmitted = true;
      observer?.onReceipt?.(decision);
    };
    const closed = connection.closed.then(() => {
      throw this.#disconnectError('ACP connection closed during steering');
    });
    void closed.catch(() => undefined);
    const rpcPromise = connection.agent.request('_session/steering', {
      sessionId: session.sessionId,
      prompt,
      _meta: { steering: { idleBehavior: 'promptRequired' } },
    }, { cancellationSignal: active.signal });
    void rpcPromise.then(
      (response) => {
        const classified = classifyAcpSteerResponse(response);
        if (classified === 'injected') {
          emitLate('delivered');
        } else if (classified === 'startedNewTurn') {
          this.#steeringDetached = true;
          emitLate('delivered');
        } else if (classified === 'promptRequired') {
          emitLate('not_delivered');
        }
      },
      (error) => {
        if (isDefiniteAcpSteerRefusal(error)) {
          emitLate('not_delivered');
        }
      },
    );
    const timeoutMs = observer?.foregroundTimeoutMs ?? DEFAULT_ACP_STEER_FOREGROUND_TIMEOUT_MS;
    const foregroundTimeoutSentinel = Symbol('acp-steer-foreground-timeout');
    let timer: ReturnType<typeof setTimeout> | undefined;
    const foregroundTimeout = new Promise<typeof foregroundTimeoutSentinel>((resolve) => {
      timer = setTimeout(() => {
        resolve(foregroundTimeoutSentinel);
      }, timeoutMs);
      timer.unref?.();
    });
    try {
      const response = await Promise.race([rpcPromise, closed, foregroundTimeout]);
      if (response === foregroundTimeoutSentinel) {
        foregroundOutcome = 'unknown';
        return 'unknown';
      }
      const classified = classifyAcpSteerResponse(response);
      if (classified === 'injected') {
        foregroundOutcome = true;
        return true;
      }
      if (classified === 'startedNewTurn') {
        this.#steeringDetached = true;
        foregroundOutcome = true;
        return true;
      }
      if (classified === 'promptRequired') {
        foregroundOutcome = false;
        return false;
      }
      foregroundOutcome = 'unknown';
      return 'unknown';
    } catch (error) {
      if (isDefiniteAcpSteerRefusal(error)) {
        foregroundOutcome = false;
        return false;
      }
      if (error instanceof RequestError || active.signal.aborted || connection.signal.aborted ||
          error instanceof AcpClientError || (error instanceof Error && error.name === 'AbortError')) {
        foregroundOutcome = 'unknown';
        return 'unknown';
      }
      throw error;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      foregroundSettled = true;
    }
  }

  async cancel(reason: unknown = new Error('ACP turn cancelled')): Promise<boolean> {
    const active = this.#activeTurn;
    const connection = this.#connection;
    const sessionId = this.#openResult?.sessionId;
    if (active === undefined || connection === undefined || sessionId === undefined) {
      return false;
    }
    if (active.cancellation !== undefined) {
      await active.cancellation;
      return true;
    }

    active.cancellation = (async () => {
      const wasHolding = active.holding;
      active.holding = false;
      active.holdGeneration += 1;
      this.#clearHoldTimers(active);
      active.requestController.abort(reason);
      try {
        await connection.agent.notify(methods.agent.session.cancel, {
          sessionId,
          _meta: (this.#descriptor.sourceId ?? this.#descriptor.id) === 'grok-acp' ? { cancelTrigger: 'ctrl_c' } : undefined,
        });
      } catch (error) {
        this.#options.logger?.warn?.('Failed to send ACP session/cancel', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
      if (wasHolding && !active.finished) {
        active.latestResponse = { ...active.latestResponse, stopReason: 'cancelled' };
        this.#finalizeTurn(active);
        return;
      }

      const grace = this.#descriptor.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS;
      const settled = await Promise.race([
        active.settled.then(() => true),
        delay(grace).then(() => false),
      ]);
      if (!settled && this.#activeTurn === active) {
        connection.close(reason);
        await this.#terminateCurrentProcess();
      }
    })();
    await active.cancellation;
    return true;
  }

  async shutdown(reason: unknown = new Error('ACP client closed')): Promise<void> {
    if (this.#state === 'closed') return;
    this.#setState('closing');
    try {
      if (this.#activeTurn !== undefined) await this.cancel(reason);
    } finally {
      try {
        this.#connection?.close(reason);
      } finally {
        try {
          await this.#terminateCurrentProcess();
        } finally {
          this.#connection = undefined;
          this.#process = undefined;
          this.#setState('closed');
        }
      }
    }
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.shutdown();
  }

  async #startOnce(
    options: AcpOpenSessionOptions,
    deadline: number,
  ): Promise<AcpOpenSessionResult> {
    this.#protocolFailure = undefined;
    this.#loadReplayCount = 0;
    this.#stderr.clear();
    this.#setState('spawning');

    const spawnPromise = this.#processService.spawn(
      this.#descriptor.command,
      this.#descriptor.args ?? [],
      {
        cwd: this.#descriptor.cwd,
        env: this.#descriptor.env,
        envUnset: this.#descriptor.envUnset,
        shell: false,
        windowsHide: true,
        mergeStderr: false,
      },
      AbortSignal.any([AbortSignal.timeout(Math.max(1, deadline - Date.now())), ...options.signal === undefined ? [] : [options.signal]]),
    );
    let child: HostProcessLike;
    try {
      child = await this.#withStartupDeadline(spawnPromise, deadline, options.signal);
    } catch (error) {
      void spawnPromise.then((lateChild) => this.#terminateProcess(lateChild)).catch(() => {});
      if (error instanceof AcpClientError) throw error;
      throw new AcpClientError(AcpClientErrorCode.SpawnFailed, 'Failed to spawn ACP agent', {
        cause: error,
      });
    }
    this.#process = child;
    this.#observeProcess(child);
    child.stderr.on('data', (chunk: Buffer | string) => {
      this.#stderr.append(chunk);
      if (this.#descriptor.redactDiagnostic === undefined) this.#options.logger?.debug?.('ACP agent stderr', {
        chunk: Buffer.isBuffer(chunk) ? chunk.toString('utf8') : chunk,
      });
    });

    const validatedInput = new ValidatedNdjsonInput(
      (error) => {
        this.#protocolFailure = error;
        this.#connection?.close(error);
      },
      (line) => this.#reserveEventFrame(line),
    );
    child.stdout.pipe(validatedInput);
    const app = client({ name: this.#descriptor.clientName ?? 'kiki-acp-client' });
    app.onNotification(methods.client.session.update, ({ params }) => {
      this.#handleSessionUpdate(params);
    });
    this.#grokMcpSetupObserved = false;
    this.#grokMcpReadySessions.clear();
    if ((this.#descriptor.sourceId ?? this.#descriptor.id) === 'grok-acp') {
      app.onNotification<unknown>('_x.ai/session/setup', (params) => params, ({ params }) => {
        if (objectValue(params)?.['phase'] === 'mcp_merge') this.#grokMcpSetupObserved = true;
      });
      app.onNotification<unknown>('_x.ai/mcp_initialized', (params) => params, ({ params }) => {
        const sessionId = objectValue(params)?.['sessionId'];
        if (typeof sessionId !== 'string') return;
        this.#grokMcpReadySessions.add(sessionId);
        this.#grokMcpReadyWaiter?.(sessionId);
      });
      for (const method of ['_x.ai/session_notification', '_x.ai/session/update']) {
        app.onNotification<unknown>(method, (params) => params, ({ params }) => { this.#handleSessionUpdate(params, method); });
      }
    }
    if ((this.#descriptor.sourceId ?? this.#descriptor.id) === 'copilot-acp') {
      app.onNotification<unknown>('github.com/copilot/sessionEvent', (params) => params, ({ params }) => {
        const event = objectValue(params);
        const sessionId = event?.['sessionId'];
        const type = event?.['type'];
        if (typeof sessionId !== 'string' || (type !== 'subagent.started' && type !== 'subagent.completed' && type !== 'subagent.failed')) {
          this.#pendingEventReservations.shift()?.reservation.release();
          return;
        }
        this.#handleSessionUpdate({
          sessionId,
          update: {
            sessionUpdate: 'subagent_update',
            type,
            agentId: event?.['agentId'],
            data: event?.['data'],
          },
        }, 'github.com/copilot/sessionEvent');
      });
    }
    app.onNotification<unknown>(
      UNKNOWN_UPDATE_METHOD,
      (params) => params,
      ({ params }) => {
        this.#handleSessionUpdate(params);
      },
    );
    if (this.#isAntigravity()) {
      app.onRequest(methods.client.fs.readTextFile, async (context) => {
        context.signal.throwIfAborted();
        try {
          const content = await readAntigravityTextFile(context.params);
          this.#antigravityReadRepair.attempted(context.params.path, true);
          return { content };
        } catch (error) {
          this.#antigravityReadRepair.attempted(context.params.path, false);
          throw error;
        }
      });
    }
    app.onRequest(methods.client.session.requestPermission, async (context) => {
      const handler = this.#options.permissionHandler;
      if (handler === undefined) {
        return { outcome: { outcome: 'cancelled' } };
      }
      const signal =
        this.#activeTurn === undefined
          ? context.signal
          : AbortSignal.any([context.signal, this.#activeTurn.signal]);
      try {
        const facts = context.params.sessionId === this.#openResult?.sessionId
          ? this.#activeTurn?.toolCalls.get(context.params.toolCall.toolCallId) : undefined;
        const request = { ...context.params, toolCall: { ...context.params.toolCall,
          kind: context.params.toolCall.kind === undefined ? facts?.kind : context.params.toolCall.kind,
          locations: context.params.toolCall.locations === undefined ? facts?.locations : context.params.toolCall.locations } };
        const decision = await handler(request, {
          signal,
          options: context.params.options,
        });
        if (decision.outcome !== 'selected') {
          return { outcome: { outcome: 'cancelled' } };
        }
        const valid = context.params.options.some(
          (option) => option.optionId === decision.optionId,
        );
        if (!valid || decision.optionId === undefined) {
          return { outcome: { outcome: 'cancelled' } };
        }
        return {
          outcome: { outcome: 'selected', optionId: decision.optionId },
        } satisfies RequestPermissionResponse;
      } catch {
        return { outcome: { outcome: 'cancelled' } };
      }
    });

    app.onRequest(methods.client.elicitation.create, async (context) => {
      const handler = this.#options.elicitationHandler;
      if (handler === undefined || context.params.mode !== 'form') return { action: 'decline' };
      const signal = this.#activeTurn === undefined ? context.signal
        : AbortSignal.any([context.signal, this.#activeTurn.signal]);
      if (signal.aborted) return { action: 'cancel' };
      return handler(context.params, { signal });
    });

    app.onRequest('_x.ai/hooks/run', (input: unknown) => {
      const value = objectValue(input);
      if (value?.['hookCallbackId'] !== 'kiki-context' || value['hookEventName'] !== 'stop' || typeof value['sessionId'] !== 'string') {
        throw new AcpProtocolError('Invalid Kiki context hook callback');
      }
      return { sessionId: value['sessionId'] };
    }, async (context) => {
      const handler = this.#options.contextHookHandler;
      const signal = this.#activeTurn === undefined ? context.signal : AbortSignal.any([context.signal, this.#activeTurn.signal]);
      if (handler === undefined || signal.aborted || context.params.sessionId !== this.#openResult?.sessionId) return {};
      return handler('Stop', { signal });
    });

    app.onRequest('_x.ai/exit_plan_mode', (input: unknown) => {
      const value = objectValue(input);
      if (value === undefined || typeof value['sessionId'] !== 'string') throw new AcpProtocolError('Invalid Grok plan approval request');
      return { sessionId: value['sessionId'], toolCallId: typeof value['toolCallId'] === 'string' ? value['toolCallId'] : undefined,
        plan: typeof value['planContent'] === 'string' ? value['planContent'].slice(0, 262_144) : '' };
    }, async (context) => {
      const handler = this.#options.planApprovalHandler;
      const signal = this.#activeTurn === undefined ? context.signal : AbortSignal.any([context.signal, this.#activeTurn.signal]);
      if (handler === undefined || signal.aborted) return { outcome: 'keep_planning', feedback: '' };
      return handler(context.params, { signal });
    });

    const stream = ndJsonStream(
      Writable.toWeb(child.stdin),
      Readable.toWeb(validatedInput) as unknown as ReadableStream<Uint8Array>,
    );
    const connection = app.connect(stream);
    this.#connection = connection;
    this.#observeConnection(connection);

    this.#setState('initializing');
    const sourceId = this.#descriptor.sourceId ?? this.#descriptor.id;
    const initializeRequest: InitializeRequest = {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {
        plan: {},
        session: { configOptions: { boolean: {} } },
        fs: this.#isAntigravity() ? { readTextFile: antigravityClientFileReads(this.#descriptor.runtimeVersion), writeTextFile: false } : undefined,
        terminal: this.#isAntigravity() ? false : undefined,
        ...(this.#options.elicitationHandler === undefined ? {} : { elicitation: { form: {} } }),
        _meta: {
          jetbrains: { air: { version: 1, capabilities: ['sessionFailure'] } },
          'github.com/copilot': sourceId === 'copilot-acp' ? { events: ['subagent.started', 'subagent.completed', 'subagent.failed', 'assistant.message_delta', 'assistant.reasoning_delta'] } : undefined,
          'cognition.ai/subagentSupport': sourceId === 'devin-acp' ? true : undefined,
          'cognition.ai/messageGrouping': sourceId === 'devin-acp' ? true : undefined,
        },
      },
      clientInfo: {
        name: this.#isAntigravity() ? antigravityClientName(this.#descriptor.runtimeVersion, this.#descriptor.clientName ?? 'kiki-acp-client') : this.#descriptor.clientName ?? 'kiki-acp-client',
        version: '0.0.1',
      },
      _meta: { steering: { supported: true }, clientType: sourceId === 'grok-acp' ? 'extension' : undefined },
    };
    const initialize = await this.#requestDuringStartup(
      connection.agent.request(methods.agent.initialize, initializeRequest),
      deadline,
      options.signal,
    );
    if (initialize.protocolVersion !== PROTOCOL_VERSION) {
      throw new AcpProtocolError(
        `ACP agent selected unsupported protocol version ${String(initialize.protocolVersion)}`,
      );
    }
    this.#capabilities = initialize.agentCapabilities ?? {};
    this.#latestConfigOptions = undefined;

    const opened = await this.#openRemoteSession(options, deadline, initialize);
    if (this.#grokMcpSetupObserved && (options.mcpServers?.length ?? 0) > 0 && !this.#grokMcpReadySessions.has(opened.sessionId)) {
      let rejectReady!: (error: Error) => void;
      const onDisconnect = (): void => rejectReady(new AcpClientError(AcpClientErrorCode.Disconnected, 'ACP disconnected before MCP initialization'));
      const ready = new Promise<void>((resolve, reject) => {
        rejectReady = reject;
        this.#grokMcpReadyWaiter = (sessionId) => { if (sessionId === opened.sessionId) resolve(); };
        if (connection.signal.aborted) onDisconnect();
        else connection.signal.addEventListener('abort', onDisconnect, { once: true });
      });
      try { await this.#requestDuringStartup(ready, deadline, options.signal); }
      finally {
        this.#grokMcpReadyWaiter = undefined;
        connection.signal.removeEventListener('abort', onDisconnect);
      }
    }
    this.#setState('configuring');
    let configOptions = await this.#awaitConfigOptionsReady(opened.configOptions, options.configOptions, deadline, options.signal);
    for (const selection of options.configOptions ?? []) {
      configOptions = await this.#configureSelection(connection, opened.sessionId, configOptions, selection, deadline, options.signal);
    }
    if (options.modeId !== undefined) {
      await this.#requestDuringStartup(
        connection.agent.request(methods.agent.session.setMode, {
          sessionId: opened.sessionId,
          modeId: options.modeId,
        }),
        deadline,
        options.signal,
      );
    }

    const sessionRef = parseExecutorSessionRefEnvelope({
      executorId: this.#descriptor.id,
      version: SESSION_REF_VERSION,
      ref: { sessionId: opened.sessionId },
    });
    const result: AcpOpenSessionResult = {
      sessionId: opened.sessionId,
      mode: opened.mode,
      initialize,
      capabilities: this.#capabilities,
      configOptions,
      currentModeId: opened.currentModeId,
      availableModes: opened.availableModes,
      availableCommands: this.#advertisedCommands.length > 0 ? [...this.#advertisedCommands] : undefined,
      sessionRef,
      sessionRequestMeta: opened.requestMeta === undefined ? undefined : JSON.parse(JSON.stringify(opened.requestMeta)),
      sessionResponseMeta: opened.sessionMeta,
      loadReplayObserved: this.#loadReplayCount > 0,
      quarantinedUpdateCount: this.#loadReplayCount,
    };
    this.#openResult = result;
    this.#openingMode = undefined;
    this.#setState('ready');
    return result;
  }

  async #openRemoteSession(
    options: AcpOpenSessionOptions,
    deadline: number,
    initialize: InitializeResponse,
  ): Promise<OpenResponse> {
    const connection = this.#connection!;
    const sessionMeta = this.#isAntigravity()
      ? antigravitySessionMeta(initialize, options.sessionMeta, options.systemPromptAppend)
      : options.sessionMeta;
    const common: NewSessionRequest = {
      cwd: options.cwd,
      additionalDirectories: this.#additionalDirectoriesForSession(
        options.additionalDirectories,
      ),
      mcpServers: options.mcpServers === undefined ? [] : [...options.mcpServers],
      _meta: sessionMeta,
    };
    let priorSessionId =
      options.sessionRef === undefined
        ? undefined
        : sessionIdFromEnvelope(options.sessionRef, this.#descriptor.id, this.#descriptor.sourceId);
    const pendingFork = objectValue(options.sessionRef?.ref['kikiFork']);
    if (pendingFork !== undefined && priorSessionId !== undefined) {
      if (pendingFork['handoff'] === true || this.#capabilities.sessionCapabilities?.fork === undefined || this.#capabilities.sessionCapabilities?.fork === null) {
        priorSessionId = undefined;
      } else {
        const point = objectValue(pendingFork['point']);
        if (point === undefined || typeof point['messageId'] !== 'string' || typeof point['messageFingerprint'] !== 'string') throw new AcpProtocolError('Invalid persisted ACP fork point');
        const canResume = this.#capabilities.sessionCapabilities?.resume !== undefined && this.#capabilities.sessionCapabilities?.resume !== null;
        const forked = await this.#requestDuringStartup(connection.agent.request(methods.agent.session.fork, {
          sessionId: priorSessionId, cwd: options.cwd,
          ...(canResume ? {} : { mcpServers: common.mcpServers }),
          _meta: { jetbrains: { air: { fork: point } } },
        }), deadline, options.signal);
        await options.onFork?.({ executorId: this.#descriptor.id, version: SESSION_REF_VERSION, ref: { sessionId: forked.sessionId } });
        const resumed = canResume
          ? await this.#requestDuringStartup(connection.agent.request(methods.agent.session.resume, {
            ...common, sessionId: forked.sessionId,
          }), deadline, options.signal) : forked;
        return {
          sessionId: forked.sessionId, mode: 'resume',
          configOptions: sessionConfigOptionsFromResponse(resumed),
          currentModeId: resumed.modes?.currentModeId,
          availableModes: resumed.modes?.availableModes.map((mode) => mode.id),
          requestMeta: common._meta ?? undefined,
        };
      }
    }

    const allowRetired = options.allowRetiredSessionFallback === true;
    let retiredSessionFallback = false;
    if (
      priorSessionId !== undefined &&
      this.#capabilities.sessionCapabilities?.resume !== null &&
      this.#capabilities.sessionCapabilities?.resume !== undefined
    ) {
      this.#setOpeningMode('resume');
      try {
        const response = await this.#requestDuringStartup(
          connection.agent.request(methods.agent.session.resume, {
            ...common,
            sessionId: priorSessionId,
          }),
          deadline,
          options.signal,
        );
        return {
          sessionId: priorSessionId,
          mode: 'resume',
          configOptions: sessionConfigOptionsFromResponse(response),
          currentModeId: response.modes?.currentModeId,
          availableModes: response.modes?.availableModes.map((mode) => mode.id),
          requestMeta: common._meta ?? undefined,
          sessionMeta: response._meta ?? undefined,
        };
      } catch (error) {
        if (!isFallbackSessionError(error, allowRetired)) throw error;
        if (allowRetired && isRetiredSessionError(error)) retiredSessionFallback = true;
      }
    }

    if (priorSessionId !== undefined && this.#capabilities.loadSession === true) {
      this.#setOpeningMode('load');
      try {
        return await this.#openLoadedSession(common, priorSessionId, deadline, options.signal);
      } catch (error) {
        if (!isFallbackSessionError(error, allowRetired)) throw error;
        if (allowRetired && isRetiredSessionError(error)) retiredSessionFallback = true;
      }
    }

    if (options.requireResume === true && !retiredSessionFallback) {
      throw new AcpClientError(AcpClientErrorCode.SessionOpenFailed, 'The requested external session cannot be resumed or loaded', {
        details: {
          resumeSupported: this.#capabilities.sessionCapabilities?.resume !== undefined && this.#capabilities.sessionCapabilities.resume !== null,
          loadSupported: this.#capabilities.loadSession === true,
        },
      });
    }
    this.#setOpeningMode('new');
    const newSessionRequest: NewSessionRequest = {
      ...common,
      _meta: options.systemPromptOverride === undefined ? sessionMeta : { ...sessionMeta, systemPromptOverride: options.systemPromptOverride },
    };
    const response = await this.#requestDuringStartup(
      connection.agent.request(methods.agent.session.new, newSessionRequest),
      deadline,
      options.signal,
    );
    return {
      sessionId: response.sessionId,
      mode: 'new',
      configOptions: sessionConfigOptionsFromResponse(response),
      currentModeId: response.modes?.currentModeId,
      availableModes: response.modes?.availableModes.map((mode) => mode.id),
      requestMeta: newSessionRequest._meta ?? undefined,
      sessionMeta: response._meta ?? undefined,
    };
  }

  async #openLoadedSession(
    common: NewSessionRequest,
    sessionId: string,
    deadline: number,
    signal: AbortSignal | undefined,
  ): Promise<OpenResponse> {
    const gate: LoadReplayGate = { sessionId };
    this.#loadReplayGate = gate;
    try {
      const response = await this.#requestDuringStartup(
        this.#connection!.agent.request(methods.agent.session.load, { ...common, sessionId }), deadline, signal,
      );
      return {
        sessionId,
        mode: 'load',
        configOptions: sessionConfigOptionsFromResponse({ ...response, configOptions: response.configOptions ?? gate.candidateConfigOptions }),
        currentModeId: response.modes?.currentModeId,
        availableModes: response.modes?.availableModes.map((mode) => mode.id),
        requestMeta: common._meta ?? undefined,
        sessionMeta: response._meta ?? undefined,
      };
    } finally {
      if (this.#loadReplayGate === gate) this.#loadReplayGate = undefined;
    }
  }

  #additionalDirectoriesForSession(
    additionalDirectories: readonly string[] | undefined,
  ): string[] | undefined {
    if (additionalDirectories === undefined || additionalDirectories.length === 0) {
      return undefined;
    }
    if (
      this.#capabilities.sessionCapabilities?.additionalDirectories !== null
      && this.#capabilities.sessionCapabilities?.additionalDirectories !== undefined
    ) {
      return [...additionalDirectories];
    }
    this.#options.logger?.debug?.(
      'ACP agent does not declare additionalDirectories support; omitting additional directories',
      { count: additionalDirectories.length },
    );
    return undefined;
  }

  async #reserveEventFrame(line: string): Promise<void> {
    let message: Record<string, unknown>;
    try {
      const value = JSON.parse(line) as unknown;
      if (typeof value !== 'object' || value === null || Array.isArray(value)) return;
      message = value as Record<string, unknown>;
    } catch {
      return;
    }
    const method = message['method'];
    if (typeof method !== 'string' || !this.#isEventMethod(method)) return;
    const active = this.#activeTurn;
    if (active === undefined || (this.#state === 'opening_session' && this.#openingMode === 'load')) return;
    const reservation = await active.queue.reserve();
    this.#pendingEventReservations.push({ active, reservation });
  }

  #isEventMethod(method: string): boolean {
    const sourceId = this.#descriptor.sourceId ?? this.#descriptor.id;
    return method === methods.client.session.update ||
      method === UNKNOWN_UPDATE_METHOD ||
      (sourceId === 'grok-acp' && (method === '_x.ai/session_notification' || method === '_x.ai/session/update')) ||
      (sourceId === 'copilot-acp' && method === 'github.com/copilot/sessionEvent');
  }

  #handleSessionUpdate(params: unknown, method = 'session/update'): void {
    const pending = this.#pendingEventReservations.shift();
    try {
      const sourceId = this.#descriptor.sourceId ?? this.#descriptor.id;
      const merged = sourceId === 'grok-acp' ? this.#grokInputMerger.normalize(params, method) : params;
      let normalized: unknown;
      if (this.#isAntigravity()) {
        const repaired = this.#antigravityReadRepair.repair(merged);
        const planned = this.#antigravityUpdateStepsPlans(repaired);
        if (planned === undefined) {
          pending?.reservation.release();
          return;
        }
        normalized = normalizeAntigravitySessionUpdate(planned, {
          readPreEditFile: this.#options.antigravityHooks?.readPreEditFile,
        });
      } else if (sourceId === 'devin-acp') {
        normalized = normalizeDevinSessionUpdate(merged);
      } else {
        normalized = merged;
      }
      const mapped = mapAcpSessionNotification(normalized, method);
      const advertised = mapped.event.type === 'config.update'
        ? mapped.event.configOptions as SessionConfigOption[]
        : undefined;
      if (advertised !== undefined) {
        this.#latestConfigOptions = advertised;
        this.#configOptionsWaiter?.();
        const gate = this.#loadReplayGate;
        if (gate !== undefined && mapped.sessionId === gate.sessionId) gate.candidateConfigOptions = advertised;
      }
      if (mapped.event.type === 'commands.update') {
        const names = extractCommandNames(mapped.event.commands);
        this.#advertisedCommands = names;
        if (this.#openResult !== undefined && mapped.sessionId === this.#openResult.sessionId) {
          this.#openResult = { ...this.#openResult, availableCommands: names };
        }
      }
      if (this.#openResult !== undefined && mapped.sessionId === this.#openResult.sessionId) {
        if (advertised !== undefined) this.#openResult = { ...this.#openResult, configOptions: advertised };
        const mode = mapped.event.type === 'mode.update'
          ? mapped.event.currentModeId
          : advertised?.find((option) => option.category === 'mode' && option.type === 'select')?.currentValue;
        if (typeof mode === 'string') {
          this.#observedModeId = mode;
          this.#modeWaiter?.(mode);
        }
      }
      if (mapped.sessionId === this.#loadReplayGate?.sessionId ||
          objectValue(objectValue(normalized)?.['_meta'])?.['isReplay'] === true) {
        pending?.reservation.release();
        this.#loadReplayCount += 1;
        return;
      }
      const active = pending?.active ?? this.#activeTurn;
      if (
        active !== undefined &&
        !active.finished &&
        (pending?.active === active || active === this.#activeTurn) &&
        mapped.sessionId === this.#openResult?.sessionId
      ) {
        active.lastProgressAt = Date.now();
        if (mapped.event.type === 'tool.call' || mapped.event.type === 'tool.update') {
          const previous = active.toolCalls.get(mapped.event.toolCallId);
          const rawUpdate = objectValue(objectValue(normalized)?.['update']);
          const nextMeta: TrackedToolMeta = {
            kind: mapped.event.kind === undefined ? previous?.kind : permissionToolKind.safeParse(mapped.event.kind).data,
            locations: mapped.event.locations === undefined ? previous?.locations : permissionToolLocations.safeParse(mapped.event.locations).data,
            title: mapped.event.title ?? previous?.title,
            rawInput: mapped.event.rawInput === undefined ? previous?.rawInput : mapped.event.rawInput,
            meta: rawUpdate?.['_meta'] === undefined ? previous?.meta : rawUpdate['_meta'],
          };
          active.toolCalls.set(mapped.event.toolCallId, nextMeta);
          if (this.#isAntigravity()) {
            this.#trackAntigravityToolLifecycle(active, mapped.event.toolCallId, nextMeta, mapped.event.status);
          }
        } else if (this.#isAntigravity() && active.holding) {
          this.#handleAntigravityPostSettleEvent(active, mapped.event);
        }
        if (pending?.active === active) pending.reservation.commit(mapped.event);
        else active.queue.push(mapped.event);
        return;
      }
      pending?.reservation.release();
    } catch (error) {
      pending?.reservation.release();
      const protocolError =
        error instanceof AcpProtocolError
          ? error
          : new AcpProtocolError('Invalid ACP session/update notification', {
              cause: error,
            });
      this.#protocolFailure = protocolError;
      this.#connection?.close(protocolError);
    }
  }

  #trackAntigravityToolLifecycle(
    active: ActiveTurn,
    toolCallId: string,
    meta: TrackedToolMeta,
    status: string | undefined,
  ): void {
    const terminal = status !== undefined && TERMINAL_TOOL_STATUSES.has(status);
    if (terminal) {
      active.outlivingCommands.delete(toolCallId);
      active.outlivingSchedules.delete(toolCallId);
      active.openSubagentCalls.delete(toolCallId);
      if (status === 'failed' || status === 'cancelled') {
        active.subagentCalls.delete(toolCallId);
      } else if (classifyAntigravitySubagentToolCall({ kind: meta.kind ?? undefined, title: meta.title, meta: meta.meta }) === 'subagent') {
        active.subagentCalls.add(toolCallId);
      }
    } else {
      const info = { kind: meta.kind ?? undefined, title: meta.title, rawInput: meta.rawInput };
      if (antigravityIsScheduleToolCall(info)) {
        active.outlivingSchedules.add(toolCallId);
      } else if (antigravityCommandOutlivesPrompt(info)) {
        active.outlivingCommands.add(toolCallId);
      }
      if (classifyAntigravitySubagentToolCall({ kind: meta.kind ?? undefined, title: meta.title, meta: meta.meta }) === 'subagent') {
        active.subagentCalls.add(toolCallId);
        active.openSubagentCalls.add(toolCallId);
      }
    }
    if (active.holding) {
      if (active.debounceTimer !== undefined) {
        clearTimeout(active.debounceTimer);
        active.debounceTimer = undefined;
      }
      active.holdGeneration += 1;
      void this.#evaluateHold(active);
    }
  }

  #handleAntigravityPostSettleEvent(active: ActiveTurn, event: NormalizedExecutorEvent): void {
    const timing = this.#options.antigravityHooks?.timing;
    if (event.type === 'message.delta' || event.type === 'thought.delta' || event.type === 'plan.update') {
      active.replyActive = true;
      if (active.debounceTimer !== undefined) {
        clearTimeout(active.debounceTimer);
        active.debounceTimer = undefined;
      }
      const openReplyMs = timing?.openReplySilenceMs ?? DEFAULT_AGY_OPEN_REPLY_SILENCE_MS;
      this.#armOpenReplyTimer(active, active.holdGeneration, active.promptSequence, openReplyMs);
      return;
    }
    if (event.type === 'usage' && active.replyActive) {
      active.replyActive = false;
      if (active.openReplyTimer !== undefined) {
        clearTimeout(active.openReplyTimer);
        active.openReplyTimer = undefined;
      }
      active.holdGeneration += 1;
      void this.#evaluateHold(active);
    }
  }

  #releasePendingEventReservations(active?: ActiveTurn): void {
    for (let index = this.#pendingEventReservations.length - 1; index >= 0; index -= 1) {
      const pending = this.#pendingEventReservations[index];
      if (active !== undefined && pending?.active !== active) continue;
      pending?.reservation.release();
      this.#pendingEventReservations.splice(index, 1);
    }
  }

  async #requestDuringStartup<T>(
    promise: Promise<T>,
    deadline: number,
    signal?: AbortSignal,
  ): Promise<T> {
    try {
      return await this.#withStartupDeadline(promise, deadline, signal);
    } catch (error) {
      if (this.#protocolFailure !== undefined) throw this.#protocolFailure;
      throw error;
    }
  }

  async #withStartupDeadline<T>(
    promise: Promise<T>,
    deadline: number,
    signal?: AbortSignal,
  ): Promise<T> {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new AcpClientError(
        AcpClientErrorCode.StartupTimeout,
        'ACP startup timed out',
      );
    }
    let timer: NodeJS.Timeout | undefined;
    let removeAbort: (() => void) | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(
          new AcpClientError(
            AcpClientErrorCode.StartupTimeout,
            'ACP startup timed out',
          ),
        );
      }, remaining);
    });
    const aborted =
      signal === undefined
        ? undefined
        : new Promise<never>((_, reject) => {
            const onAbort = (): void => {
              reject(
                new AcpClientError(
                  AcpClientErrorCode.Cancelled,
                  'ACP startup was cancelled',
                  { cause: abortReason(signal) },
                ),
              );
            };
            if (signal.aborted) onAbort();
            else signal.addEventListener('abort', onAbort, { once: true });
            removeAbort = () => {
              signal.removeEventListener('abort', onAbort);
            };
          });
    try {
      return await Promise.race(
        aborted === undefined ? [promise, timeout] : [promise, timeout, aborted],
      );
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      removeAbort?.();
    }
  }

  #observeProcess(child: HostProcessLike): void {
    void child.wait().then(
      (exitCode) => {
        if (this.#process !== child) return;
        this.#process = undefined;
        if (this.#intentionalExit.has(child) || this.#state === 'closing') return;
        this.#exitedProcesses.add(child);
        if (exitCode === 0) return;
        this.#connection?.close(
          new AcpClientError(
            AcpClientErrorCode.Disconnected,
            `ACP agent exited with code ${String(exitCode)}`,
          ),
        );
        if (this.#state === 'ready' || this.#state === 'cold') this.#setState('cold');
        else if (this.#state !== 'closed') this.#setState('broken');
      },
      (error) => {
        if (this.#process !== child) return;
        this.#options.logger?.error?.('Failed while waiting for ACP process', {
          error: error instanceof Error ? error.message : String(error),
        });
        if (this.#state !== 'closing' && this.#state !== 'closed') {
          this.#setState('broken');
        }
      },
    );
  }

  #observeConnection(connection: ClientConnection): void {
    void connection.closed.then(() => {
      void this.#disposeExitedProcesses();
      if (this.#connection !== connection) return;
      this.#connection = undefined;
      if (this.#state === 'closing' || this.#state === 'closed') return;
      if (this.#state === 'ready' || this.#state === 'cold') {
        this.#setState('cold');
      } else {
        this.#setState('broken');
      }
    });
  }

  async #disposeExitedProcesses(): Promise<void> {
    const processes = [...this.#exitedProcesses];
    this.#exitedProcesses.clear();
    for (const child of processes) {
      try {
        await child.dispose();
      } catch (error) {
        this.#options.logger?.warn?.('Failed to dispose exited ACP process', {
          pid: child.pid,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  async #cleanupTransport(closeState: boolean): Promise<void> {
    try {
      this.#connection?.close();
    } finally {
      try {
        await this.#terminateCurrentProcess();
      } finally {
        await this.#disposeExitedProcesses();
        this.#releasePendingEventReservations();
        this.#connection = undefined;
        this.#process = undefined;
        if (closeState) this.#setState('closed');
      }
    }
  }

  async #terminateCurrentProcess(): Promise<void> {
    const child = this.#process;
    if (child === undefined) return;
    try {
      await this.#terminateProcess(child);
    } finally {
      if (this.#process === child) this.#process = undefined;
    }
  }

  async #terminateProcess(child: HostProcessLike): Promise<void> {
    this.#intentionalExit.add(child);
    try {
      if (child.exitCode !== null) return;
      const grace = this.#descriptor.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS;
      const eofGrace = this.#descriptor.stdinCloseGraceMs ?? 0;
      if (eofGrace > 0 && !child.stdin.destroyed && !child.stdin.writableEnded) {
        try { child.stdin.end(); } catch {}
        const closedAfterEof = await Promise.race([
          child.wait().then(() => true, () => true),
          delay(eofGrace).then(() => false),
        ]);
        if (closedAfterEof) return;
      }
      await this.#sendTermination(child, false);
      const exited = await Promise.race([
        child.wait().then(() => true, () => true),
        delay(grace).then(() => false),
      ]);
      if (!exited) {
        await this.#sendTermination(child, true);
        const killed = await waitWithinGrace(child.wait(), grace);
        if (!killed) {
          this.#options.logger?.warn?.('ACP process did not exit within grace after forced termination', {
            pid: child.pid,
            graceMs: grace,
          });
        }
      }
    } finally {
      await child.dispose();
    }
  }

  async #sendTermination(child: HostProcessLike, force: boolean): Promise<void> {
    try {
      if (this.#platform === 'win32') {
        const grace = this.#descriptor.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS;
        const args = ['/PID', String(child.pid), '/T'];
        if (force) args.push('/F');
        const taskkill = await this.#processService.spawn('taskkill', args, {
          shell: false,
          windowsHide: true,
          mergeStderr: false,
        });
        try {
          const completed = await waitWithinGrace(taskkill.wait(), grace);
          if (!completed) {
            this.#options.logger?.warn?.('taskkill timed out while terminating ACP process', {
              pid: child.pid,
              force,
              graceMs: grace,
            });
            await taskkill.kill('SIGKILL').catch(() => undefined);
          }
        } finally {
          try { await taskkill.dispose(); } catch {}
        }
      } else {
        await child.kill(force ? 'SIGKILL' : 'SIGTERM');
      }
    } catch (error) {
      this.#options.logger?.warn?.('Failed to terminate ACP process', {
        pid: child.pid,
        force,
        error: error instanceof Error ? error.message : String(error),
      });
      if (force) await child.kill('SIGKILL').catch(() => undefined);
    }
  }

  #disconnectError(message: string, cause?: unknown): AcpClientError {
    if (this.#protocolFailure !== undefined) return this.#protocolFailure;
    return new AcpClientError(AcpClientErrorCode.Disconnected, message, {
      cause,
      details: { stderrTail: this.stderrTail() },
    });
  }

  #decorateError(error: unknown, fallback: AcpClientErrorCode): AcpClientError {
    if (error instanceof AcpClientError) return error;
    const message = error instanceof Error ? error.message : String(error);
    return new AcpClientError(error instanceof RequestError && error.code === RequestError.authRequired().code
      ? AcpClientErrorCode.AuthenticationRequired : fallback, message, {
      cause: error,
      details: { stderrTail: this.stderrTail() },
    });
  }

  #setOpeningMode(mode: Exclude<AcpSessionOpenMode, 'live'>): void {
    this.#openingMode = mode;
    this.#setState('opening_session');
  }

  #setState(state: AcpClientState): void {
    this.#state = state;
    try {
      this.#options.onStateChange?.(this.status());
    } catch (error) {
      try {
        this.#options.logger?.error?.('ACP state observer failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      } catch {}
    }
  }
}

export function sessionConfigOptionsFromResponse(value: unknown): SessionConfigOption[] {
  const record = objectValue(value);
  const standard = record?.['configOptions'];
  if (Array.isArray(standard) && standard.length > 0) return standard as SessionConfigOption[];
  const meta = objectValue(record?.['_meta']);
  const sessionConfig = objectValue(meta?.['x.ai/sessionConfig']);
  const rawOptions = sessionConfig?.['options'];
  if (!Array.isArray(rawOptions)) return [];
  const options: SessionConfigOption[] = [];
  for (const raw of rawOptions) {
    const item = objectValue(raw);
    if (item === undefined) continue;
    const valueId = item['id'];
    const category = item['category'];
    // Keep unknown vendor categories visible instead of dropping them: the
    // ACP spec allows arbitrary category names, and descriptors can address
    // them through explicit config ids or custom config categories.
    if (typeof valueId !== 'string' || typeof category !== 'string') continue;
    const known = category === 'model' || category === 'mode';
    const optionId = known
      ? (category === 'model' ? 'model' : 'reasoning_effort')
      : category;
    const existing = options.find((candidate) => candidate.id === optionId);
    const choice = {
      value: valueId,
      name: typeof item['label'] === 'string' ? item['label'] : valueId,
      description: typeof item['description'] === 'string' ? item['description'] : undefined,
    };
    if (existing === undefined) {
      options.push({
        id: optionId,
        name: known ? (category === 'model' ? 'Model' : 'Reasoning effort') : category,
        category: known ? (category === 'model' ? 'model' : 'thought_level') : category,
        type: 'select',
        currentValue: item['selected'] === true ? valueId : '',
        options: [choice],
        ...(known ? { _meta: { 'kiki.transport': 'session/set_model' } } : {}),
      });
      continue;
    }
    if (existing.type !== 'select') continue;
    const directOptions = existing.options as Array<typeof choice>;
    directOptions.push(choice);
    if (item['selected'] === true) existing.currentValue = valueId;
  }
  for (const option of options) {
    if (option.type === 'select' && option.currentValue === '') {
      const first = option.options[0];
      if (first !== undefined && 'value' in first) option.currentValue = first.value;
    }
  }
  return grokModelOptions(options, objectValue(record?.['models'])?.['availableModels']);
}

export function grokModelOptions(options: readonly SessionConfigOption[], rawModels: unknown): SessionConfigOption[] {
  const model = options.find((option) => option.category === 'model' && option._meta?.['kiki.transport'] === 'session/set_model');
  if (model === undefined || model.type !== 'select' || !Array.isArray(rawModels)) return [...options];
  const models = rawModels.slice(0, 1024).map(objectValue).filter((value) => value !== undefined);
  const selected = models.find((value) => value['modelId'] === model.currentValue || value['id'] === model.currentValue);
  const meta = objectValue(selected?.['_meta']);
  const result = options.filter((option) => option.category !== 'thought_level').map((option) => option.id === model.id
    ? { ...option, _meta: { ...option._meta, 'kiki.models': rawModels } } : option);
  if (meta?.['supportsReasoningEffort'] === false) return result;
  const rawEfforts = meta?.['reasoningEfforts'];
  if (!Array.isArray(rawEfforts)) return [...result, ...options.filter((option) => option.category === 'thought_level')];
  const choices = rawEfforts.flatMap((value) => {
    const effort = objectValue(value);
    return typeof effort?.['id'] === 'string' ? [{ value: effort['id'], name: typeof effort['label'] === 'string' ? effort['label'] : effort['id'], description: typeof effort['description'] === 'string' ? effort['description'] : undefined }] : [];
  });
  const prior = options.find((option) => option.category === 'thought_level');
  const current = typeof meta?.['reasoningEffort'] === 'string' ? meta['reasoningEffort']
    : typeof prior?.currentValue === 'string' && choices.some((choice) => choice.value === prior.currentValue) ? prior.currentValue : choices[0]?.value;
  if (current === undefined) return result;
  if (!choices.some((choice) => choice.value === current)) choices.unshift({ value: current, name: current, description: undefined });
  return [...result, { id: 'reasoning_effort', name: 'Reasoning effort', category: 'thought_level', type: 'select', currentValue: current,
    options: choices, _meta: { 'kiki.transport': 'session/set_model' } }];
}

function isAntigravityBusyError(error: unknown): boolean {
  const candidates: unknown[] = [];
  if (error instanceof RequestError) {
    candidates.push(error.message);
    const data = objectValue(error.data);
    candidates.push(data?.['message'], data?.['details']);
  } else if (error instanceof Error) {
    candidates.push(error.message);
  }
  return candidates.some(
    (value) => typeof value === 'string' && value.trim().startsWith('Agent is already processing'),
  );
}

function aggregatePromptUsages(usages: ReadonlyMap<number, PromptUsage>): PromptUsage | undefined {
  if (usages.size === 0) return undefined;
  let inputTokens = 0;
  let outputTokens = 0;
  let totalTokens = 0;
  let thoughtTokens: number | undefined;
  let cachedReadTokens: number | undefined;
  let cachedWriteTokens: number | undefined;
  for (const [, usage] of [...usages.entries()].toSorted(([left], [right]) => left - right)) {
    inputTokens += usage.inputTokens;
    outputTokens += usage.outputTokens;
    totalTokens += usage.totalTokens;
    if (typeof usage.thoughtTokens === 'number' && Number.isFinite(usage.thoughtTokens)) {
      thoughtTokens = (thoughtTokens ?? 0) + usage.thoughtTokens;
    }
    if (typeof usage.cachedReadTokens === 'number' && Number.isFinite(usage.cachedReadTokens)) {
      cachedReadTokens = (cachedReadTokens ?? 0) + usage.cachedReadTokens;
    }
    if (typeof usage.cachedWriteTokens === 'number' && Number.isFinite(usage.cachedWriteTokens)) {
      cachedWriteTokens = (cachedWriteTokens ?? 0) + usage.cachedWriteTokens;
    }
  }
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    ...(thoughtTokens === undefined ? {} : { thoughtTokens }),
    ...(cachedReadTokens === undefined ? {} : { cachedReadTokens }),
    ...(cachedWriteTokens === undefined ? {} : { cachedWriteTokens }),
  };
}

function extractCommandNames(commands: readonly unknown[]): string[] {
  const seen = new Set<string>();
  const names: string[] = [];
  for (const entry of commands) {
    const raw = typeof entry === 'string' ? entry : objectValue(entry)?.['name'];
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (trimmed.length === 0) continue;
    const normalized = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    names.push(normalized);
  }
  return names;
}

function objectValue(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}
