import { createHash } from 'node:crypto';
import { lstat, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { SpaceDomain } from '@kiki/protocol';
import { splitConfigCredentials } from '@kiki/agent-core-v2/app/config/credentials';

export function containsInlineMcpCredentials(value: unknown): boolean {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const credentials = splitConfigCredentials(value as Record<string, unknown>).credentials;
  const present = (entry: unknown): boolean => typeof entry === 'string' ? entry.length > 0 : entry !== null && typeof entry === 'object' ? Object.values(entry).some(present) : false;
  return present(credentials);
}

const PREVIEW_MAX_BYTES = 64 * 1024;
const SMALL_CONTENT_HASH_MAX_FILES = 16;

export interface SpaceResource {
  id: string;
  name: string;
  domain: SpaceDomain;
  value: unknown;
  files: Record<string, string>;
  relativePath?: string;
  contentRevision?: string;
  dependencies: string[];
  blockedReason?: string;
}

interface StatEntry {
  readonly path: string;
  readonly size: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
  readonly ino: number;
}

export async function resourceFiles(home: string, relative: string): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  let bytes = 0;
  async function visit(path: string): Promise<void> {
    const info = await lstat(join(home, path));
    if (info.isSymbolicLink()) throw new Error('Linked resources cannot be frozen; save their content in this space first');
    if (info.isDirectory()) {
      for (const entry of await readdir(join(home, path))) {
        if (entry === '.git') continue;
        if (entry === '.env' || entry === 'credentials') throw new Error('Resource contains private account files; use its account flow instead of copying it');
        await visit(`${path}/${entry}`);
      }
    } else if (info.isFile()) {
      bytes += info.size;
      if (bytes > 64 * 1024 * 1024 || Object.keys(result).length >= 4096) throw new Error('Resource exceeds the 64 MiB / 4096 file snapshot limit');
      result[path] = (await readFile(join(home, path))).toString('base64');
    }
  }
  await visit(relative);
  return result;
}

async function statSpaceResource(
  home: string,
  relative: string,
  opts: { readonly readPreview: boolean; readonly hashSmallContents: boolean },
): Promise<{
  readonly filePaths: string[];
  readonly bytes: number;
  readonly content: string | undefined;
  readonly contentRevision: string;
}> {
  const collected: StatEntry[] = [];
  let bytes = 0;
  async function visit(path: string): Promise<void> {
    const info = await lstat(join(home, path));
    if (info.isSymbolicLink()) throw new Error('Linked resources cannot be frozen; save their content in this space first');
    if (info.isDirectory()) {
      const names = (await readdir(join(home, path))).toSorted();
      for (const entry of names) {
        if (entry === '.git') continue;
        if (entry === '.env' || entry === 'credentials') throw new Error('Resource contains private account files; use its account flow instead of copying it');
        await visit(`${path}/${entry}`);
      }
    } else if (info.isFile()) {
      bytes += info.size;
      if (bytes > 64 * 1024 * 1024 || collected.length >= 4096) throw new Error('Resource exceeds the 64 MiB / 4096 file snapshot limit');
      collected.push({
        path,
        size: info.size,
        mtimeMs: Math.trunc(info.mtimeMs),
        ctimeMs: Math.trunc(info.ctimeMs),
        ino: info.ino,
      });
    }
  }
  await visit(relative);
  const filePaths = collected.map((entry) => entry.path);
  let content: string | undefined;
  if (opts.readPreview) {
    const previewEntry = collected.find((entry) => (entry.path === relative && /\.(?:md|json|toml)$/.test(entry.path)) || entry.path.endsWith('/SKILL.md'));
    if (previewEntry !== undefined && previewEntry.size <= PREVIEW_MAX_BYTES) {
      content = await readFile(join(home, previewEntry.path), 'utf8');
    }
  }
  const digest = createHash('sha256');
  if (opts.hashSmallContents && bytes <= PREVIEW_MAX_BYTES && collected.length <= SMALL_CONTENT_HASH_MAX_FILES) {
    for (const entry of collected) {
      digest.update(entry.path).update('\0');
      digest.update(await readFile(join(home, entry.path))).update('\0');
    }
  } else {
    for (const entry of collected) {
      digest.update(`${entry.path}\0${entry.size}\0${entry.mtimeMs}\0${entry.ctimeMs}\0${entry.ino}\n`);
    }
  }
  return { filePaths, bytes, content, contentRevision: digest.digest('hex') };
}

