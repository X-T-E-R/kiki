import { createHash, randomUUID } from 'node:crypto';
import { copyFile, cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import pLimit from 'p-limit';

import type { HookDef } from '#/features/externalHooks/internal/types';
import { discoverFileSkills } from '#/app/skillCatalog/fileSkillDiscovery';
import type { SkillDiscoveryResult } from '#/app/skillCatalog/skillDiscovery';
import type { SkillRoot } from '#/app/skillCatalog/types';
import { BugIndicatingError, Error2, ErrorCodes, PluginErrors } from '#/errors';
import type { McpServerConfig } from '#/mcpCore/config-schema';

import { downloadZip, extractZip, MAX_ZIP_DOWNLOAD_BYTES } from './archive';
import { diveRelease, isManagedDive, officialLegacyProvider } from './divePreset';
import { loadPluginCommand } from './commands';
import { buildInstallPlan, fingerprintDirectory, isPluginMetadata, isSkippedPluginEntryName, type PluginInstallPlan } from './installPlan';
import { resolveGithubCommitSha, resolveGithubSource } from './github-resolver';
import { parseManifest, type ParsedManifestResult } from './manifest';
import { resolvePluginPrerequisites } from './prerequisites';
import { currentPluginId, RENAMED_PLUGIN_IDS, resolveInstalledPluginId } from './renamedPlugins';
import { resolveInstallSource } from './source';
import { readInheritedInstalled, readInstalled, writeInstalled, type InstalledRecord } from './store';
import type { PluginAgentRoot } from './types';
import {
  normalizePluginId,
  PLUGIN_NAME_REGEX,
  type EnabledPluginRequestProjection,
  type EnabledPluginSessionStart,
  type EnabledPluginSystemPrompt,
  type PluginCapabilityState,
  type PluginCommandDef,
  type PluginGithubMetadata,
  type PluginHookLoadFailure,
  type PluginInfo,
  type PluginMcpServerEntry,
  type PluginMcpServerInfo,
  type PluginManifest,
  type PluginRecord,
  type PluginRollback,
  type PluginSource,
  type PluginSummary,
  type PluginUpdateStatus,
  type ReloadSummary,
} from './types';

export const STAGED_PREVIEW_TTL_MS = 10 * 60 * 1000;
const MAX_STAGED_PREVIEWS = 8;

export interface PluginManagerOptions {
  readonly kimiHomeDir: string;
  readonly discoverSkills?: (roots: readonly SkillRoot[]) => Promise<SkillDiscoveryResult>;
  readonly inheritedHomeDir?: string;
  readonly warn?: (message: string) => void;
}

interface ManagedPluginCopy {
  readonly root: string;
  readonly previousRoot?: string;
  readonly inPlace?: boolean;
}

interface StagedRemotePreview {
  readonly key: string;
  readonly candidate: PreparedPluginSource;
  readonly fingerprint: string;
  readonly expiresAt: number;
  readonly timer: NodeJS.Timeout;
}

export class PluginManager {
  private readonly kimiHomeDir: string;
  private readonly discoverSkills: (roots: readonly SkillRoot[]) => Promise<SkillDiscoveryResult>;
  private readonly inheritedHomeDir: string | undefined;
  private records = new Map<string, PluginRecord>();
  private removedPresets: readonly string[] = [];
  private readonly warn?: (message: string) => void;
  private diveSelected = true;
  private diveReady = false;
  private readonly stagedPreviews = new Map<string, StagedRemotePreview>();

  constructor(options: PluginManagerOptions) {
    this.kimiHomeDir = options.kimiHomeDir;
    this.warn = options.warn;
    this.inheritedHomeDir = options.inheritedHomeDir;
    this.discoverSkills = options.discoverSkills ?? discoverFileSkills;
  }

  async load(): Promise<void> {
    await this.dispose();
    await this.reload();
  }

  private async migrateRenamedEntry(entry: InstalledRecord): Promise<InstalledRecord> {
    const id = currentPluginId(entry.id);
    if (id === entry.id) return entry;
    let root = entry.root;
    const legacy = path.join(this.kimiHomeDir, 'plugins', 'managed', entry.id);
    if (path.resolve(root) === path.resolve(legacy)) {
      const current = path.join(this.kimiHomeDir, 'plugins', 'managed', id);
      if (await moveRenamedDirectory(legacy, current)) root = current;
      else if (!(await stat(legacy).then(() => true).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return false;
        throw error;
      }))) {
        const parsed = await parseManifest(current);
        if (parsed.manifest !== undefined && resolveInstalledPluginId(parsed.manifest.name) === id) root = current;
      }
    }
    await moveRenamedDirectory(
      path.join(this.kimiHomeDir, 'plugins', 'rollback', entry.id),
      path.join(this.kimiHomeDir, 'plugins', 'rollback', id),
    );
    return { ...entry, id, root };
  }

  private async mergeInheritedRecords(records: Map<string, PluginRecord>): Promise<void> {
    if (this.inheritedHomeDir === undefined) return;
    const inherited = await readInheritedInstalled(this.inheritedHomeDir);
    for (const entry of preferredInstalledEntries(inherited)) {
      const id = currentPluginId(entry.id);
      if (records.has(id)) continue;
      try {
        records.set(id, { ...(await this.materialize({ ...entry, id })), inherited: true });
      } catch (error) {
        records.set(id, { ...fallbackErrorRecord({ ...entry, id }, error, this.records.get(id)), inherited: true });
      }
    }
  }

  shouldPresetDive(): boolean {
    return this.inheritedHomeDir === undefined && !this.records.has(diveRelease.id) && !this.removedPresets.includes(diveRelease.id);
  }

  diveRecord(): PluginRecord | undefined {
    return this.records.get(diveRelease.id);
  }

  projectDive(selected: boolean, ready: boolean): void {
    this.diveSelected = selected;
    this.diveReady = ready;
  }

  private hasLegacyProvider(): boolean {
    return diveRelease.supersedes.some((id) => {
      const plugin = this.records.get(id);
      return plugin?.enabled && plugin.defaultEnabled && plugin.state === 'ok' && officialLegacyProvider(plugin);
    });
  }

  supersededBy(record: PluginRecord): string | undefined {
    return this.diveReady && officialLegacyProvider(record) ? diveRelease.id : undefined;
  }

  private effective(record: PluginRecord): PluginRecord {
    if (!record.enabled) return record;
    const blocked = isManagedDive(record)
      ? !this.diveSelected || (!this.diveReady && this.hasLegacyProvider())
      : this.diveRecord()?.defaultEnabled === true && this.supersededBy(record) !== undefined;
    if (!blocked) return record;
    return { ...record, enabled: false, diagnostics: [...record.diagnostics, {
      severity: 'info', message: 'Inactive while another computer provider is selected.',
    }] };
  }

  private *effectiveRecords(): Iterable<PluginRecord> {
    for (const entry of this.records.values()) yield this.effective(entry);
  }

  list(): readonly PluginRecord[] {
    return [...this.effectiveRecords()].toSorted((a, b) => a.id.localeCompare(b.id));
  }

  get(id: string): PluginRecord | undefined {
    const entry = this.records.get(normalizePluginId(id));
    return entry === undefined ? undefined : this.effective(entry);
  }

  async dispose(): Promise<void> {
    const entries = [...this.stagedPreviews.values()];
    this.stagedPreviews.clear();
    await Promise.all(entries.map((entry) => this.releaseStagedPreviewEntry(entry)));
  }

  private async releaseStagedPreviewEntry(entry: StagedRemotePreview): Promise<void> {
    clearTimeout(entry.timer);
    if (entry.candidate.tempDir !== undefined) {
      await rm(entry.candidate.tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private async evictStagedPreviewEntry(entry: StagedRemotePreview): Promise<void> {
    if (this.stagedPreviews.get(entry.key) === entry) {
      this.stagedPreviews.delete(entry.key);
    }
    await this.releaseStagedPreviewEntry(entry);
  }

  private async sweepExpiredStagedPreviews(now = Date.now()): Promise<void> {
    const expired = [...this.stagedPreviews.values()].filter((entry) => entry.expiresAt <= now);
    await Promise.all(expired.map((entry) => this.evictStagedPreviewEntry(entry)));
  }

  private async stageRemotePreview(candidate: PreparedPluginSource, id: string, fingerprint: string, signal?: AbortSignal): Promise<void> {
    if (candidate.tempDir === undefined || candidate.source === 'local-path') return;
    await this.sweepExpiredStagedPreviews();
    signal?.throwIfAborted();
    const previewDir = path.join(this.kimiHomeDir, 'plugins', '.preview-staging');
    await mkdir(previewDir, { recursive: true });
    const stagedDir = await mkdtemp(path.join(previewDir, id + '-'));
    try {
      await rm(stagedDir, { recursive: true, force: true });
      await rename(candidate.root, stagedDir).catch(async (error: NodeJS.ErrnoException) => {
        if (error.code !== 'EXDEV' && error.code !== 'EPERM' && error.code !== 'EBUSY') throw error;
        await cp(candidate.root, stagedDir, { recursive: true });
      });
      signal?.throwIfAborted();
    } catch (error) {
      await rm(stagedDir, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
    const key = stagedPreviewKey(candidate.originalSource, fingerprint);
    const replaced: StagedRemotePreview[] = [];
    const previous = this.stagedPreviews.get(key);
    if (previous !== undefined) {
      this.stagedPreviews.delete(key);
      replaced.push(previous);
    }
    while (this.stagedPreviews.size >= MAX_STAGED_PREVIEWS) {
      const oldestKey = this.stagedPreviews.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.stagedPreviews.get(oldestKey);
      this.stagedPreviews.delete(oldestKey);
      if (oldest !== undefined) replaced.push(oldest);
    }
    const stagedCandidate: PreparedPluginSource = {
      ...candidate,
      root: stagedDir,
      tempDir: stagedDir,
    };
    const entry: StagedRemotePreview = {
      key,
      candidate: stagedCandidate,
      fingerprint,
      expiresAt: Date.now() + STAGED_PREVIEW_TTL_MS,
      timer: setTimeout(() => {
        void this.evictStagedPreviewEntry(entry);
      }, STAGED_PREVIEW_TTL_MS),
    };
    entry.timer.unref?.();
    this.stagedPreviews.set(key, entry);
    await Promise.all(replaced.map((item) => this.releaseStagedPreviewEntry(item)));
  }

  private async takeStagedPreview(source: string, sha256: string | undefined, fingerprint: string | undefined): Promise<{
    readonly candidate: PreparedPluginSource;
    readonly fingerprint: string;
  } | undefined> {
    await this.sweepExpiredStagedPreviews();
    if (fingerprint === undefined) return undefined;
    const resolved = resolveInstallSource(source);
    if (resolved.kind === 'local-path') return undefined;
    if (resolved.kind === 'zip-url' && sha256 !== undefined && !/^[0-9a-fA-F]{64}$/.test(sha256)) {
      throw new Error2(ErrorCodes.VALIDATION_FAILED, 'Plugin ZIP sha256 must contain 64 hexadecimal characters');
    }
    const key = stagedPreviewKey(source, fingerprint);
    const entry = this.stagedPreviews.get(key);
    if (entry === undefined) return undefined;
    this.stagedPreviews.delete(key);
    clearTimeout(entry.timer);
    const expectedSha = resolved.kind === 'zip-url' ? sha256?.toLowerCase() : undefined;
    if (expectedSha !== undefined && entry.candidate.archiveSha256 !== expectedSha) {
      await this.releaseStagedPreviewEntry(entry);
      throw new Error2(ErrorCodes.VALIDATION_FAILED, 'Plugin ZIP sha256 mismatch');
    }
    const exists = await stat(entry.candidate.root).then((info) => info.isDirectory()).catch(() => false);
    if (!exists) {
      await this.releaseStagedPreviewEntry(entry);
      return undefined;
    }
    return {
      candidate: expectedSha === undefined ? entry.candidate : { ...entry.candidate, zipSha256: expectedSha },
      fingerprint: entry.fingerprint,
    };
  }

  async preview(source: string, sha256?: string, signal?: AbortSignal): Promise<PluginInstallPlan> {
    signal?.throwIfAborted();
    const records = this.records;
    const candidate = await preparePluginSource(source, sha256, signal);
    try {
      signal?.throwIfAborted();
      const parsed = await parseManifest(candidate.root, signal);
      signal?.throwIfAborted();
      assertInstallable(parsed);
      const fingerprint = await fingerprintDirectory(candidate.root, signal);
      signal?.throwIfAborted();
      const id = resolveInstalledPluginId(parsed.manifest!.name);
      const plan = buildInstallPlan(parsed.manifest!, fingerprint, previousSourceManifest(records.get(id), candidate));
      if (candidate.tempDir !== undefined && candidate.source !== 'local-path') {
        await this.stageRemotePreview(candidate, id, fingerprint, signal);
      }
      return plan;
    } finally {
      if (candidate.tempDir !== undefined) await rm(candidate.tempDir, { recursive: true, force: true });
    }
  }
  async install(source: string, options: {
    readonly sha256?: string;
    readonly fingerprint?: string;
    readonly consent?: boolean;
    readonly defaultEnabled?: boolean;
  } = {}, beforeReplace?: (id: string) => Promise<void>): Promise<PluginRecord> {
    const staged = await this.takeStagedPreview(source, options.sha256, options.fingerprint);
    const candidate = staged?.candidate ?? await preparePluginSource(source, options.sha256);
    const trustedOwnCopy = candidate.tempDir !== undefined;
    let managedCopy: ManagedPluginCopy | undefined;
    let previousRollback: string | undefined;
    let rollbackRoot: string | undefined;

    try {
      const parsed = await parseManifest(candidate.root);
      try { assertInstallable(parsed); }
      catch (error) {
        const reason = error instanceof Error ? error.message.replace(/^Cannot install plugin: /, '') : String(error);
        const target = candidate.source === 'local-path' ? 'at ' + candidate.root : 'from ' + candidate.originalSource;
        throw new Error2(ErrorCodes.PLUGIN_LOAD_FAILED, 'Cannot install plugin ' + target + ': ' + reason);
      }
      const id = resolveInstalledPluginId(parsed.manifest!.name);
      if (options.fingerprint !== undefined) {
        const actual = staged !== undefined ? staged.fingerprint : await fingerprintDirectory(candidate.root);
        const plan = buildInstallPlan(parsed.manifest!, actual, previousSourceManifest(this.records.get(id), candidate));
        if (actual !== options.fingerprint) throw new Error2(ErrorCodes.VALIDATION_FAILED, 'Plugin changed since installation preview');
        if (plan.consentRequired && options.consent !== true) {
          throw new Error2(ErrorCodes.VALIDATION_FAILED, 'Installation consent required for plugin changes');
        }
      }
      const managedRoot = path.join(this.kimiHomeDir, 'plugins', 'managed', id);
      const installedRoot = this.records.get(id)?.root;
      if ((installedRoot === undefined || path.resolve(installedRoot) !== path.resolve(managedRoot)) &&
        await stat(managedRoot).then(() => true).catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return false;
          throw error;
        })) {
        throw new Error2(ErrorCodes.PLUGIN_LOAD_FAILED, 'Unmanaged plugin directory already exists for ' + id);
      }
      await beforeReplace?.(id);
      managedCopy = await copyPluginToManagedRoot(this.kimiHomeDir, id, candidate.root, trustedOwnCopy, staged !== undefined ? options.fingerprint : undefined);
      const normalizedRoot = managedCopy.root;
      if (options.fingerprint !== undefined && !trustedOwnCopy && await fingerprintDirectory(normalizedRoot) !== options.fingerprint) {
        throw new Error2(ErrorCodes.VALIDATION_FAILED, 'Plugin changed while copying the installation');
      }
      const managedParsed = await parseManifest(normalizedRoot);
      assertInstallable(managedParsed);
      const existing = this.records.get(id);
      const defaultEnabled = existing === undefined ? options.defaultEnabled ?? false : existing.defaultEnabled ?? false;
      const now = new Date().toISOString();
      const record = await recordFrom({
        id,
        root: normalizedRoot,
        enabled: existing?.enabled ?? true,
        defaultEnabled,
        installedAt: existing?.installedAt ?? now,
        updatedAt: now,
        originalSource: candidate.originalSource,
        source: candidate.source,
        capabilities: existing?.capabilities,
        github: candidate.github,
        zipSha256: candidate.zipSha256,
        parsed: managedParsed,
        discoverSkills: this.discoverSkills,
      });
      if (existing === undefined && managedCopy.previousRoot !== undefined) {
        throw new Error2(ErrorCodes.PLUGIN_LOAD_FAILED, 'Unmanaged plugin directory already exists for ' + id);
      }
      const next = new Map(this.records);
      if (existing !== undefined && managedCopy.previousRoot !== undefined) {
        rollbackRoot = path.join(this.kimiHomeDir, 'plugins', 'rollback', id);
        await mkdir(path.dirname(rollbackRoot), { recursive: true });
        previousRollback = managedCopy.previousRoot + '-older';
        try { await renameWithRetry(rollbackRoot, previousRollback); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; previousRollback = undefined; }
        await renameWithRetry(managedCopy.previousRoot, rollbackRoot);
        managedCopy = { root: managedCopy.root, previousRoot: rollbackRoot, inPlace: managedCopy.inPlace };
        const previous: PluginRollback = {
          version: existing.manifest?.version, source: existing.source, originalSource: existing.originalSource,
          github: existing.github, zipSha256: existing.zipSha256,
        };
        next.set(id, { ...record, rollback: previous });
      } else {
        next.set(id, record);
      }
      await this.persist(next);
      this.records = next;
      if (previousRollback !== undefined) await rm(previousRollback, { recursive: true, force: true }).catch(() => undefined);
      managedCopy = undefined;
      return next.get(id)!;
    } catch (error) {
      if (managedCopy !== undefined) {
        try {
          await rollbackManagedPluginCopy(managedCopy);
          if (previousRollback !== undefined && rollbackRoot !== undefined) await renameWithRetry(previousRollback, rollbackRoot);
        } catch (rollbackError) {
          throw new Error2(
            ErrorCodes.PLUGIN_LOAD_FAILED,
            'Plugin installation failed and the previous managed copy could not be restored',
            {
              cause: new AggregateError(
                [error, rollbackError],
                'Plugin installation failed and the previous managed copy could not be restored',
                { cause: error },
              ),
            },
          );
        }
      }
      throw error;
    } finally {
      if (candidate.tempDir !== undefined) {
        await rm(candidate.tempDir, { recursive: true, force: true });
      }
    }
  }

  async setEnabled(id: string, enabled: boolean, defaultEnabled: boolean = enabled): Promise<void> {
    const key = normalizePluginId(id);
    const current = this.records.get(key);
    if (current === undefined) throw pluginNotFound(id);
    assertMutable(current);
    if (current.enabled === enabled && current.defaultEnabled === defaultEnabled) return;
    const next = new Map(this.records);
    next.set(key, { ...current, enabled, defaultEnabled, updatedAt: new Date().toISOString() });
    await this.persist(next);
    this.records = next;
  }

  async setMcpServerEnabled(id: string, server: string, enabled: boolean): Promise<void> {
    const key = normalizePluginId(id);
    const current = this.records.get(key);
    if (current === undefined) throw pluginNotFound(id);
    assertMutable(current);
    if (current.manifest?.mcpServers?.[server] === undefined) {
      throw new Error2(
        ErrorCodes.MCP_SERVER_NOT_FOUND,
        `Plugin "${id}" does not declare MCP server "${server}"`,
        { details: { id, server } },
      );
    }
    const currentMcpServers = current.capabilities?.mcpServers ?? {};
    const nextCapabilities: PluginCapabilityState = {
      ...current.capabilities,
      mcpServers: {
        ...currentMcpServers,
        [server]: { enabled },
      },
    };
    const next = new Map(this.records);
    next.set(key, {
      ...current,
      capabilities: nextCapabilities,
      updatedAt: new Date().toISOString(),
    });
    await this.persist(next);
    this.records = next;
  }

  async remove(id: string, deleteData = false): Promise<void> {
    const key = normalizePluginId(id);
    const current = this.records.get(key);
    if (current === undefined) throw pluginNotFound(id);
    assertMutable(current);
    const ids = [key, ...Object.keys(RENAMED_PLUGIN_IDS).filter((legacy) => currentPluginId(legacy) === key)].filter((id) => PLUGIN_NAME_REGEX.test(id));
    const managedDir = path.join(await realpath(this.kimiHomeDir), 'plugins', 'managed');
    if (ids.includes(path.relative(managedDir, current.root))) {
      const resolved = await realpath(current.root).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (resolved !== undefined && path.relative(current.root, resolved) === '') {
        await rm(current.root, { recursive: true, force: true });
      }
    }
    const next = new Map(this.records);
    next.delete(key);
    await this.persist(next, key === diveRelease.id ? [...new Set([...this.removedPresets, key])] : this.removedPresets);
    this.records = next;
    if (deleteData) {
      for (const dataId of ids) await rm(path.join(this.kimiHomeDir, 'plugins', 'data', dataId), { recursive: true, force: true });
    }
  }

  async rollback(id: string): Promise<PluginRecord> {
    const key = normalizePluginId(id);
    const current = this.records.get(key);
    if (current === undefined) throw pluginNotFound(id);
    assertMutable(current);
    if (current.rollback === undefined) throw new Error2(ErrorCodes.VALIDATION_FAILED, `No previous version of ${id} is available`);
    const rollbackRoot = path.join(this.kimiHomeDir, 'plugins', 'rollback', key);
    const parsed = await parseManifest(rollbackRoot);
    assertInstallable(parsed);
    if (resolveInstalledPluginId(parsed.manifest!.name) !== key) throw new Error2(ErrorCodes.VALIDATION_FAILED, 'Rollback copy has a mismatched plugin name');
    if (current.rollback.version !== undefined && parsed.manifest!.version !== current.rollback.version) {
      throw new Error2(ErrorCodes.VALIDATION_FAILED, 'Rollback copy has a mismatched plugin version');
    }
    await swapPluginCopies(current.root, rollbackRoot);
    try {
      const previous = await recordFrom({
        id: key, root: current.root, enabled: current.enabled, defaultEnabled: current.defaultEnabled, installedAt: current.installedAt,
        updatedAt: new Date().toISOString(), originalSource: current.rollback.originalSource,
        source: current.rollback.source, capabilities: current.capabilities, github: current.rollback.github,
        zipSha256: current.rollback.zipSha256, parsed: await parseManifest(current.root),
        rollback: { version: current.manifest?.version, source: current.source, originalSource: current.originalSource,
          github: current.github, zipSha256: current.zipSha256 },
        discoverSkills: this.discoverSkills,
      });
      const next = new Map(this.records);
      next.set(key, previous);
      await this.persist(next);
      this.records = next;
      return previous;
    } catch (error) {
      await swapPluginCopies(current.root, rollbackRoot);
      throw error;
    }
  }

  async checkUpdates(): Promise<readonly PluginUpdateStatus[]> {
    const records = [...this.records.values()].filter(
      (record) => record.source === 'github' && record.github !== undefined,
    );
    const results = await Promise.all(
      records.map(async (record) => {
        try {
          return await checkGithubUpdate(record);
        } catch {
          return undefined;
        }
      }),
    );
    return results
      .filter((result): result is PluginUpdateStatus => result !== undefined)
      .toSorted((a, b) => a.id.localeCompare(b.id));
  }

  async reload(): Promise<ReloadSummary> {
    const prevIds = new Set(this.records.keys());
    const file = await readInstalled(this.kimiHomeDir, this.warn);
    this.removedPresets = file.removedPresets ?? [];
    const next = new Map<string, PluginRecord>();
    const errors: Array<{ id: string; message: string }> = [];
    const renamed = file.plugins.some((entry) => currentPluginId(entry.id) !== entry.id);
    const records = await pLimit(renamed ? 1 : 8).map(preferredInstalledEntries(file.plugins), async (entry) => {
      try {
        return { record: await this.materialize(await this.migrateRenamedEntry(entry)) };
      } catch (error) {
        const id = currentPluginId(entry.id);
        const message = error instanceof Error ? error.message : String(error);
        return { record: fallbackErrorRecord(entry, error, this.records.get(id)), error: { id, message } };
      }
    });
    for (const { record, error } of records) {
      next.set(record.id, record);
      if (error) errors.push(error);
    }
    await this.mergeInheritedRecords(next);
    if (errors.length === 0 && renamed) await this.persist(next);
    const added: string[] = [];
    for (const id of next.keys()) if (!prevIds.has(id)) added.push(id);
    const removed: string[] = [];
    for (const id of prevIds) if (!next.has(id)) removed.push(id);
    this.records = next;
    return { added, removed, errors };
  }

  healthyEnabledHooks(): readonly HookDef[] {
    const out: HookDef[] = [];
    for (const record of this.effectiveRecords()) {
      if (!record.enabled || record.state !== 'ok' || record.manifest === undefined) continue;
      for (const hook of record.manifest.hooks ?? []) {
        out.push({
          ...hook,
          pluginId: record.id,
          cwd: record.root,
          env: {
            KIKI_HOME: this.kimiHomeDir,
            KIKI_PLUGIN_ROOT: record.root,
          },
        });
      }
    }
    return out;
  }

  brokenHookPlugins(): readonly PluginHookLoadFailure[] {
    const out: PluginHookLoadFailure[] = [];
    for (const record of this.effectiveRecords()) {
      if (!record.enabled || record.legacyHooksAbsent === true) continue;
      if (record.state !== 'ok' || record.manifest === undefined) {
        const message = record.diagnostics.find((diagnostic) => diagnostic.severity === 'error')?.message;
        out.push({
          pluginId: record.id,
          defaultEnabled: record.defaultEnabled ?? false,
          message: message ?? 'invalid plugin state',
        });
      } else if (record.hookFailures !== undefined && record.hookFailures.length > 0) {
        out.push({
          pluginId: record.id,
          defaultEnabled: record.defaultEnabled ?? false,
          message: record.hookFailures.join('; '),
        });
      }
    }
    return out;
  }

  enabledHooks(): readonly HookDef[] {
    const failure = this.brokenHookPlugins()[0];
    if (failure !== undefined) {
      throw new Error2(
        PluginErrors.codes.PLUGIN_LOAD_FAILED,
        `Failed to load hooks from plugin "${failure.pluginId}": ${failure.message}`,
        { details: { id: failure.pluginId } },
      );
    }
    return this.healthyEnabledHooks();
  }

  enabledHookRules(): readonly import('#/features/externalHooks/internal/loadRules').HookRuleSource[] {
    return [...this.effectiveRecords()].filter((record) => record.enabled && record.state === 'ok' && record.manifest?.hookRules !== undefined).map((record) => ({
      namespace: `plugin/${record.id}`, path: record.manifestPath ?? record.root,
      root: record.root, config: record.manifest!.hookRules, trusted: true, mutable: false,
    }));
  }

  async enabledCommands(): Promise<readonly PluginCommandDef[]> {
    const out: PluginCommandDef[] = [];
    const records = [...this.effectiveRecords()];
    for (const record of records) {
      if (!record.enabled || record.state !== 'ok' || record.manifest === undefined) continue;
      for (const entry of record.manifest.commands ?? []) {
        const def = await loadPluginCommand({
          commandPath: entry.path,
          pluginId: record.id,
          fallbackName: entry.name,
        });
        if (def !== undefined) out.push(def);
      }
      for (const command of record.manifest.kiki?.commands ?? []) {
        out.push({ pluginId: record.id, name: command.name, description: command.description,
          body: command.prompt, path: record.manifestPath ?? record.root });
      }
    }
    return out;
  }

  pluginSkillRoots(): readonly SkillRoot[] {
    const roots: SkillRoot[] = [];
    for (const record of this.effectiveRecords()) {
      if (!record.enabled || record.state !== 'ok' || record.manifest === undefined) continue;
      for (const dir of record.manifest.skills ?? []) {
        roots.push({
          path: dir,
          source: 'extra',
          plugin: { id: record.id, instructions: record.skillInstructions },
          scanMode: record.manifest.rootSkillFallback ? 'root-skill-only' : undefined,
        });
      }
    }
    return roots;
  }

  pluginAgentRoots(): readonly PluginAgentRoot[] {
    const roots: PluginAgentRoot[] = [];
    for (const record of this.effectiveRecords()) {
      if (!record.enabled || record.state !== 'ok' || record.manifest === undefined) continue;
      for (const dir of record.manifest.agents ?? []) {
        roots.push({ path: dir, source: 'plugin', pluginId: record.id });
      }
    }
    return roots;
  }

  enabledSessionStarts(): readonly EnabledPluginSessionStart[] {
    const out: EnabledPluginSessionStart[] = [];
    for (const record of this.effectiveRecords()) {
      if (!record.enabled || record.state !== 'ok') continue;
      const skill = record.manifest?.sessionStart?.skill;
      if (skill === undefined) continue;
      out.push({ pluginId: record.id, skillName: skill });
    }
    return out;
  }

  enabledSystemPrompts(): readonly EnabledPluginSystemPrompt[] {
    const out: EnabledPluginSystemPrompt[] = [];
    for (const record of this.effectiveRecords()) {
      if (!record.enabled || record.state !== 'ok') continue;
      if (isManagedDive(record)) continue;
      const content = record.manifest?.systemPrompt;
      if (content === undefined) continue;
      out.push({ pluginId: record.id, content });
    }
    return out;
  }

  enabledRequestProjections(): readonly EnabledPluginRequestProjection[] {
    const out: EnabledPluginRequestProjection[] = [];
    for (const record of this.effectiveRecords()) {
      if (!record.enabled || record.state !== 'ok') continue;
      const config = record.manifest?.kiki?.requestProjection;
      if (config === undefined) continue;
      out.push({ pluginId: record.id, config });
    }
    return out;
  }

  enabledMcpServers(): Record<string, McpServerConfig> {
    const out: Record<string, McpServerConfig> = {};
    for (const record of this.effectiveRecords()) {
      if (!record.enabled || record.state !== 'ok' || record.manifest === undefined) continue;
      for (const [name, config] of Object.entries(record.manifest.mcpServers ?? {})) {
        if (!isMcpServerEnabled(record, name, config)) continue;
        out[pluginMcpRuntimeName(record.id, name)] = withPluginMcpRuntime(
          withMcpServerEnabled(config, true),
          record.root,
          this.kimiHomeDir,
        );
      }
    }
    return out;
  }

  mcpServerEntries(): readonly PluginMcpServerEntry[] {
    const out: PluginMcpServerEntry[] = [];
    for (const record of this.effectiveRecords()) {
      if (record.state !== 'ok' || record.manifest === undefined) continue;
      for (const [name, config] of Object.entries(record.manifest.mcpServers ?? {})) {
        const enabled = record.enabled && isMcpServerEnabled(record, name, config);
        const effective = withPluginMcpRuntime(
          withMcpServerEnabled(config, enabled),
          record.root,
          this.kimiHomeDir,
        );
        out.push({
          name: pluginMcpRuntimeName(record.id, name),
          config: effective,
          pluginId: record.id,
          serverName: name,
        });
      }
    }
    return out;
  }

  summaries(): readonly PluginSummary[] {
    return this.list().map((record) => recordToSummary(record));
  }

  info(id: string): PluginInfo | undefined {
    const record = this.get(id);
    return record === undefined ? undefined : recordToInfo(record);
  }

  private async persist(records: ReadonlyMap<string, PluginRecord>, removed = this.removedPresets): Promise<void> {
    const installed: InstalledRecord[] = [...records.values()]
      .filter((record) => record.inherited !== true)
      .map((record) => ({
        id: record.id,
        root: record.root,
        source: record.source,
        enabled: record.enabled,
        defaultEnabled: record.defaultEnabled,
        installedAt: record.installedAt,
        updatedAt: record.updatedAt,
        originalSource: record.originalSource,
        capabilities: record.capabilities,
        github: record.github,
        zipSha256: record.zipSha256,
        rollback: record.rollback,
      }));
    const removedPresets = removed.filter((id) => !records.has(id));
    await writeInstalled(this.kimiHomeDir, { version: 1, plugins: installed, removedPresets: removedPresets.length > 0 ? removedPresets : undefined });
    this.removedPresets = removedPresets;
  }

  private async materialize(entry: InstalledRecord): Promise<PluginRecord> {
    const parsed = await parseManifest(entry.root);
    return recordFrom({
      id: entry.id,
      root: entry.root,
      enabled: entry.enabled,
      defaultEnabled: entry.defaultEnabled ?? false,
      installedAt: entry.installedAt,
      updatedAt: entry.updatedAt,
      originalSource: entry.originalSource,
      capabilities: entry.capabilities,
      github: entry.github,
      zipSha256: entry.zipSha256,
      rollback: entry.rollback,
      source: entry.source,
      parsed,
      discoverSkills: this.discoverSkills,
    });
  }
}

function preferredInstalledEntries(entries: readonly InstalledRecord[]): readonly InstalledRecord[] {
  const preferred = new Map<string, InstalledRecord>();
  for (const entry of entries) {
    const id = currentPluginId(entry.id);
    if (!preferred.has(id) || id === entry.id) preferred.set(id, entry);
  }
  return [...preferred.values()];
}

async function moveRenamedDirectory(legacy: string, current: string): Promise<boolean> {
  try {
    await stat(current);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  try {
    await rename(legacy, current);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return false;
  }
}

interface PreparedPluginSource {
  readonly root: string;
  readonly tempDir?: string;
  readonly originalSource: string;
  readonly source: PluginSource;
  readonly github?: PluginGithubMetadata;
  readonly zipSha256?: string;
  readonly archiveSha256?: string;
}

function stagedPreviewKey(source: string, fingerprint: string): string {
  return source.trim() + '::' + fingerprint;
}

function previousSourceManifest(record: PluginRecord | undefined, candidate: PreparedPluginSource): PluginManifest | undefined {
  if (record?.source !== candidate.source) return undefined;
  const sameSource = candidate.source === 'github'
    ? record.github?.owner === candidate.github?.owner && record.github?.repo === candidate.github?.repo
    : record.originalSource === candidate.originalSource;
  return sameSource ? record.manifest : undefined;
}

function assertInstallable(parsed: ParsedManifestResult): void {
  const failure = parsed.diagnostics.find((diagnostic) => diagnostic.severity === 'error');
  if (parsed.manifest === undefined || failure !== undefined) {
    throw new Error2(ErrorCodes.PLUGIN_LOAD_FAILED, `Cannot install plugin: ${failure?.message ?? 'no manifest'}`);
  }
}

async function preparePluginSource(source: string, sha256?: string, signal?: AbortSignal): Promise<PreparedPluginSource> {
  signal?.throwIfAborted();
  const resolved = resolveInstallSource(source);
  if (resolved.kind === 'local-path') {
    const zip = resolved.path.toLowerCase().endsWith('.zip') ? await lstat(resolved.path) : undefined;
    if (sha256 !== undefined && !zip?.isFile()) throw new Error2(ErrorCodes.VALIDATION_FAILED, 'A pinned plugin ZIP must be a regular file');
    if (!zip || zip.isDirectory()) {
      return { root: await normalizeInstallRoot(resolved.path, signal), originalSource: resolved.path, source: 'local-path' };
    }
    if (!zip.isFile() || zip.size > MAX_ZIP_DOWNLOAD_BYTES) throw new Error2(ErrorCodes.PLUGIN_LOAD_FAILED, 'Invalid or oversized plugin ZIP');
  }
  const originalSource = source.trim();
  let github: PluginGithubMetadata | undefined;
  let zipUrl = resolved.kind === 'zip-url' ? resolved.path : '';
  if (resolved.kind === 'github') {
    const resolution = await resolveGithubSource(resolved, signal);
    const installedSha = await installedGithubSha(resolved.owner, resolved.repo, resolution.ref, signal);
    if (installedSha === undefined || installedSha.length !== 40) {
      throw new Error2(ErrorCodes.VALIDATION_FAILED, 'GitHub plugin requires a pinned 40-character commit SHA');
    }
    github = { owner: resolved.owner, repo: resolved.repo, ref: resolution.ref, installedSha };
    zipUrl = `https://codeload.github.com/${resolved.owner}/${resolved.repo}/zip/${installedSha}`;
  } else if (sha256 !== undefined && !/^[0-9a-fA-F]{64}$/.test(sha256)) {
    throw new Error2(ErrorCodes.VALIDATION_FAILED, 'Plugin ZIP sha256 must contain 64 hexadecimal characters');
  }
  const buffer = resolved.kind === 'local-path' ? await readFile(resolved.path, { signal }) : await downloadZip(zipUrl, signal);
  signal?.throwIfAborted();
  const archiveSha256 = resolved.kind !== 'github' ? createHash('sha256').update(buffer).digest('hex') : undefined;
  if (resolved.kind !== 'github' && sha256 !== undefined && archiveSha256 !== sha256.toLowerCase()) {
    throw new Error2(ErrorCodes.VALIDATION_FAILED, 'Plugin ZIP sha256 mismatch');
  }
  signal?.throwIfAborted();
  const tempDir = await mkdtemp(path.join(tmpdir(), 'kimi-plugin-zip-'));
  try {
    const root = await extractZip(buffer, tempDir, signal);
    signal?.throwIfAborted();
    return { root, tempDir, originalSource, source: resolved.kind, github, zipSha256: resolved.kind === 'local-path' ? archiveSha256 : resolved.kind === 'zip-url' ? sha256?.toLowerCase() : undefined, archiveSha256 };
  } catch (error) {
    await rm(tempDir, { recursive: true, force: true });
    throw error;
  }
}

async function installedGithubSha(
  owner: string,
  repo: string,
  ref: PluginGithubMetadata['ref'],
  signal?: AbortSignal,
): Promise<string | undefined> {
  signal?.throwIfAborted();
  if (ref.kind === 'sha' && ref.value.length === 40) return ref.value.toLowerCase();
  return resolveGithubCommitSha(owner, repo, ref.value, signal);
}

async function checkGithubUpdate(record: PluginRecord): Promise<PluginUpdateStatus> {
  const github = record.github;
  if (github === undefined)
    throw new BugIndicatingError(`Plugin "${record.id}" has no GitHub metadata`);
  const current = github.ref;
  const pinned = explicitGithubRef(record);

  if (pinned?.kind === 'tag' || pinned?.kind === 'sha') {
    return {
      id: record.id,
      source: 'github',
      current,
      latest: current,
      displayVersion: current.value,
      updateAvailable: false,
    };
  }

  if (pinned?.kind === 'branch') {
    const latestSha = await resolveGithubCommitSha(github.owner, github.repo, pinned.value);
    return {
      id: record.id,
      source: 'github',
      current,
      latest: current,
      displayVersion: latestSha.slice(0, 12),
      updateAvailable: github.installedSha === undefined || github.installedSha !== latestSha,
    };
  }

  const latest = await resolveGithubSource({
    kind: 'github',
    owner: github.owner,
    repo: github.repo,
  });
  let updateAvailable = current.kind !== latest.ref.kind || current.value !== latest.ref.value;
  if (!updateAvailable && (latest.ref.kind === 'branch' || latest.ref.kind === 'tag')) {
    const latestSha = await resolveGithubCommitSha(github.owner, github.repo, latest.ref.value);
    updateAvailable = github.installedSha === undefined || github.installedSha !== latestSha;
  }
  return {
    id: record.id,
    source: 'github',
    current,
    latest: latest.ref,
    displayVersion: latest.displayVersion,
    updateAvailable,
  };
}

function explicitGithubRef(record: PluginRecord): PluginGithubMetadata['ref'] | undefined {
  const fallback =
    record.github?.ref.kind === 'sha' ||
    (record.github?.ref.kind === 'branch' && record.github.ref.value !== 'HEAD')
      ? record.github.ref
      : undefined;
  if (record.originalSource === undefined) return fallback;
  try {
    const source = resolveInstallSource(record.originalSource);
    return source.kind === 'github' ? source.ref : fallback;
  } catch {
    return fallback;
  }
}

function pluginNotFound(id: string): Error2 {
  return new Error2(PluginErrors.codes.PLUGIN_NOT_FOUND, `Plugin "${id}" is not installed`, {
    details: { id },
  });
}

function assertMutable(record: PluginRecord): void {
  if (record.inherited !== true) return;
  throw new Error2(
    PluginErrors.codes.PLUGIN_READ_ONLY,
    `Plugin "${record.id}" is inherited from the main home; install it in this space to change it`,
    { details: { id: record.id } },
  );
}

async function normalizeInstallRoot(rootPath: string, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  const trimmed = rootPath.trim();
  if (!path.isAbsolute(trimmed)) {
    throw new Error2(
      ErrorCodes.VALIDATION_FAILED,
      `Plugin root must be an absolute path (got "${rootPath}")`,
      { details: { path: rootPath } },
    );
  }
  let resolved: string;
  try {
    resolved = await realpath(trimmed);
  } catch (error) {
    signal?.throwIfAborted();
    throw new Error2(ErrorCodes.FS_PATH_NOT_FOUND, `Plugin root does not exist: ${trimmed}`, {
      cause: error,
      details: { path: trimmed },
    });
  }
  signal?.throwIfAborted();
  const result = await stat(resolved);
  signal?.throwIfAborted();
  if (!result.isDirectory()) {
    throw new Error2(ErrorCodes.VALIDATION_FAILED, `Plugin root is not a directory: ${trimmed}`, {
      details: { path: trimmed },
    });
  }
  return resolved;
}

const WINDOWS_RENAME_DELAYS_MS = [25, 50, 100, 200, 250];

function isWindowsLockError(error: unknown): boolean {
  if (process.platform !== 'win32') return false;
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'EPERM' || code === 'EACCES' || code === 'EBUSY';
}

async function renameWithRetry(source: string, target: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(source, target);
      return;
    } catch (error) {
      const wait = WINDOWS_RENAME_DELAYS_MS[attempt];
      if (wait === undefined || !isWindowsLockError(error)) throw error;
      await delay(wait);
    }
  }
}

async function clearDirectoryContents(directory: string): Promise<void> {
  const entries = await readdir(directory, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  for (const entry of entries) {
    const child = path.join(directory, entry.name);
    try {
      await rm(child, { recursive: true, force: true });
    } catch (error) {
      if (!entry.isDirectory() || !isWindowsLockError(error)) throw error;
      await clearDirectoryContents(child);
    }
  }
}

function isSkippedPluginCopyPath(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel.split(/[\\/]/).some(isSkippedPluginEntryName);
}

async function stripSkippedPluginEntries(directory: string): Promise<void> {
  const entries = await readdir(directory, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  for (const entry of entries) {
    const child = path.join(directory, entry.name);
    if (isSkippedPluginEntryName(entry.name)) {
      await rm(child, { recursive: true, force: true });
    } else if (entry.isDirectory() && !entry.isSymbolicLink()) {
      await stripSkippedPluginEntries(child);
    }
  }
}

async function syncDirectoryInPlace(sourceDir: string, targetDir: string): Promise<void> {
  await mkdir(targetDir, { recursive: true });
  const [rawSourceEntries, rawTargetEntries] = await Promise.all([
    readdir(sourceDir, { withFileTypes: true }),
    readdir(targetDir, { withFileTypes: true }),
  ]);
  const syncEntry = (entry: { name: string }) => !isPluginMetadata(entry.name);
  const sourceEntries = rawSourceEntries.filter(syncEntry);
  const targetEntries = rawTargetEntries.filter(syncEntry);
  const sourceByName = new Map(sourceEntries.map((entry) => [entry.name, entry]));
  for (const targetEntry of targetEntries) {
    const matching = sourceByName.get(targetEntry.name);
    const targetPath = path.join(targetDir, targetEntry.name);
    if (matching === undefined || matching.isDirectory() !== targetEntry.isDirectory()) {
      try {
        await rm(targetPath, { recursive: true, force: true });
      } catch (error) {
        if (!targetEntry.isDirectory() || matching !== undefined || !isWindowsLockError(error)) throw error;
        await clearDirectoryContents(targetPath);
      }
    }
  }
  for (const sourceEntry of sourceEntries) {
    const sourcePath = path.join(sourceDir, sourceEntry.name);
    const targetPath = path.join(targetDir, sourceEntry.name);
    if (sourceEntry.isDirectory()) {
      await syncDirectoryInPlace(sourcePath, targetPath);
    } else {
      await copyFile(sourcePath, targetPath);
    }
  }
}

async function copyPluginToManagedRoot(
  kimiHomeDir: string,
  id: string,
  sourceRoot: string,
  moveOwnedSource = false,
  expectedFingerprint?: string,
): Promise<ManagedPluginCopy> {
  const managedRoot = path.join(kimiHomeDir, 'plugins', 'managed', id);
  const managedDir = path.dirname(managedRoot);
  await mkdir(managedDir, { recursive: true });
  const stagingRoot = await mkdtemp(path.join(managedDir, id + '-'));
  const previousRoot = stagingRoot + '-previous';
  let movedPreviousRoot = false;
  let copiedPreviousRoot = false;
  let published = false;
  try {
    if (moveOwnedSource) {
      await rm(stagingRoot, { recursive: true, force: true });
      let renamedSource = true;
      await rename(sourceRoot, stagingRoot).catch(async (error: NodeJS.ErrnoException) => {
        if (error.code !== 'EXDEV' && error.code !== 'EPERM' && error.code !== 'EBUSY') throw error;
        renamedSource = false;
        await cp(sourceRoot, stagingRoot, { recursive: true, filter: (src) => !isSkippedPluginCopyPath(sourceRoot, src) });
      });
      if (renamedSource) {
        await stripSkippedPluginEntries(stagingRoot);
      }
    } else {
      await cp(sourceRoot, stagingRoot, { recursive: true, filter: (src) => !isSkippedPluginCopyPath(sourceRoot, src) });
    }
    if (expectedFingerprint !== undefined && await fingerprintDirectory(stagingRoot) !== expectedFingerprint) {
      throw new Error2(ErrorCodes.VALIDATION_FAILED, 'Plugin changed since installation preview');
    }
    try {
      await renameWithRetry(managedRoot, previousRoot);
      movedPreviousRoot = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      } else if (isWindowsLockError(error)) {
        await cp(managedRoot, previousRoot, { recursive: true });
        copiedPreviousRoot = true;
      } else {
        throw error;
      }
    }
    if (copiedPreviousRoot) {
      await syncDirectoryInPlace(stagingRoot, managedRoot);
      published = true;
      await rm(stagingRoot, { recursive: true, force: true }).catch(() => undefined);
      return {
        root: await realpath(managedRoot),
        previousRoot,
        inPlace: true,
      };
    }
    await renameWithRetry(stagingRoot, managedRoot);
    published = true;
    return {
      root: await realpath(managedRoot),
      previousRoot: movedPreviousRoot ? previousRoot : undefined,
    };
  } catch (error) {
    if (copiedPreviousRoot) {
      await syncDirectoryInPlace(previousRoot, managedRoot);
      await rm(previousRoot, { recursive: true, force: true }).catch(() => undefined);
      await rm(stagingRoot, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
    await rm(published ? managedRoot : stagingRoot, { recursive: true, force: true });
    if (movedPreviousRoot) await renameWithRetry(previousRoot, managedRoot);
    throw error;
  }
}

async function swapPluginCopies(current: string, rollback: string): Promise<void> {
  const staging = `${current}.swap-${randomUUID()}`;
  let inPlace = false;
  try {
    await renameWithRetry(current, staging);
  } catch (error) {
    if (!isWindowsLockError(error)) throw error;
    await cp(current, staging, { recursive: true });
    inPlace = true;
  }
  if (inPlace) {
    try {
      await syncDirectoryInPlace(rollback, current);
      try {
        await syncDirectoryInPlace(staging, rollback);
      } catch (error) {
        await syncDirectoryInPlace(staging, current);
        throw error;
      }
    } catch (error) {
      await syncDirectoryInPlace(staging, current);
      throw error;
    } finally {
      await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    }
    return;
  }
  try {
    await renameWithRetry(rollback, current);
    try { await renameWithRetry(staging, rollback); }
    catch (error) { await renameWithRetry(current, rollback); throw error; }
  } catch (error) {
    await renameWithRetry(staging, current);
    throw error;
  }
}

async function rollbackManagedPluginCopy(copy: ManagedPluginCopy): Promise<void> {
  if (copy.inPlace === true && copy.previousRoot !== undefined) {
    await syncDirectoryInPlace(copy.previousRoot, copy.root);
    await rm(copy.previousRoot, { recursive: true, force: true }).catch(() => undefined);
    return;
  }
  try {
    await rm(copy.root, { recursive: true, force: true });
    if (copy.previousRoot !== undefined) {
      await renameWithRetry(copy.previousRoot, copy.root);
    }
  } catch (error) {
    if (!isWindowsLockError(error) || copy.previousRoot === undefined) throw error;
    await syncDirectoryInPlace(copy.previousRoot, copy.root);
    await rm(copy.previousRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}

function fallbackErrorRecord(
  entry: InstalledRecord,
  error: unknown,
  previous?: PluginRecord,
): PluginRecord {
  const id = currentPluginId(entry.id);
  const message = error instanceof Error ? error.message : String(error);
  return {
    id,
    root: entry.root,
    source: entry.source ?? 'local-path',
    enabled: entry.enabled,
    defaultEnabled: entry.defaultEnabled ?? false,
    state: 'error',
    installedAt: entry.installedAt,
    updatedAt: entry.updatedAt,
    originalSource: entry.originalSource,
    capabilities: entry.capabilities,
    github: entry.github,
    zipSha256: entry.zipSha256,
    rollback: entry.rollback,
    skillCount: 0,
    legacyHooksAbsent: previous?.legacyHooksAbsent,
    diagnostics: [{ severity: 'error', message }],
  };
}

async function recordFrom(input: {
  id: string;
  root: string;
  enabled: boolean;
  defaultEnabled?: boolean;
  installedAt: string;
  updatedAt?: string;
  originalSource?: string;
  capabilities?: PluginCapabilityState;
  github?: PluginGithubMetadata;
  zipSha256?: string;
  rollback?: PluginRollback;
  source?: PluginSource;
  parsed: ParsedManifestResult;
  discoverSkills: (roots: readonly SkillRoot[]) => Promise<SkillDiscoveryResult>;
}): Promise<PluginRecord> {
  const { parsed } = input;
  const hasError = parsed.diagnostics.some((d) => d.severity === 'error');
  return {
    id: input.id,
    root: input.root,
    source: input.source ?? 'local-path',
    enabled: input.enabled,
    defaultEnabled: input.defaultEnabled,
    state: hasError || parsed.manifest === undefined ? 'error' : 'ok',
    installedAt: input.installedAt,
    updatedAt: input.updatedAt,
    originalSource: input.originalSource,
    capabilities: input.capabilities,
    github: input.github,
    zipSha256: input.zipSha256,
    rollback: input.rollback,
    skillCount: await countDiscoveredPluginSkills(input.id, parsed.manifest, input.discoverSkills),
    manifest: parsed.manifest,
    legacyHooksAbsent: parsed.legacyHooksAbsent,
    hookFailures: parsed.hookFailures,
    manifestKind: parsed.manifestKind,
    manifestPath: parsed.manifestPath,
    shadowedManifestPath: parsed.shadowedManifestPath,
    diagnostics: parsed.diagnostics,
    skillInstructions: parsed.manifest?.skillInstructions,
  };
}

function recordToSummary(record: PluginRecord): PluginSummary {
  return {
    id: record.id,
    displayName: record.manifest?.interface?.displayName ?? record.id,
    version: record.manifest?.version,
    icon: record.manifest?.icon,
    enabled: record.enabled,
    globalEnabled: record.enabled && (record.defaultEnabled ?? false),
    defaultEnabled: record.defaultEnabled ?? false,
    state: record.state,
    skillCount: record.skillCount,
    mcpServerCount: Object.keys(record.manifest?.mcpServers ?? {}).length,
    enabledMcpServerCount: pluginMcpServersInfo(record).filter((server) => server.enabled).length,
    hookCount: record.manifest?.hooks?.length ?? 0,
    commandCount: record.manifest?.commands?.length ?? 0,
    asrProviders: record.manifest?.kiki?.asrProviders,
    hasErrors: record.diagnostics.some((d) => d.severity === 'error'),
    source: record.source,
    originalSource: record.originalSource,
    github: record.github,
    zipSha256: record.zipSha256,
    rollback: record.rollback,
  };
}

function recordToInfo(record: PluginRecord): PluginInfo {
  return {
    ...recordToSummary(record),
    root: record.root,
    installedAt: record.installedAt,
    updatedAt: record.updatedAt,
    manifestKind: record.manifestKind,
    manifestPath: record.manifestPath,
    manifest: record.manifest,
    prerequisites: resolvePluginPrerequisites({
      id: record.id, version: record.manifest?.version,
      source: record.originalSource, declared: record.manifest?.prerequisites,
    }),
    mcpServers: pluginMcpServersInfo(record),
    shadowedManifestPath: record.shadowedManifestPath,
    diagnostics: record.diagnostics,
  };
}

function isMcpServerEnabled(record: PluginRecord, name: string, config: McpServerConfig): boolean {
  return record.capabilities?.mcpServers?.[name]?.enabled ?? config.enabled !== false;
}

function pluginMcpServersInfo(record: PluginRecord): readonly PluginMcpServerInfo[] {
  return Object.entries(record.manifest?.mcpServers ?? {})
    .map(([name, config]) => pluginMcpServerInfo(record, name, config))
    .toSorted((a, b) => a.name.localeCompare(b.name));
}

function pluginMcpServerInfo(
  record: PluginRecord,
  name: string,
  config: McpServerConfig,
): PluginMcpServerInfo {
  if (config.transport === 'http' || config.transport === 'sse') {
    return {
      name,
      runtimeName: pluginMcpRuntimeName(record.id, name),
      enabled: isMcpServerEnabled(record, name, config),
      transport: config.transport,
      url: config.url,
      headerKeys: config.headers === undefined ? undefined : Object.keys(config.headers).toSorted(),
    };
  }
  return {
    name,
    runtimeName: pluginMcpRuntimeName(record.id, name),
    enabled: isMcpServerEnabled(record, name, config),
    transport: 'stdio',
    command: config.command,
    args: config.args,
    cwd: config.cwd,
    envKeys: config.env === undefined ? undefined : Object.keys(config.env).toSorted(),
  };
}

function pluginMcpRuntimeName(pluginId: string, serverName: string): string {
  return `plugin-${pluginId}:${serverName}`;
}

const KIMI_NODE_FALLBACK_SUBCOMMAND = '__plugin_run_node';

function withMcpServerEnabled(config: McpServerConfig, enabled: boolean): McpServerConfig {
  return { ...config, enabled };
}

function withPluginMcpRuntime(
  config: McpServerConfig,
  pluginRoot: string,
  kimiHomeDir: string,
): McpServerConfig {
  if (config.transport === 'http' || config.transport === 'sse') return config;

  const translate = (value: string): string => value.replaceAll('${CLAUDE_PLUGIN_ROOT}', pluginRoot);
  config = {
    ...config,
    command: translate(config.command),
    args: config.args?.map(translate),
    cwd: config.cwd === undefined ? undefined : translate(config.cwd),
    env: config.env === undefined ? undefined : Object.fromEntries(Object.entries(config.env).map(([key, value]) => [key, translate(value)])),
  };
  const env = {
    ...config.env,
    KIKI_HOME: kimiHomeDir,
    KIKI_PLUGIN_ROOT: pluginRoot,
  };

  if (config.command === 'node' && isElectron()) {
    return {
      ...config,
      command: process.execPath,
      args: config.args ?? [],
      cwd: config.cwd ?? pluginRoot,
      env: { ...env, ELECTRON_RUN_AS_NODE: '1' },
    };
  }

  if (config.command === 'node' && isNodeSea()) {
    return {
      ...config,
      command: process.execPath,
      args: [KIMI_NODE_FALLBACK_SUBCOMMAND, ...(config.args ?? [])],
      cwd: config.cwd ?? pluginRoot,
      env,
    };
  }

  if (config.command === 'node' && isBundledNodeRuntime()) {
    return {
      ...config,
      command: process.execPath,
      args: config.args ?? [],
      cwd: config.cwd ?? pluginRoot,
      env,
    };
  }

  return { ...config, cwd: config.cwd ?? pluginRoot, env };
}

function isElectron(): boolean {
  return typeof process.versions['electron'] === 'string';
}

function isNodeSea(): boolean {
  try {
    const sea = createRequire(import.meta.url)('node:sea') as { isSea?: () => boolean };
    return sea.isSea?.() === true;
  } catch {
    return false;
  }
}

const BUNDLED_NODE_PATH_RE = /(?:^|[/\\])resources[/\\]runtime[/\\]node[/\\](?:bin[/\\])?node(?:\.exe)?$/i;

function isBundledNodeRuntime(): boolean {
  return process.env['KIKI_DESKTOP_BUNDLED'] === '1' || BUNDLED_NODE_PATH_RE.test(process.execPath);
}

async function countDiscoveredPluginSkills(
  pluginId: string,
  manifest: PluginRecord['manifest'],
  discoverSkills: (roots: readonly SkillRoot[]) => Promise<SkillDiscoveryResult>,
): Promise<number> {
  const dirs = manifest?.skills ?? [];
  if (dirs.length === 0) return 0;
  const roots: SkillRoot[] = dirs.map((dir) => ({
    path: dir,
    source: 'extra',
    plugin: { id: pluginId, instructions: manifest?.skillInstructions },
    scanMode: manifest?.rootSkillFallback ? 'root-skill-only' : undefined,
  }));
  const result = await discoverSkills(roots);
  return result.skills.length;
}
