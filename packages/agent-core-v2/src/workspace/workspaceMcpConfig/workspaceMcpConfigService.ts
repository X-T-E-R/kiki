import { dirname } from 'pathe';

import { Disposable } from '#/_base/di/lifecycle';
import { AsyncEmitter } from '#/_base/event';
import { ILogService } from '#/_base/log/log';
import { subtreeWatchFilter } from '#/_base/utils/paths';
import { TimeoutTimer } from '#/_base/utils/timer';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import { resolveSpaceInheritance, resolveSpaceMcpBaseSelection } from '#/app/bootstrap/spaceInheritance';
import { IConfigService } from '#/app/config/config';
import { loadMcpServersDetailed, resolveMcpJsonPaths } from '#/app/mcpConfig/configLoader';
import { MCP_SECTION, type McpSection } from '#/app/mcpConfig/configSection';
import { IMcpConfigStore } from '#/app/mcpConfig/configStore';
import { IPluginService } from '#/app/plugin/plugin';
import { IPluginUsageService } from '#/app/pluginUsage/pluginUsage';
import type { McpServerConfig } from '#/mcpCore/config-schema';
import { IHostFileSystem } from '#/os/interface/hostFileSystem';
import { IHostFsWatchService } from '#/os/interface/hostFsWatch';
import { IWorkspaceContext } from '#/workspace/workspaceContext/workspaceContext';
import { IWorkspaceTrust } from '#/workspace/workspaceTrust/workspaceTrust';

import {
  IWorkspaceMcpConfigService,
  type McpServersChangeEvent,
  type McpTunables,
} from './workspaceMcpConfig';

const WATCH_DEBOUNCE_MS = 200;

export class WorkspaceMcpConfigService extends Disposable implements IWorkspaceMcpConfigService {
  declare readonly _serviceBrand: undefined;

  readonly ready: Promise<void>;
  private mutationTail: Promise<void> = Promise.resolve();
  private fileServers = new Map<string, McpServerConfig>();
  private pluginServers = new Map<string, McpServerConfig>();
  private changingPlugins: readonly string[] | null = [];
  private current: Readonly<Record<string, McpServerConfig>> = {};
  private readonly pendingApply = new Set<string>();
  private readonly inheritedHomeDir: string | undefined;
  private readonly watchDebounce = this._register(new TimeoutTimer());
  private readonly changeEmitter = this._register(new AsyncEmitter<McpServersChangeEvent>());
  readonly onDidChange = this.changeEmitter.event;

  constructor(
    @IWorkspaceContext private readonly workspace: IWorkspaceContext,
    @IBootstrapService private readonly bootstrap: IBootstrapService,
    @IPluginService private readonly plugins: IPluginService,
    @ILogService private readonly log: ILogService,
    @IConfigService private readonly config: IConfigService,
    @IHostFsWatchService private readonly fsWatch: IHostFsWatchService,
    @IHostFileSystem private readonly fs: IHostFileSystem,
    @IWorkspaceTrust private readonly trust: IWorkspaceTrust,
    @IMcpConfigStore mcpConfigStore: IMcpConfigStore,
    @IPluginUsageService private readonly usage?: IPluginUsageService,
  ) {
    super();
    if (usage !== undefined) this._register(usage.onDidChange((event) => {
      if (event.workspaceId === workspace.workspaceId && event.sessionId === undefined) {
        event.waitUntil(this.reloadPluginServers());
      }
    }));
    const inheritance = resolveSpaceInheritance(bootstrap);
    this.inheritedHomeDir = inheritance.mcp ? bootstrap.baseHomeDir : undefined;
    this.ready = this.initialize().catch((error: unknown) => {
      this.log.error('mcp config initial load failed', { error });
    });
    this._register(this.plugins.onWillChange((event) => {
      this.changingPlugins = event.affected ?? null;
      let reloaded = false;
      const subscription = this.plugins.onDidReload(() => { reloaded = true; });
      event.waitUntil(this.mutate(() => this.publishIfChanged()).catch((error: unknown) => {
        event.reportFailure?.(error);
      }));
      void event.finished.then(async () => {
        subscription.dispose();
        if (reloaded || this._store.isDisposed) return;
        this.changingPlugins = [];
        await this.mutate(() => this.publishIfChanged());
      }).catch((error: unknown) => this.log.error('mcp plugin restore failed', { error }));
    }));
    this._register(
      this.plugins.onDidReload((event) => {
        this.changingPlugins = [];
        event.waitUntil(
          this.reloadPluginServers().catch((error) => {
            this.log.warn(`mcp plugin reload failed: ${String(error)}`);
          }),
        );
      }),
    );
    this._register(
      this.trust.onDidChange(() => {
        void this.reloadFileServers().catch((error) => {
          this.log.warn(`mcp trust reload failed: ${String(error)}`);
        });
      }),
    );
    this._register(
      mcpConfigStore.onDidWrite((event) => {
        event.waitUntil(
          this.reloadFileServers().catch((error) => {
            this.log.warn(`mcp config reload after management write failed: ${String(error)}`);
          }),
        );
      }),
    );
    void this.watchConfigFiles();
  }

  servers(): Readonly<Record<string, McpServerConfig>> {
    return this.current;
  }

  isFileServer(name: string): boolean {
    return this.fileServers.has(name);
  }

  async allowsCall(name: string): Promise<boolean> {
    if (this.fileServers.has(name)) return this.fileServers.get(name)?.enabled !== false;
    if (this.usage?.enabled() !== true) return true;
    const entries = await this.plugins.mcpServerEntries();
    const owner = entries.find((entry) => entry.name === name);
    return owner !== undefined && owner.config.enabled !== false && await this.usage.allows(this.workspace.workspaceId, owner.pluginId);
  }

