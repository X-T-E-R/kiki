import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { mergeChildEnv } from '@kiki/kaos/exec-env';
import { sanitizeProviderError } from '@kiki/oauth';
import { abortable, abortError } from '#/_base/utils/abort';
import { kikiChildDefaults } from '#/app/bootstrap/childEnvironment';
import { killWindowsChildTrees, killWindowsProcessTree } from '#/os/backends/node-local/windowsProcessTree';
import { HostProcessError, HostProcessErrorCode } from '#/os/interface/hostProcess';

import {
  PLUGIN_IM_COMPLETE_LIMITS, PLUGIN_IM_DIAGNOSTIC_LIMITS,
  decodeLlmBinding, managedProcessRequestSchema, nativePluginLlmProviderDescriptionSchema,
  type ManagedProcessRequest, type ManagedProcessStatus,
  asrProviderDefinitionSchema, asrTranscribeInputSchema, asrTranscribeResultSchema, harnessAccountConnectionSchema, harnessAccountListSchema, harnessAccountSourceDefinitionSchema, harnessQuotaActionResponseSchema, harnessQuotaBatchSchema, harnessQuotaSourceDefinitionSchema, llmProviderContributionDefinitionSchema, mediaProviderDefinitionSchema,
  pluginImAdapterDefinitionSchema, pluginImDiagnosticReportSchema, pluginImHistoryPageSchema, pluginImHistoryRequestSchema, pluginLlmProviderDescriptionSchema, pluginLlmStreamEventSchema, pluginProviderQuotaReadResultSchema, pluginProviderQuotaTargetDescriptorSchema, providerQuotaSourceDefinitionSchema, sessionSourceDefinitionSchema,
  type AsrProviderDefinition, type AsrTranscribeInput, type AsrTranscribeResult, type HarnessAccount, type HarnessAccountConnection, type HarnessAccountPrepareInput, type HarnessAccountSourceDefinition,
  type HarnessQuotaActionId, type HarnessQuotaActionResponse, type HarnessQuotaReading, type HarnessQuotaSourceDefinition, type LlmProviderContributionDefinition, type PluginHarnessQuotaSnapshot,
  type ImInboundDiagnostic, type MediaConnection, type MediaProviderDefinition, type PluginImAdapterDefinition, type PluginImEvent, type PluginLlmProviderDescription, type PluginLlmStreamEvent, type PluginLlmStreamRequest, type PluginMediaApi, type PluginMessagesApi, type PluginProviderQuotaReadResult, type PluginProviderQuotaTargetDescriptor, type ProviderQuotaSourceDefinition, type SessionSourceDefinition,
} from '@kiki/protocol';
import { AsyncEventQueue } from '#/_base/asyncEventQueue';
import { parsePluginImEvent, pluginImDeliverySchema, pluginImIdentitySchema, type PluginImConnection } from './imAdapter';
import { toolContributionSchema, type PluginTool } from './contributions';
import type { ExecutableToolResult, ToolUpdate } from '#/tool/toolContract';
import { pluginControlBindingSchema, pluginControlEventSchema, type PluginControlBinding, type PluginInvocation } from '@kiki/plugin-sdk';
import type { PanelInvocation } from './panelAccess';
import type { NativePluginLlmProviderDescription } from './pluginLlmDirectory';
import type { GatewayListener } from '#/kosong/contract/provider';
import { tcpOwner } from '#/os/backends/node-local/tcpOwner';
import type { PluginExecutionScope } from './pluginHostService';
import { PluginToolOutput } from './toolOutput';
import { MAX_UPLOAD_CHUNK_BYTES, PanelStream, type PluginPanelStream } from './panelStream';
import type { IsolatedPluginInvocation, IsolatedPluginResult } from '#/app/cordisRuntime/cordisRuntime';
import { matchesInvocation } from '#/app/cordisRuntime/isolationProtocol';
import {
  parsePluginImRequest, pluginImReceipt, sanitizePluginImCapabilities, sanitizePluginImReceipt, sanitizePluginImRoutes,
  type PluginImBridge,
} from './pluginImBridge';

export const PLUGIN_RPC_VERSION = 1;
const IDLE_MS = 90_000;
const HANDSHAKE_MS = 15_000;
const INTERRUPT_EXIT_GRACE_MS = 200;
const SHUTDOWN_LIFECYCLE_TIMEOUT_MS = 1_500;
const SHUTDOWN_EXIT_GRACE_MS = 500;
const HANDSHAKE_BACKOFF_BASE_MS = 15_000;
const HANDSHAKE_BACKOFF_MAX_MS = 120_000;
const MAX_RPC_LINE_CHARS = 16 * 1024 * 1024;
const MAX_LLM_REQUEST_BYTES = 128 * 1024 * 1024;
const PANEL_REQUEST_TIMEOUT_MS = 60_000;
const LLM_DESCRIBE_TIMEOUT_MS = 30_000;
const MAX_STDERR_TAIL_CHARS = 4_096;

export interface PluginContributionInvalidationEvent {
  readonly kind: 'llm_provider' | 'provider_quota';
  readonly id: string;
}

export interface PluginHostUnexpectedExit {
  readonly pluginId: string;
  readonly reason: string;
  readonly code?: number | null;
  readonly signal?: NodeJS.Signals | null;
  readonly activeHarnessLeases: number;
  readonly activeImListeners: number;
  readonly pendingCalls: number;
  readonly stderrTail?: string;
}

async function pinGatewayListener(baseUrl: string, signal?: AbortSignal) {
  const url = new URL(baseUrl);
  const host = url.hostname === '[::1]' ? '::1' : url.hostname;
  const port = Number(url.port || 80);
  const owner = await tcpOwner(host, port, 0, signal);
  if (!owner) throw new Error('Local gateway listener unavailable or ambiguous');
  const listener: GatewayListener = {
    address: owner.address,
    async matches(signal, peerPort) {
      const current = await tcpOwner(host, port, peerPort, signal);
      return current?.identity === owner.identity && current.address === owner.address;
    },
  };
  return { listener, identity: `${owner.address}:${port}/${owner.identity}` };
}

function sanitizePluginStderr(text: string): string {
  return text
    .replaceAll(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [redacted]')
    .replaceAll(/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|authorization|password|secret)\s*[:=]\s*["']?)(?!Bearer\b)[^\s"',;}{]{6,}/gi, '$1[redacted]')
    .replaceAll(/(https?:\/\/|socks5h?:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, '$1[redacted]:[redacted]@')
    .trim();
}

function publicText(text: string, keys: string[]): string;
function publicText(text: string | undefined, keys: string[]): string | undefined;
function publicText(text: string | undefined, keys: string[]): string | undefined {
  if (!text || !keys.some((key) => text.includes(key))) return text;
  return sanitizeProviderError(text, { secrets: keys });
}

function assertPublicId(id: string, keys: string[]): void {
  if (publicText(id, keys) !== id) {
    throw new Error('Gateway credential in public identifier');
  }
}

function publicPanelResult(value: unknown, keys: string[]): unknown {
  if (typeof value === 'string') {
    if (keys.includes(value)) throw new Error('Gateway credential in panel result');
    return publicText(value, keys);
  }
  if (Array.isArray(value)) return value.map((item) => publicPanelResult(item, keys));
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([name, item]) => [publicText(name, keys), publicPanelResult(item, keys)]));
}

function validToolResult(result: unknown, references: ReadonlySet<string>): result is ExecutableToolResult {
  if (typeof result !== 'object' || result === null || !('output' in result)) return false;
  const { output, isError } = result as { output: unknown; isError?: unknown };
  if (isError !== undefined && typeof isError !== 'boolean') return false;
  if (typeof output === 'string') return true;
  return Array.isArray(output) && output.every((part: unknown) => {
    if (typeof part !== 'object' || part === null || !('type' in part)) return false;
    const value = part as { type: unknown; text?: unknown; imageUrl?: { url?: unknown } };
    return (value.type === 'text' && typeof value.text === 'string') ||
      (value.type === 'image_url' && typeof value.imageUrl?.url === 'string' &&
        (references.has(value.imageUrl.url) || /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(value.imageUrl.url)));
  });
}

type Invocation = Omit<PluginInvocation, 'reportControl'> & {
  readonly origin: 'tool' | 'panel' | 'host';
  readonly agentId?: string;
  readonly panelId?: string;
  readonly panelInstanceId?: string;
};

interface Call {
  readonly invocation?: Invocation;
  readonly bindingWrites?: Set<string>;
  readonly interruptTool?: (reason: Error) => void;
  binding?: PluginControlBinding;
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason: Error) => void;
  readonly onProgress?: (update: ToolUpdate) => void;
  readonly media?: PluginMediaApi;
  readonly messages?: PluginMessagesApi;
  readonly output?: PluginToolOutput;
  readonly connection?: () => Promise<unknown>;
  readonly signal?: AbortSignal;
  readonly models?: import('@kiki/protocol').PluginModelsApi;
}

export interface PluginHostModelServices {
  readonly models: { list(options?: { readonly candidates?: readonly string[] }): Promise<import('@kiki/protocol').PluginModelCatalog> };
  readonly credentials: import('@kiki/protocol').PluginCredentialsApi;
  readonly managedProcess?: (request: ManagedProcessRequest) => Promise<ManagedProcessStatus>;
}

const childPid = z.number().int().positive();
const childStarted = z.object({ pid: childPid, route: z.boolean() });

export class PluginHost {
  private child: ChildProcessWithoutNullStreams | undefined;
  private readonly routeWorkers = new Set<number>();
  private readonly independentChildren = new Set<number>();
  private lineReader?: ReturnType<typeof createInterface>;
  private handshakeFailures = 0;
  private handshakeCooldownUntil = 0;
  private lastHandshakeError?: Error;
  private readonly pending = new Map<number, Call>();
  private readonly streams = new Set<PanelStream>();
  private readonly streamCalls = new Map<number, Call>();
  private readonly registered = new Set<string>();
  private readonly registeredSources = new Set<string>();
  private readonly registeredProviders = new Set<string>();
  private readonly registeredAsrProviders = new Map<string, AsrProviderDefinition>();
  private readonly registeredImAdapters = new Set<string>();
  private readonly imListeners = new Map<string, (event: PluginImEvent) => Promise<void>>();
  private readonly imAssemblies = new Map<string, { callId: number; characters: number; received: number; chunks: string[]; listener: (event: PluginImEvent) => Promise<void>; timer: ReturnType<typeof setTimeout> }>();
  private generation: string = randomUUID();
  private nextId = 0;
  private ready?: Promise<void>;
  private started = false;
  private activating = false;
  private activatedSettings?: string;

  private exited: Promise<void> = Promise.resolve();
  private idle?: ReturnType<typeof setTimeout>;
  private stopped = false;
  private activitySubscription?: { dispose(): void };
  private readonly imCalls = new Map<number, AbortController>();
  private nextImConnection = 0;
  private readonly imReportOwners = new Map<string, { id: number; accountId?: string; diagnostics: Map<string, ImInboundDiagnostic> }>();
  private readonly imDiagnostics = new Map<string, { accountId: string; diagnostics: Map<string, ImInboundDiagnostic> }>();

