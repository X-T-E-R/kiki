import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';

import type { NbSearchConfigSourceStatus } from '@kiki/protocol';
import { bindCapturedConfiguration, parseConfigPatch, type CanonicalConfigPatch, type ConfigCompatMode, type ConfigurationWarning, type ResolvedConfiguration } from '@nb-corp/nb-search';

import { NbSearchCredentialFileStore, NbSearchLocalFileError } from './credentialFileStore';
import { Error2, ErrorCodes } from '#/errors';
import { nbSearchConfigIssues, nbSearchConfigRevision, nbSearchPaths, pinnedNbSearchConfig, resolveNbSearchCapturedConfig, resolveNbSearchConfig, type NbSearchCompatMode } from './donorConfig';
import { applyLocalCredentials, LocalCredentialError, localSecretSchema } from './localCredentials';
import { copyNbSearchEnvironment, nbSearchEnvironmentName } from './environment';
import { NbSearchManagedCredentials, ManagedCredentialError, managedBinding, managedBindingVersion, managedEntryMatches } from './managedCredentials';

import { createDecorator, ref, type LiveRef, type ServiceIdentifier } from '#/_base/di/instantiation';
import { registerScopedService, ScopeActivation } from '#/_base/di/scope';
import { IConfigService } from '#/app/config/config';
import { LifecycleScope } from '#/app/scopes';
import { IHostFileSystem } from '#/os/interface/hostFileSystem';
import { IFileSystemStorageService } from '#/persistence/interface/storage';
import { nbSearchInstanceOrigin, resolveInheritedNbSearchKey } from './providerInheritance';

export interface NbSearchSource {
  readonly env: NodeJS.ProcessEnv;
  readonly status: NbSearchConfigSourceStatus;
  readonly config?: CanonicalConfigPatch;
  readonly resolved?: ResolvedConfiguration;
  readonly expectedRevision?: string;
  readonly managedSlots?: readonly string[];
  readonly inheritedSlots?: readonly string[];
}

export interface ManagedCredentialView {
  readonly instance_id: string;
  readonly slot_id: string;
  readonly stored: boolean;
  readonly active: boolean;
  readonly source: 'environment' | 'local' | 'managed' | 'none';
  readonly version: string;
  readonly binding_version: string;
  /** Variable the effective value is read from when it does not come from the managed store. */
  readonly env_name?: string;
  readonly value?: string;
}

export interface INbSearchSourceStore {
  readonly _serviceBrand: undefined;
  withSource<T>(reuseLocalConfig: boolean, config: CanonicalConfigPatch | undefined, use: (source: NbSearchSource) => T | Promise<T>, compat?: NbSearchCompatMode): Promise<T>;
  readManaged(source: NbSearchSource, instanceId: string, reveal: boolean): Promise<ManagedCredentialView>;
  writeManaged(source: NbSearchSource, currentConfig: () => { config: CanonicalConfigPatch | undefined; reuseLocalConfig: boolean; generation: number }, instanceId: string, value: string | null, expectedVersion: string, expectedBinding: string): Promise<ManagedCredentialView>;
}

export const INbSearchSourceStore: ServiceIdentifier<INbSearchSourceStore> =
  createDecorator<INbSearchSourceStore>('nbSearchSourceStore');

/**
 * Captures admitted configuration once through nb-search's public resolver,
 * without changing the daemon environment or writing a substitute config file.
 * Kiki-owned job paths apply when local CLI configuration is ignored.
 *
 * Credential precedence is a single ordered chain: a Kiki-managed value the
 * user saved wins, then the process environment, then the local nb-search CLI
 * file. Saving a value in Kiki is how the user overrides an environment or CLI
 * credential. An unreadable managed document, or a stored slot whose binding no
 * longer matches, drops only the affected managed credential and reports it;
 * the base source and unrelated lanes stay available.
 *
 * An invalid or unreadable local CLI secrets file is ignored the same way: the
 * source stays available, no managed value is substituted for a slot the file
 * could have supplied, and unrelated keyless or explicitly env-provided lanes
 * keep running. A CLI file whose imported binding no longer matches stays
 * fail-closed so a stored credential is never redirected to another account.
 */
