import { mkdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { parse as parseTomlText, stringify as stringifyToml } from 'smol-toml';
import type { IConfigRegistry } from '@kiki/agent-core-v2';
import { parseMemoryMarkdown } from '@kiki/agent-core-v2/app/memory/memoryMarkdown';
import type { IMemoryStore, MemoryMutation } from '@kiki/agent-core-v2/app/memory/memoryStore';
import { MEMORY_PERSONA_ID_PATTERN, MEMORY_WORKSPACE_ID_PATTERN, type MemoryScope } from '@kiki/agent-core-v2/app/memory/memoryScopes';
import { parseSkillText } from '@kiki/agent-core-v2/app/skillCatalog/parser';
import { isSkillSyncExcluded } from '@kiki/agent-core-v2/app/skillCatalog/skillSyncTransport';
import { resolvedRecipeSchema } from '@kiki/protocol';
import { assignPath } from '../portableSpace/mergeEngine';
import { hydrateRecipeInstallation, readRecipeInstallations, RECIPE_INSTALLATIONS, type PortableRecipeInstallation } from '../portableSpace/recipeStore';
import { checkedPath, missing, readBounded, writeFileAtomic } from '../portableSpace/spaceFiles';
import type { SpaceUnit, Units } from '../portableSpace/treeProjection';
import { mergePortablePatch, prunePortableRemovals } from './sanitize';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Parses a memory scope path (`global`, `persona/<id>`, `workspace/<id>`, `persona_workspace/<persona>__<workspace>`) into a `MemoryScope`. */
export function parseMemoryScopePath(scopePath: string): MemoryScope | undefined {
  if (scopePath === 'global') return { kind: 'global' };
  const parts = scopePath.split('/');
  if (parts[0] === 'persona' && parts[1] && MEMORY_PERSONA_ID_PATTERN.test(parts[1])) {
    return { kind: 'persona', personaId: parts[1] };
  }
  if (parts[0] === 'workspace' && parts[1] && MEMORY_WORKSPACE_ID_PATTERN.test(parts[1])) {
    return { kind: 'workspace', workspaceId: parts[1] };
  }
  if (parts[0] === 'persona_workspace' && parts[1]) {
    const sep = parts[1].indexOf('__');
    if (sep > 0) {
      const personaId = parts[1].slice(0, sep);
      const workspaceId = parts[1].slice(sep + 2);
      if (MEMORY_PERSONA_ID_PATTERN.test(personaId) && MEMORY_WORKSPACE_ID_PATTERN.test(workspaceId)) {
        return { kind: 'persona_workspace', personaId, workspaceId };
      }
    }
  }
  return undefined;
}

/** Formats a `MemoryScope` into its canonical personal-sync scope path. */
export function formatMemoryScopePath(scope: MemoryScope): string {
  switch (scope.kind) {
    case 'global': return 'global';
    case 'persona': return `persona/${scope.personaId}`;
    case 'workspace': return `workspace/${scope.workspaceId}`;
    case 'persona_workspace': return `persona_workspace/${scope.personaId}__${scope.workspaceId}`;
  }
}

/** Returns whether a unit represents a JSON external-asset descriptor rather than inline content. */
export function isExternalAssetDescriptor(unit: SpaceUnit | undefined): boolean {
  if (!unit || !Buffer.isBuffer(unit.value) || unit.value.length > 4096 || unit.value.includes(0)) return false;
  try {
    const parsed: unknown = JSON.parse(unit.value.toString('utf8'));
    return isRecord(parsed) && parsed['type'] === 'external_asset' && typeof parsed['sha256'] === 'string';
  } catch {
    return false;
  }
}

/** Evaluates whether a skill unit is excluded on `platform`, checking the incoming manifest batch before falling back to local disk. */
export async function isSkillUnitPlatformExcluded(
  homeDir: string,
  unit: SpaceUnit | undefined,
  platform: string,
  incomingUnits?: ReadonlyMap<string, SpaceUnit>,
): Promise<boolean> {
  if (!unit) return false;
  const match = /^skills\/([^/]+)\//.exec(unit.path);
  if (!match) return false;
  const skillName = match[1]!;
  if (unit.path.endsWith('SKILL.md') && Buffer.isBuffer(unit.value)) {
    try {
      const metadata = parseSkillText({ text: unit.value.toString('utf8'), skillMdPath: unit.path, skillDirName: skillName, source: 'user' }).metadata;
      return metadata['os'] !== undefined && isSkillSyncExcluded({ name: skillName, frontmatter: metadata, targetPlatform: platform as NodeJS.Platform });
    } catch {
      return false;
    }
  }
  const rootUnitPath = `skills/${skillName}/SKILL.md`;
  const manifestUnitId = `skills:${rootUnitPath.replaceAll('%', '%25').replaceAll('.', '%2E')}`;
  const incomingManifest = incomingUnits?.get(manifestUnitId);
  let manifestBytes: Buffer | undefined;
  if (incomingManifest && Buffer.isBuffer(incomingManifest.value)) {
    manifestBytes = incomingManifest.value;
  } else {
    manifestBytes = await missing(readBounded(join(homeDir, rootUnitPath)));
  }
  if (!manifestBytes) return false;
  try {
    const metadata = parseSkillText({ text: manifestBytes.toString('utf8'), skillMdPath: rootUnitPath, skillDirName: skillName, source: 'user' }).metadata;
    return metadata['os'] !== undefined && isSkillSyncExcluded({ name: skillName, frontmatter: metadata, targetPlatform: platform as NodeJS.Platform });
  } catch {
    return false;
  }
}

function readNestedPath(data: Record<string, unknown>, path: string[]): unknown {
  let node: unknown = data;
  for (const part of path) {
    if (!isRecord(node)) return undefined;
    node = node[part];
  }
  return node;
}

function configFileForUnit(unit: SpaceUnit): string {
  if (unit.domain !== 'config') return '';
  return unit.key[0]?.startsWith('config.') ? unit.key[0] : 'config.toml';
}

function patchFileForUnit(unit: SpaceUnit): string | undefined {
  if (unit.domain === 'config') return configFileForUnit(unit);
  if (unit.domain === 'mcp') return 'mcp.json';
  if ((unit.domain === 'skills' || unit.domain === 'plugins') && !Buffer.isBuffer(unit.value) && (unit.key[0] === 'skill_repos' || unit.key[0] === 'plugins')) {
    return 'extensions.toml';
  }
  if (unit.domain === 'recipes' && unit.key[0] === 'installation') return RECIPE_INSTALLATIONS;
  return undefined;
}

async function verifyRecipeRevisionOnDisk(homeDir: string, revision: string): Promise<boolean> {
  if (!revision.startsWith('sha256:') || revision.length <= 7) return false;
  const rel = `store/recipes/revisions/${revision.slice(7)}`;
  const target = await checkedPath(homeDir, rel).catch(() => undefined);
  if (!target) return false;
  const bytes = await missing(readBounded(target)).catch(() => undefined);
  if (!bytes) return false;
  try {
    const parsed = JSON.parse(bytes.toString('utf8')) as Record<string, unknown>;
    const resolved = parsed['resolved'];
    if (!resolvedRecipeSchema.safeParse(resolved).success) return false;
    return (resolved as { revision?: string }).revision === revision;
  } catch {
    return false;
  }
}

/** Applies a single memory create/update/delete operation against `IMemoryStore` and returns whether it succeeded. */
export async function applyMemoryUnitOp(params: {
  memory: Pick<IMemoryStore, 'put' | 'delete' | 'get'>;
  scopePath: string;
  unit: SpaceUnit | undefined;
  id: string;
  allowedScopePaths: ReadonlySet<string>;
  logWarn: (message: string) => void;
}): Promise<boolean> {
  const { memory, scopePath, unit, id, allowedScopePaths, logWarn } = params;
  if (!allowedScopePaths.has(scopePath)) return false;
  const scope = parseMemoryScopePath(scopePath);
  if (!scope) return false;
  const memoryId = unit
    ? unit.path.replace(/^memories\//, '').split('/').pop()?.replace(/\.md$/, '')
    : id.replace(/^memories:/, '').split('/').pop()?.replace(/\.md$/, '');
  if (!memoryId) return false;
  if (unit === undefined || !Buffer.isBuffer(unit.value)) {
    try {
      const existing = await memory.get(scope, memoryId);
      if (!existing) return true;
      await memory.delete(scope, memoryId, existing.revision, 'import');
      return true;
    } catch (error) {
      logWarn(`memory delete failed for ${memoryId}: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }
  try {
    const doc = parseMemoryMarkdown(unit.value.toString('utf8'));
    const existing = await memory.get(scope, memoryId);
    const mutation: MemoryMutation = {
      action: existing ? 'update' : 'create',
      scope,
      id: existing ? memoryId : undefined,
      importedId: existing ? undefined : memoryId,
      ...(existing ? { expectedRevision: existing.revision } : {}),
      type: doc.type,
      title: doc.title,
      body: doc.body,
      pinned: doc.pinned,
      ...(doc.basis === undefined ? {} : { basis: doc.basis }),
      ...(doc.validity === undefined ? {} : { validity: doc.validity }),
      reason: 'personal-sync remote apply',
      source: { writer: 'import' },
    };
    await memory.put(mutation);
    return true;
  } catch (error) {
    logWarn(`memory apply failed for ${memoryId}: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

export interface DiskApplyOutcome {
  readonly failedMemoryIds: string[];
  readonly appliedIds: Set<string>;
  readonly deletedIds: Set<string>;
  readonly failedFileIds: Set<string>;
  readonly missingDependencies: string[];
  readonly skippedFrozenIds: Set<string>;
  readonly needsNewSession: boolean;
}

/** Applies verified remote unit puts and deletes to a space home, writing files/revisions before recipe installations and verifying live config reload with rollback. */
export async function applyUnitsToSpaceHome(params: {
  homeDir: string;
  apply: Units;
  deleteIds: string[];
  lookupPrior: (id: string) => SpaceUnit | undefined;
  incomingBatch?: ReadonlyMap<string, SpaceUnit>;
  frozenPaths: ReadonlySet<string>;
  platform: string;
  memoryLaneEnabled: boolean;
  allowedMemoryScopePaths: ReadonlySet<string>;
  memory: Pick<IMemoryStore, 'put' | 'delete' | 'get'>;
  configRegistry?: Pick<IConfigRegistry, 'getSection'>;
  reloadLive?: () => Promise<void>;
  createError: new (code: string, message: string, options?: { cause?: unknown }) => Error;
  logWarn: (message: string) => void;
}): Promise<DiskApplyOutcome> {
  const {
    homeDir,
    apply,
    deleteIds,
    lookupPrior,
    incomingBatch,
    frozenPaths,
    platform,
    memoryLaneEnabled,
    allowedMemoryScopePaths,
    memory,
    configRegistry,
    reloadLive,
    createError,
    logWarn,
  } = params;

  const memoryOps: { scopePath: string; unit: SpaceUnit | undefined; id: string }[] = [];
  const plainPuts: [string, SpaceUnit][] = [];
  const plainDeletes: [string, SpaceUnit][] = [];
  const patchOps = new Map<string, { puts: [string, SpaceUnit][]; deletes: [string, SpaceUnit][] }>();
  const addPatchOp = (file: string, kind: 'puts' | 'deletes', id: string, unit: SpaceUnit): void => {
    let bucket = patchOps.get(file);
    if (!bucket) {
      bucket = { puts: [], deletes: [] };
      patchOps.set(file, bucket);
    }
    bucket[kind].push([id, unit]);
  };

  for (const [id, unit] of apply) {
    if (unit.value === undefined) continue;
    if (unit.domain === 'memories') {
      if (memoryLaneEnabled) memoryOps.push({ scopePath: unit.path.replace(/^memories\//, '').replace(/\/[^/]+$/, ''), unit, id });
      continue;
    }
    if (isExternalAssetDescriptor(unit)) continue;
    const patchFile = patchFileForUnit(unit);
    if (patchFile) {
      addPatchOp(patchFile, 'puts', id, unit);
      continue;
    }
    if (Buffer.isBuffer(unit.value)) plainPuts.push([id, unit]);
  }
  for (const id of deleteIds) {
    const prior = lookupPrior(id);
    if (!prior) continue;
    if (prior.domain === 'memories') {
      if (memoryLaneEnabled) memoryOps.push({ scopePath: prior.path.replace(/^memories\//, '').replace(/\/[^/]+$/, ''), unit: undefined, id });
      continue;
    }
    const patchFile = patchFileForUnit(prior);
    if (patchFile) {
      addPatchOp(patchFile, 'deletes', id, prior);
      continue;
    }
    plainDeletes.push([id, prior]);
  }

  const failedMemoryIds: string[] = [];
  const failedFileIds = new Set<string>();
  const appliedIds = new Set<string>();
  const deletedIds = new Set<string>();
  const missingDependencies: string[] = [];
  const skippedFrozenIds = new Set<string>();
  let configTouched = false;
  const backups = new Map<string, Buffer | undefined>();
  const backupFile = async (rel: string): Promise<void> => {
    if (!backups.has(rel)) backups.set(rel, await missing(readBounded(join(homeDir, rel))));
  };

  const manifestContext = incomingBatch ?? apply;
  for (const [id, unit] of plainPuts) {
    if (await isSkillUnitPlatformExcluded(homeDir, unit, platform, manifestContext)) continue;
    if (unit.path.includes('..') || unit.path.includes('\0')) {
      failedFileIds.add(id);
      continue;
    }
    if (frozenPaths.has(unit.path)) {
      skippedFrozenIds.add(id);
      continue;
    }
    try {
      const target = await checkedPath(homeDir, unit.path);
      await mkdir(dirname(target), { recursive: true });
      await writeFileAtomic(target, unit.value as Buffer);
      appliedIds.add(id);
    } catch (error) {
      logWarn(`write ${unit.path} failed: ${error instanceof Error ? error.message : String(error)}`);
      failedFileIds.add(id);
    }
  }

  for (const [file, ops] of patchOps) {
    if (frozenPaths.has(file)) {
      for (const [id] of [...ops.puts, ...ops.deletes]) skippedFrozenIds.add(id);
      continue;
    }
    const isConfigFile = file === 'config.toml' || /^config\.(?:win32|darwin|linux)\.toml$/.test(file) || file === 'mcp.json' || file === 'extensions.toml';
    if (isConfigFile) configTouched = true;
    const target = join(homeDir, file);
    const bytes = await missing(readBounded(target));
    let parsed: Record<string, unknown> = {};
    if (bytes) {
      try {
        if (file === RECIPE_INSTALLATIONS) {
          parsed = readRecipeInstallations(bytes) as Record<string, unknown>;
        } else if (file === 'mcp.json') {
          const raw = JSON.parse(bytes.toString('utf8'));
          parsed = isRecord(raw) ? raw : {};
        } else {
          const raw = parseTomlText(bytes.toString('utf8'));
          parsed = isRecord(raw) ? raw : {};
        }
      } catch {
        logWarn(`${file}: unparseable local file frozen during remote apply`);
        for (const [id] of [...ops.puts, ...ops.deletes]) failedFileIds.add(id);
        continue;
      }
    }
    let dirty = false;
    for (const [id, unit] of ops.puts) {
      try {
        if (file === RECIPE_INSTALLATIONS) {
          const installId = unit.key[1]!;
          if (!isRecord(unit.value)) {
            failedFileIds.add(id);
            continue;
          }
          const incomingEntry = structuredClone(unit.value) as PortableRecipeInstallation;
          const revision = incomingEntry.summary?.revision;
          if (typeof revision !== 'string' || !(await verifyRecipeRevisionOnDisk(homeDir, revision))) {
            missingDependencies.push(`recipe ${installId} requires missing or corrupt revision ${typeof revision === 'string' ? revision : 'unknown'}`);
            failedFileIds.add(id);
            continue;
          }
          const existingRecord = isRecord(parsed[installId]) ? (parsed[installId] as PortableRecipeInstallation) : undefined;
          const hydrated = await hydrateRecipeInstallation(incomingEntry, homeDir, existingRecord?.trustedHooks);
          parsed[installId] = hydrated;
          dirty = true;
          appliedIds.add(id);
          continue;
        }
        const changed = applyStructuredPatchPut(file, parsed, unit, configRegistry);
        dirty = changed || dirty;
        appliedIds.add(id);
      } catch (error) {
        logWarn(`patch put ${id} failed: ${error instanceof Error ? error.message : String(error)}`);
        failedFileIds.add(id);
        appliedIds.delete(id);
      }
    }
    for (const [id, unit] of ops.deletes) {
      try {
        const changed = applyStructuredPatchDelete(file, parsed, unit, configRegistry);
        dirty = changed || dirty;
        deletedIds.add(id);
      } catch (error) {
        logWarn(`patch delete ${id} failed: ${error instanceof Error ? error.message : String(error)}`);
        failedFileIds.add(id);
      }
    }
    if (!dirty) continue;
    await backupFile(file);
    const isEmpty = Object.keys(parsed).length === 0
      || (file === 'mcp.json' && Object.keys(isRecord(parsed['mcpServers']) ? parsed['mcpServers'] : {}).length === 0 && Object.keys(parsed).every((key) => key === 'mcpServers'));
    if (isEmpty) {
      await rm(target, { force: true });
    } else if (file === 'mcp.json') {
      await writeFileAtomic(target, Buffer.from(`${JSON.stringify(parsed, null, 2)}\n`, 'utf8'));
    } else if (file === RECIPE_INSTALLATIONS) {
      await mkdir(dirname(target), { recursive: true });
      await writeFileAtomic(target, Buffer.from(JSON.stringify(parsed), 'utf8'));
    } else {
      await writeFileAtomic(target, Buffer.from(stringifyToml(parsed as Parameters<typeof stringifyToml>[0]), 'utf8'));
    }
  }

  for (const [id, unit] of plainDeletes) {
    if (unit.path.includes('..')) continue;
    try {
      const target = await checkedPath(homeDir, unit.path);
      await rm(target, { force: true });
      deletedIds.add(id);
    } catch (error) {
      logWarn(`delete ${unit.path} failed: ${error instanceof Error ? error.message : String(error)}`);
      failedFileIds.add(id);
    }
  }

  for (const op of memoryOps) {
    if (await applyMemoryUnitOp({ memory, scopePath: op.scopePath, unit: op.unit, id: op.id, allowedScopePaths: allowedMemoryScopePaths, logWarn })) {
      if (op.unit === undefined) deletedIds.add(op.id);
      else appliedIds.add(op.id);
    } else {
      failedMemoryIds.push(op.id);
    }
  }

  if (configTouched && reloadLive) {
    try {
      await reloadLive();
    } catch (error) {
      const rollbackErrors: string[] = [];
      for (const [file, backup] of backups) {
        try {
          if (backup === undefined) await rm(join(homeDir, file), { force: true });
          else await writeFileAtomic(join(homeDir, file), backup);
        } catch (rollbackError) {
          rollbackErrors.push(`${file}: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`);
        }
      }
      if (rollbackErrors.length > 0) {
        throw new createError('RELOAD_ROLLBACK_FAILED', `config reload failed and rollback failed (${rollbackErrors.join('; ')})`, { cause: error });
      }
      await reloadLive().catch(() => undefined);
      throw new createError('RELOAD_FAILED', `config reload failed after applying remote changes; restored previous config: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }

  const needsNewSession = configTouched || [...apply.values()].some((unit) => unit.domain === 'agents' || unit.domain === 'recipes');
  return { failedMemoryIds, appliedIds, deletedIds, failedFileIds, missingDependencies, skippedFrozenIds, needsNewSession };
}

function applyStructuredPatchPut(
  file: string,
  parsed: Record<string, unknown>,
  unit: SpaceUnit,
  configRegistry?: Pick<IConfigRegistry, 'getSection'>,
): boolean {
  if (file.endsWith('.toml') && file.startsWith('config')) {
    const prefix = unit.key[0]?.startsWith('config.') ? 1 : 0;
    const keyPath = unit.key.slice(prefix);
    if (keyPath.length === 0) return false;
    const priorNode = keyPath.length === 1 ? parsed[keyPath[0]!] : readNestedPath(parsed, keyPath);
    const merged = mergePortablePatch('config', keyPath, priorNode, structuredClone(unit.value), configRegistry);
    assignPath(parsed as Record<string, never>, keyPath, merged);
    return true;
  }
  if (file === 'mcp.json') {
    const serverId = unit.key[0]!;
    if (!isRecord(parsed['mcpServers'])) parsed['mcpServers'] = {};
    const servers = parsed['mcpServers'] as Record<string, unknown>;
    servers[serverId] = mergePortablePatch('mcp', [serverId], servers[serverId], structuredClone(unit.value), configRegistry);
    return true;
  }
  if (file === 'extensions.toml') {
    const section = unit.key[0]!;
    const matchKey = section === 'skill_repos' ? 'name' : 'id';
    const entryKey = unit.key[1]!;
    const list = Array.isArray(parsed[section]) ? [...(parsed[section] as Record<string, unknown>[])] : [];
    const index = list.findIndex((entry) => isRecord(entry) && entry[matchKey] === entryKey);
    const incoming = structuredClone(isRecord(unit.value) ? unit.value : {});
    if (index >= 0) {
      list[index] = mergePortablePatch('extensions', [section, entryKey], list[index], incoming, configRegistry) as Record<string, unknown>;
    } else {
      list.push(incoming);
    }
    parsed[section] = list;
    return true;
  }
  return false;
}

function applyStructuredPatchDelete(
  file: string,
  parsed: Record<string, unknown>,
  unit: SpaceUnit,
  configRegistry?: Pick<IConfigRegistry, 'getSection'>,
): boolean {
  if (file.endsWith('.toml') && file.startsWith('config')) {
    const prefix = unit.key[0]?.startsWith('config.') ? 1 : 0;
    const keyPath = unit.key.slice(prefix);
    if (keyPath.length === 0) return false;
    const existing = readNestedPath(parsed, keyPath);
    if (existing === undefined) return false;
    if (isRecord(existing)) {
      const cleaned = structuredClone(existing);
      prunePortableRemovals('config', keyPath, cleaned, {}, configRegistry);
      assignPath(parsed as Record<string, never>, keyPath, Object.keys(cleaned).length === 0 ? undefined : cleaned);
    } else {
      assignPath(parsed as Record<string, never>, keyPath, undefined);
    }
    return true;
  }
  if (file === 'mcp.json') {
    const serverId = unit.key[0]!;
    const servers = isRecord(parsed['mcpServers']) ? parsed['mcpServers'] : undefined;
    if (!servers || !(serverId in servers)) return false;
    const existing = servers[serverId];
    if (isRecord(existing)) {
      const cleaned = structuredClone(existing);
      prunePortableRemovals('mcp', [serverId], cleaned, {}, configRegistry);
      if (Object.keys(cleaned).length === 0) delete servers[serverId];
      else servers[serverId] = cleaned;
    } else {
      delete servers[serverId];
    }
    return true;
  }
  if (file === 'extensions.toml') {
    const section = unit.key[0]!;
    const matchKey = section === 'skill_repos' ? 'name' : 'id';
    const entryKey = unit.key[1]!;
    const list = Array.isArray(parsed[section]) ? [...(parsed[section] as Record<string, unknown>[])] : [];
    const index = list.findIndex((entry) => isRecord(entry) && entry[matchKey] === entryKey);
    if (index < 0) return false;
    list.splice(index, 1);
    if (list.length === 0) delete parsed[section];
    else parsed[section] = list;
    return true;
  }
  if (file === RECIPE_INSTALLATIONS) {
    const installId = unit.key[1]!;
    if (!(installId in parsed)) return false;
    delete parsed[installId];
    return true;
  }
  return false;
}