  constructor(
    readonly id: string,
    private readonly entry: string,
    private readonly definitions: readonly PluginTool[],
    private readonly sources: readonly SessionSourceDefinition[] = [],
    private readonly providers: readonly MediaProviderDefinition[] = [],
    private readonly lifecycle?: { readonly homeId?: string; readonly resident: boolean; readonly updateSettings: (values: Record<string, string | number | boolean | null>) => Promise<unknown>; readonly observeActivity?: (listener: (activity: readonly import('./pluginActivity').PluginActivity[]) => void) => { dispose(): void }; readonly focusSession?: (sessionId: string) => void; readonly im?: () => PluginImBridge | undefined },
    private readonly kikiHome?: string,
    private readonly imAdapters: readonly PluginImAdapterDefinition[] = [],
    private readonly harnessAccountSources: readonly HarnessAccountSourceDefinition[] = [],
    private readonly modelServices?: PluginHostModelServices,
    private readonly harnessQuotaSources: readonly HarnessQuotaSourceDefinition[] = [],
    private readonly quotaCache?: () => Promise<{ readonly sources: readonly PluginHarnessQuotaSnapshot[] }>,
    private readonly onUnexpectedExit?: (event: PluginHostUnexpectedExit) => void,
    private readonly asrProviders: readonly AsrProviderDefinition[] = [],
    private readonly asrStringSettings: readonly string[] = [],
    private readonly llmProviders: readonly LlmProviderContributionDefinition[] = [],
    private readonly providerQuotaSources: readonly ProviderQuotaSourceDefinition[] = [],
    private readonly onContributionInvalidated?: (event: PluginContributionInvalidationEvent) => void,
  ) {}

  private readonly modelStreams = new Map<number, { readonly owner: number; readonly controller: AbortController; readonly iterator: AsyncIterator<import('@kiki/protocol').PluginModelEvent>; busy: boolean }>();
  private nextModelStream = 0;

  private async closeModelStreams(owner?: number): Promise<void> {
    await Promise.all([...this.modelStreams].filter(([, stream]) => owner === undefined || stream.owner === owner).map(async ([id, stream]) => {
      this.modelStreams.delete(id);
      stream.controller.abort();
      await stream.iterator.return?.();
    }));
  }

  private readonly registeredHarnessAccountSources = new Set<string>();
  private readonly registeredHarnessQuotaSources = new Set<string>();
  private readonly registeredLlmProviders = new Map<string, { readonly supportsForceRefreshAuth: boolean }>();
  private readonly registeredProviderQuotaSources = new Set<string>();
  private readonly harnessAccountLeases = new Set<number>();
  private shutdown?: Promise<void>;
  private interruption?: Promise<void>;

  private gatewayKeys(settings: Record<string, unknown>, writes?: Set<string>): string[] {
    const keys = new Set(writes);
    for (const definition of this.llmProviders) {
      if (definition.schemaVersion !== 2 || settings[definition.bindingSetting] === undefined) continue;
      const binding = decodeLlmBinding(settings[definition.bindingSetting]);
      if (binding.auth === 'key') keys.add(binding.key);
    }
    return [...keys];
  }

  async describeLlmProvider(
    providerId: string,
    settings: Record<string, unknown>,
    dataDir: string,
    signal?: AbortSignal,
  ): Promise<{ readonly description: PluginLlmProviderDescription | NativePluginLlmProviderDescription; readonly supportsForceRefreshAuth: boolean }> {
    const definition = this.llmProviders.find((item) => item.id === providerId);
    const binding = definition?.schemaVersion === 2 ? decodeLlmBinding(settings[definition.bindingSetting]) : undefined;
    const pin = binding?.baseUrl.startsWith('http:') ? await pinGatewayListener(binding.baseUrl, signal) : undefined;
    const raw = await this.requestCancellable(
      'llm-provider-describe',
      { providerId, settings, dataDir, kikiHome: this.kikiHome, listenerIdentity: pin?.identity },
      signal,
      LLM_DESCRIBE_TIMEOUT_MS,
      () => {
        if (!this.registeredLlmProviders.has(providerId)) {
          throw new Error(`Plugin ${this.id} did not register LLM provider ${providerId}`);
        }
      },
    );
    if (binding) {
      const listener = pin?.listener;
      if (listener && !await listener.matches(signal)) throw new Error('Local gateway changed during description');
      const native = nativePluginLlmProviderDescriptionSchema.safeParse(raw);
      if (!native.success || native.data.target.baseUrl !== binding.baseUrl || native.data.target.auth !== binding.auth ||
        native.data.target.revision !== binding.revision || native.data.models.some((model) => !model.id.startsWith(`${providerId}/`))) {
        throw new Error(`Invalid native description or mismatched gateway binding for ${providerId}`);
      }
      const keys = this.gatewayKeys(settings);
      native.data.statusText = publicText(native.data.statusText, keys);
      native.data.accountSummary = publicText(native.data.accountSummary, keys);
      for (const model of native.data.models) {
        assertPublicId(model.id.slice(providerId.length + 1), keys);
        assertPublicId(model.wireModel, keys);
        model.displayName = publicText(model.displayName, keys);
        for (const effort of model.supportEfforts ?? []) assertPublicId(effort, keys);
        if (model.defaultEffort) assertPublicId(model.defaultEffort, keys);
      }
      return { description: { ...native.data, listener }, supportsForceRefreshAuth: false };
    }
    const parsed = pluginLlmProviderDescriptionSchema.safeParse(raw);
    if (!parsed.success) {
      throw new Error(`Plugin ${this.id} returned invalid LLM provider description for ${providerId}: ${parsed.error.message}`);
    }
    return {
      description: parsed.data,
      supportsForceRefreshAuth: this.registeredLlmProviders.get(providerId)?.supportsForceRefreshAuth === true,
    };
  }

  async forceRefreshLlmProviderAuth(
    providerId: string,
    settings: Record<string, unknown>,
    dataDir: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const raw = await this.requestCancellable(
      'llm-provider-force-refresh-auth',
      { providerId, settings, dataDir, kikiHome: this.kikiHome },
      signal,
      LLM_DESCRIBE_TIMEOUT_MS,
      () => {
        if (!this.registeredLlmProviders.has(providerId)) {
          throw new Error(`Plugin ${this.id} did not register LLM provider ${providerId}`);
        }
      },
    );
    return raw === true;
  }

  async listProviderQuotaTargets(
    sourceId: string,
    settings: Record<string, unknown>,
    dataDir: string,
    signal?: AbortSignal,
  ): Promise<readonly PluginProviderQuotaTargetDescriptor[]> {
    const raw = await this.requestCancellable(
      'provider-quota-list-targets',
      { sourceId, settings, dataDir, kikiHome: this.kikiHome },
      signal,
      LLM_DESCRIBE_TIMEOUT_MS,
      () => {
        if (!this.registeredProviderQuotaSources.has(sourceId)) {
          throw new Error(`Plugin ${this.id} did not register provider quota source ${sourceId}`);
        }
      },
    );
    const keys = this.gatewayKeys(settings);
    if (!Array.isArray(raw)) throw new Error(`Plugin ${this.id} returned invalid quota target list`);
    const result: PluginProviderQuotaTargetDescriptor[] = [];
    for (const entry of raw) {
      const parsed = pluginProviderQuotaTargetDescriptorSchema.safeParse(entry);
      if (!parsed.success) throw new Error(`Plugin ${this.id} returned invalid quota target descriptor`);
      const target = parsed.data;
      assertPublicId(target.id, keys);
      assertPublicId(target.revision, keys);
      target.label = publicText(target.label, keys);
      target.accountLabel = publicText(target.accountLabel, keys);
      target.sourceLabel = publicText(target.sourceLabel, keys);
      result.push(target);
    }
    return result;
  }

  async readProviderQuota(
    sourceId: string,
    targetId: string,
    settings: Record<string, unknown>,
    dataDir: string,
    signal?: AbortSignal,
  ): Promise<PluginProviderQuotaReadResult> {
    const raw = await this.requestCancellable(
      'provider-quota-read',
      { sourceId, targetId, settings, dataDir, kikiHome: this.kikiHome },
      signal,
      PANEL_REQUEST_TIMEOUT_MS,
      () => {
        if (!this.registeredProviderQuotaSources.has(sourceId)) {
          throw new Error(`Plugin ${this.id} did not register provider quota source ${sourceId}`);
        }
      },
    );
    const parsed = pluginProviderQuotaReadResultSchema.safeParse(raw);
    if (!parsed.success) {
      throw new Error(`Plugin ${this.id} returned invalid quota read result for ${sourceId}`);
    }
    const result = parsed.data;
    if (!result.ok && (result.reason === 'auth_required' || result.reason === 'unsupported')) {
      return { ok: false, reason: result.reason };
    }
    const keys = this.gatewayKeys(settings);
    if (!result.ok) result.message = publicText(result.message, keys);
    for (const meter of (result.ok ? result.meters : result.partialMeters) ?? []) {
      assertPublicId(meter.id, keys);
      meter.label = publicText(meter.label, keys);
      meter.message = publicText(meter.message, keys);
      meter.unit_label = publicText(meter.unit_label, keys);
      if (meter.window) {
        meter.window.label = publicText(meter.window.label, keys);
        meter.window.reset_timezone = publicText(meter.window.reset_timezone, keys);
      }
    }
    return result;
  }