async function entries(home: string, relative: string): Promise<string[]> {
  try { return (await readdir(join(home, relative))).filter((name) => !name.startsWith('.')).toSorted(); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
}
export async function listSpaceResources(home: string): Promise<SpaceResource[]> {
  const result: SpaceResource[] = [];
  async function add(domain: SpaceDomain, identity: string, relative: string): Promise<void> {
    const id = `resource:${domain}:${identity}`;
    try {
      const isPlugin = domain === 'plugins';
      const meta = await statSpaceResource(home, relative, {
        readPreview: !isPlugin,
        hashSmallContents: !isPlugin,
      });
      if (meta.filePaths.length === 0) return;
      const dependencies = domain === 'agents' && relative !== 'SYSTEM.md' && result.some((item) => item.id === 'resource:agents:SYSTEM.md') ? ['resource:agents:SYSTEM.md'] : [];
      result.push({
        id,
        domain,
        name: identity,
        value: {
          files: meta.filePaths,
          bytes: meta.bytes,
          content: meta.content !== undefined && Buffer.byteLength(meta.content) <= PREVIEW_MAX_BYTES ? meta.content : undefined,
        },
        files: {},
        relativePath: relative,
        contentRevision: meta.contentRevision,
        dependencies,
      });
    } catch (error) {
      result.push({ id, domain, name: identity, value: null, files: {}, relativePath: relative, dependencies: [], blockedReason: error instanceof Error ? error.message : 'Resource unavailable' });
    }
  }
  for (const [domain, file] of [['agents', 'SYSTEM.md'], ['instructions', 'AGENTS.md']] as const) {
    if ((await lstat(join(home, file)).catch(() => undefined)) !== undefined) await add(domain, file, file);
  }
  for (const [domain, directory] of [['agents', 'agents'], ['skills', 'skills'], ['skills', 'commands'], ['appearance', 'themes']] as const) {
    for (const name of await entries(home, directory)) await add(domain, `${directory}/${name}`, `${directory}/${name}`);
  }
  const mcp = await readFile(join(home, 'mcp.json'), 'utf8').then((text) => JSON.parse(text) as { mcpServers?: Record<string, unknown> }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return { mcpServers: {} }; throw error;
  });
  for (const [name, value] of Object.entries(mcp.mcpServers ?? {})) {
    const secret = containsInlineMcpCredentials(value);
    result.push({ id: `resource:mcp:${name}`, domain: 'mcp', name, value: secret ? { requires_account: true } : value, files: {}, dependencies: [], blockedReason: secret ? 'Connection contains account data; use the dedicated MCP account flow' : undefined });
  }
  const installed = await readFile(join(home, 'plugins/installed.json'), 'utf8').then((text) => JSON.parse(text) as { plugins?: { id: string; root: string; enabled: boolean; capabilities?: unknown }[] }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return { plugins: [] }; throw error;
  });
  for (const plugin of installed.plugins ?? []) {
    if (!/^[a-z0-9][a-z0-9._-]{0,127}$/.test(plugin.id) || plugin.id.includes('..')) throw new Error('Invalid installed plugin identity');
    await add('plugins', plugin.id, `plugins/managed/${plugin.id}`);
    const item = result.find((entry) => entry.id === `resource:plugins:${plugin.id}`);
    if (item !== undefined) item.value = { id: plugin.id, enabled: plugin.enabled, capabilities: plugin.capabilities };
    else result.push({ id: `resource:plugins:${plugin.id}`, domain: 'plugins', name: plugin.id, value: { id: plugin.id, enabled: plugin.enabled }, files: {}, dependencies: [], blockedReason: 'Plugin has no managed content; reinstall it before freezing' });
  }
  return result;
}
