import { randomBytes } from 'node:crypto';
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { renameWithRetry } from '@kiki/kaos/atomic-fs';
import { IBootstrapService, IPluginService, type PluginTheme, type Scope } from '@kiki/agent-core-v2';
import { resolveSpaceInheritance } from '@kiki/agent-core-v2/app/bootstrap/spaceInheritance';
import {
  PLUGIN_SKIN_ID_PATTERN,
  SKIN_ID_PATTERN,
  SKIN_SLUG_PATTERN,
  getSkinResponseSchema,
  installSkinBodySchema,
  installSkinResponseSchema,
  listSkinsResponseSchema,
  parseSkinFile,
  skinIdParamSchema,
  ErrorCode,
  type GetSkinResponse,
  type ListSkinsResponse,
  type SkinFile,
  type SkinPluginOrigin,
  type SkinSummary,
} from '@kiki/protocol';
import { z } from 'zod';

import { errEnvelope, okEnvelope } from '../envelope';
import { defineRoute } from '../middleware/defineRoute';
import { mountRoute, type RouteHost } from '../middleware/routeHost';

export interface SkinsRouteOptions {
  /** Absolute themes directory; `<homeDir>/themes` in production. */
  readonly themesDir: string;
  readonly inheritedThemesDirs?: readonly string[];
}

const MAX_SKIN_BYTES = 64 * 1024;

interface PluginSkin {
  readonly id: string;
  readonly origin: SkinPluginOrigin;
  readonly file: SkinFile;
}

async function readSkinJson(themesDir: string, id: string): Promise<unknown> {
  const raw = await readFile(join(themesDir, `${id}.json`), 'utf-8');
  if (raw.length > MAX_SKIN_BYTES) throw new Error('skin file too large');
  return JSON.parse(raw) as unknown;
}

function declaredVariants(file: SkinFile): ('light' | 'dark')[] {
  const variants: ('light' | 'dark')[] = [];
  if (file.variants.light !== undefined) variants.push('light');
  if (file.variants.dark !== undefined) variants.push('dark');
  return variants;
}

function pluginSkinId(pluginId: string, themeId: string): string {
  return `${pluginId}:${themeId}`;
}

function pluginSkinOf(
  pluginId: string,
  version: string | undefined,
  theme: PluginTheme,
): PluginSkin {
  const id = pluginSkinId(pluginId, theme.id);
  return { id, origin: { id: pluginId, version }, file: { ...theme.file, id } };
}

async function enabledPluginSkins(core: Scope): Promise<readonly PluginSkin[]> {
  const plugins = core.accessor.get(IPluginService);
  const installed = (await plugins.listPlugins()).filter(
    (plugin) => plugin.enabled && plugin.state === 'ok',
  );
  const skins: PluginSkin[] = [];
  for (const plugin of installed) {
    const info = await plugins.getPluginInfo({ id: plugin.id });
    for (const theme of info.manifest?.kiki?.themes ?? []) {
      skins.push(pluginSkinOf(info.id, info.version, theme));
    }
  }
  return skins;
}

async function enabledPluginSkinsOrEmpty(
  core: Scope,
  skipped: { file: string; reason: string }[],
): Promise<readonly PluginSkin[]> {
  try {
    return await enabledPluginSkins(core);
  } catch (error) {
    skipped.push({
      file: 'plugins',
      reason: `plugin themes unavailable: ${error instanceof Error ? error.message : 'unknown error'}`,
    });
    return [];
  }
}

async function findPluginSkin(
  core: Scope,
  pluginId: string,
  themeId: string,
): Promise<PluginSkin | undefined> {
  const plugins = core.accessor.get(IPluginService);
  const enabled = (await plugins.listPlugins()).some(
    (plugin) => plugin.id === pluginId && plugin.enabled && plugin.state === 'ok',
  );
  if (!enabled) return undefined;
  const info = await plugins.getPluginInfo({ id: pluginId });
  const theme = (info.manifest?.kiki?.themes ?? []).find((entry) => entry.id === themeId);
  return theme === undefined ? undefined : pluginSkinOf(info.id, info.version, theme);
}

