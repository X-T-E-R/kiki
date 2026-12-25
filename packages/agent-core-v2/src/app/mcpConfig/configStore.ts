import { join } from 'pathe';

import { createDecorator, type ServiceIdentifier } from '#/_base/di/instantiation';
import { Disposable } from '#/_base/di/lifecycle';
import { ScopeActivation, registerScopedService } from '#/_base/di/scope';
import { AsyncEmitter, type Event, type IWaitUntil } from '#/_base/event';
import { isPlainObject } from '#/_base/utils/types';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import { LifecycleScope } from '#/app/scopes';
import { ErrorCodes, Error2, toErrorMessage } from '#/errors';
import {
  describeMcpSchemaError, McpServerConfigSchema, McpServerHttpConfigSchema, McpServerSseConfigSchema,
  McpServerStdioConfigSchema, type McpServerConfig,
} from '#/mcpCore/config-schema';
import { mcpServerConfigsEqual } from '#/mcpCore/connection-manager';
import { IFileSystemStorageService } from '#/persistence/interface/storage';

export type GlobalMcpServerConfig = McpServerConfig & { readonly name: string };

export type McpConfigWriteEvent = IWaitUntil;

export interface IMcpConfigStore {
  readonly _serviceBrand: undefined;
  readonly path: string;
  readonly onDidWrite: Event<McpConfigWriteEvent>;
  list(): Promise<readonly GlobalMcpServerConfig[]>;
  listValid?(): Promise<readonly GlobalMcpServerConfig[]>;
  get(name: string): Promise<GlobalMcpServerConfig>;
  add(server: GlobalMcpServerConfig): Promise<readonly GlobalMcpServerConfig[]>;
  update(server: GlobalMcpServerConfig): Promise<readonly GlobalMcpServerConfig[]>;
  disableIfUnchanged(server: GlobalMcpServerConfig): Promise<void>;
  remove(name: string): Promise<readonly GlobalMcpServerConfig[]>;
}

export const IMcpConfigStore: ServiceIdentifier<IMcpConfigStore> =
  createDecorator<IMcpConfigStore>('mcpConfigStore');

interface McpConfigFile {
  readonly raw: Record<string, unknown>;
  readonly rawServers: Record<string, unknown>;
}

/** Storage scope the user-level `mcp.json` lives in (the home root). Runtime
 *  tolerant readers share this with the store so both sides observe the same bytes. */
export const MCP_CONFIG_STORAGE_SCOPE = '';
/** Storage key of the user-level `mcp.json` within {@link MCP_CONFIG_STORAGE_SCOPE}. */
export const MCP_CONFIG_STORAGE_KEY = 'mcp.json';

const CONFIG_SCOPE = MCP_CONFIG_STORAGE_SCOPE;
const MCP_CONFIG_KEY = MCP_CONFIG_STORAGE_KEY;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { ignoreBOM: true });

export class McpConfigStore extends Disposable implements IMcpConfigStore {
  declare readonly _serviceBrand: undefined;

  readonly path: string;

  private readonly writeEmitter = this._register(new AsyncEmitter<McpConfigWriteEvent>());
  readonly onDidWrite: Event<McpConfigWriteEvent> = this.writeEmitter.event;
  private mutationTail: Promise<void> = Promise.resolve();
  private writePending = false;

  constructor(
    @IFileSystemStorageService private readonly storage: IFileSystemStorageService,
    @IBootstrapService bootstrap: IBootstrapService,
  ) {
    super();
    this.path = join(bootstrap.homeDir, MCP_CONFIG_KEY);
  }

  async list(): Promise<readonly GlobalMcpServerConfig[]> {
    const file = await this.readRawFile();
    return Object.entries(file.rawServers).map(([name, value]) => parseServer(name, value));
  }

  async listValid(): Promise<readonly GlobalMcpServerConfig[]> {
    const file = await this.readRawFile();
    return parseValidServers(file.rawServers);
  }

