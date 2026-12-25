import { join } from 'pathe';

import { LifecycleScope } from '#/app/scopes';
import { ScopeActivation, registerScopedService } from '#/_base/di/scope';
import { ILogService } from '#/_base/log/log';
import { ref, type LiveRef } from '#/_base/di/instantiation';
import { resolvePath } from '#/_base/utils/paths';
import { ErrorCodes, Error2 } from '#/errors';
import { IBootstrapService, resolveKikiHome } from '#/app/bootstrap/bootstrap';
import { resolveSpaceInheritance, resolveSpaceMcpBaseSelection } from '#/app/bootstrap/spaceInheritance';
import { loadMcpJsonLayer, loadMcpJsonLayerTolerant, loadMcpServersDetailed, parseMcpJsonTextTolerant, selectSpaceMcpBase } from '#/app/mcpConfig/configLoader';
import { IMcpConfigStore, MCP_CONFIG_STORAGE_KEY, MCP_CONFIG_STORAGE_SCOPE } from '#/app/mcpConfig/configStore';
import { IPluginService } from '#/app/plugin/plugin';
import { IHostFileSystem } from '#/os/interface/hostFileSystem';
import { IAtomicDocumentStore } from '#/persistence/interface/atomicDocumentStore';
import { IFileSystemStorageService } from '#/persistence/interface/storage';
import { readWorkspaceTrust } from '#/workspace/workspaceTrust/trustRecord';

import {
  IMcpRegistryService,
  type McpRegistryEntry,
  type McpRegistryQuery,
} from './mcpRegistry';

export class McpRegistryService implements IMcpRegistryService {
  declare readonly _serviceBrand: undefined;

  private readonly inheritedHomeDir: string | undefined;

  constructor(
    @IMcpConfigStore private readonly store: IMcpConfigStore,
    @IPluginService private readonly plugins: IPluginService,
    @IHostFileSystem private readonly fs: IHostFileSystem,
    @IBootstrapService private readonly bootstrap: IBootstrapService,
    @IAtomicDocumentStore private readonly docs: IAtomicDocumentStore,
    @ref(ILogService) private readonly logRef: LiveRef<ILogService>,
    @ref(IFileSystemStorageService) private readonly storageRef: LiveRef<IFileSystemStorageService>,
  ) {
    const inheritance = resolveSpaceInheritance(bootstrap);
    this.inheritedHomeDir = inheritance.mcp ? bootstrap.baseHomeDir : undefined;
  }

  /** Lists entries for a query. `cwd` stays absolute but case-preserving: the canonical form is a
   *  lookup key, and folding it here would leak a lowercased drive path into entry origins, while
   *  trust lookups canonicalize on their own. */
  async list(query: McpRegistryQuery = {}): Promise<readonly McpRegistryEntry[]> {
    const out: McpRegistryEntry[] = [];
    const strict = query.strict === true;

    if (query.cwd === undefined) {
      await this.pushUserEntries(out, strict);
      await this.pushInheritedEntries(out, strict);
    } else {
      const cwd = resolvePath(process.cwd(), query.cwd);
      if (!(await readWorkspaceTrust(this.docs, cwd))) {
        await this.pushUserEntries(out, strict);
        await this.pushInheritedEntries(out, strict);
      } else {
        const detailed = await loadMcpServersDetailed({
          fs: this.fs,
          cwd,
          homeDir: this.bootstrap.homeDir,
          baseHomeDir: this.inheritedHomeDir,
          baseSelection: resolveSpaceMcpBaseSelection(this.bootstrap),
          tolerant: !strict,
          skipInvalidEntries: strict,
        });
        for (const warning of detailed.warnings) {
          this.logRef.current?.warn(`mcp registry degraded: ${warning}`);
        }
        for (const [name, config] of Object.entries(detailed.servers)) {
          const origin = detailed.origins[name] ?? this.store.path;
          out.push({
            name,
            config,
            source: 'global',
            origin,
            mutable: origin === this.store.path,
          });
        }
      }
    }

    const pluginEntries = strict
      ? await this.plugins.mcpServerEntries()
      : await this.plugins.mcpServerEntries().catch((error: unknown) => {
          this.logRef.current?.warn(`mcp registry plugin layer failed: ${String(error)}`);
          return [];
        });
    for (const entry of pluginEntries) {
      out.push({
        name: entry.name,
        config: entry.config,
        source: 'plugin',
        origin: entry.pluginId,
        mutable: false,
        plugin: { id: entry.pluginId, name: entry.serverName },
      });
    }

    return out;
  }