function slugifySkinCandidate(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  const slug = raw
    .trim()
    .toLowerCase()
    .replaceAll(/[^a-z0-9-]+/g, '-')
    .replaceAll(/-+/g, '-')
    .replaceAll(/^-+|-+$/g, '')
    .slice(0, 64);
  return slug.length > 0 && SKIN_SLUG_PATTERN.test(slug) ? slug : null;
}

function deriveSkinId(
  candidate: string | undefined,
  name: string,
  filename?: string,
): string | null {
  if (candidate !== undefined) {
    return SKIN_SLUG_PATTERN.test(candidate) ? candidate : null;
  }
  const fromName = slugifySkinCandidate(name);
  if (fromName !== null) return fromName;
  const stem = filename?.trim().replace(/\.json$/i, '');
  return slugifySkinCandidate(stem);
}

async function findFilesDeclaringSkinId(dir: string, targetId: string): Promise<string[]> {
  const directory = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const matches: string[] = [];
  for (const entry of directory) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const stem = entry.name.slice(0, -'.json'.length);
    if (stem === targetId) {
      matches.push(entry.name);
      continue;
    }
    if (!SKIN_ID_PATTERN.test(stem)) continue;
    try {
      const parsed = parseSkinFile(await readSkinJson(dir, stem), stem);
      if (parsed.skin !== null && (parsed.skin.id ?? stem) === targetId) {
        matches.push(entry.name);
      }
    } catch {
      continue;
    }
  }
  return matches;
}

async function scanSingleFileSkins(
  roots: readonly string[],
  skipped?: { file: string; reason: string }[],
): Promise<Map<string, { skin: SkinFile; warnings: readonly string[] }>> {
  const byId = new Map<string, { skin: SkinFile; warnings: readonly string[] }>();
  const seenFiles = new Set<string>();
  for (const root of roots) {
    const directory = await readdir(root, { withFileTypes: true }).catch(() => []);
    const files = directory
      .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
      .map((entry) => entry.name)
      .toSorted((a, b) => a.localeCompare(b));
    for (const file of files) {
      if (seenFiles.has(file)) continue;
      seenFiles.add(file);
      const stem = file.slice(0, -'.json'.length);
      if (!SKIN_ID_PATTERN.test(stem)) {
        skipped?.push({ file, reason: 'filename is not a valid skin id' });
        continue;
      }
      let parsed;
      try {
        parsed = parseSkinFile(await readSkinJson(root, stem), stem);
      } catch (error) {
        skipped?.push({ file, reason: error instanceof Error ? error.message : 'unreadable' });
        continue;
      }
      if (parsed.skin === null) {
        skipped?.push({ file, reason: parsed.warnings[0] ?? 'not a kiki-skin file' });
        continue;
      }
      const resolvedId = parsed.skin.id ?? stem;
      if (byId.has(resolvedId)) {
        skipped?.push({ file, reason: `duplicate skin id: ${resolvedId}` });
        continue;
      }
      byId.set(resolvedId, { skin: { ...parsed.skin, id: resolvedId }, warnings: parsed.warnings });
    }
  }
  return byId;
}