export class NbSearchSourceStore implements INbSearchSourceStore {
  declare readonly _serviceBrand: undefined;

  readonly #credentialFiles: NbSearchCredentialFileStore;
  readonly #managed: NbSearchManagedCredentials;

  constructor(
    @IFileSystemStorageService private readonly storage: IFileSystemStorageService,
    @IHostFileSystem private readonly fs: IHostFileSystem,
    @ref(IConfigService) private readonly kikiConfigRef?: LiveRef<IConfigService>,
  ) {
    this.#credentialFiles = new NbSearchCredentialFileStore(fs);
    this.#managed = new NbSearchManagedCredentials(storage);
  }

  async withSource<T>(reuseLocalConfig: boolean, config: CanonicalConfigPatch | undefined, use: (source: NbSearchSource) => T | Promise<T>, compat: NbSearchCompatMode = 'auto'): Promise<T> {
    if (typeof use !== 'function') throw new Error2(ErrorCodes.REQUEST_INVALID, 'nb-search source access requires an in-process consumer.');
    return use(await this.#resolve(reuseLocalConfig, config, compat));
  }

  async readManaged(source: NbSearchSource, instanceId: string, reveal: boolean): Promise<ManagedCredentialView> {
    const { slotId, config } = this.#target(source, instanceId);
    const { entry, version } = await this.#managed.read(slotId);
    const matches = managedEntryMatches(entry, config, slotId, source.env);
    const name = config.credential_slots[slotId]!.env;
    const normalized = nbSearchEnvironmentName(source.env, name);
    const fromProcess = Object.keys(process.env).some((key) => nbSearchEnvironmentName(source.env, key) === normalized);
    const fromManaged = source.managedSlots?.includes(slotId) ?? false;
    const fromInherited = source.inheritedSlots?.includes(slotId) ?? false;
    const managedAlias = source.managedSlots?.some((id) => {
      const other = config.credential_slots[id];
      return other !== undefined && nbSearchEnvironmentName(source.env, other.env) === normalized;
    }) ?? false;
    const inheritedAlias = source.inheritedSlots?.some((id) => {
      const other = config.credential_slots[id];
      return other !== undefined && nbSearchEnvironmentName(source.env, other.env) === normalized;
    }) ?? false;
    const sourceName = fromManaged || managedAlias || fromInherited || inheritedAlias ? 'managed'
      : fromProcess ? 'environment'
        : Object.keys(source.env).some((key) => nbSearchEnvironmentName(source.env, key) === normalized) ? 'local' : 'none';
    const effective = sourceName === 'none' ? undefined : source.env[name];
    const inheritedOnly = (fromInherited || inheritedAlias) && !fromManaged && !managedAlias;
    return {
      instance_id: instanceId, slot_id: slotId, stored: entry !== undefined, active: ((matches && fromManaged) || fromInherited || inheritedAlias) && sourceName === 'managed',
      source: sourceName, version, binding_version: managedBindingVersion(config, slotId, source.env),
      ...(sourceName === 'environment' || sourceName === 'local' ? { env_name: name } : {}),
      value: !reveal || inheritedOnly ? undefined : effective ?? (matches ? entry!.value : undefined),
    };
  }

  async writeManaged(source: NbSearchSource, currentConfig: () => { config: CanonicalConfigPatch | undefined; reuseLocalConfig: boolean; generation: number }, instanceId: string, value: string | null, expectedVersion: string, expectedBinding: string): Promise<ManagedCredentialView> {
    const { slotId, config } = this.#target(source, instanceId);
    const slot = config.credential_slots[slotId]!;
    if (managedBindingVersion(config, slotId, source.env) !== expectedBinding) throw new ManagedCredentialError('changed');
    const name = nbSearchEnvironmentName(source.env, slot.env);
    if (value !== null && ['NB_SEARCH_CONFIG', 'NB_SEARCH_HOME', 'NB_SEARCH_JOBS_ROOT', 'NB_SEARCH_RETENTION_HOURS', 'NB_SEARCH_LOG_LEVEL'].includes(name.toUpperCase())) {
      throw new ManagedCredentialError('binding');
    }
    const entry = value === null ? undefined : {
      provider_id: slot.provider_id, env: slot.env, binding: managedBinding(config, slotId, source.env), value,
    };
    let refreshed: NbSearchSource | undefined;
    const verifyBinding = async () => {
      const latest = currentConfig();
      if (latest.reuseLocalConfig !== source.status.reuse_local_config) return false;
      try {
        const next = await this.#resolve(latest.reuseLocalConfig, latest.config);
        const target = this.#target(next, instanceId);
        if (target.slotId !== slotId || (entry === undefined
          ? managedBindingVersion(target.config, slotId, next.env)
          : managedBinding(target.config, slotId, next.env)) !== expectedBinding
          || currentConfig().generation !== latest.generation) return false;
        refreshed = next;
        return true;
      } catch {
        return false;
      }
    };
    await this.#managed.set(slotId, entry, expectedVersion, verifyBinding);
    return this.readManaged(refreshed!, instanceId, false);
  }

  #target(source: NbSearchSource, instanceId: string) {
    if (source.status.availability !== 'ready') throw new ManagedCredentialError('unavailable');
    const config = source.resolved?.config ?? resolveNbSearchConfig(source.env, source.config, undefined);
    const instance = config.provider_instances[instanceId];
    const slotId = instance?.credential_slot_id;
    if (instance === undefined || slotId === undefined || ['__proto__', 'constructor', 'prototype'].includes(slotId)
      || !Object.hasOwn(config.credential_slots, slotId) || config.credential_slots[slotId]?.provider_id !== instance.provider_id) {
      throw new ManagedCredentialError('binding');
    }
    return { config, slotId };
  }

