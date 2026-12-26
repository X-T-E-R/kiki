import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { ReadBuffer, serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { ElicitRequestSchema, type JSONRPCMessage, type ServerCapabilities } from '@modelcontextprotocol/sdk/types.js';

import { ErrorCodes, Error2 } from '#/errors';
import { HostProcessError, HostProcessErrorCode, type IHostProcess } from '#/os/interface/hostProcess';
import type { IRuntimeResolver } from '#/workspace/workspaceInstance/workspaceInstanceManager';
import { proxyEnvForChild, reconcileChildNoProxy } from '#/_base/utils/proxy';
import { mergeChildEnv } from '@kiki/kaos/exec-env';
import { abortable } from '#/_base/utils/abort';
import { canonicalWorkspaceRoot } from '#/_base/utils/paths';
import {
  COMPUTER_ADMISSION_HELD,
  computerExecutorKind,
  computerSelectionAdmits,
  isComputerMcpConfig,
  isDirectComputerMcpConfig,
  isWindowsMcpServeReady,
  notifyComputerAdmission,
  type ComputerMcpStopResult,
  type IComputerAdmissionService,
} from './computer';

import {
  buildRequestOptions,
  callMcpTool,
  KIMI_MCP_CLIENT_NAME,
  KIMI_MCP_CLIENT_VERSION,
  MCP_LIVENESS_PROBE_TIMEOUT_MS,
  McpToolsListChanged,
  listAllMcpTools,
  type UnexpectedCloseListener,
  type UnexpectedCloseReason,
} from './client-shared';
import type { McpServerConfig, McpServerStdioConfig } from './config-schema';
import type { MCPClient, MCPToolCallContext, MCPToolDefinition, MCPToolResult } from './types';

export interface StdioMcpClientOptions {
  readonly clientName?: string;
  readonly clientVersion?: string;
  readonly startupTimeoutMs?: number;
  readonly toolCallTimeoutMs?: number;
  readonly defaultCwd?: string;
  readonly childDefaults?: Readonly<Record<string, string>>;
  readonly runtimeResolver: IRuntimeResolver;
  readonly workspaceId: string;
  readonly runtimeId: string;
  readonly computerControl?: boolean;
  readonly computerDirect?: boolean;
  readonly serverName?: string;
  readonly drainTimeoutMs?: number;
  readonly elicitation?: boolean;
  readonly computerAdmission?: IComputerAdmissionService;
}

const STDERR_BUFFER_CAPACITY = 4 * 1024;
let computerOwner: { readonly client: StdioMcpClient; readonly tool: string } | undefined;
const computerClients = new Map<StdioMcpClient, { readonly key: string; readonly cwd?: string }>();
const stoppedComputerConfigs = new Set<string>();
const unconfirmedComputerClients = new Set<StdioMcpClient>();

function computerKey(name: string, config: McpServerStdioConfig): string {
  return JSON.stringify([name, config.command, config.args ?? [], config.cwd, config.executor ?? 'local', config.runtime_id,
    Object.entries(config.env ?? {}).toSorted(([left], [right]) => left.localeCompare(right))]);
}

export function allowComputerMcp(name: string, config: McpServerStdioConfig): void {
  stoppedComputerConfigs.delete(computerKey(name, config));
}

export function computerForeignProcessOccupied(except?: StdioMcpClient): boolean {
  for (const client of unconfirmedComputerClients) {
    if (client !== except) return true;
  }
  for (const client of computerClients.keys()) {
    if (client !== except && client.occupiesComputerProcess()) return true;
  }
  return false;
}

export function computerSpawnHeld(
  name: string,
  config: McpServerConfig,
  except?: StdioMcpClient,
  computerAdmission?: IComputerAdmissionService,
): boolean {
  const kind = computerExecutorKind(config);
  if (kind === undefined) return false;
  if (kind === 'windows-mcp' && !isWindowsMcpServeReady(config)) return true;
  const admitted = computerAdmission === undefined
    ? computerSelectionAdmits(name, config)
    : computerSelectionAdmits(name, config, computerAdmission.selection());
  if (!admitted) return true;
  return computerForeignProcessOccupied(except);
}

export function captureComputerMcpStop(name: string, config: McpServerStdioConfig, cwd?: string): () => Promise<ComputerMcpStopResult> {
  const key = computerKey(name, config);
  const clients = [...computerClients].filter(([, entry]) => entry.key === key &&
    (cwd === undefined || (entry.cwd !== undefined && canonicalWorkspaceRoot(entry.cwd) === canonicalWorkspaceRoot(cwd)))).map(([client]) => client);
  stoppedComputerConfigs.add(key);
  for (const client of clients) client.blockCalls();
  return async () => {
    const results = await Promise.allSettled(clients.map((client) => client.close()));
    const failed = results.filter((result) => result.status === 'rejected');
    if (failed.length > 0) {
      return { state: 'unconfirmed', output: failed.map((result) => result.status === 'rejected'
        ? result.reason instanceof Error ? result.reason.message : String(result.reason) : '').join('\n') };
    }
    return clients.length === 0
      ? { state: 'idle', output: 'No matching computer MCP child is running in this Kiki service process. This is not a statement about the whole desktop.' }
      : { state: 'stopped', output: 'Admission is closed and all matching directly owned computer MCP children have exited.' };
  };
}

export class StdioMcpClient implements MCPClient {
  private readonly toolsListChanged: McpToolsListChanged;
  private readonly client: Client;
  private readonly transport: RuntimeStdioTransport;
  private readonly startupTimeoutMs?: number;
  private readonly toolCallTimeoutMs?: number;
  private readonly computerControl: boolean;
  private readonly directlyOwned: boolean;
  private readonly computerConfigKey: string;
  private readonly stderrBuffer = new BoundedTail(STDERR_BUFFER_CAPACITY);
  private started = false;
  private closed = false;
  private closeWork: Promise<void> | undefined;
  private ready = false;
  private hooksInstalled = false;
  private unexpectedCloseListener: UnexpectedCloseListener | undefined;
  private lastTransportError: Error | undefined;
  private pendingUnexpectedClose: UnexpectedCloseReason | undefined;
  private readonly elicitationEnabled: boolean;
  private exitConfirmed = false;
  private activeElicitation: MCPToolCallContext | undefined;
  private activeElicitationSignal: AbortSignal | undefined;
  private readonly elicitationLifetime = new AbortController();
  private elicitationCallActive = false;

  static readonly stderrBufferCapacity = STDERR_BUFFER_CAPACITY;

  constructor(config: McpServerStdioConfig, options: StdioMcpClientOptions) {
    if (config.executor !== undefined && config.executor !== 'local') {
      throw new Error2(ErrorCodes.NOT_IMPLEMENTED, `MCP stdio executor '${config.executor}' is not yet implemented`);
    }
    this.computerControl = options.computerControl ?? isComputerMcpConfig(config);
    const osKind = this.computerControl && options.computerDirect === undefined
      ? options.runtimeResolver.inspect({ workspaceId: options.workspaceId, runtimeId: options.runtimeId }).environment.osKind
      : undefined;
    const platform = osKind === 'macOS' ? 'darwin' : osKind === 'Windows' ? 'win32' : osKind === 'Linux' ? 'linux' : undefined;
    this.directlyOwned = options.computerDirect ?? (platform !== undefined && isDirectComputerMcpConfig(config, platform));
    this.computerConfigKey = computerKey(options.serverName ?? '', config);
    if (this.computerControl) computerClients.set(this, { key: this.computerConfigKey, cwd: options.defaultCwd });
    this.transport = new RuntimeStdioTransport(config, options, this.stderrBuffer, this.computerControl,
      !this.computerControl || this.directlyOwned, () => {
        if (!this.computerControl || this.directlyOwned) {
          this.exitConfirmed = true;
          if (computerOwner?.client === this) computerOwner = undefined;
          computerClients.delete(this);
          unconfirmedComputerClients.delete(this);
        } else if (computerOwner?.client !== this && !unconfirmedComputerClients.has(this)) {
          computerClients.delete(this);
        }
        if (computerExecutorKind(config) !== undefined) notifyComputerAdmission(options.computerAdmission);
      }, this);
    this.elicitationEnabled = options.elicitation === true;
    this.client = new Client({
      name: options.clientName ?? KIMI_MCP_CLIENT_NAME,
      version: options.clientVersion ?? KIMI_MCP_CLIENT_VERSION,
    }, { capabilities: this.elicitationEnabled ? { elicitation: { form: {} } } : {} });
    if (this.elicitationEnabled) this.client.setRequestHandler(ElicitRequestSchema, async (request, extra) => {
      const elicit = this.activeElicitation?.elicit;
      const signal = AbortSignal.any([extra.signal, this.activeElicitationSignal ?? this.elicitationLifetime.signal]);
      if (this.closed || signal.aborted || elicit === undefined) return { action: 'cancel' };
      try { return await abortable(elicit(request.params, signal), signal); }
      catch { return { action: 'cancel' }; }
    });
    this.toolsListChanged = new McpToolsListChanged(this.client);
    this.startupTimeoutMs = options.startupTimeoutMs;
    this.toolCallTimeoutMs = options.toolCallTimeoutMs;
  }

  async connect(): Promise<void> {
    if (this.closed) {
      throw new Error2(ErrorCodes.MCP_STARTUP_FAILED, 'MCP stdio client is closed');
    }
    if (this.started) return;
    this.started = true;
    this.installTransportHooks();
    try {
      await this.client.connect(
        this.transport,
        buildRequestOptions(this.startupTimeoutMs, undefined),
      );
    } catch (error) {
      await this.close();
      throw error;
    }
    if (this.closed) {
      await this.close();
      throw new Error2(ErrorCodes.MCP_STARTUP_FAILED, 'MCP stdio client was closed during startup');
    }
    this.ready = true;
  }

  occupiesComputerProcess(): boolean {
    return this.computerControl && this.started && !this.exitConfirmed;
  }

  blockCalls(): void {
    this.closed = true;
    this.elicitationLifetime.abort();
    this.toolsListChanged.close();
    if (this.computerControl && this.started && (this.directlyOwned || computerOwner?.client === this)) {
      unconfirmedComputerClients.add(this);
    }
  }

  close(): Promise<void> {
    if (this.closeWork !== undefined) return this.closeWork;
    this.blockCalls();
    this.closeWork = this.closeStartedClient();
    void this.closeWork.catch(() => { this.closeWork = undefined; });
    return this.closeWork;
  }

  onUnexpectedClose(listener: UnexpectedCloseListener): void {
    this.unexpectedCloseListener = listener;
    const pending = this.pendingUnexpectedClose;
    if (pending !== undefined) {
      this.pendingUnexpectedClose = undefined;
      listener(pending);
    }
  }

  stderrSnapshot(): string {
    return this.stderrBuffer.snapshot();
  }

  getServerCapabilities(): ServerCapabilities | undefined {
    return this.client.getServerCapabilities();
  }

  async listTools(): Promise<MCPToolDefinition[]> {
    return listAllMcpTools(this.client, this.startupTimeoutMs);
  }

  onToolsListChanged(listener: () => void): () => void {
    return this.toolsListChanged.subscribe(listener);
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    context?: MCPToolCallContext,
  ): Promise<MCPToolResult> {
    signal?.throwIfAborted();
    if (this.closed) throw new Error2(ErrorCodes.MCP_SERVER_DISABLED, 'MCP client is closed');
    if (this.computerControl && stoppedComputerConfigs.has(this.computerConfigKey)) {
      throw new Error2(ErrorCodes.MCP_SERVER_DISABLED, 'Computer MCP admission is stopped; explicitly enable the configuration before resuming');
    }
    if (this.elicitationEnabled && this.elicitationCallActive) throw new Error2(ErrorCodes.MCP_COMPUTER_BUSY, 'An MCP call owns the elicitation channel; wait for its outcome');
    if (this.computerControl && (computerOwner !== undefined || unconfirmedComputerClients.size > 0)) {
      throw new Error2(ErrorCodes.MCP_COMPUTER_BUSY,
        `Computer is occupied by MCP tool "${computerOwner?.tool ?? 'unconfirmed proxy action'}"; wait for completion or confirmed driver exit`);
    }
    const owner = { client: this, tool: name };
    if (this.computerControl) computerOwner = owner;
    if (this.elicitationEnabled) {
      this.elicitationCallActive = true;
      this.activeElicitation = context;
      this.activeElicitationSignal = signal === undefined ? this.elicitationLifetime.signal : AbortSignal.any([signal, this.elicitationLifetime.signal]);
    }
    const params =
      context?.meta === undefined
        ? { name, arguments: args }
        : { name, arguments: args, _meta: context.meta };
    const work = callMcpTool(
      this.client,
      params,
      buildRequestOptions(this.toolCallTimeoutMs, this.computerControl ? undefined : signal),
    ).then((result) => {
      if (computerOwner === owner && !this.closed) computerOwner = undefined;
      return result;
    }).finally(() => { this.activeElicitation = undefined; this.activeElicitationSignal = undefined; this.elicitationCallActive = false; });
    return signal === undefined || !this.computerControl ? work : abortable(work, signal);
  }

  async ping(signal?: AbortSignal): Promise<void> {
    await this.client.ping(buildRequestOptions(MCP_LIVENESS_PROBE_TIMEOUT_MS, signal));
  }

  private async closeStartedClient(): Promise<void> {
    if (!this.started) {
      computerClients.delete(this);
      return;
    }
    await this.transport.close();
    await this.client.close();
    if (this.computerControl && !this.directlyOwned) {
      throw new Error2(ErrorCodes.MCP_COMPUTER_STOP_UNCONFIRMED,
        'Only the cua proxy connection has exited; external daemon actions are unconfirmed and desktop occupancy is retained');
    }
  }

  private installTransportHooks(): void {
    if (this.hooksInstalled) return;
    this.hooksInstalled = true;
    this.client.onclose = () => {
      this.toolsListChanged.close();
      if (this.closed) return;
      if (!this.ready) return;
      const stderr = this.stderrBuffer.snapshot();
      const reason: UnexpectedCloseReason = {
        error: this.lastTransportError,
        stderr: stderr.length > 0 ? stderr : undefined,
      };
      const listener = this.unexpectedCloseListener;
      if (listener !== undefined) {
        listener(reason);
      } else {
        this.pendingUnexpectedClose = reason;
      }
    };
    this.client.onerror = (error) => {
      this.lastTransportError = error;
    };
  }
}

class RuntimeStdioTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: <T extends JSONRPCMessage>(message: T) => void;
  private readonly readBuffer = new ReadBuffer();
  private process: IHostProcess | undefined;
  private spawnWork: Promise<IHostProcess> | undefined;
  private lease: ReturnType<IRuntimeResolver['acquire']> | undefined;
  private started = false;
  private closed = false;
  private closeNotified = false;
  private closeWork: Promise<void> | undefined;
  private readonly closeController = new AbortController();

  constructor(
    private readonly config: McpServerStdioConfig,
    private readonly options: StdioMcpClientOptions,
    private readonly stderr: BoundedTail,
    private readonly computerControl: boolean,
    private readonly ownedProcessTree: boolean,
    private readonly confirmedExit: () => void,
    private readonly owner: StdioMcpClient,
  ) {}

  async start(): Promise<void> {
    if (this.started) throw new Error('Runtime stdio transport is already started');
    if (this.closed) throw new Error('Runtime stdio transport is closed');
    if (this.config.transport === 'stdio' && computerSpawnHeld(this.options.serverName ?? '', this.config, this.owner)) {
      throw new Error2(ErrorCodes.MCP_SERVER_DISABLED, COMPUTER_ADMISSION_HELD);
    }
    this.started = true;
    const lease = this.options.runtimeResolver.acquire(
      { workspaceId: this.options.workspaceId, runtimeId: this.options.runtimeId },
      ['process'],
    );
    this.lease = lease;
    try {
      const base = lease.runtime.path.resolve(this.options.defaultCwd ?? lease.runtime.environment.homeDir);
      const cwd = this.config.cwd === undefined ? base : lease.runtime.path.resolve(base, this.config.cwd);
      lease.track(this);
      this.spawnWork = lease.runtime.process!.spawn(
        this.config.command,
        this.config.args,
        {
          cwd,
          env: mergeStdioEnv(this.config.env, process.env, this.options.childDefaults, lease.runtime.identity.runtimeId === 'local'),
          ownedProcessTree: this.ownedProcessTree,
          signal: this.closeController.signal,
        },
      );
      const child = await this.spawnWork;
      this.process = child;
      child.stdin.on('error', (error: Error) => this.onerror?.(error));
      child.stdout.on('data', (chunk: Buffer | string) => this.onData(chunk));
      child.stdout.on('end', () => { if (!this.computerControl) this.finish(); });
      child.stdout.on('error', (error: Error) => this.onerror?.(error));
      child.stderr.on('data', (chunk: Buffer | string) => {
        this.stderr.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
      });
      child.stderr.on('error', (error: Error) => this.onerror?.(error));
      void child.wait().then(
        () => { this.finish(); },
        (error: unknown) => {
          this.onerror?.(error instanceof Error ? error : new Error(String(error)));
          if (!this.computerControl) this.finish();
        },
      );
    } catch (error) {
      this.lease = undefined;
      lease.dispose();
      throw error;
    }
  }

  async send(message: JSONRPCMessage): Promise<void> {
    const process = this.process;
    if (process === undefined || this.closed) throw new Error('Runtime stdio transport is not running');
    const data = serializeMessage(message);
    await new Promise<void>((resolve, reject) => {
      process.stdin.write(data, (error) => {
        if (error !== null && error !== undefined) reject(error);
        else resolve();
      });
    });
  }

  dispose(): Promise<void> {
    return this.close();
  }

  close(): Promise<void> {
    if (this.closeWork !== undefined) return this.closeWork;
    this.closed = true;
    this.closeController.abort(new DOMException('MCP stdio transport closed', 'AbortError'));
    this.closeWork = this.closeProcess();
    void this.closeWork.catch(() => { this.closeWork = undefined; });
    return this.closeWork;
  }

  private async closeProcess(): Promise<void> {
    await this.spawnWork?.catch(() => undefined);
    const child = this.process;
    if (child !== undefined) {
      if (this.computerControl) {
        child.stdin.end();
        const exited = await exitedWithin(child, this.options.drainTimeoutMs ?? 5_000);
        if (!exited || (this.ownedProcessTree && process.platform === 'win32')) {
          try {
            await child.kill('SIGTERM');
          } catch (error) {
            throw new Error2(ErrorCodes.MCP_COMPUTER_STOP_UNCONFIRMED,
              'Computer driver cleanup failed; occupancy is retained', { cause: error });
          }
          if (!(await exitedWithin(child, 2_000))) {
            let exitedAfterForceKill = false;
            if (process.platform !== 'win32') {
              try {
                await child.kill('SIGKILL');
              } catch (error) {
                throw new Error2(ErrorCodes.MCP_COMPUTER_STOP_UNCONFIRMED,
                  'Computer driver cleanup failed; occupancy is retained', { cause: error });
              }
              exitedAfterForceKill = await exitedWithin(child, 2_000);
            }
            if (!exitedAfterForceKill) {
              throw new Error2(ErrorCodes.MCP_COMPUTER_STOP_UNCONFIRMED,
                'Computer driver termination is unconfirmed; occupancy is retained');
            }
          }
        }
      } else {
        await child.kill('SIGTERM');
        if (!(await exitedWithin(child, 2_000))) {
          let exitedAfterForceKill = false;
          if (process.platform !== 'win32') {
            await child.kill('SIGKILL');
            exitedAfterForceKill = await exitedWithin(child, 2_000);
          }
          if (!exitedAfterForceKill) {
            throw new HostProcessError(HostProcessErrorCode.KillFailed, 'MCP process termination is unconfirmed.', {
              details: { cleanupComplete: false, phase: 'verify', pid: child.pid },
            });
          }
        }
      }
      await child.dispose();
    }
    this.confirmedExit();
    this.process = undefined;
    this.readBuffer.clear();
    const lease = this.lease;
    this.lease = undefined;
    lease?.dispose();
    this.notifyClose();
  }

  private onData(chunk: Buffer | string): void {
    if (this.closed) return;
    try {
      this.readBuffer.append(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      this.readBuffer.clear();
      this.process?.stdout.destroy();
      this.onerror?.(err);
      this.finish();
      return;
    }
    while (!this.closed) {
      try {
        const message = this.readBuffer.readMessage();
        if (message === null) return;
        this.onmessage?.(message);
      } catch (error) {
        this.onerror?.(error instanceof Error ? error : new Error(String(error)));
      }
    }
  }

  private finish(): void {
    this.notifyClose();
    void this.close().catch((error: unknown) => {
      this.onerror?.(error instanceof Error ? error : new Error(String(error)));
    });
  }

  private notifyClose(): void {
    if (this.closeNotified) return;
    this.closeNotified = true;
    this.onclose?.();
  }
}

async function exitedWithin(process: IHostProcess, timeoutMs: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      process.wait().then(() => true, () => false),
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

class BoundedTail {
  private buffer = '';
  constructor(private readonly capacity: number) {}

  push(chunk: string): void {
    this.buffer += chunk;
    if (this.buffer.length > this.capacity) {
      this.buffer = this.buffer.slice(this.buffer.length - this.capacity);
    }
  }

  snapshot(): string {
    return this.buffer;
  }
}

export function mergeStdioEnv(
  configEnv?: Record<string, string>,
  parentEnv: Readonly<Record<string, string | undefined>> = process.env,
  childDefaults?: Readonly<Record<string, string>>,
  local = true,
): Record<string, string> {
  const parent = local ? parentEnv : Object.fromEntries(Object.entries(parentEnv).filter(([name]) => name.toUpperCase() !== 'KIKI_HOME'));
  const merged = mergeChildEnv(parent, local ? childDefaults : {}, configEnv);
  Object.assign(merged, proxyEnvForChild(merged));
  reconcileChildNoProxy(merged, configEnv);
  return merged;
}