async function findSingleFileSkin(
  roots: readonly string[],
  skinId: string,
): Promise<{ skin: SkinFile | null; warnings: readonly string[] } | undefined> {
  for (const root of roots) {
    let raw: unknown;
    try {
      raw = await readSkinJson(root, skinId);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    const parsed = parseSkinFile(raw, skinId);
    if (parsed.skin === null) return parsed;
    if ((parsed.skin.id ?? skinId) === skinId) {
      return { skin: { ...parsed.skin, id: skinId }, warnings: parsed.warnings };
    }
  }
  const indexed = await scanSingleFileSkins(roots);
  const matched = indexed.get(skinId);
  return matched === undefined ? undefined : { skin: matched.skin, warnings: matched.warnings };
}

function pluginSkinSummary(skin: PluginSkin): SkinSummary {
  return {
    id: skin.id,
    name: skin.file.name,
    description: skin.file.description,
    author: skin.file.author,
    variants: declaredVariants(skin.file),
    plugin: skin.origin,
  };
}

export function registerSkinsRoutes(
  app: RouteHost,
  core: Scope,
  opts: SkinsRouteOptions,
): void {
  let inherited = opts.inheritedThemesDirs;
  if (inherited === undefined) {
    try {
      const source = resolveSpaceInheritance(core.accessor.get(IBootstrapService));
      inherited = source.appearance && source.baseHomeDir !== undefined ? [join(source.baseHomeDir, 'themes')] : [];
    } catch { inherited = []; }
  }
  const roots = [opts.themesDir, ...inherited];
  const listRoute = defineRoute(
    {
      method: 'GET',
      path: '/skins',
      success: { data: listSkinsResponseSchema },
      description:
        'List the GUI skins the server serves: skin files in the Kiki themes directory plus the themes of enabled plugins.',
      tags: ['skins'],
    },
    async (req, reply) => {
      const items: SkinSummary[] = [];
      const skipped: { file: string; reason: string }[] = [];
      const indexed = await scanSingleFileSkins(roots, skipped);
      for (const [id, entry] of [...indexed].toSorted(([a], [b]) => a.localeCompare(b))) {
        items.push({
          id,
          name: entry.skin.name,
          description: entry.skin.description,
          author: entry.skin.author,
          variants: declaredVariants(entry.skin),
        });
      }
      const pluginSkins = await enabledPluginSkinsOrEmpty(core, skipped);
      for (const skin of pluginSkins.toSorted((a, b) => a.id.localeCompare(b.id))) {
        items.push(pluginSkinSummary(skin));
      }
      const data: ListSkinsResponse = { items, directory: opts.themesDir, skipped };
      reply.send(okEnvelope(data, req.id));
    },
  );
  mountRoute(app, listRoute);

  const getRoute = defineRoute(
    {
      method: 'GET',
      path: '/skins/:skin_id',
      params: skinIdParamSchema,
      success: { data: getSkinResponseSchema },
      errors: { [ErrorCode.FS_PATH_NOT_FOUND]: {} },
      description:
        'Read one GUI skin, with the tokens that failed validation reported. Plugin skins are read from the enabled plugin that contributed them.',
      tags: ['skins'],
    },
    async (req, reply) => {
      const { skin_id: skinId } = req.params as { skin_id: string };
      if (PLUGIN_SKIN_ID_PATTERN.test(skinId)) {
        const separator = skinId.indexOf(':');
        const pluginId = skinId.slice(0, separator);
        const themeId = skinId.slice(separator + 1);
        const skin = await findPluginSkin(core, pluginId, themeId);
        if (skin === undefined) {
          reply.send(
            errEnvelope(
              ErrorCode.FS_PATH_NOT_FOUND,
              `plugin skin not found: ${pluginId}:${themeId}`,
              req.id,
            ),
          );
          return;
        }
        const data: GetSkinResponse = { skin: skin.file, warnings: [], plugin: skin.origin };
        reply.send(okEnvelope(data, req.id));
        return;
      }
      if (!SKIN_ID_PATTERN.test(skinId)) {
        reply.send(errEnvelope(ErrorCode.FS_PATH_NOT_FOUND, 'skin not found', req.id));
        return;
      }
      let parsed;
      try {
        parsed = await findSingleFileSkin(roots, skinId);
      } catch {
        reply.send(errEnvelope(ErrorCode.FS_PATH_NOT_FOUND, 'skin not found', req.id));
        return;
      }
      if (parsed === undefined) {
        reply.send(errEnvelope(ErrorCode.FS_PATH_NOT_FOUND, 'skin not found', req.id));
        return;
      }
      if (parsed.skin === null) {
        reply.send(
          errEnvelope(
            ErrorCode.FS_PATH_NOT_FOUND,
            parsed.warnings[0] ?? 'not a kiki-skin file',
            req.id,
          ),
        );
        return;
      }
      reply.send(okEnvelope({ skin: parsed.skin, warnings: [...parsed.warnings] }, req.id));
    },
  );
  mountRoute(app, getRoute);

  const installRoute = defineRoute(
    {
      method: 'POST',
      path: '/skins',
      body: installSkinBodySchema,
      success: { data: installSkinResponseSchema },
      errors: {
        [ErrorCode.VALIDATION_FAILED]: {},
        [ErrorCode.FILE_TOO_LARGE]: {},
        [ErrorCode.FS_ALREADY_EXISTS]: {},
      },
      description: 'Install or update a single-file kiki-skin JSON into the themes directory.',
      tags: ['skins'],
    },
    async (req, reply) => {
      const serializedRaw = JSON.stringify(req.body.skin);
      if (serializedRaw === undefined || Buffer.byteLength(serializedRaw, 'utf-8') > MAX_SKIN_BYTES) {
        reply.send(errEnvelope(ErrorCode.FILE_TOO_LARGE, 'skin file exceeds 64 KiB limit', req.id));
        return;
      }
      const parsed = parseSkinFile(req.body.skin);
      if (parsed.skin === null) {
        reply.send(
          errEnvelope(
            ErrorCode.VALIDATION_FAILED,
            parsed.warnings[0] ?? 'not a valid kiki-skin file',
            req.id,
          ),
        );
        return;
      }
      const resolvedId = deriveSkinId(parsed.skin.id, parsed.skin.name, req.body.filename);
      if (resolvedId === null) {
        reply.send(
          errEnvelope(
            ErrorCode.VALIDATION_FAILED,
            'skin id must be a valid slug (lowercase letters, digits, or hyphens)',
            req.id,
          ),
        );
        return;
      }
      const targetName = `${resolvedId}.json`;
      const target = join(opts.themesDir, targetName);
      const matchingFiles = await findFilesDeclaringSkinId(opts.themesDir, resolvedId);
      const exists = matchingFiles.length > 0 || (await stat(target).catch(() => undefined)) !== undefined;
      if (exists && req.body.replace !== true) {
        reply.send(
          errEnvelope(
            ErrorCode.FS_ALREADY_EXISTS,
            `a skin named "${resolvedId}" is already installed`,
            req.id,
          ),
        );
        return;
      }
      const normalizedSkin: SkinFile = { ...parsed.skin, id: resolvedId };
      const payload = `${JSON.stringify(normalizedSkin, null, 2)}\n`;
      if (Buffer.byteLength(payload, 'utf-8') > MAX_SKIN_BYTES) {
        reply.send(errEnvelope(ErrorCode.FILE_TOO_LARGE, 'skin file exceeds 64 KiB limit', req.id));
        return;
      }
      await mkdir(opts.themesDir, { recursive: true });
      const staging = join(opts.themesDir, `.skin-${randomBytes(6).toString('hex')}.tmp`);
      try {
        await writeFile(staging, payload, 'utf-8');
        await renameWithRetry(staging, target);
      } catch (error) {
        await rm(staging, { force: true }).catch(() => undefined);
        reply.send(
          errEnvelope(
            ErrorCode.INTERNAL_ERROR,
            error instanceof Error ? error.message : 'failed to write skin file',
            req.id,
          ),
        );
        return;
      }
      for (const aliasFile of matchingFiles) {
        if (aliasFile !== targetName) {
          await rm(join(opts.themesDir, aliasFile), { force: true }).catch(() => undefined);
        }
      }
      const summary: SkinSummary = {
        id: resolvedId,
        name: normalizedSkin.name,
        description: normalizedSkin.description,
        author: normalizedSkin.author,
        variants: declaredVariants(normalizedSkin),
      };
      reply.send(
        okEnvelope(
          { skin: summary, replaced: exists, warnings: [...parsed.warnings] },
          req.id,
        ),
      );
    },
  );
  mountRoute(app, installRoute);

  const deleteRoute = defineRoute(
    {
      method: 'DELETE',
      path: '/skins/:skin_id',
      params: skinIdParamSchema,
      success: { data: z.object({ removed: z.boolean() }) },
      errors: { [ErrorCode.FS_PATH_NOT_FOUND]: {} },
      description: 'Remove an installed single-file skin from the themes directory.',
      tags: ['skins'],
    },
    async (req, reply) => {
      const { skin_id: skinId } = req.params as { skin_id: string };
      if (!SKIN_SLUG_PATTERN.test(skinId)) {
        reply.send(errEnvelope(ErrorCode.FS_PATH_NOT_FOUND, 'skin not found', req.id));
        return;
      }
      const matchingFiles = await findFilesDeclaringSkinId(opts.themesDir, skinId);
      if (matchingFiles.length === 0) {
        reply.send(errEnvelope(ErrorCode.FS_PATH_NOT_FOUND, 'skin not found', req.id));
        return;
      }
      for (const file of matchingFiles) {
        await rm(join(opts.themesDir, file), { force: true });
      }
      reply.send(okEnvelope({ removed: true }, req.id));
    },
  );
  mountRoute(app, deleteRoute);
}
