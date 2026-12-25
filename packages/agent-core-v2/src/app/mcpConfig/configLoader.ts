import { dirname, join, normalize } from 'pathe';

import { resolveKikiHome } from '#/app/bootstrap/bootstrap';
import { findGitWorkTree } from '#/app/git/workTree';
import { resolvePath } from '#/_base/utils/paths';
import { ErrorCodes, Error2 } from '#/errors';
import { describeMcpSchemaError, McpServerConfigSchema, type McpServerConfig } from '#/mcpCore/config-schema';
import type { IHostFileSystem } from '#/os/interface/hostFileSystem';
import { OsFsErrors, HostFsError } from '#/os/interface/hostFsErrors';

export interface McpJsonPaths {
  /** Base (main) home layer, present only for a space that inherits `mcp.json`. */
  readonly base?: string;
  readonly user: string;
  readonly projectRoot: string;
  readonly project: string;
}

export interface ResolveMcpJsonPathsInput {
  readonly fs: IHostFileSystem;
  readonly cwd: string;
  readonly homeDir?: string;
  readonly baseHomeDir?: string;
}

export async function resolveMcpJsonPaths(input: ResolveMcpJsonPathsInput): Promise<McpJsonPaths> {
  const start = normalize(input.cwd);
  const projectRoot = (await findGitWorkTree(input.fs, start))?.root ?? start;

  return {
    base: input.baseHomeDir === undefined ? undefined : join(resolveKikiHome(input.baseHomeDir), 'mcp.json'),
    user: join(resolveKikiHome(input.homeDir), 'mcp.json'),
    projectRoot: join(projectRoot, '.mcp.json'),
    project: join(input.cwd, '.kiki', 'mcp.json'),
  };
}

export interface LoadMcpServersInput {
  readonly fs: IHostFileSystem;
  readonly cwd: string;
  readonly homeDir?: string;
  readonly baseHomeDir?: string;
  readonly includeProject?: boolean;
  readonly baseSelection?: SpaceMcpBaseSelection;
  /**
   * Runtime callers pass `true`: a file that cannot be read or parsed degrades
   * to an empty layer and an invalid entry is skipped, each with a warning in
   * the detailed result, instead of rejecting the whole load. Omitted keeps
   * the strict contract (any invalid input throws `config.invalid`).
   */
  readonly tolerant?: boolean;
  readonly skipInvalidEntries?: boolean;
}
export interface SpaceMcpBaseSelection {
  readonly follow: boolean;
  readonly selections?: Record<string, { mode: 'follow' | 'fixed'; excluded?: boolean }>;
}
export function selectSpaceMcpBase(servers: Record<string, McpServerConfig>, selection?: SpaceMcpBaseSelection): Record<string, McpServerConfig> {
  if (selection === undefined) return servers;
  return Object.fromEntries(Object.entries(servers).filter(([name]) => {
    const item = selection.selections?.[`resource:mcp:${name}`];
    return item?.excluded !== true && (item?.mode === undefined ? selection.follow : item.mode === 'follow');
  }));
}

export interface LoadMcpServersDetailedResult {
  /** Later layers override earlier ones with the same key. */
  readonly servers: Record<string, McpServerConfig>;
  /** The file each effective entry was last defined in. */
  readonly origins: Record<string, string>;
  /** Human-readable degradation notes collected in tolerant mode; empty in strict mode. */
  readonly warnings: readonly string[];
}

export async function loadMcpServers(
  input: LoadMcpServersInput,
): Promise<Record<string, McpServerConfig>> {
  return (await loadMcpServersDetailed(input)).servers;
}

/** Reads one `mcp.json` layer by absolute path (a management view that needs the base home layer on
 *  its own, without resolving a project). A missing or empty file reads as an empty map. */
export async function loadMcpJsonLayer(
  fs: IHostFileSystem,
  filePath: string,
  options?: { readonly skipInvalidEntries?: boolean; readonly warnings?: string[] },
): Promise<Record<string, McpServerConfig>> {
  return readMcpJson(fs, filePath, options);
}

/** Tolerant variant of {@link loadMcpJsonLayer} for runtime paths: read/parse
 *  failures degrade to an empty layer and invalid entries are skipped, with
 *  human-readable warnings returned alongside. */
export async function loadMcpJsonLayerTolerant(
  fs: IHostFileSystem,
  filePath: string,
): Promise<{ readonly servers: Record<string, McpServerConfig>; readonly warnings: readonly string[] }> {
  const warnings: string[] = [];
  const servers = await readMcpJson(fs, filePath, { tolerant: true, warnings });
  return { servers, warnings };
}

/** Tolerant parse of already-loaded `mcp.json` bytes, for readers that must use
 *  the same storage backend as {@link IMcpConfigStore} instead of the host fs.
 *  `label` prefixes warnings so callers can report which layer degraded. */
export function parseMcpJsonTextTolerant(
  label: string,
  text: string,
): { readonly servers: Record<string, McpServerConfig>; readonly warnings: readonly string[] } {
  const warnings: string[] = [];
  const warn = (message: string): void => {
    warnings.push(`${label}: ${message}`);
  };
  if (text.trim().length === 0) return { servers: {}, warnings };
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    warn('invalid JSON; skipping this layer');
    return { servers: {}, warnings };
  }
  try {
    return { servers: parseMcpJsonServers(data, warn), warnings };
  } catch {
    warn('invalid MCP server config; skipping this layer');
    return { servers: {}, warnings };
  }
}