  tunables(): McpTunables {
    const section = this.config.get<McpSection | undefined>(MCP_SECTION);
    return {
      startupTimeoutMs: section?.startupTimeoutMs,
      toolTimeoutMs: section?.toolTimeoutMs,
    };
  }

  private mutate(work: () => Promise<void>): Promise<void> {
    const tail = this.mutationTail.catch(() => undefined).then(work);
    this.mutationTail = tail;
    return tail;
  }

  private async initialize(): Promise<void> {
    await this.config.ready;
    await this.trust.ready;
    const [fileServers, pluginServers] = await Promise.all([
      this.loadFileServers().catch((error: unknown) => {
        this.log.warn(`mcp file layer initial load failed: ${String(error)}`);
        return {} as Record<string, McpServerConfig>;
      }),
      this.plugins.enabledMcpServers(this.workspace.workspaceId).catch((error: unknown) => {
        this.log.warn(`mcp plugin layer initial load failed: ${String(error)}`);
        return {} as Record<string, McpServerConfig>;
      }),
    ]);
    this.fileServers = new Map(Object.entries(fileServers));
    this.pluginServers = new Map(Object.entries(pluginServers));
    this.current = this.merged();
  }

  private async loadFileServers(): Promise<Record<string, McpServerConfig>> {
    const detailed = await loadMcpServersDetailed({
      fs: this.fs,
      cwd: this.workspace.cwd,
      homeDir: this.bootstrap.homeDir,
      baseHomeDir: this.inheritedHomeDir,
      includeProject: this.trust.isTrusted(),
      baseSelection: resolveSpaceMcpBaseSelection(this.bootstrap),
      tolerant: true,
    });
    for (const warning of detailed.warnings) {
      this.log.warn(`mcp config degraded: ${warning}`);
    }
    return detailed.servers;
  }

  private merged(): Record<string, McpServerConfig> {
    const plugins = [...this.pluginServers].filter(([name]) =>
      this.changingPlugins !== null && !this.changingPlugins.some((id) => name.startsWith(`plugin-${id}:`)));
    return { ...Object.fromEntries(plugins), ...Object.fromEntries(this.fileServers) };
  }

  private async watchConfigFiles(): Promise<void> {
    const paths = await resolveMcpJsonPaths({
      fs: this.fs,
      cwd: this.workspace.cwd,
      homeDir: this.bootstrap.homeDir,
      baseHomeDir: this.inheritedHomeDir,
    });
    this.watchPaths(paths.base === undefined ? [paths.user] : [paths.user, paths.base]);
    const projectRoot = dirname(paths.projectRoot);
    const handle = this.fsWatch.watch(projectRoot, {
      ignored: subtreeWatchFilter(projectRoot, [paths.projectRoot, paths.project]),
      signal: true,
    });
    this._register(handle);
    this._register(
      handle.onDidChange(() => {
        this.scheduleFileReload();
      }),
    );
  }

  private watchPaths(paths: readonly string[]): void {
    for (const path of paths) {
      const handle = this.fsWatch.watch(path);
      this._register(handle);
      this._register(
        handle.onDidChange(() => {
          this.scheduleFileReload();
        }),
      );
    }
  }

  private scheduleFileReload(): void {
    this.watchDebounce.cancelAndSet(() => {
      void this.reloadFileServers().catch((error) => {
        this.log.warn(`mcp config reload failed: ${String(error)}`);
      });
    }, WATCH_DEBOUNCE_MS);
  }

  private async reloadFileServers(): Promise<void> {
    await this.ready;
    await this.mutate(async () => {
      const fresh = await this.loadFileServers();
      for (const name of this.fileServers.keys()) {
        if (!Object.hasOwn(fresh, name)) this.pendingApply.add(name);
      }
      for (const name of Object.keys(fresh)) {
        if (!this.fileServers.has(name)) this.pendingApply.add(name);
      }
      this.fileServers = new Map(Object.entries(fresh));
      await this.publishIfChanged();
    });
  }

  private async reloadPluginServers(): Promise<void> {
    await this.ready;
    await this.mutate(async () => {
      const fresh = await this.plugins.enabledMcpServers(this.workspace.workspaceId);
      this.pluginServers = new Map(Object.entries(fresh));
      await this.publishIfChanged();
    });
  }

  private async publishIfChanged(): Promise<void> {
    const next = this.merged();
    const upsert: Record<string, McpServerConfig> = Object.create(null);
    const remove: string[] = [];
    for (const [name, config] of Object.entries(next)) {
      const previous = this.current[name];
      if (this.pendingApply.has(name) || previous === undefined || fingerprintConfig(previous) !== fingerprintConfig(config)) {
        upsert[name] = config;
      }
    }
    for (const name of new Set([...Object.keys(this.current), ...this.pendingApply])) {
      if (!Object.hasOwn(next, name)) remove.push(name);
    }
    this.current = next;
    if (Object.keys(upsert).length === 0 && remove.length === 0) return;
    const failures: unknown[] = [];
    await this.changeEmitter.fireAsync({ upsert, remove, reportFailure: (error) => { failures.push(error); } }, NO_ABORT);
    if (failures.length > 0) {
      for (const name of [...remove, ...Object.keys(upsert)]) this.pendingApply.add(name);
      throw new AggregateError(failures, 'Workspace MCP application failed');
    }
    this.pendingApply.clear();
  }
}

const NO_ABORT = new AbortController().signal;

function fingerprintConfig(config: McpServerConfig): string {
  return JSON.stringify(sortKeysDeep(config));
}

function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .toSorted(([a], [b]) => a.localeCompare(b))
        .map(([key, nested]) => [key, sortKeysDeep(nested)]),
    );
  }
  return value;
}