  async #resolve(reuseLocalConfig: boolean, config?: CanonicalConfigPatch, compat: NbSearchCompatMode = 'auto'): Promise<NbSearchSource> {
    const env = copyNbSearchEnvironment(process.env);
    const status: NbSearchConfigSourceStatus = {
      reuse_local_config: reuseLocalConfig,
      layers: reuseLocalConfig ? ['defaults', 'local', 'environment', 'kiki'] : ['defaults', 'environment', 'kiki'],
      local_config: reuseLocalConfig ? 'missing' : 'ignored',
      local_credentials: reuseLocalConfig ? undefined : 'ignored',
      credential_source: 'environment',
      availability: 'ready',
      issues: [],
    };
    if (!reuseLocalConfig) {
      const path = this.storage.pathFor('cache/nb-search', 'config.json');
      if (path === undefined) return this.unavailable(env, status, 'ISOLATED_STORAGE_UNAVAILABLE');
      env['NB_SEARCH_CONFIG'] = path;
      env['NB_SEARCH_HOME'] = dirname(path);
      env['NB_SEARCH_JOBS_ROOT'] = resolve(dirname(path), 'jobs');
      let effective;
      try {
        effective = resolveNbSearchCapturedConfig(env, undefined, config, compat);
      } catch (error) {
        return this.unavailable(env, status, nbSearchConfigIssues(error, config));
      }
      if (effective.warnings.length > 0) status.warnings = effective.warnings.map((warning) => ({ ...warning }));
      return this.#readyWithCapturedConfig(env, status, effective);
    }
    const home = resolve(nonempty(env['NB_SEARCH_HOME']) ?? resolve(homedir(), '.nb-search'));
    const explicitPath = nonempty(env['NB_SEARCH_CONFIG']);
    const path = resolve(explicitPath ?? resolve(home, 'config.json'));
    try {
      const stat = await this.fs.stat(path);
      status.local_config = stat.isFile ? 'present' : 'unreadable';
      if (!stat.isFile) return this.unavailable(env, status, 'LOCAL_CONFIG_UNREADABLE');
    } catch (error) {
      if (isNotFound(error)) {
        if (explicitPath !== undefined) return this.unavailable(env, status, 'LOCAL_CONFIG_NOT_FOUND');
      } else {
        status.local_config = 'unreadable';
        return this.unavailable(env, status, 'LOCAL_CONFIG_UNREADABLE');
      }
    }
    return this.#withLocalCredentials(env, status, config, compat);
  }

  async #withLocalCredentials(env: NodeJS.ProcessEnv, status: NbSearchConfigSourceStatus, config: CanonicalConfigPatch | undefined, compat: NbSearchCompatMode): Promise<NbSearchSource> {
    const paths = nbSearchPaths(env);
    try {
      await this.#credentialFiles.assertUnlocked(paths.home);
      const canonicalRaw = await this.#credentialFiles.read(paths.canonical);
      if (canonicalRaw === undefined && status.local_config === 'present') return this.unavailable(env, status, 'LOCAL_CONFIG_CHANGED');
      const parseWarnings: ConfigurationWarning[] = [];
      let canonical: CanonicalConfigPatch | undefined;
      try {
        if (canonicalRaw !== undefined) {
          const rawJson: unknown = JSON.parse(canonicalRaw);
          if (compat === 'strict' || compat === 'tolerant') {
            canonical = parseConfigPatch(rawJson, 'local nb-search configuration', { compat, warnings: parseWarnings });
          } else {
            try {
              canonical = parseConfigPatch(rawJson, 'local nb-search configuration', { compat: 'strict' });
            } catch {
              canonical = parseConfigPatch(rawJson, 'local nb-search configuration', { compat: 'tolerant', warnings: parseWarnings });
            }
          }
        }
      } catch (error) {
        return await this.#withoutInvalidLocalConfig(env, status, config, error, compat);
      }
      let effective;
      try {
        effective = resolveNbSearchCapturedConfig(env, canonical, config, compat);
      } catch (error) {
        if (canonical !== undefined) return await this.#withoutInvalidLocalConfig(env, status, config, error, compat);
        return this.unavailable(env, status, nbSearchConfigIssues(error, config));
      }
      const mergedWarnings = [...parseWarnings, ...effective.warnings];
      if (mergedWarnings.length > 0) {
        status.warnings = mergedWarnings.map((warning) => ({ ...warning }));
        effective = { ...effective, warnings: mergedWarnings };
      }
      let raw: string | undefined;
      try {
        raw = await this.#credentialFiles.read(paths.secrets);
      } catch (error) {
        if (!(error instanceof NbSearchLocalFileError) || error.issue !== 'LOCAL_CREDENTIALS_UNREADABLE') throw error;
        return await this.#withoutLocalCredentials(env, status, effective, 'unreadable', 'LOCAL_CREDENTIALS_UNREADABLE');
      }
      if (raw === undefined) {
        status.local_credentials = 'missing';
        return await this.#readyWithCapturedConfig(env, status, effective);
      }
      status.local_credentials = 'present';
      let secrets;
      try {
        secrets = localSecretSchema.parse(JSON.parse(raw));
      } catch {
        return await this.#withoutLocalCredentials(env, status, effective, 'invalid', 'LOCAL_CREDENTIALS_INVALID');
      }
      const prepared = applyLocalCredentials(env, secrets, canonical, config, effective.compat);
      if (Object.values(prepared.config.credential_slots).some((slot) => nbSearchEnvironmentName(prepared.env, slot.env) === nbSearchEnvironmentName(prepared.env, 'NB_SEARCH_CONFIG'))) {
        return this.unavailable(env, status, 'LOCAL_CREDENTIAL_CONFIG_OVERRIDE');
      }
      if (await this.#credentialFiles.read(paths.secrets) !== raw
        || await this.#credentialFiles.read(paths.canonical) !== canonicalRaw) {
        return this.unavailable(env, status, 'LOCAL_CONFIG_CHANGED');
      }
      await this.#credentialFiles.assertUnlocked(paths.home);
      status.credential_source = prepared.usedLocalCredentials ? 'environment+local' : 'environment';
      return await this.#readyWithCapturedConfig(prepared.env, status, bindCapturedConfiguration(effective, prepared.env));
    } catch (error) {
      if (error instanceof LocalCredentialError) {
        status.local_credentials = 'rejected';
        return this.unavailable(env, status, error.issue);
      }
      if (error instanceof NbSearchLocalFileError) {
        if (error.issue.startsWith('LOCAL_CREDENTIALS_')) status.local_credentials = 'unreadable';
        return this.unavailable(env, status, error.issue);
      }
      return this.unavailable(env, status, nbSearchConfigIssues(error, config));
    }
  }

  async #withoutLocalCredentials(env: NodeJS.ProcessEnv, status: NbSearchConfigSourceStatus, config: ResolvedConfiguration, kind: 'invalid' | 'unreadable', issue: string): Promise<NbSearchSource> {
    status.local_credentials = kind;
    status.issues = [...new Set([...status.issues, issue])];
    return this.#readyWithCapturedConfig(env, status, config, true);
  }

  async #withoutInvalidLocalConfig(env: NodeJS.ProcessEnv, status: NbSearchConfigSourceStatus, config: CanonicalConfigPatch | undefined, localError: unknown, compat: NbSearchCompatMode): Promise<NbSearchSource> {
    let effective;
    try {
      effective = resolveNbSearchCapturedConfig(env, undefined, config, compat);
    } catch (error) {
      return this.unavailable(env, status, nbSearchConfigIssues(error, config));
    }
    status.local_config = 'invalid';
    status.local_credentials = 'ignored';
    status.issues = [...new Set([
      ...status.issues,
      'LOCAL_CONFIG_INVALID_IGNORED',
      ...nbSearchConfigIssues(localError).filter((issue) => issue !== 'EFFECTIVE_CONFIG_INVALID'),
    ])];
    if (effective.warnings.length > 0) status.warnings = effective.warnings.map((warning) => ({ ...warning }));
    return this.#readyWithCapturedConfig(env, status, effective);
  }

  async #readyWithCapturedConfig(env: NodeJS.ProcessEnv, status: NbSearchConfigSourceStatus, captured: ResolvedConfiguration, suppressManaged = false): Promise<NbSearchSource> {
    const managed: NbSearchSource = suppressManaged ? { env, status, managedSlots: [] } : await this.#withManaged(env, status, captured.config, captured.compat);
    return { ...managed, config: captured.config, resolved: bindCapturedConfiguration(captured, managed.env), expectedRevision: captured.config_revision };
  }

  async #withManaged(env: NodeJS.ProcessEnv, status: NbSearchConfigSourceStatus, config: ReturnType<typeof resolveNbSearchConfig>, compat: ConfigCompatMode): Promise<NbSearchSource> {
    const records = await this.#managed.all().catch(() => undefined);
    if (records === undefined) {
      status.issues = [...new Set([...status.issues, 'MANAGED_CREDENTIALS_UNAVAILABLE'])];
    }
    const copy = copyNbSearchEnvironment(env);
    const injected: string[] = [];
    const managedSlots: string[] = [];
    const inheritedSlots: string[] = [];
    const mismatchedSlots = new Set<string>();
    for (const [slotId, entry] of Object.entries(records ?? {})) {
      const slot = config.credential_slots[slotId];
      if (slot === undefined) continue;
      if (!managedEntryMatches(entry, config, slotId, env)) {
        mismatchedSlots.add(slotId);
        continue;
      }
      const name = nbSearchEnvironmentName(env, slot.env);
      if (['NB_SEARCH_CONFIG', 'NB_SEARCH_HOME', 'NB_SEARCH_JOBS_ROOT', 'NB_SEARCH_RETENTION_HOURS', 'NB_SEARCH_LOG_LEVEL'].includes(name.toUpperCase())) continue;
      for (const key of Object.keys(copy)) {
        if (key !== slot.env && nbSearchEnvironmentName(copy, key) === name) delete copy[key];
      }
      Object.defineProperty(copy, slot.env, { value: entry.value, enumerable: true, configurable: true, writable: true });
      injected.push(slot.env);
      managedSlots.push(slotId);
    }
    const kikiConfig = this.kikiConfigRef?.current;
    if (kikiConfig !== undefined) {
      for (const [instanceId, instance] of Object.entries(config.provider_instances)) {
        const slotId = instance.credential_slot_id;
        if (slotId === undefined || managedSlots.includes(slotId) || inheritedSlots.includes(slotId)) continue;
        const slot = config.credential_slots[slotId];
        if (slot === undefined) continue;
        const name = nbSearchEnvironmentName(env, slot.env);
        if (['NB_SEARCH_CONFIG', 'NB_SEARCH_HOME', 'NB_SEARCH_JOBS_ROOT', 'NB_SEARCH_RETENTION_HOURS', 'NB_SEARCH_LOG_LEVEL'].includes(name.toUpperCase())) continue;
        const existingVal = nonempty(copy[slot.env]);
        if (existingVal !== undefined) continue;
        const targetOrigin = nbSearchInstanceOrigin(instance);
        if (targetOrigin === undefined) continue;
        const allSharingSameOrigin = Object.values(config.provider_instances).every((other) => {
          const otherSlotId = other.credential_slot_id;
          if (otherSlotId === undefined) return true;
          const otherSlot = config.credential_slots[otherSlotId];
          if (otherSlot === undefined) return true;
          if (nbSearchEnvironmentName(env, otherSlot.env) !== name) return true;
          return nbSearchInstanceOrigin(other) === targetOrigin;
        });
        if (!allSharingSameOrigin) continue;
        const inherited = resolveInheritedNbSearchKey(instanceId, instance, kikiConfig);
        if (inherited === undefined) continue;
        for (const key of Object.keys(copy)) {
          if (key !== slot.env && nbSearchEnvironmentName(copy, key) === name) delete copy[key];
        }
        Object.defineProperty(copy, slot.env, { value: inherited, enumerable: true, configurable: true, writable: true });
        injected.push(slot.env);
        inheritedSlots.push(slotId);
        mismatchedSlots.delete(slotId);
      }
    }
    if (mismatchedSlots.size > 0) {
      status.issues = [...new Set([...status.issues, ...[...mismatchedSlots].map((slotId) => `MANAGED_CREDENTIALS_MISMATCH:${slotId}`)])];
    }
    if (injected.length > 0 && (nbSearchPaths(copy).canonical !== nbSearchPaths(env).canonical
      || nbSearchConfigRevision(resolveNbSearchConfig(copy, pinnedNbSearchConfig(config), undefined, compat)) !== nbSearchConfigRevision(config))) {
      status.issues = [...new Set([...status.issues, 'MANAGED_CREDENTIALS_UNAVAILABLE'])];
      return { env, status, managedSlots: [], inheritedSlots: [] };
    }
    if (managedSlots.length > 0 || inheritedSlots.length > 0) {
      status.credential_source = status.credential_source === 'environment+local'
        ? 'environment+local+managed'
        : 'environment+managed';
    }
    return { env: copy, status, managedSlots, inheritedSlots };
  }

  private unavailable(env: NodeJS.ProcessEnv, status: NbSearchConfigSourceStatus, issue: string | readonly string[]): NbSearchSource {
    const issues = typeof issue === 'string' ? [issue] : issue;
    return { env, status: { ...status, availability: 'unavailable', issues: [...new Set(issues)] } };
  }
}

function nonempty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === '' ? undefined : trimmed;
}

function isNotFound(error: unknown): boolean {
  return error !== null && typeof error === 'object' && 'code' in error
    && error.code === 'os.fs.not_found';
}

registerScopedService(LifecycleScope.App, INbSearchSourceStore, NbSearchSourceStore, ScopeActivation.OnDemand);