  async *streamLlmProvider(
    providerId: string,
    request: PluginLlmStreamRequest,
    settings: Record<string, unknown>,
    dataDir: string,
    signal?: AbortSignal,
  ): AsyncIterable<PluginLlmStreamEvent> {
    if (this.stopped) throw new Error(`Plugin ${this.id} has been unloaded`);
    signal?.throwIfAborted();
    const encoded = Buffer.from(JSON.stringify(request), 'utf8');
    if (encoded.byteLength > MAX_LLM_REQUEST_BYTES) {
      yield {
        type: 'error',
        failure: {
          kind: 'request_too_large',
          message: `Plugin LLM request size (${encoded.byteLength} bytes) exceeds maximum limit (${MAX_LLM_REQUEST_BYTES} bytes).`,
          status: 413,
          retryable: false,
        },
      };
      return;
    }
    await (signal === undefined ? this.start() : abortable(this.start(), signal));
    signal?.throwIfAborted();
    const child = this.child;
    if (this.stopped || child === undefined) throw new Error('Plugin host was withdrawn');
    if (!this.registeredLlmProviders.has(providerId)) {
      throw new Error(`Plugin ${this.id} did not register LLM provider ${providerId}`);
    }
    const chunkCount = Math.max(1, Math.ceil(encoded.byteLength / MAX_UPLOAD_CHUNK_BYTES));
    const id = ++this.nextId;
    const controller = new AbortController();
    let connection: PanelStream | undefined;
    const queue = new AsyncEventQueue<PluginLlmStreamEvent>();
    let terminalReceived = false;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      if (connection !== undefined) this.streams.delete(connection);
      this.streamCalls.delete(id);
      signal?.removeEventListener('abort', onAbort);
      controller.abort();
      this.scheduleIdle();
    };
    const interrupt = (reason: Error) => {
      this.send({ method: 'cancel', params: { id } });
      controller.abort(reason);
      const call = this.pending.get(id);
      this.pending.delete(id);
      call?.reject(reason);
      connection?.destroy(reason.message);
      if (!terminalReceived) {
        queue.fail(reason);
      }
      release();
    };
    const onAbort = () => interrupt(signal?.reason instanceof Error ? signal.reason : abortError('Plugin LLM stream cancelled'));
    signal?.addEventListener('abort', onAbort, { once: true });
    this.streamCalls.set(id, { resolve: () => {}, reject: (error) => interrupt(error), signal: controller.signal });
    this.clearIdle();
    try {
      const opened = await new Promise<{ port: number; token: string }>((resolve, reject) => {
        const timer = setTimeout(() => interrupt(new Error('Plugin LLM stream open timed out')), 15_000);
        timer.unref();
        this.pending.set(id, {
          signal: controller.signal,
          resolve: (result) => { clearTimeout(timer); resolve(result as { port: number; token: string }); },
          reject: (error) => { clearTimeout(timer); reject(error); },
        });
        this.send({
          id,
          method: 'llm-provider-stream-open',
          params: {
            providerId,
            settings,
            dataDir,
            kikiHome: this.kikiHome,
            totalBytes: encoded.byteLength,
            chunkCount,
          },
        });
      });
      controller.signal.throwIfAborted();
      if (this.stopped || child !== this.child) throw new Error('Plugin host was withdrawn');
      if (!Number.isInteger(opened.port) || opened.port < 1 || opened.port > 65535 || !/^[a-f0-9]{64}$/.test(opened.token)) {
        throw new Error('Invalid plugin LLM stream endpoint');
      }
      connection = new PanelStream(undefined, opened.port, opened.token, release);
      this.streams.add(connection);
      this.clearIdle();
      connection.onText((raw) => {
        if (terminalReceived) return;
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(raw);
        } catch {
          terminalReceived = true;
          queue.push({
            type: 'error',
            failure: { kind: 'invalid_stream', message: 'Plugin emitted malformed JSON stream frame', retryable: false },
          });
          queue.end();
          connection?.destroy('invalid-frame');
          return;
        }
        const parsed = pluginLlmStreamEventSchema.safeParse(parsedJson);
        if (!parsed.success) {
          terminalReceived = true;
          queue.push({
            type: 'error',
            failure: { kind: 'invalid_stream', message: `Plugin emitted invalid stream event: ${parsed.error.message}`, retryable: false },
          });
          queue.end();
          connection?.destroy('invalid-event');
          return;
        }
        const event = parsed.data;
        queue.push(event);
        if (event.type === 'finish' || event.type === 'error') {
          terminalReceived = true;
          queue.end();
        }
      });
      connection.onClose((reason) => {
        if (terminalReceived) {
          queue.end();
          return;
        }
        terminalReceived = true;
        if (controller.signal.aborted) {
          queue.fail(controller.signal.reason instanceof Error ? controller.signal.reason : abortError('Plugin LLM stream cancelled'));
        } else {
          queue.push({
            type: 'error',
            failure: {
              kind: 'invalid_stream',
              message: reason ? `Plugin LLM stream closed before terminal event: ${reason}` : 'Plugin LLM stream closed before terminal event',
              requestDispatched: true,
              retryable: false,
            },
          });
          queue.end();
        }
      });
      await connection.connected();
      controller.signal.throwIfAborted();
      for (let offset = 0; offset < encoded.byteLength; offset += MAX_UPLOAD_CHUNK_BYTES) {
        controller.signal.throwIfAborted();
        const slice = encoded.subarray(offset, Math.min(encoded.byteLength, offset + MAX_UPLOAD_CHUNK_BYTES));
        await connection.sendBinaryAsync(slice, controller.signal);
      }
      for (;;) {
        const next = await queue.next();
        if (next.done) break;
        yield next.value;
      }
    } finally {
      if (!terminalReceived) {
        this.send({ method: 'cancel', params: { id } });
      }
      if (connection !== undefined) connection.destroy();
      release();
    }
  }

  private async requestCancellable(
    method: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    timeoutMs: number,
    validateRegistered?: () => void,
  ): Promise<unknown> {
    if (this.stopped) throw new Error(`Plugin ${this.id} has been unloaded`);
    signal?.throwIfAborted();
    await (signal === undefined ? this.start() : abortable(this.start(), signal));
    signal?.throwIfAborted();
    if (this.stopped || this.child === undefined) throw new Error('Plugin host was withdrawn');
    validateRegistered?.();
    this.clearIdle();
    const requestId = ++this.nextId;
    const controller = new AbortController();
    return new Promise<unknown>((resolve, reject) => {
      const finish = (error?: Error, value?: unknown) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        this.pending.delete(requestId);
        this.scheduleIdle();
        if (error !== undefined) reject(error);
        else resolve(value);
      };
      const interrupt = (reason: Error) => {
        if (!this.pending.has(requestId)) return;
        controller.abort(reason);
        this.send({ method: 'cancel', params: { id: requestId } });
        finish(reason);
      };
      const timer = setTimeout(() => interrupt(new Error(`Plugin ${method} timed out`)), timeoutMs);
      timer.unref();
      const onAbort = () => interrupt(signal?.reason instanceof Error ? signal.reason : abortError(`Plugin ${method} cancelled`));
      signal?.addEventListener('abort', onAbort, { once: true });
      this.pending.set(requestId, {
        resolve: (result) => finish(undefined, result),
        reject: (error) => finish(error),
        signal: controller.signal,
      });
      this.send({ id: requestId, method, params });
    });
  }

  async listHarnessAccounts(sourceId: string, engineId: string, signal: AbortSignal, settings: Record<string, unknown>): Promise<readonly HarnessAccount[]> {
    const { result } = await this.requestHarnessAccount(sourceId, 'list', { engineId }, signal, settings);
    signal.throwIfAborted();
    const parsed = harnessAccountListSchema.safeParse(result);
    if (!parsed.success) throw new Error('The adapter returned invalid account metadata');
    return parsed.data;
  }

  async prepareHarnessAccount(sourceId: string, input: HarnessAccountPrepareInput, signal: AbortSignal, settings: Record<string, unknown>): Promise<{ connection: HarnessAccountConnection; release(): Promise<void> }> {
    const { id, result, child } = await this.requestHarnessAccount(sourceId, 'prepare', input, signal, settings);
    if (this.child !== child) throw new Error('The plugin host exited during preparation');
    this.harnessAccountLeases.add(id);
    this.clearIdle();
    let releasing: Promise<void> | undefined;
    const release = () => releasing ??= (async () => {
      try {
        if (this.shutdown !== undefined) await this.shutdown;
        else if (this.child === child) await this.lifecycleRequest('harness-account-release', { prepareId: id });
      } finally {
        this.harnessAccountLeases.delete(id);
        if (this.child === child) this.scheduleIdle();
      }
    })();
    const connection = harnessAccountConnectionSchema.safeParse(result);
    if (!connection.success || signal.aborted || this.stopped) {
      await release();
      signal.throwIfAborted();
      throw new Error(this.stopped ? 'The plugin host was unloaded during preparation' : 'The adapter returned an invalid prepared connection');
    }
    return { connection: connection.data, release };
  }

  private async requestHarnessAccount(sourceId: string, action: 'list' | 'prepare', input: unknown, signal: AbortSignal, settings: Record<string, unknown>): Promise<{ id: number; child: ChildProcessWithoutNullStreams; result: unknown }> {
    if (this.stopped) throw new Error(`Plugin ${this.id} has been unloaded`);
    signal.throwIfAborted();
    await this.start();
    signal.throwIfAborted();
    const child = this.child;
    if (child === undefined || this.stopped) throw new Error('The plugin host was withdrawn');
    if (!this.registeredHarnessAccountSources.has(sourceId)) throw new Error(`Plugin ${this.id} did not register harness account source ${sourceId}`);
    this.clearIdle();
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const cancel = () => {
        this.send({ method: 'cancel', params: { id } });
        finish(signal.reason instanceof Error ? signal.reason : abortError(`Harness account ${action} cancelled`));
      };
      const timer = setTimeout(() => {
        this.send({ method: 'cancel', params: { id } });
        finish(new Error(`Harness account ${action} timed out`));
      }, 30_000);
      timer.unref();
      const finish = (error?: Error, result?: unknown) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', cancel);
        this.pending.delete(id);
        if (error !== undefined || action !== 'prepare') this.scheduleIdle();
        if (error) reject(error); else resolve({ id, child, result });
      };
      signal.addEventListener('abort', cancel, { once: true });
      this.pending.set(id, { resolve: (result) => finish(undefined, result), reject: (error) => finish(error) });
      this.send({ id, method: 'harness-account-request', params: { sourceId, action, input, settings, kikiHome: this.kikiHome } });
    });
  }

  async readHarnessQuota(sourceId: string, signal: AbortSignal, settings: Record<string, unknown>): Promise<readonly HarnessQuotaReading[]> {
    if (this.stopped) throw new Error(`Plugin ${this.id} has been unloaded`);
    signal.throwIfAborted();
    await this.start();
    signal.throwIfAborted();
    if (!this.registeredHarnessQuotaSources.has(sourceId)) throw new Error(`Plugin ${this.id} did not register harness quota source ${sourceId}`);
    this.clearIdle();
    const id = ++this.nextId;
    const result = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.send({ method: 'cancel', params: { id } });
        finish(new Error('Harness quota read timed out'));
      }, 30_000);
      timer.unref();
      const finish = (error?: Error, value?: unknown) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', cancel);
        this.pending.delete(id);
        this.scheduleIdle();
        if (error) reject(error); else resolve(value);
      };
      const cancel = () => {
        this.send({ method: 'cancel', params: { id } });
        finish(signal.reason instanceof Error ? signal.reason : abortError('Harness quota read cancelled'));
      };
      signal.addEventListener('abort', cancel, { once: true });
      this.pending.set(id, { resolve: (value) => finish(undefined, value), reject: (error) => finish(error) });
      this.send({ id, method: 'harness-quota-request', params: { sourceId, settings, kikiHome: this.kikiHome } });
    });
    const parsed = harnessQuotaBatchSchema.safeParse(result);
    if (!parsed.success) throw new Error('The adapter returned an invalid quota batch');
    return Array.isArray(parsed.data) ? parsed.data : parsed.data.readings;
  }

  async performHarnessQuotaAction(
    sourceId: string,
    action: HarnessQuotaActionId,
    accountId: string | undefined,
    signal: AbortSignal,
    settings: Record<string, unknown>,
  ): Promise<HarnessQuotaActionResponse> {
    if (this.stopped) throw new Error(`Plugin ${this.id} has been unloaded`);
    signal.throwIfAborted();
    await this.start();
    signal.throwIfAborted();
    if (!this.registeredHarnessQuotaSources.has(sourceId)) throw new Error(`Plugin ${this.id} did not register harness quota source ${sourceId}`);
    this.clearIdle();
    const id = ++this.nextId;
    const result = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.send({ method: 'cancel', params: { id } });
        finish(new Error('Harness quota action timed out'));
      }, 30_000);
      timer.unref();
      const finish = (error?: Error, value?: unknown) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', cancel);
        this.pending.delete(id);
        this.scheduleIdle();
        if (error) reject(error); else resolve(value);
      };
      const cancel = () => {
        this.send({ method: 'cancel', params: { id } });
        finish(signal.reason instanceof Error ? signal.reason : abortError('Harness quota action cancelled'));
      };
      signal.addEventListener('abort', cancel, { once: true });
      this.pending.set(id, { resolve: (value) => finish(undefined, value), reject: (error) => finish(error) });
      this.send({ id, method: 'harness-quota-action', params: { sourceId, action, accountId, settings, kikiHome: this.kikiHome } });
    });
    const parsed = harnessQuotaActionResponseSchema.safeParse(result);
    if (!parsed.success) throw new Error('The adapter returned an invalid quota action response');
    return parsed.data;
  }

  async connectImAdapter(adapterId: string, settings: Record<string, unknown>, instanceId: string, listener: (event: PluginImEvent) => Promise<void>, offset?: number): Promise<PluginImConnection> {
    if (this.stopped) throw new Error(`Plugin ${this.id} has been unloaded`);
    await this.start();
    if (!this.registeredImAdapters.has(adapterId) || this.imListeners.has(adapterId)) throw new Error('IM adapter unavailable or already connected');
    this.imListeners.set(adapterId, listener);
    const owner = { id: ++this.nextImConnection, accountId: undefined as string | undefined, diagnostics: new Map<string, ImInboundDiagnostic>() };
    this.imReportOwners.set(adapterId, owner);
    try {
      const result = await this.lifecycleRequest('im-adapter-request', { adapterId, action: 'start', settings, instanceId, offset, connectionId: owner.id, messageLimits: PLUGIN_IM_COMPLETE_LIMITS }) as { accountId?: unknown; listenerAccountId?: unknown; targets?: unknown };
      if (typeof result?.accountId !== 'string' || result.accountId.length === 0 || result.accountId.length > 1024) throw new Error('IM adapter returned no account identity');
      owner.accountId = result.accountId;
      if (result.listenerAccountId !== undefined && (typeof result.listenerAccountId !== 'string' || result.listenerAccountId.length === 0 || result.listenerAccountId.length > 1024)) throw new Error('IM adapter returned an invalid listener account identity');
      const targets = result.targets === undefined ? undefined : pluginImIdentitySchema.array().max(1000).parse(result.targets);
      const retained = this.imDiagnostics.get(adapterId);
      if (retained?.accountId === owner.accountId) owner.diagnostics = retained.diagnostics;
      this.imDiagnostics.set(adapterId, { accountId: owner.accountId, diagnostics: owner.diagnostics });
      return { accountId: result.accountId, listenerAccountId: result.listenerAccountId, targets,
        inboundDiagnostics: () => [...owner.diagnostics.values()].map((entry) => ({ ...entry })),
        request: async (action, input) => {
          if (this.stopped || !this.imListeners.has(adapterId)) throw new Error('IM adapter was withdrawn');
          const result = await this.lifecycleRequest('im-adapter-request', { adapterId, action, input });
          return action === 'answerCallback' ? undefined : pluginImDeliverySchema.parse(result);
        },
        readHistory: async (raw) => {
          if (this.stopped || !this.imListeners.has(adapterId)) throw new Error('IM adapter was withdrawn');
          const definition = this.imAdapters.find((entry) => entry.id === adapterId);
          if (definition?.inbound !== true || definition.supportsHistory !== true) return { status: 'unsupported' };
          const input = pluginImHistoryRequestSchema.parse(raw);
          const page = pluginImHistoryPageSchema.parse(await this.lifecycleRequest('im-adapter-request', { adapterId, action: 'readHistory', input }));
          if (page.status === 'ok' && (page.messages.length > input.limit || page.messages.some((row) => row.identity.chatId !== input.chatId || row.identity.topicId !== input.topicId))) throw new Error('IM history returned messages outside the requested chat/topic or limit');
          return page;
        },
        stop: async () => {
          if (this.imReportOwners.get(adapterId) !== owner) return;
          this.imReportOwners.delete(adapterId);
          this.clearImAssembly(adapterId);
          this.imListeners.delete(adapterId);
          if (this.child !== undefined) await this.lifecycleRequest('im-adapter-request', { adapterId, action: 'stop' });
          this.scheduleIdle();
        },
      };
    } catch (error) {
      this.imReportOwners.delete(adapterId);
      this.imListeners.delete(adapterId);
      if (this.child !== undefined) await this.lifecycleRequest('im-adapter-request', { adapterId, action: 'stop' }).catch(() => undefined);
      throw error;
    }
  }

  async activate(settings: Record<string, unknown>, userHome: string, dataDir: string): Promise<void> {
    if (this.stopped) throw new Error(`Plugin ${this.id} has been unloaded`);
    this.activating = true;
    try {
      await this.start();
      await this.lifecycleRequest('activate', { settings, userHome, dataDir });
      this.activitySubscription?.dispose();
      this.activitySubscription = this.lifecycle?.observeActivity?.((activity) => this.send({ method: 'app-activity', params: { activity } }));
      this.activatedSettings = JSON.stringify(settings);
    } catch (error) {
      if (this.activatedSettings === undefined && this.child !== undefined) this.terminate(error instanceof Error ? error : new Error(String(error)));
      throw error;
    } finally {
      this.activating = false;
    }
  }

  private lifecycleRequest(method: string, params: Record<string, unknown>, timeoutMs = 15_000): Promise<unknown> {
    const id = ++this.nextId;
    this.clearIdle();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.stopped && !this.interruption) this.pending.delete(id);
        this.scheduleIdle();
        reject(new Error(`Plugin ${this.id} lifecycle timed out`));
      }, timeoutMs);
      timer.unref();
      this.pending.set(id, {
        resolve: (value) => { clearTimeout(timer); this.scheduleIdle(); resolve(value); },
        reject: (error) => { clearTimeout(timer); this.scheduleIdle(); reject(error); },
      });
      this.send({ id, method, params });
    });
  }

  async requestMediaProvider(providerId: string, action: 'describe' | 'submit' | 'poll' | 'cancel' | 'voices', input: unknown, signal: AbortSignal, settings: Record<string, unknown>, context: { jobId: string; stagingDir: string; connection?: () => Promise<unknown> }, onProgress?: (update: ToolUpdate) => void): Promise<unknown> {
    if (this.stopped) throw new Error(`Plugin ${this.id} has been unloaded`);
    signal.throwIfAborted();
    await this.start();
    if (!this.registeredProviders.has(providerId)) throw new Error(`Plugin ${this.id} did not register media provider ${providerId}`);
    signal.throwIfAborted();
    this.clearIdle();
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const finish = (error?: Error, value?: unknown) => {
        signal.removeEventListener('abort', cancel);
        this.pending.delete(id);
        if (error) reject(error); else resolve(value);
        this.scheduleIdle();
      };
      const cancel = () => {
        this.send({ method: 'cancel', params: { id } });
        finish(signal.reason instanceof Error ? signal.reason : new Error('Media reception stopped locally'));
      };
      signal.addEventListener('abort', cancel, { once: true });
      this.pending.set(id, { resolve: (value) => finish(undefined, value), reject: (error) => finish(error), onProgress, connection: context.connection });
      this.send({ id, method: 'media-provider-request', params: { providerId, action, input, settings, jobId: context.jobId, stagingDir: context.stagingDir } });
    });
  }

  async listAsrProviders(): Promise<readonly AsrProviderDefinition[]> {
    await this.start();
    return [...this.registeredAsrProviders.values()];
  }

  async transcribeAudio(providerId: string, input: AsrTranscribeInput, signal: AbortSignal, settings: Record<string, unknown>, connection: () => Promise<MediaConnection | undefined>): Promise<AsrTranscribeResult> {
    if (this.stopped) throw new Error(`Plugin ${this.id} has been unloaded`);
    signal.throwIfAborted();
    const parsed = asrTranscribeInputSchema.parse(input);
    await this.start();
    if (!this.registeredAsrProviders.has(providerId)) throw new Error(`Plugin ${this.id} did not register ASR provider ${providerId}`);
    signal.throwIfAborted();
    this.clearIdle();
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const finish = (error?: Error, value?: unknown) => {
        signal.removeEventListener('abort', cancel);
        this.pending.delete(id);
        if (error) reject(error);
        else {
          const parsedResult = asrTranscribeResultSchema.safeParse(value);
          if (parsedResult.success) resolve(parsedResult.data);
          else reject(new Error('ASR provider returned an invalid result'));
        }
        this.scheduleIdle();
      };
      const cancel = () => {
        this.send({ method: 'cancel', params: { id } });
        finish(signal.reason instanceof Error ? signal.reason : new Error('ASR transcription cancelled'));
      };
      signal.addEventListener('abort', cancel, { once: true });
      this.pending.set(id, { resolve: (value) => finish(undefined, value), reject: (error) => finish(error), connection, signal });
      this.send({ id, method: 'asr-provider-request', params: { providerId, input: parsed, settings } });
    });
  }

  async requestSource(sourceId: string, action: 'discover' | 'probe' | 'parse', args: unknown, signal: AbortSignal, settings: Record<string, unknown>): Promise<unknown> {
    if (this.stopped) throw new Error(`Plugin ${this.id} has been unloaded`);
    signal.throwIfAborted();
    await this.start();
    if (!this.registeredSources.has(sourceId)) throw new Error(`Plugin ${this.id} did not register source ${sourceId}`);
    signal.throwIfAborted();
    this.clearIdle();
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.send({ method: 'cancel', params: { id } });
        finish(new Error('Session source page timed out'));
      }, 300_000);
      timeout.unref();
      const cancel = () => {
        this.send({ method: 'cancel', params: { id } });
        finish(signal.reason instanceof Error ? signal.reason : new Error('Import cancelled'));
      };
      const finish = (error?: Error, value?: unknown) => {
        clearTimeout(timeout);
        signal.removeEventListener('abort', cancel);
        this.pending.delete(id);
        if (error) reject(error); else resolve(value);
        this.scheduleIdle();
      };
      signal.addEventListener('abort', cancel, { once: true });
      this.pending.set(id, { resolve: (value) => { finish(undefined, value); }, reject: (error) => { finish(error); } });
      this.send({ id, method: 'source-request', params: { sourceId, action, args, settings } });
    });
  }

  get activeSettings(): string | undefined { return this.activatedSettings; }

  get running(): boolean { return this.child !== undefined; }
  get isReady(): boolean { return this.child !== undefined && this.started && !this.stopped; }
  get isWarming(): boolean { return !this.stopped && (this.activating || (this.ready !== undefined && !this.started)); }
  get hasActiveLeases(): boolean { return this.harnessAccountLeases.size > 0 || this.imListeners.size > 0; }

  private invocation(scope: PanelInvocation | PluginExecutionScope, origin: 'tool' | 'panel' | 'host', panelId?: string): Invocation {
    const agentId = 'agentId' in scope ? scope.agentId : undefined;
    return {
      homeId: this.lifecycle?.homeId, workspaceId: scope.workspaceId, sessionId: scope.sessionId,
      origin, principal: origin === 'tool' ? `agent:${agentId ?? 'host'}` : 'principal' in scope ? scope.principal ?? 'host' : 'host',
      agentId, panelId, panelInstanceId: 'panelInstanceId' in scope ? scope.panelInstanceId : undefined,
      callId: randomUUID(), generation: this.generation,
    };
  }

  private control(id: number, action: string, input: unknown) {
    const source = this.streamCalls.get(id) ?? this.pending.get(id);
    const scope = source?.invocation;
    if (this.stopped || !source || !scope || scope.origin === 'host' || source.signal?.aborted || scope.sessionId === undefined || scope.workspaceId === undefined) {
      throw new Error('Inactive plugin control scope');
    }
    if (action === 'bind' && source.interruptTool) {
      source.binding = pluginControlBindingSchema.parse(input);
      return;
    }
    if (action !== 'report') throw new Error('Invalid plugin control request');
    const event = pluginControlEventSchema.parse(input);
    if (!event.latched) return { cancelledCalls: 0 };
    const affected = new Set(event.affectedDomains);
    let cancelledCalls = 0;
    for (const call of this.pending.values()) {
      const owner = call.invocation;
      const binding = call.binding;
      if (!owner || !binding || !call.interruptTool || call.signal?.aborted || owner.sessionId !== scope.sessionId ||
          owner.workspaceId !== scope.workspaceId || (scope.origin === 'tool' && owner.agentId !== scope.agentId) ||
          binding.runtimeInstance !== event.runtimeInstance || !binding.domains.some(domain => affected.has(domain)) ||
          BigInt(event.emergencyEpoch) <= BigInt(binding.emergencyEpoch)) continue;
      call.interruptTool(Object.assign(new Error('Plugin emergency stop; physical cleanup unconfirmed'), { name: 'PluginControlAbortError' }));
      cancelledCalls++;
    }
    return { cancelledCalls };
  }

  async execute(name: string, args: unknown, signal: AbortSignal, onProgress?: (update: ToolUpdate) => void, settings: Record<string, unknown> = {}, scope: PluginExecutionScope = {}): Promise<ExecutableToolResult> {
    if (this.stopped) throw new Error(`Plugin ${this.id} has been unloaded`);
    signal.throwIfAborted();
    await abortable(this.start(), signal);
    if (!this.registered.has(name)) throw new Error(`Plugin ${this.id} did not register ${name}`);
    this.clearIdle();
    const requestId = ++this.nextId;
    return new Promise<ExecutableToolResult>((resolve, reject) => {
      if (signal.aborted) { reject(new Error('Plugin tool cancelled')); return; }
      const output = new PluginToolOutput(scope.attachmentStore, signal);
      const cleanup = () => {
        signal.removeEventListener('abort', cancel);
        this.pending.delete(requestId);
        this.scheduleIdle();
        return Promise.all([output.dispose(), this.closeModelStreams(requestId)]).then(() => undefined);
      };
      const invocation = this.invocation(scope, 'tool');
      const interrupt = (reason?: Error) => {
        this.send({ method: 'cancel', params: { id: requestId, control: reason?.message } });
        void cleanup().then(() => { reject(reason ?? new Error('Plugin tool cancelled')); });
      };
      const cancel = () => interrupt();
      signal.addEventListener('abort', cancel, { once: true });
      this.pending.set(requestId, {
        invocation,
        interruptTool: reason => { interrupt(reason); scope.cancelTurn?.(reason); },
        resolve: (result) => {
          void cleanup().then(() => {
            if (!validToolResult(result, output.references)) reject(new Error(`Plugin ${this.id} returned an invalid tool result`));
            else resolve(result);
          });
        },
        reject: (error) => { void cleanup().then(() => { reject(error); }); },
        onProgress,
        media: scope.media,
        messages: scope.messages,
        models: scope.models,
        signal,
        output,
      });
      this.send({ id: requestId, method: 'execute', params: { name, args, settings, workspaceRoot: scope.workspaceRoot, approvedPaths: scope.approvedPaths, imageIn: scope.imageIn, invocation, chatId: scope.chatId, kikiHome: this.kikiHome } });
    });
  }

  async probeDiveRuntime(settings: Record<string, string | number | boolean>) {
    await this.start();
    const raw = await this.lifecycleRequest('probe-dive-runtime', {
      binaryPath: settings['cliBinaryPath'], managedBinaryPath: settings['managedCliBinaryPath'],
      kikiHome: this.kikiHome, dataDir: this.kikiHome && path.join(this.kikiHome, 'plugins', 'data', this.id),
    });
    return z.object({ path: z.string(), source: z.enum(['setting', 'env', 'bundled', 'managed', 'home', 'path', 'repo']).nullable(), error: z.string().optional() }).parse(raw);
  }

  async installPrerequisite(destination: string, id: string, version: string, assetManifest?: object): Promise<string> {
    if (this.stopped) throw new Error(`Plugin ${this.id} has been unloaded`);
    await this.start();
    this.clearIdle();
    const requestId = ++this.nextId;
    return new Promise<string>((resolve, reject) => {
      this.pending.set(requestId, {
        resolve: (result) => {
          this.scheduleIdle();
          if (result !== destination) reject(new Error(`Plugin ${this.id} installed the prerequisite at an unexpected path`));
          else resolve(result);
        },
        reject: (error) => { this.scheduleIdle(); reject(error); },
      });
      this.send({ id: requestId, method: 'install-prerequisite', params: { consent: true, destination, id, version, assetManifest } });
    });
  }

  async openPanelStream(panelId: string, stream: string, args: unknown, settings: Record<string, unknown>, context: PanelInvocation): Promise<PluginPanelStream> {
    if (this.stopped) throw new Error(`Plugin ${this.id} has been unloaded`);
    if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(stream)) throw new Error('Invalid panel stream name');
    const { signal } = context;
    signal?.throwIfAborted();
    await (signal === undefined ? this.start() : abortable(this.start(), signal));
    signal?.throwIfAborted();
    const child = this.child;
    if (this.stopped || child === undefined) throw new Error('Plugin host was withdrawn');
    const id = ++this.nextId;
    const controller = new AbortController();
    let connection: PanelStream | undefined;
    const release = () => {
      if (connection !== undefined) this.streams.delete(connection);
      this.streamCalls.delete(id);
      signal?.removeEventListener('abort', cancel);
      controller.abort();
      this.scheduleIdle();
    };
    const interrupt = (reason: Error) => {
      this.send({ method: 'cancel', params: { id } });
      controller.abort(reason);
      const call = this.pending.get(id);
      this.pending.delete(id);
      call?.reject(reason);
      connection?.destroy(reason.message);
    };
    const cancel = () => interrupt(signal?.reason instanceof Error ? signal.reason : abortError('Plugin panel stream cancelled'));
    signal?.addEventListener('abort', cancel, { once: true });
    const invocation = this.invocation(context, context.panelInstanceId === undefined ? 'host' : 'panel', panelId);
    this.streamCalls.set(id, { invocation, resolve: () => {}, reject: () => controller.abort(), signal: controller.signal });
    this.clearIdle();
    try {
      const opened = await new Promise<{ result: unknown; port: number; token: string }>((resolve, reject) => {
        const timer = setTimeout(() => interrupt(new Error('Plugin panel stream open timed out')), 15_000);
        timer.unref();
        this.pending.set(id, { signal: controller.signal,
          resolve: (result) => { clearTimeout(timer); resolve(result as { result: unknown; port: number; token: string }); },
          reject: (error) => { clearTimeout(timer); reject(error); },
        });
        const dataDir = this.kikiHome === undefined ? undefined : path.join(this.kikiHome, 'plugins', 'data', this.id);
        this.send({ id, method: 'panel-stream-open', params: { invocation, stream, args, settings, kikiHome: this.kikiHome, dataDir } });
      });
      controller.signal.throwIfAborted();
      if (this.stopped || child !== this.child) throw new Error('Plugin host was withdrawn');
      if (!Number.isInteger(opened.port) || opened.port < 1 || opened.port > 65535 || !/^[a-f0-9]{64}$/.test(opened.token)) throw new Error('Invalid plugin stream endpoint');
      connection = new PanelStream(opened.result, opened.port, opened.token, release);
      this.streams.add(connection);
      this.clearIdle();
      await connection.connected();
      controller.signal.throwIfAborted();
      return connection;
    } catch (error) {
      if (!controller.signal.aborted) this.send({ method: 'cancel', params: { id } });
      if (connection === undefined) release();
      else connection.destroy(error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  async requestPanel(action: string, args: unknown, settings: Record<string, unknown>, signal?: AbortSignal, context: PanelInvocation & { panelId?: string } = {}): Promise<unknown> {
    if (this.stopped) throw new Error(`Plugin ${this.id} has been unloaded`);
    signal?.throwIfAborted();
    await (signal === undefined ? this.start() : abortable(this.start(), signal));
    signal?.throwIfAborted();
    const listenerIdentities: Record<string, string> = {};
    for (const definition of this.llmProviders) {
      if (definition.schemaVersion !== 2 || settings[definition.bindingSetting] === undefined) continue;
      try {
        const { baseUrl } = decodeLlmBinding(settings[definition.bindingSetting]);
        if (!baseUrl.startsWith('http:')) continue;
        listenerIdentities[definition.id] = (await pinGatewayListener(baseUrl, signal)).identity;
      } catch {
        signal?.throwIfAborted();
        listenerIdentities[definition.id] = '';
      }
    }
    signal?.throwIfAborted();
    if (this.stopped) throw new Error(`Plugin ${this.id} has been unloaded`);
    this.clearIdle();
    const requestId = ++this.nextId;
    const controller = new AbortController();
    return new Promise<unknown>((resolve, reject) => {
      const finish = (error?: Error, value?: unknown) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
        this.pending.delete(requestId);
        this.scheduleIdle();
        if (error !== undefined) reject(this.llmProviders.some((definition) => definition.schemaVersion === 2) && !controller.signal.aborted ? new Error('Gateway panel request failed') : error);
        else if (JSON.stringify(value)?.length > MAX_RPC_LINE_CHARS - 1024) reject(new Error('Plugin panel response exceeds RPC limit'));
        else resolve(value);
      };
      const interrupt = (reason: Error) => {
        if (!this.pending.has(requestId)) return;
        controller.abort(reason);
        this.send({ method: 'cancel', params: { id: requestId } });
        finish(reason);
      };
      const timer = setTimeout(() => interrupt(new Error('Plugin panel request timed out')), PANEL_REQUEST_TIMEOUT_MS);
      timer.unref();
      const cancel = () => interrupt(signal?.reason instanceof Error ? signal.reason : abortError('Plugin panel request cancelled'));
      signal?.addEventListener('abort', cancel, { once: true });
      const invocation = this.invocation(context, context.panelInstanceId === undefined ? 'host' : 'panel', context.panelId);
      const bindingWrites = new Set<string>();
      this.pending.set(requestId, {
        invocation,
        bindingWrites,
        resolve: (result) => {
          try {
            const keys = this.gatewayKeys(settings, bindingWrites);
            finish(undefined, keys.length > 0 ? publicPanelResult(result, keys) : result);
          } catch (error) { finish(error as Error); }
        },
        reject: (error) => finish(error),
        signal: controller.signal,
      });
      const dataDir = this.kikiHome === undefined ? undefined : path.join(this.kikiHome, 'plugins', 'data', this.id);
      this.send({ id: requestId, method: 'panel-request', params: { invocation, action, args, settings, kikiHome: this.kikiHome, dataDir, listenerIdentities } });
    });
  }

  async invokeSlot<TPayload, TResult>(invocation: IsolatedPluginInvocation<TPayload>, settings: Readonly<Record<string, unknown>>): Promise<IsolatedPluginResult<TResult>> {
    if (this.stopped) throw new Error(`Plugin ${this.id} has been unloaded`);
    invocation.signal?.throwIfAborted();
    if (invocation.pluginId !== this.id) throw new Error('Plugin invocation identity mismatch');
    const { signal, timeoutMs = 30_000, ...request } = invocation;
    const params = { ...request, settings };
    if (Buffer.byteLength(JSON.stringify(params)) > MAX_RPC_LINE_CHARS - 1024) throw new RangeError('Plugin slot invocation exceeds RPC limit');
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647) throw new RangeError('Invalid plugin invocation timeout');
    await (signal === undefined ? this.start() : abortable(this.start(), signal));
    signal?.throwIfAborted();
    if (this.stopped) throw new Error(`Plugin ${this.id} has been unloaded`);
    let rejectInterrupted!: (reason: Error) => void;
    const interrupted = new Promise<never>((_, reject) => { rejectInterrupted = reject; });
    const interrupt = (reason: Error) => {
      rejectInterrupted(reason);
      if (this.stopped || this.activating || !this.started) return;
      this.interruption ??= this.interruptSlot(reason, signal?.aborted === true ||
        (process.platform === 'win32' && request.slot === 'E12:server-gui-slots'));
    };
    const abort = () => interrupt(signal?.reason instanceof Error ? signal.reason : abortError('Plugin slot invocation cancelled'));
    const timer = setTimeout(() => interrupt(new Error('Plugin slot invocation timed out; its side effects were not replayed')), timeoutMs);
    timer.unref();
    signal?.addEventListener('abort', abort, { once: true });
    try {
      const response = await Promise.race([this.lifecycleRequest('cordis-slot', params, timeoutMs), interrupted]);
      signal?.throwIfAborted();
      if (!matchesInvocation(response, request)) throw new Error('Plugin returned an obsolete invocation identity');
      if (!response.ok) throw new Error(response.message);
      return { pluginId: response.pluginId, generation: response.generation, attemptId: response.attemptId,
        conversationRevision: response.conversationRevision, durationMs: response.durationMs, value: response.value as TResult };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (this.interruption) await this.interruption;
    }
  }

  private async interruptSlot(reason: Error, drain: boolean): Promise<void> {
    const child = this.child;
    try {
      if (drain) await this.drainChild(SHUTDOWN_EXIT_GRACE_MS);
    } finally {
      if (this.child === child) this.terminate(reason);
      await this.waitForExit(INTERRUPT_EXIT_GRACE_MS);
      this.interruption = undefined;
    }
  }

  stopAndWait(): Promise<void> {
    this.stopped = true;
    for (const stream of this.streams) stream.destroy('Plugin host stopped');
    return this.shutdown ??= this.shutdownChild();
  }

  private async drainChild(graceMs: number): Promise<void> {
    const child = this.child;
    if (child === undefined) return;
    const id = ++this.nextId;
    let confirmed = false;
    let failure: Error | undefined;
    this.clearIdle();
    this.pending.set(id, {
      resolve: value => { confirmed = value === true; },
      reject: error => { failure = error; },
    });
    this.send({ id, method: 'shutdown', params: {} });
    await this.waitForExit(graceMs);
    const pid = child.pid;
    const shutdownConfirmed = () => confirmed && child.exitCode === 0;
    if (process.platform === 'win32' && this.child === child && pid !== undefined && this.routeWorkers.size > 0 &&
        child.exitCode === null && child.signalCode === null && !child.killed) {
      if (this.independentChildren.size === 0) await killWindowsProcessTree(pid, shutdownConfirmed);
      else {
        this.send({ method: 'cancel', params: { id } });
        await killWindowsChildTrees(pid, this.routeWorkers);
      }
    }
    if (!shutdownConfirmed()) {
      throw new HostProcessError(HostProcessErrorCode.KillFailed, `Plugin ${this.id} shutdown incomplete`, {
        details: { cleanupComplete: false, phase: 'shutdown', pid, exitCode: child.exitCode }, cause: failure,
      });
    }
  }

  private async shutdownChild(): Promise<void> {
    try {
      await (this.interruption ?? this.drainChild(SHUTDOWN_LIFECYCLE_TIMEOUT_MS + SHUTDOWN_EXIT_GRACE_MS));
    } finally {
      this.stop();
      await this.waitForExit(SHUTDOWN_EXIT_GRACE_MS);
    }
  }

  private waitForExit(timeoutMs: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, timeoutMs);
      void this.exited.finally(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  stop(): void {
    this.stopped = true;
    this.handshakeFailures = 0;
    this.handshakeCooldownUntil = 0;
    this.lastHandshakeError = undefined;
    this.terminate(new Error(`Plugin ${this.id} unloaded`));
  }

  private clearImAssembly(adapterId: string): void {
    const assembly = this.imAssemblies.get(adapterId);
    if (assembly === undefined) return;
    clearTimeout(assembly.timer);
    this.imAssemblies.delete(adapterId);
    this.send({ method: 'im-adapter-event-result', params: { callId: assembly.callId, error: 'IM complete message was not admitted' } });
  }

  private receiveImChunk(params: { adapterId?: unknown; callId?: unknown; index?: unknown; characters?: unknown; data?: unknown }): void {
    const { adapterId, callId, index, characters, data } = params;
    try {
      if (typeof adapterId !== 'string' || typeof callId !== 'number' || !Number.isSafeInteger(callId) || typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0 || typeof characters !== 'number' || !Number.isSafeInteger(characters) || characters < 1 || characters > PLUGIN_IM_COMPLETE_LIMITS.serializedChars || typeof data !== 'string' || data.length === 0 || data.length > PLUGIN_IM_COMPLETE_LIMITS.chunkChars) throw new Error('Invalid IM message frame');
      const listener = this.imListeners.get(adapterId);
      const definition = this.imAdapters.find((item) => item.id === adapterId);
      if (this.stopped || listener === undefined || definition?.inbound !== true) throw new Error('IM adapter is not receiving');
      let assembly = this.imAssemblies.get(adapterId);
      if (assembly === undefined) {
        if (index !== 0) throw new Error('Incomplete IM message');
        const timer = setTimeout(() => { this.clearImAssembly(adapterId); }, 30_000);
        timer.unref();
        assembly = { callId, characters, received: 0, chunks: [], listener, timer };
        this.imAssemblies.set(adapterId, assembly);
      }
      if (assembly.callId !== callId || assembly.listener !== listener || assembly.characters !== characters || assembly.chunks.length !== index || data.length !== Math.min(PLUGIN_IM_COMPLETE_LIMITS.chunkChars, characters - assembly.received)) throw new Error('Inconsistent IM message frame');
      assembly.chunks.push(data);
      assembly.received += data.length;
      if (assembly.received !== characters) return;
      clearTimeout(assembly.timer);
      this.imAssemblies.delete(adapterId);
      const event = parsePluginImEvent(JSON.parse(assembly.chunks.join('')), definition);
      if (event.kind !== 'message') throw new Error('IM framed input must be a complete message');
      void Promise.resolve().then(async () => {
        if (this.stopped || this.imListeners.get(adapterId) !== listener) throw new Error('IM adapter was withdrawn');
        await listener(event);
      }).then(() => this.send({ method: 'im-adapter-event-result', params: { callId, result: true } }),
        () => this.send({ method: 'im-adapter-event-result', params: { callId, error: 'IM complete message was not admitted' } }));
    } catch {
      if (typeof adapterId === 'string') this.clearImAssembly(adapterId);
      this.send({ method: 'im-adapter-event-result', params: { callId, error: 'IM complete message was not admitted' } });
    }
  }

  private async start(): Promise<void> {
    if (this.interruption) await this.interruption;
    if (this.stopped) throw new Error(`Plugin ${this.id} has been unloaded`);
    if (this.ready !== undefined) return this.ready;
    if (this.handshakeCooldownUntil > Date.now() && this.lastHandshakeError !== undefined) {
      throw this.lastHandshakeError;
    }
    this.ready = new Promise<void>((resolve, reject) => {
      const native = !path.basename(process.execPath).toLowerCase().startsWith('node');
      const nativeRunner = native && process.versions['electron'] === undefined;
      const runner = (nativeRunner ? process.env['KIKI_PLUGIN_HOST_RUNNER'] : undefined)
        ?? fileURLToPath(new URL('hostRunner.mjs', import.meta.url));
      const args = nativeRunner
        ? ['__plugin_run_node', runner, this.entry]
        : [runner, this.entry];
      const hostCwd = process.platform === 'win32'
        ? (this.kikiHome !== undefined && existsSync(this.kikiHome) ? this.kikiHome : tmpdir())
        : path.dirname(this.entry);
      const child = spawn(process.execPath, args, {
        cwd: hostCwd,
        env: {
          ...mergeChildEnv(process.env, kikiChildDefaults(this.kikiHome)),
          ELECTRON_RUN_AS_NODE: process.versions['electron'] === undefined ? undefined : '1',
          KIKI_CACHE_DIR: process.env['KIKI_CACHE_DIR'],
          KIKI_PLUGIN_ROOT: path.dirname(this.entry),
        },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      this.child = child;
      this.generation = randomUUID();
      this.exited = new Promise<void>((resolveExit) => {
        child.once('exit', () => resolveExit());
        child.once('error', () => resolveExit());
      });
      let stderrTail = '';
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => {
        stderrTail = (stderrTail + chunk).slice(-MAX_STDERR_TAIL_CHARS);
      });
      const reportUnexpected = (reason: Error, code?: number | null, signal?: NodeJS.Signals | null) => {
        if (this.stopped || this.interruption || this.child !== child) return;
        const native = this.llmProviders.some((definition) => definition.schemaVersion === 2);
        const cleaned = native ? '' : sanitizePluginStderr(stderrTail);
        this.onUnexpectedExit?.({
          pluginId: this.id,
          reason: native ? 'Native provider host exited' : reason.message,
          code,
          signal,
          activeHarnessLeases: this.harnessAccountLeases.size,
          activeImListeners: this.imListeners.size,
          pendingCalls: this.pending.size,
          stderrTail: cleaned.length > 0 ? cleaned : undefined,
        });
      };
      let handshake = false;
      const startupTimeout = setTimeout(() => {
        const error = new Error(`Plugin ${this.id} RPC handshake timed out`);
        const backoff = Math.min(HANDSHAKE_BACKOFF_MAX_MS, HANDSHAKE_BACKOFF_BASE_MS * Math.pow(2, this.handshakeFailures));
        this.handshakeFailures += 1;
        this.handshakeCooldownUntil = Date.now() + backoff;
        this.lastHandshakeError = error;
        reportUnexpected(error);
        reject(error);
        this.terminate(error);
      }, HANDSHAKE_MS);
      startupTimeout.unref();
      const lineReader = createInterface({ input: child.stdout });
      this.lineReader = lineReader;
      lineReader.on('line', (line) => {
        if (this.child !== child) return;
        try {
          if (line.length > MAX_RPC_LINE_CHARS) throw new Error(`Plugin ${this.id} RPC response is too large`);
          const message = JSON.parse(line) as { id?: number; method?: string; params?: any; result?: any; error?: { message: string } };
          if (message.id === 0) {
            if (message.result?.version !== PLUGIN_RPC_VERSION) throw new Error(`Plugin ${this.id} RPC protocol mismatch`);
            handshake = true;
          } else if (message.method === 'register') {
            if (!handshake || message.params?.version !== PLUGIN_RPC_VERSION) throw new Error('Plugin registered before handshake');
            const tool = toolContributionSchema.parse(message.params?.tool);
            const expected = this.definitions.find((item) => item.name === tool.name);
            if (expected === undefined || JSON.stringify(tool) !== JSON.stringify(expected)) throw new Error(`Plugin ${this.id} registered a changed tool definition: ${tool.name}`);
            this.registered.add(tool.name);
          } else if (message.method === 'register-source') {
            if (!handshake || message.params?.version !== PLUGIN_RPC_VERSION) throw new Error('Plugin registered before handshake');
            const definition = sessionSourceDefinitionSchema.parse(message.params?.definition);
            const expected = this.sources.find((item) => item.id === definition.id);
            if (expected === undefined || JSON.stringify(expected) !== JSON.stringify(definition) || this.registeredSources.has(definition.id)) throw new Error('Plugin source definition mismatch');
            this.registeredSources.add(definition.id);
          } else if (message.method === 'register-media-provider') {
            if (!handshake || message.params?.version !== PLUGIN_RPC_VERSION) throw new Error('Plugin registered before handshake');
            const definition = mediaProviderDefinitionSchema.parse(message.params?.definition);
            const expected = this.providers.find((item) => item.id === definition.id);
            if (expected === undefined || JSON.stringify(expected) !== JSON.stringify(definition) || this.registeredProviders.has(definition.id)) throw new Error('Plugin media provider definition mismatch');
            this.registeredProviders.add(definition.id);
          } else if (message.method === 'register-asr-provider') {
            if (!handshake || message.params?.version !== PLUGIN_RPC_VERSION) throw new Error('Plugin registered before handshake');
            const raw = message.params?.definition;
            const definition = typeof raw === 'string' ? this.asrProviders.find((item) => item.id === raw) : asrProviderDefinitionSchema.parse(raw);
            if (definition === undefined) throw new Error('Plugin ASR provider definition mismatch');
            const expected = this.asrProviders.find((item) => item.id === definition.id);
            if ((expected !== undefined && JSON.stringify(expected) !== JSON.stringify(definition)) || (expected === undefined && typeof raw === 'string') ||
              (definition.connectionSetting !== undefined && !this.asrStringSettings.includes(definition.connectionSetting)) || this.registeredAsrProviders.has(definition.id)) {
              throw new Error('Plugin ASR provider definition mismatch');
            }
            this.registeredAsrProviders.set(definition.id, definition);
          } else if (message.method === 'register-harness-account-source') {
            if (!handshake || message.params?.version !== PLUGIN_RPC_VERSION) throw new Error('Plugin registered before handshake');
            const definition = harnessAccountSourceDefinitionSchema.parse(message.params?.definition);
            const expected = this.harnessAccountSources.find((item) => item.id === definition.id);
            if (expected === undefined || JSON.stringify(expected) !== JSON.stringify(definition) || this.registeredHarnessAccountSources.has(definition.id)) throw new Error('Plugin harness account source definition mismatch');
            this.registeredHarnessAccountSources.add(definition.id);
          } else if (message.method === 'register-harness-quota-source') {
            if (!handshake || message.params?.version !== PLUGIN_RPC_VERSION) throw new Error('Plugin registered before handshake');
            const definition = harnessQuotaSourceDefinitionSchema.parse(message.params?.definition);
            const expected = this.harnessQuotaSources.find((item) => item.id === definition.id);
            if (expected === undefined || JSON.stringify(expected) !== JSON.stringify(definition) || this.registeredHarnessQuotaSources.has(definition.id)) throw new Error('Plugin harness quota source definition mismatch');
            this.registeredHarnessQuotaSources.add(definition.id);
          } else if (message.method === 'register-im-adapter') {
            if (!handshake || message.params?.version !== PLUGIN_RPC_VERSION) throw new Error('Plugin registered before handshake');
            const definition = pluginImAdapterDefinitionSchema.parse(message.params?.definition);
            const expected = this.imAdapters.find((item) => item.id === definition.id);
            if (expected === undefined || JSON.stringify(expected) !== JSON.stringify(definition) || this.registeredImAdapters.has(definition.id)) throw new Error('Plugin IM adapter definition mismatch');
            this.registeredImAdapters.add(definition.id);
          } else if (message.method === 'register-llm-provider') {
            if (!handshake || message.params?.version !== PLUGIN_RPC_VERSION) throw new Error('Plugin registered before handshake');
            const definition = llmProviderContributionDefinitionSchema.parse(message.params?.definition);
            const expected = this.llmProviders.find((item) => item.id === definition.id);
            if (expected === undefined || JSON.stringify(expected) !== JSON.stringify(definition) || this.registeredLlmProviders.has(definition.id)) throw new Error('Plugin LLM provider definition mismatch');
            this.registeredLlmProviders.set(definition.id, { supportsForceRefreshAuth: message.params?.supportsForceRefreshAuth === true });
          } else if (message.method === 'register-provider-quota-source') {
            if (!handshake || message.params?.version !== PLUGIN_RPC_VERSION) throw new Error('Plugin registered before handshake');
            const definition = providerQuotaSourceDefinitionSchema.parse(message.params?.definition);
            const expected = this.providerQuotaSources.find((item) => item.id === definition.id);
            if (expected === undefined || JSON.stringify(expected) !== JSON.stringify(definition) || this.registeredProviderQuotaSources.has(definition.id)) throw new Error('Plugin provider quota source definition mismatch');
            this.registeredProviderQuotaSources.add(definition.id);
          } else if (message.method === 'plugin/invalidateContribution') {
            const kind = message.params?.kind;
            const id = message.params?.id;
            if ((kind === 'llm_provider' || kind === 'provider_quota') && typeof id === 'string' && id.length > 0 && !this.stopped) {
              this.onContributionInvalidated?.({ kind, id });
            }
          } else if (message.method === 'im-adapter-report') {
            const { adapterId, connectionId, callId, diagnostic } = message.params ?? {};
            void Promise.resolve().then(() => {
              const owner = this.imReportOwners.get(adapterId);
              const definition = this.imAdapters.find((item) => item.id === adapterId);
              if (this.stopped || owner?.accountId === undefined || owner.id !== connectionId || definition?.inbound !== true) throw new Error('IM adapter is not receiving');
              if (Buffer.byteLength(JSON.stringify(diagnostic), 'utf8') > PLUGIN_IM_DIAGNOSTIC_LIMITS.reportBytes) throw new Error('Invalid IM diagnostic');
              const report = pluginImDiagnosticReportSchema.parse(diagnostic);
              const key = `${report.sourceId}:${report.code}`;
              if (report.status === 'recovered') owner.diagnostics.delete(key);
              else {
                owner.diagnostics.delete(key);
                if (owner.diagnostics.size >= PLUGIN_IM_DIAGNOSTIC_LIMITS.sources) owner.diagnostics.delete(owner.diagnostics.keys().next().value!);
                owner.diagnostics.set(key, { source_id: report.sourceId, code: report.code, account_id: owner.accountId, at: new Date().toISOString() });
              }
            }).then(() => this.send({ method: 'im-adapter-report-result', params: { callId, result: true } }),
              () => this.send({ method: 'im-adapter-report-result', params: { callId, error: 'IM diagnostic was not retained' } }));
          } else if (message.method === 'im-adapter-message-chunk') {
            this.receiveImChunk(message.params ?? {});
          } else if (message.method === 'im-adapter-event') {
            const { adapterId, callId, event } = message.params ?? {};
            void Promise.resolve().then(async () => {
              const definition = this.imAdapters.find((item) => item.id === adapterId);
              const listener = this.imListeners.get(adapterId);
              if (this.stopped || definition === undefined || listener === undefined) throw new Error('IM adapter is not receiving');
              await listener(parsePluginImEvent(event, definition));
            }).then(() => this.send({ method: 'im-adapter-event-result', params: { callId, result: true } }),
              () => this.send({ method: 'im-adapter-event-result', params: { callId, error: 'IM event was not admitted' } }));
          } else if (message.method === 'ready') {
            const registeredAllDeclaredAsrProviders = this.asrProviders.every((definition) => this.registeredAsrProviders.has(definition.id));
            if (!handshake || this.registered.size !== this.definitions.length || this.registeredSources.size !== this.sources.length || this.registeredProviders.size !== this.providers.length || !registeredAllDeclaredAsrProviders || this.registeredImAdapters.size !== this.imAdapters.length || this.registeredHarnessAccountSources.size !== this.harnessAccountSources.length || this.registeredHarnessQuotaSources.size !== this.harnessQuotaSources.length || this.registeredLlmProviders.size !== this.llmProviders.length || this.registeredProviderQuotaSources.size !== this.providerQuotaSources.length) throw new Error('Plugin registered incomplete contributions');
            clearTimeout(startupTimeout);
            this.handshakeFailures = 0;
            this.handshakeCooldownUntil = 0;
            this.lastHandshakeError = undefined;
            this.started = true;
            resolve();
            this.scheduleIdle();
          } else if (message.method === 'register-error') {
            throw new Error(message.params?.message ?? 'Plugin registration failed');
          } else if (message.method === 'child-started') {
            const { pid, route } = childStarted.parse(message.params);
            (route ? this.routeWorkers : this.independentChildren).add(pid);
          } else if (message.method === 'child-exited') {
            const pid = childPid.parse(message.params?.pid);
            this.routeWorkers.delete(pid);
            this.independentChildren.delete(pid);
          } else if (message.method === 'progress') {
            this.pending.get(message.params?.id)?.onProgress?.(message.params.update);
          } else if (message.method === 'settings-update') {
            const { callId, values } = message.params ?? {};
            void Promise.resolve().then(() => {
              if (this.lifecycle?.resident !== true || this.stopped) throw new Error('Plugin settings bridge is unavailable');
              return this.lifecycle.updateSettings(values);
            }).then((result) => this.send({ method: 'settings-result', params: { callId, result } }),
              () => this.send({ method: 'settings-result', params: { callId, error: 'Plugin settings could not be saved' } }));
          } else if (this.acceptIm(message)) {
          } else if (message.method === 'model-call') {
            const { id, callId, action, input, streamId } = message.params ?? {};
            void this.modelCall(id, action, input, streamId).then(
              (result) => { if (this.child === child) this.send({ method: 'model-result', params: { callId, result } }); },
              (error: unknown) => {
                const cancelled = this.pending.get(id)?.signal?.aborted === true || (error instanceof Error && error.name === 'AbortError');
                const code = cancelled ? 'request.cancelled' : typeof (error as { code?: unknown })?.code === 'string' ? (error as { code: string }).code : 'plugin.model_failed';
                if (this.child === child) this.send({ method: 'model-result', params: { callId, error: { code, message: cancelled ? 'Model request cancelled' : 'Model request failed. Check the selected model, connection and credentials.' } } });
              },
            );
          } else if (message.method === 'app-focus-session') {
            const { callId, sessionId } = message.params ?? {};
            void Promise.resolve().then(() => {
              if (this.lifecycle?.resident !== true || this.stopped || typeof sessionId !== 'string' || sessionId.length > 128) throw new Error('Plugin navigation is unavailable');
              this.lifecycle.focusSession?.(sessionId);
            }).then(() => this.send({ method: 'app-focus-result', params: { callId, result: true } }),
              () => this.send({ method: 'app-focus-result', params: { callId, error: 'Session is no longer available' } }));
          } else if (message.method === 'output-request') {
            const { id, callId, action, input } = message.params ?? {};
            const call = this.pending.get(id);
            void Promise.resolve().then(() => {
              if (call?.output === undefined) throw new Error('Plugin output storage is unavailable');
              return call.output.request(action, input);
            }).then(
              (result) => { if (this.child === child) this.send({ method: 'output-result', params: { callId, result } }); },
              (error) => { if (this.child === child) this.send({ method: 'output-result', params: { callId, error: String(error) } }); },
            );
          } else if (message.method === 'control-call') {
            const { id, callId, action, input } = message.params ?? {};
            try {
              const result = this.control(id, action, input);
              this.send({ method: 'control-result', params: { callId, result } });
            } catch {
              this.send({ method: 'control-result', params: { callId, error: 'Control event was not admitted' } });
            }
          } else if (message.method === 'media-call') {
            const { id, callId, action, input } = message.params ?? {};
            const call = this.pending.get(id);
            const bridge = call?.media;
            void Promise.resolve().then(() => {
              if (action === 'connection') {
                if (call === undefined) throw new Error('Provider connection request is no longer active');
                return call.connection?.();
              }
              if (action === 'message-send') {
                if (call?.messages === undefined) throw new Error('Message delivery is unavailable outside an admitted session tool call');
                return call.messages.send(input);
              }
              if (bridge === undefined) throw new Error('Media bridge is unavailable outside an admitted session tool call');
              if (action === 'generate') return bridge.generate(input);
              if (action === 'media') return bridge.media(input);
              throw new Error('Unsupported media bridge action');
            }).then(
              (result) => this.send({ method: 'media-result', params: { callId, result } }),
              (error) => this.send({ method: 'media-result', params: { callId, error: String(error) } }),
            );
          } else if (message.id !== undefined) {
            const call = this.pending.get(message.id);
            this.pending.delete(message.id);
            if (message.error !== undefined) call?.reject(new Error(message.error.message));
            else call?.resolve(message.result);
          }
        } catch (error) {
          const failure = error instanceof Error ? error : new Error(String(error));
          clearTimeout(startupTimeout);
          reportUnexpected(failure);
          reject(failure);
          this.terminate(failure);
        }
      });
      const failChild = (error: Error, code?: number | null, signal?: NodeJS.Signals | null) => {
        clearTimeout(startupTimeout);
        reportUnexpected(error, code, signal);
        reject(error);
        if (this.child === child) this.terminate(error);
      };
      child.once('error', (error) => failChild(error));
      child.stdin.on('error', () => failChild(new Error(`Plugin ${this.id} host input closed`)));
      child.once('exit', (code, signal) => failChild(new Error(`Plugin ${this.id} host exited (${code ?? signal ?? 'signal'})`), code, signal));
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'handshake', params: { version: PLUGIN_RPC_VERSION } })}\n`);
    });
    try { await this.ready; }
    catch (error) { this.ready = undefined; throw error; }
  }

  private async modelCall(id: number, action: string, input: unknown, streamId: number): Promise<unknown> {
    const call = this.pending.get(id) ?? this.streamCalls.get(id);
    if (this.stopped || call === undefined) throw new Error('Plugin invocation has ended');
    call.signal?.throwIfAborted();
    if (action === 'list') {
      const raw = (input as { candidates?: unknown } | undefined)?.candidates;
      const candidates = Array.isArray(raw) ? raw.filter((item): item is string => typeof item === 'string') : undefined;
      return this.modelServices?.models.list(candidates === undefined ? undefined : { candidates });
    }
    if (action === 'managed-process') {
      if (!this.pending.get(id)?.invocation?.panelId || !this.modelServices?.managedProcess) throw new Error('Panel action unavailable');
      return this.modelServices.managedProcess(managedProcessRequestSchema.parse(input));
    }
    if (action === 'harness-quota-cached') return this.quotaCache?.() ?? { sources: [] };
    if (action === 'credential-status' || action === 'credential-set') {
      const value = input as { setting?: unknown; value?: unknown };
      if (typeof value?.setting !== 'string' || this.modelServices === undefined) throw new Error('Invalid credential setting');
      if (action === 'credential-status') return this.modelServices.credentials.status(value.setting);
      if (value.value !== null && typeof value.value !== 'string') throw new Error('Invalid credential value');
      if (value.value !== null && this.llmProviders.some((def) => def.schemaVersion === 2 && def.bindingSetting === value.setting)) {
        const binding = decodeLlmBinding(value.value);
        if (binding.auth === 'key') call.bindingWrites?.add(binding.key);
      }
      return this.modelServices.credentials.set(value.setting, value.value);
    }
    if (action === 'start') {
      if (call.models === undefined) throw new Error('Model execution requires an admitted agent tool call');
      const controller = new AbortController();
      const iterator = call.models.stream(input as import('@kiki/protocol').PluginModelRequest, { signal: controller.signal })[Symbol.asyncIterator]();
      const streamId = ++this.nextModelStream;
      this.modelStreams.set(streamId, { owner: id, controller, iterator, busy: false });
      return { streamId };
    }
    const stream = this.modelStreams.get(streamId);
    if (stream === undefined || stream.owner !== id) throw new Error('Model stream has ended');
    if (action === 'return') {
      this.modelStreams.delete(streamId);
      stream.controller.abort();
      await stream.iterator.return?.();
      return { done: true };
    }
    if (action !== 'next' || stream.busy) throw new Error('Invalid model stream operation');
    stream.busy = true;
    try {
      const result = await stream.iterator.next();
      if (result.done) this.modelStreams.delete(streamId);
      return result;
    } catch (error) {
      this.modelStreams.delete(streamId);
      stream.controller.abort();
      throw error;
    } finally { stream.busy = false; }
  }

  private acceptIm(message: { method?: string; params?: { callId?: unknown; request?: unknown } }): boolean {
    const method = message.method;
    if (method !== 'im-capabilities' && method !== 'im-list-routes' && method !== 'im-send' && method !== 'im-cancel') return false;
    const callId = message.params?.callId;
    if (typeof callId !== 'number' || !Number.isSafeInteger(callId) || callId <= 0) return true;
    if (method === 'im-cancel') {
      this.imCalls.get(callId)?.abort();
      return true;
    }
    const controller = new AbortController();
    this.imCalls.set(callId, controller);
    void Promise.resolve().then(async () => {
      const bridge = this.lifecycle?.resident === true && !this.stopped ? this.lifecycle.im?.() : undefined;
      if (method === 'im-capabilities') return sanitizePluginImCapabilities(bridge === undefined ? undefined : await bridge.capabilities(controller.signal));
      if (method === 'im-list-routes') return sanitizePluginImRoutes(bridge === undefined ? undefined : await bridge.listRoutes(controller.signal));
      const parsed = parsePluginImRequest(message.params?.request);
      if (!parsed.ok) return parsed.receipt;
      if (controller.signal.aborted) return pluginImReceipt('cancelled', { diagnosticCode: 'cancelled' });
      if (bridge === undefined) return pluginImReceipt('failed', { diagnosticCode: 'im_unsupported', errorKind: 'dependency_missing', retryable: true });
      return sanitizePluginImReceipt(await bridge.send(parsed.request, controller.signal, { pluginId: this.id }));
    }).then(
      (result) => { this.imCalls.delete(callId); if (!this.stopped) this.send({ method: 'im-result', params: { callId, result } }); },
      () => {
        this.imCalls.delete(callId);
        if (this.stopped) return;
        const result = method === 'im-send'
          ? pluginImReceipt('unknown', { diagnosticCode: 'send_outcome_unknown', errorKind: 'unknown' })
          : method === 'im-list-routes' ? [] : { outbound: false, inbound: false };
        this.send({ method: 'im-result', params: { callId, result } });
      },
    );
    return true;
  }

  private send(message: Record<string, unknown>): void {
    this.child?.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  }

  private clearIdle(): void {
    clearTimeout(this.idle);
    this.idle = undefined;
  }

  private scheduleIdle(): void {
    if (this.pending.size > 0 || this.streams.size > 0 || this.harnessAccountLeases.size > 0 || this.imListeners.size > 0 || this.stopped || this.lifecycle?.resident === true) {
      this.clearIdle();
      return;
    }
    this.clearIdle();
    this.idle = setTimeout(() => {
      if (this.pending.size > 0 || this.streams.size > 0 || this.harnessAccountLeases.size > 0 || this.imListeners.size > 0 || this.stopped || this.lifecycle?.resident === true) return;
      this.terminate(new Error(`Plugin ${this.id} idle`));
    }, IDLE_MS);
    this.idle.unref();
  }

  private terminate(reason: Error): void {
    this.clearIdle();
    for (const stream of this.streams) stream.destroy(reason.message);
    this.streams.clear();
    for (const call of this.streamCalls.values()) call.reject(reason);
    this.streamCalls.clear();
    this.clearIdle();
    const lineReader = this.lineReader;
    this.lineReader = undefined;
    lineReader?.close();
    const child = this.child;
    this.child = undefined;
    this.routeWorkers.clear();
    this.independentChildren.clear();
    this.activitySubscription?.dispose();
    this.activitySubscription = undefined;
    for (const controller of this.imCalls.values()) controller.abort();
    this.imCalls.clear();
    this.registered.clear();
    this.registeredSources.clear();
    this.registeredProviders.clear();
    this.registeredAsrProviders.clear();
    this.registeredImAdapters.clear();
    this.registeredHarnessAccountSources.clear();
    this.registeredHarnessQuotaSources.clear();
    this.registeredLlmProviders.clear();
    this.registeredProviderQuotaSources.clear();
    this.harnessAccountLeases.clear();
    for (const adapterId of this.imAssemblies.keys()) this.clearImAssembly(adapterId);
    this.imListeners.clear();
    this.imReportOwners.clear();
    this.imDiagnostics.clear();
    for (const call of this.pending.values()) call.reject(reason);
    this.pending.clear();
    if (child !== undefined) {
      child.stdin.on('error', () => undefined);
      child.stdout.on('error', () => undefined);
      child.stderr.on('error', () => undefined);
      child.stdout.removeAllListeners('data');
      child.stderr.removeAllListeners('data');
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      if (child.exitCode === null && child.signalCode === null && !child.killed) child.kill('SIGKILL');
      child.unref();
    }
    this.started = false;
    this.activatedSettings = undefined;
    this.activating = false;
    this.ready = undefined;
  }
}