/**
 * {@link loadMcpServers} plus the defining-file origin of every effective
 * entry, for management surfaces that show where a server came from.
 */
export async function loadMcpServersDetailed(
  input: LoadMcpServersInput,
): Promise<LoadMcpServersDetailedResult> {
  const paths = await resolveMcpJsonPaths(input);
  const warnings: string[] = [];
  const options: ReadMcpJsonOptions =
    input.tolerant === true
      ? { tolerant: true, warnings }
      : input.skipInvalidEntries === true
        ? { skipInvalidEntries: true, warnings }
        : {};
  const baseLayers: readonly [path: string, servers: Record<string, McpServerConfig>][] =
    paths.base === undefined ? [] : [[paths.base, selectSpaceMcpBase(await readMcpJson(input.fs, paths.base, options), input.baseSelection)]];
  const layers: readonly [path: string, servers: Record<string, McpServerConfig>][] =
    input.includeProject === false
      ? [[paths.user, await readMcpJson(input.fs, paths.user, options)]]
      : await Promise.all([
          readMcpJson(input.fs, paths.user, options),
          readMcpJson(input.fs, paths.projectRoot, { ...options, stdioCwdBase: dirname(paths.projectRoot) }),
          readMcpJson(input.fs, paths.project, options),
        ]).then(([user, projectRoot, project]) => [
          [paths.user, user],
          [paths.projectRoot, projectRoot],
          [paths.project, project],
        ]);
  const servers: Record<string, McpServerConfig> = Object.create(null);
  const origins: Record<string, string> = Object.create(null);
  for (const [path, layer] of [...baseLayers, ...layers]) {
    for (const [name, config] of Object.entries(layer)) {
      servers[name] = config;
      origins[name] = path;
    }
  }
  return { servers, origins, warnings };
}

interface ReadMcpJsonOptions {
  readonly stdioCwdBase?: string;
  readonly tolerant?: boolean;
  readonly skipInvalidEntries?: boolean;
  readonly warnings?: string[];
}

async function readMcpJson(
  fs: IHostFileSystem,
  filePath: string,
  options: ReadMcpJsonOptions = {},
): Promise<Record<string, McpServerConfig>> {
  const tolerant = options.tolerant === true;
  const warn = (message: string): void => {
    options.warnings?.push(`${filePath}: ${message}`);
  };

  let text: string;
  try {
    text = await fs.readText(filePath);
  } catch (error: unknown) {
    if (isFileNotFound(error)) return {};
    if (tolerant) {
      warn(`failed to read (${describeError(error)}); skipping this layer`);
      return {};
    }
    throw new Error2(
      ErrorCodes.CONFIG_INVALID,
      `Failed to read ${filePath}: ${describeError(error)}`,
      {
        cause: error,
      },
    );
  }

  if (text.trim().length === 0) return {};

  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    if (tolerant) {
      warn('invalid JSON; skipping this layer');
      return {};
    }
    throw new Error2(ErrorCodes.CONFIG_INVALID, `Invalid JSON in ${filePath}`);
  }

  const skipInvalid = tolerant || options.skipInvalidEntries === true;
  try {
    return normalizeMcpServers(parseMcpJsonServers(data, skipInvalid ? warn : undefined), options);
  } catch (error: unknown) {
    if (tolerant) {
      warn('invalid MCP server config; skipping this layer');
      return {};
    }
    throw new Error2(
      ErrorCodes.CONFIG_INVALID,
      `Invalid MCP server config in ${filePath}: ${describeError(error)}`,
      {
        cause: error,
      },
    );
  }
}

function parseMcpJsonServers(
  data: unknown,
  warn?: (message: string) => void,
): Record<string, McpServerConfig> {
  if (!isRecord(data)) {
    throw new Error('expected a JSON object');
  }
  if (!('mcpServers' in data)) return {};
  const raw = data['mcpServers'];
  if (!isRecord(raw)) {
    throw new Error('"mcpServers" must be an object');
  }
  return Object.fromEntries(
    Object.entries(raw).flatMap(([name, value]): readonly [string, McpServerConfig][] => {
      const parsed = McpServerConfigSchema.safeParse(value);
      if (parsed.success) return [[name, parsed.data]];
      const reason = `server "${name}" (${describeMcpSchemaError(parsed.error)})`;
      if (warn === undefined) throw new Error(reason);
      warn(`skipping ${reason}`);
      return [];
    }),
  );
}

function normalizeMcpServers(
  servers: Record<string, McpServerConfig>,
  options: ReadMcpJsonOptions,
): Record<string, McpServerConfig> {
  const stdioCwdBase = options.stdioCwdBase;
  if (stdioCwdBase === undefined) return servers;

  return Object.fromEntries(
    Object.entries(servers).map(([name, config]) => [
      name,
      normalizeStdioCwd(config, stdioCwdBase),
    ]),
  );
}

function normalizeStdioCwd(config: McpServerConfig, cwdBase: string): McpServerConfig {
  if (config.transport !== 'stdio') return config;
  const cwd = config.cwd === undefined ? cwdBase : resolvePath(cwdBase, config.cwd);
  return { ...config, cwd };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFileNotFound(error: unknown): boolean {
  return error instanceof HostFsError && error.code === OsFsErrors.codes.OS_FS_NOT_FOUND;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