  async get(name: string): Promise<GlobalMcpServerConfig> {
    const normalizedName = normalizeServerName(name);
    const file = await this.readRawFile();
    if (!Object.hasOwn(file.rawServers, normalizedName)) {
      throw serverNotFound(normalizedName);
    }
    return parseServer(normalizedName, file.rawServers[normalizedName]);
  }

  add(server: GlobalMcpServerConfig): Promise<readonly GlobalMcpServerConfig[]> {
    return this.mutate(async () => {
      const normalized = parseServerInput(server);
      const file = await this.readRawFile();
      if (Object.hasOwn(file.rawServers, normalized.name)) {
        throw new Error2(
          ErrorCodes.REQUEST_INVALID,
          `MCP server "${normalized.name}" already exists`,
        );
      }
      const nextServers = {
        ...file.rawServers,
        [normalized.name]: persistedEntry(normalized),
      };
      await this.write(file, nextServers);
      return parseValidServers(nextServers);
    });
  }

  update(server: GlobalMcpServerConfig): Promise<readonly GlobalMcpServerConfig[]> {
    return this.mutate(async () => {
      const normalized = parseServerInput(server);
      const file = await this.readRawFile();
      if (!Object.hasOwn(file.rawServers, normalized.name)) {
        throw serverNotFound(normalized.name);
      }
      const raw = file.rawServers[normalized.name];
      if (!isPlainObject(raw)) throw configError(`Invalid MCP server "${normalized.name}" in global config`);
      const previousParsed = McpServerConfigSchema.safeParse(raw);
      const previousTransport = previousParsed.success ? previousParsed.data.transport : undefined;
      const foreign = Object.fromEntries(Object.entries(raw).filter(([key]) =>
        (previousTransport === undefined || !Object.hasOwn(LOCAL_FIELDS[previousTransport], key)) &&
        !Object.hasOwn(LOCAL_FIELDS[normalized.transport], key),
      ));
      const next: Record<string, unknown> = { ...foreign, ...persistedEntry(normalized) };
      if (typeof raw['type'] === 'string') {
        if (previousTransport !== normalized.transport) next['type'] = normalized.transport;
        if (!Object.hasOwn(raw, 'transport')) delete next['transport'];
      }
      writeEnabled(next, raw, normalized.enabled);
      const nextServers = { ...file.rawServers, [normalized.name]: next };
      await this.write(file, nextServers);
      return parseValidServers(nextServers);
    });
  }

  disableIfUnchanged(server: GlobalMcpServerConfig): Promise<void> {
    return this.mutate(async () => {
      const expected = parseServerInput(server);
      const file = await this.readRawFile();
      if (!Object.hasOwn(file.rawServers, expected.name)) {
        throw serverNotFound(expected.name);
      }
      const current = parseServer(expected.name, file.rawServers[expected.name]);
      if (!mcpServerConfigsEqual(
        { ...persistedEntry(current), enabled: undefined },
        { ...persistedEntry(expected), enabled: undefined },
      )) {
        throw new Error2(ErrorCodes.REQUEST_INVALID, `MCP server "${expected.name}" changed before it could be disabled`);
      }
      const raw = file.rawServers[expected.name];
      if (!isPlainObject(raw)) throw configError(`Invalid MCP server "${expected.name}" in global config`);
      const next = { ...raw };
      writeEnabled(next, raw, false);
      await this.write(file, { ...file.rawServers, [expected.name]: next });
    });
  }

  remove(name: string): Promise<readonly GlobalMcpServerConfig[]> {
    return this.mutate(async () => {
      const normalizedName = normalizeServerName(name);
      const file = await this.readRawFile();
      if (!Object.hasOwn(file.rawServers, normalizedName)) return parseValidServers(file.rawServers);
      const nextServers = Object.fromEntries(
        Object.entries(file.rawServers).filter(([entryName]) => entryName !== normalizedName),
      );
      await this.write(file, nextServers);
      return parseValidServers(nextServers);
    });
  }

  private mutate<T>(work: () => Promise<T>): Promise<T> {
    const tail = this.mutationTail.catch(() => undefined).then(work);
    this.mutationTail = tail.then(
      () => undefined,
      () => undefined,
    );
    return tail.then(async (result) => {
      if (!this.writePending) return result;
      this.writePending = false;
      await this.writeEmitter.fireAsyncConcurrent({}, NO_ABORT);
      return result;
    });
  }