  private async pushUserEntries(out: McpRegistryEntry[], strict: boolean): Promise<void> {
    if (strict) {
      const entries =
        this.store.listValid !== undefined
          ? await this.store.listValid()
          : await this.store.list();
      for (const server of entries) {
        const { name, ...config } = server;
        out.push({
          name,
          config,
          source: 'global',
          origin: this.store.path,
          mutable: true,
        });
      }
      return;
    }
    const storage = this.storageRef.current;
    if (storage === undefined) {
      const layer = await loadMcpJsonLayerTolerant(this.fs, this.store.path);
      for (const warning of layer.warnings) {
        this.logRef.current?.warn(`mcp registry degraded: ${warning}`);
      }
      for (const [name, config] of Object.entries(layer.servers)) {
        out.push({
          name,
          config,
          source: 'global',
          origin: this.store.path,
          mutable: true,
        });
      }
      return;
    }
    let bytes: Uint8Array | undefined;
    try {
      bytes = await storage.read(MCP_CONFIG_STORAGE_SCOPE, MCP_CONFIG_STORAGE_KEY);
    } catch (error: unknown) {
      this.logRef.current?.warn(`mcp registry degraded: ${this.store.path}: failed to read (${String(error)}); skipping this layer`);
      return;
    }
    if (bytes === undefined) return;
    const layer = parseMcpJsonTextTolerant(this.store.path, new TextDecoder().decode(bytes));
    for (const warning of layer.warnings) {
      this.logRef.current?.warn(`mcp registry degraded: ${warning}`);
    }
    for (const [name, config] of Object.entries(layer.servers)) {
      out.push({
        name,
        config,
        source: 'global',
        origin: this.store.path,
        mutable: true,
      });
    }
  }

  /** Appends the base home's `mcp.json` entries the space does not override, so the management read
   *  view matches what the runtime layer resolves. */
  private async pushInheritedEntries(out: McpRegistryEntry[], strict: boolean): Promise<void> {
    if (this.inheritedHomeDir === undefined) return;
    const basePath = join(resolveKikiHome(this.inheritedHomeDir), 'mcp.json');
    const strictWarnings: string[] = [];
    const layer = strict
      ? {
          servers: await loadMcpJsonLayer(this.fs, basePath, {
            skipInvalidEntries: true,
            warnings: strictWarnings,
          }),
          warnings: strictWarnings,
        }
      : await loadMcpJsonLayerTolerant(this.fs, basePath);
    for (const warning of layer.warnings) {
      this.logRef.current?.warn(`mcp registry degraded: ${warning}`);
    }
    const servers = selectSpaceMcpBase(layer.servers, resolveSpaceMcpBaseSelection(this.bootstrap));
    const present = new Set(out.map((entry) => entry.name));
    for (const [name, config] of Object.entries(servers)) {
      if (present.has(name)) continue;
      present.add(name);
      out.push({
        name,
        config,
        source: 'global',
        origin: basePath,
        mutable: false,
      });
    }
  }

  async get(name: string, query: McpRegistryQuery = {}): Promise<McpRegistryEntry> {
    const entry = (await this.list(query)).find((candidate) => candidate.name === name);
    if (entry !== undefined) return entry;
    throw new Error2(ErrorCodes.MCP_SERVER_NOT_FOUND, `MCP server "${name}" was not found`);
  }

  async resolveRuntimeTarget(
    name: string,
    query: McpRegistryQuery = {},
  ): Promise<McpRegistryEntry | undefined> {
    const matches = (await this.list(query)).filter((entry) => entry.name === name);
    const file = matches.find((entry) => entry.source === 'global');
    if (file !== undefined) return file;
    return matches.find((entry) => entry.source === 'plugin' && entry.config.enabled !== false);
  }
}

registerScopedService(
  LifecycleScope.App,
  IMcpRegistryService,
  McpRegistryService,
  ScopeActivation.OnDemand,
  'mcpRegistry',
);