  private async readRawFile(): Promise<McpConfigFile> {
    let bytes: Uint8Array | undefined;
    try {
      bytes = await this.storage.read(CONFIG_SCOPE, MCP_CONFIG_KEY);
    } catch (error: unknown) {
      throw configError(`Failed to read ${this.path}: ${toErrorMessage(error)}`, error);
    }
    if (bytes === undefined) {
      return { raw: {}, rawServers: {} };
    }

    const text = textDecoder.decode(bytes);
    if (text.trim().length === 0) {
      return { raw: {}, rawServers: {} };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      throw configError(`Invalid JSON in ${this.path}`);
    }
    if (!isPlainObject(parsed)) {
      throw configError(`Invalid MCP config in ${this.path}: expected a JSON object`);
    }
    const rawServersValue = parsed['mcpServers'];
    if (rawServersValue !== undefined && !isPlainObject(rawServersValue)) {
      throw configError(`Invalid MCP config in ${this.path}: "mcpServers" must be an object`);
    }
    const rawServers = rawServersValue ?? {};
    return { raw: parsed, rawServers };
  }

  private async write(file: McpConfigFile, rawServers: Record<string, unknown>): Promise<void> {
    const text = `${JSON.stringify({ ...file.raw, mcpServers: rawServers }, null, 2)}\n`;
    await this.storage.write(CONFIG_SCOPE, MCP_CONFIG_KEY, textEncoder.encode(text), {
      atomic: true,
    });
    this.writePending = true;
  }
}

const NO_ABORT = new AbortController().signal;
const LOCAL_FIELDS = {
  stdio: McpServerStdioConfigSchema.shape,
  http: McpServerHttpConfigSchema.shape,
  sse: McpServerSseConfigSchema.shape,
};

function writeEnabled(next: Record<string, unknown>, original: Record<string, unknown>, enabled: boolean | undefined): void {
  if (typeof original['disabled'] === 'boolean') {
    if (enabled !== undefined) next['disabled'] = !enabled;
    if (!Object.hasOwn(original, 'enabled')) {
      delete next['enabled'];
      return;
    }
  }
  if (enabled !== undefined) next['enabled'] = enabled;
}

function parseServerInput(server: GlobalMcpServerConfig): GlobalMcpServerConfig {
  const { name, ...config } = server;
  return parseServer(normalizeServerName(name), config);
}

function parseValidServers(rawServers: Record<string, unknown>): readonly GlobalMcpServerConfig[] {
  const servers: GlobalMcpServerConfig[] = [];
  for (const [name, value] of Object.entries(rawServers)) {
    const result = McpServerConfigSchema.safeParse(value);
    if (result.success) {
      servers.push({ name, ...result.data });
    }
  }
  return servers;
}

function parseServer(name: string, value: unknown): GlobalMcpServerConfig {
  const result = McpServerConfigSchema.safeParse(value);
  if (!result.success) {
    throw configError(
      `Invalid MCP server "${name}" in global config: ${describeMcpSchemaError(result.error)}`,
    );
  }
  return { name, ...result.data };
}

function persistedEntry(server: GlobalMcpServerConfig): McpServerConfig {
  const { name: _name, ...entry } = server;
  return entry;
}

export function normalizeServerName(name: string): string {
  const normalized = name.trim();
  if (normalized.length > 0) return normalized;
  throw new Error2(ErrorCodes.REQUEST_INVALID, 'MCP server name cannot be empty');
}

function serverNotFound(name: string): Error2 {
  return new Error2(ErrorCodes.MCP_SERVER_NOT_FOUND, `MCP server "${name}" was not found`);
}

function configError(message: string, cause?: unknown): Error2 {
  return new Error2(ErrorCodes.CONFIG_INVALID, message, { cause });
}

registerScopedService(
  LifecycleScope.App,
  IMcpConfigStore,
  McpConfigStore,
  ScopeActivation.OnDemand,
  'mcpConfig',
);
