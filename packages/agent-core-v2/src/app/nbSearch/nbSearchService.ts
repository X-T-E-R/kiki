import {
  captureFetchFileIdentity,
  listProviderMetadata,
  stableFingerprint,
  type FetchRunSyncEnvelope,
  type NbSearchRuntime,
  type OperationContext,
  type SearchRunSyncEnvelope,
} from '@nb-corp/nb-search';

import { createHostedCapturedNbSearchRuntime as createNbSearchRuntime } from './runtimeLauncher';
import {
  nbSearchConfigurationViewSchema,
  nbSearchKeyUsageViewSchema,
  type NbSearchConfigSourceStatus,
  type NbSearchConfigWarning,
  type NbSearchConfigurationView,
  type NbSearchKeyUsageView,
  type NbSearchProbeRequest,
  type NbSearchProbeResult,
} from '@kiki/protocol';

import { registerScopedService, ScopeActivation } from '#/_base/di/scope';
import { IConfigService } from '#/app/config/config';
import { CREDENTIALS_POOL_SECTION } from '#/app/config/credentialPool';
import { PROVIDERS_SECTION } from '#/app/kosongConfig/configSection';
import { LifecycleScope } from '#/app/scopes';
import { Error2, ErrorCodes } from '#/errors';

import { NB_SEARCH_SECTION, NB_SEARCH_SOURCE_SECTION, type NbSearchConfig, type NbSearchSourceConfig } from './configSection';
import { nbSearchConfigIssues, nbSearchConfigRevision, resolveNbSearchCapturedConfig, type NbSearchCompatMode } from './donorConfig';
import { resolve, relative, isAbsolute, sep } from 'node:path';
import { INbSearchService, type NbSearchCapabilities, type NbSearchReadiness, type NbSearchTestStatus } from './nbSearch';
import { runNbSearchProbe } from './nbSearchProbe';
import { INbSearchSourceStore, type NbSearchSource } from './sourceStore';
import { fetchRawGatewayKeyUsage, isNbSearchBalanceSupported, parseRawGatewayRoute } from './rawGatewayQuota';
import { describeCapabilities, formatManagedCredentialMismatchHint } from './toolDescriptions';

export class NbSearchService implements INbSearchService {
  declare readonly _serviceBrand: undefined;
  readonly #configListener;
  #generation = 0;
  #descriptionSnapshot: { expiresAt: number; search: string; fetch: string } | undefined;
  #preparing: Promise<void> | undefined;
  #runtimeCache: { signature: string; runtime: Promise<NbSearchRuntime | undefined> } | undefined;

  constructor(
    @IConfigService private readonly config: IConfigService,
    @INbSearchSourceStore private readonly sources: INbSearchSourceStore,
  ) {
    this.#configListener = config.onDidChangeConfiguration((event) => {
      if (
        event.domain !== NB_SEARCH_SECTION
        && event.domain !== NB_SEARCH_SOURCE_SECTION
        && event.domain !== PROVIDERS_SECTION
        && event.domain !== CREDENTIALS_POOL_SECTION
      ) return;
      this.#generation++;
      this.#descriptionSnapshot = undefined;
      this.#preparing = undefined;
      this.#runtimeCache = undefined;
    });
  }

  dispose(): void {
    this.#generation++;
    this.#runtimeCache = undefined;
    this.#descriptionSnapshot = undefined;
    this.#preparing = undefined;
    this.#configListener.dispose();
  }

  toolDescription(tool: 'WebSearch' | 'FetchURL'): string {
    const snapshot = this.#descriptionSnapshot;
    if (snapshot === undefined) return 'nb-search capability snapshot not prepared; availability and defaults are unknown. No search skill or CLI is required for this native tool.';
    return tool === 'WebSearch' ? snapshot.search : snapshot.fetch;
  }

  async prepareToolDescriptions(): Promise<void> {
    if (this.#descriptionSnapshot !== undefined && this.#descriptionSnapshot.expiresAt > Date.now()) return;
    if (this.#preparing !== undefined) return this.#preparing;
    const generation = this.#generation;
    const preparing = this.capabilities().then((capabilities) => {
      if (generation !== this.#generation) return;
      this.#descriptionSnapshot = describeCapabilities(capabilities);
    }).catch(() => {
      if (generation !== this.#generation) return;
      const unavailable = 'nb-search capability snapshot unavailable. Do not assume a configured default or usable lane. Native tool execution will report configuration errors; no skill or CLI is required.';
      this.#descriptionSnapshot = { expiresAt: Date.now() + 60_000, search: unavailable, fetch: unavailable };
    }).finally(() => {
      if (this.#preparing === preparing) this.#preparing = undefined;
    });
    this.#preparing = preparing;
    await preparing;
    if (generation !== this.#generation) await this.prepareToolDescriptions();
  }

  search(query: string, context?: OperationContext, lane?: string): Promise<SearchRunSyncEnvelope>;
  search(input: import('@nb-corp/nb-search').SearchInput, context?: OperationContext): Promise<import('@nb-corp/nb-search').SearchEnvelope>;
  async search(input: string | import('@nb-corp/nb-search').SearchInput, context?: OperationContext, lane?: string): Promise<import('@nb-corp/nb-search').SearchEnvelope> {
    const { runtime, status } = await this.#requireRuntimeWithStatus();
    const result = await runtime.search(typeof input === 'string' ? { action: 'run', query: input, lane } : input, context);
    return withManagedCredentialMismatchHint(result, status.issues);
  }

  async captureFetchFileIdentity(path: string): Promise<import('./nbSearch').FetchFileIdentity> {
    return captureFetchFileIdentity(path);
  }

  fetch(url: string, context?: OperationContext): Promise<FetchRunSyncEnvelope>;
  fetch(input: import('@nb-corp/nb-search').FetchInput, context?: OperationContext, admittedFile?: string, identity?: import('./nbSearch').FetchFileIdentity): Promise<import('@nb-corp/nb-search').FetchEnvelope>;
  async fetch(input: string | import('@nb-corp/nb-search').FetchInput, context?: OperationContext, admittedFile?: string, identity?: import('./nbSearch').FetchFileIdentity): Promise<import('@nb-corp/nb-search').FetchEnvelope> {
    const admission = typeof input !== 'string' && 'source' in input && input.source.kind === 'file' && admittedFile !== undefined ? { source: input.source, path: admittedFile, identity } : undefined;
    const { runtime, status } = await this.#requireRuntimeWithStatus(admission);
    const result = await runtime.fetch(typeof input === 'string' ? { url: input } : input, context);
    return withManagedCredentialMismatchHint(result, status.issues);
  }

  async resolveFetchFile(input: import('@nb-corp/nb-search').FetchRunInput): Promise<string | undefined> {
    if (input.source.kind !== 'file') return undefined;
    const source = input.source;
    await this.config.ready;
    const config = this.config.get<NbSearchConfig | undefined>(NB_SEARCH_SECTION);
    return this.sources.withSource(this.config.get<NbSearchSourceConfig | undefined>(NB_SEARCH_SOURCE_SECTION)?.reuse_local_config ?? true, config, (resolved) => {
      if (resolved.status.availability === 'unavailable') throw configurationError(resolved.status);
      return fetchFilePath(capturedSource(resolved, config).config, source);
    });
  }

  async capabilities(context?: OperationContext): Promise<NbSearchCapabilities> {
    const { runtime, status, configuration } = await this.#currentRuntime();
    if (runtime === undefined) return unavailableCapabilities(status);
    const capabilities = await runtime.capabilities({}, context);
    const warnings = collectRuntimeWarnings(status.warnings, configuration, capabilities);
    const statusWithWarnings = warnings.length > 0 ? { ...status, warnings } : status;
    const inherited = await this.sources.withSource(status.reuse_local_config, undefined, (source) => {
      if (source.status.availability === 'unavailable') return undefined;
      return configurationView(capturedSource(source, undefined).config);
    }).catch(() => undefined);
    return {
      ...capabilities,
      providers: {
        ...capabilities.providers,
        metadata: serializeProviderMetadata(),
      },
      config_source: statusWithWarnings,
      configuration,
      inherited_configuration: inherited,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  async test(context?: OperationContext): Promise<NbSearchTestStatus> {
    const capabilities = await this.capabilities(context);
    const unavailable = capabilities.config_source?.availability === 'unavailable';
    const failure: NbSearchReadiness = {
      configured: false, available: false, issues: capabilities.config_source?.issues ?? [],
    };
    return {
      revision: capabilities.revision,
      search: unavailable ? failure : searchReadiness(capabilities),
      fetch: unavailable ? failure : fetchReadiness(capabilities),
    };
  }

  async probe(input: NbSearchProbeRequest, context?: OperationContext): Promise<NbSearchProbeResult> {
    await this.config.ready;
    const config = this.config.get<NbSearchConfig | undefined>(NB_SEARCH_SECTION);
    const reuse = this.config.get<NbSearchSourceConfig | undefined>(NB_SEARCH_SOURCE_SECTION)?.reuse_local_config ?? true;
    return this.sources.withSource(reuse, config, (source) => {
      if (source.status.availability === 'unavailable') throw configurationError(source.status);
      return runNbSearchProbe(input, source, config, context);
    });
  }

  async validateConfiguration(config: NbSearchConfig, reuseLocalConfig: boolean): Promise<void> {
    const { runtime, status } = await this.#createRuntime(config, reuseLocalConfig, undefined, 'strict');
    if (runtime === undefined) throw configurationError(status);
  }

  async quotaSources(): Promise<readonly { id: string; provider_id: string; enabled: boolean; revision: string; base_url?: string; balance_supported?: boolean }[]> {
    await this.config.ready;
    const config = this.config.get<NbSearchConfig | undefined>(NB_SEARCH_SECTION);
    const reuse = this.config.get<NbSearchSourceConfig | undefined>(NB_SEARCH_SOURCE_SECTION)?.reuse_local_config ?? true;
    return this.sources.withSource(reuse, config, (source) => {
      if (source.status.availability === 'unavailable') return [];
      const effective = capturedSource(source, config).config;
      const localInstances = source.config?.provider_instances ?? {};
      const kikiInstances = config?.provider_instances ?? {};
      return Object.entries(effective.provider_instances).map(([id, instance]) => {
        const slot = instance.credential_slot_id === undefined ? undefined : effective.credential_slots[instance.credential_slot_id];
        const rawKeys = slot === undefined ? [] : (source.env[slot.env] ?? '').split(',').map((key) => key.trim()).filter((key) => key !== '');
        const hasCredential = slot === undefined || rawKeys.length > 0;
        const explicitlyConfigured = Object.hasOwn(localInstances, id) || Object.hasOwn(kikiInstances, id) || source.resolved !== undefined;
        const effectiveBaseUrl = instance.base_url ?? instance.search_base_url ?? instance.fetch_base_url;
        return {
          id,
          provider_id: instance.provider_id,
          enabled: instance.enabled && (explicitlyConfigured || hasCredential),
          revision: stableFingerprint([instance, slot === undefined ? null : source.env[slot.env] ?? null]),
          ...(effectiveBaseUrl !== undefined ? { base_url: effectiveBaseUrl } : {}),
          balance_supported: isNbSearchBalanceSupported(instance.provider_id, effectiveBaseUrl, rawKeys),
        };
      });
    });
  }

  async keyUsage(instanceId: string, refresh: boolean): Promise<NbSearchKeyUsageView> {
    await this.config.ready;
    const config = this.config.get<NbSearchConfig | undefined>(NB_SEARCH_SECTION);
    const reuse = this.config.get<NbSearchSourceConfig | undefined>(NB_SEARCH_SOURCE_SECTION)?.reuse_local_config ?? true;
    return this.sources.withSource(reuse, config, async (source) => {
      if (source.status.availability === 'unavailable') throw configurationError(source.status);
      const effective = capturedSource(source, config).config;
      const instance = effective.provider_instances[instanceId];
      if (instance === undefined) throw new Error2(ErrorCodes.REQUEST_INVALID, 'Unknown nb-search provider instance.');
      const effectiveBaseUrl = instance.base_url ?? instance.search_base_url ?? instance.fetch_base_url;
      const balanceSupported = isNbSearchBalanceSupported(instance.provider_id, effectiveBaseUrl);
      if (!instance.enabled) return { provider_instance_id: instanceId, provider_id: instance.provider_id, balance_supported: balanceSupported, keys: [] };
      const slot = instance.credential_slot_id === undefined ? undefined : effective.credential_slots[instance.credential_slot_id];
      const rawKeys = slot === undefined ? [] : (source.env[slot.env] ?? '').split(',').map((key) => key.trim()).filter((key) => key !== '');
      const count = rawKeys.length;
      if (!balanceSupported) {
        return nbSearchKeyUsageViewSchema.parse({
          provider_instance_id: instanceId,
          provider_id: instance.provider_id,
          balance_supported: false,
          keys: Array.from({ length: count }, (_, index) => ({ key_index: index + 1, state: 'unknown' })),
        });
      }
      const rawGatewayRoute = parseRawGatewayRoute(effectiveBaseUrl);
      if (rawGatewayRoute !== undefined) {
        return fetchRawGatewayKeyUsage({
          instanceId,
          providerId: instance.provider_id,
          route: rawGatewayRoute,
          keys: rawKeys,
        });
      }
      const runtime = await this.#sharedRuntime(source, config, this.#generation);
      if (runtime === undefined) throw configurationError(source.status);
      const local = runtime as import('@nb-corp/nb-search').LocalNbSearchRuntime;
      const entries = await local.keyUsage({ provider_instance_id: instanceId, refresh });
      const keys = entries.map((entry) => ({
        key_index: entry.key_index, state: entry.state, cooldown_until: entry.cooldown_until,
        usage: entry.usage, usage_error: entry.usage_error,
      }));
      return nbSearchKeyUsageViewSchema.parse({
        provider_instance_id: instanceId, provider_id: instance.provider_id,
        balance_supported: balanceSupported,
        keys: entries.length === 0 ? Array.from({ length: count }, (_, index) => ({ key_index: index + 1, state: 'unknown' })) : keys,
      });
    });
  }

  async readManagedCredential(instanceId: string, reveal: boolean) {
    await this.config.ready;
    return this.sources.withSource(
      this.config.get<NbSearchSourceConfig | undefined>(NB_SEARCH_SOURCE_SECTION)?.reuse_local_config ?? true,
      this.config.get<NbSearchConfig | undefined>(NB_SEARCH_SECTION),
      (source) => this.sources.readManaged(source, instanceId, reveal),
    );
  }

  async writeManagedCredential(instanceId: string, value: string | null, expectedVersion: string, expectedBinding: string) {
    await this.config.ready;
    const config = this.config.get<NbSearchConfig | undefined>(NB_SEARCH_SECTION);
    return this.sources.withSource(
      this.config.get<NbSearchSourceConfig | undefined>(NB_SEARCH_SOURCE_SECTION)?.reuse_local_config ?? true,
      config,
      (source) => this.sources.writeManaged(source, () => ({
        config: this.config.get<NbSearchConfig | undefined>(NB_SEARCH_SECTION),
        reuseLocalConfig: this.config.get<NbSearchSourceConfig | undefined>(NB_SEARCH_SOURCE_SECTION)?.reuse_local_config ?? true,
        generation: this.#generation,
      }), instanceId, value, expectedVersion, expectedBinding),
    );
  }

  async #requireRuntimeWithStatus(admission?: FetchFileAdmission): Promise<{ readonly runtime: NbSearchRuntime; readonly status: NbSearchConfigSourceStatus }> {
    const { runtime, status } = await this.#currentRuntime(admission);
    if (runtime === undefined) throw configurationError(status);
    return { runtime, status };
  }

  async #currentRuntime(admission?: FetchFileAdmission) {
    await this.config.ready;
    return this.#createRuntime(
      this.config.get<NbSearchConfig | undefined>(NB_SEARCH_SECTION),
      this.config.get<NbSearchSourceConfig | undefined>(NB_SEARCH_SOURCE_SECTION)?.reuse_local_config ?? true,
      admission,
    );
  }

  async #createRuntime(config: NbSearchConfig | undefined, reuseLocalConfig: boolean, admission?: FetchFileAdmission, compat: NbSearchCompatMode = 'auto'): Promise<{
    runtime?: NbSearchRuntime;
    status: NbSearchConfigSourceStatus;
    configuration?: NbSearchConfigurationView;
  }> {
    const generation = this.#generation;
    return this.sources.withSource(reuseLocalConfig, config, async (source) => {
      const { env, status } = source;
      if (status.availability === 'unavailable') {
        if (generation === this.#generation) this.#runtimeCache = undefined;
        return { status };
      }
      try {
        const mismatch = () => ({ status: { ...status, availability: 'unavailable' as const, local_credentials: 'rejected' as const, issues: ['LOCAL_CONFIG_RESOLVER_MISMATCH'] } });
        const captured = capturedSource(source, config, compat);
        const effective = captured.config;
        if (admission === undefined) {
          const runtime = compat === 'strict'
            ? await this.#strictRuntime(captured, source)
            : await this.#sharedRuntime(source, config, generation);
          return runtime === undefined ? mismatch() : { runtime, status, configuration: configurationView(effective) };
        }
        if (fetchFilePath(effective, admission.source) !== admission.path) throw new Error2(ErrorCodes.REQUEST_INVALID, 'FETCH_FILE_BLOCKED: configured scope changed after file admission.');
        const baseline = createNbSearchRuntime(captured, env);
        if (source.expectedRevision !== undefined && (await baseline.capabilities({})).revision !== source.expectedRevision) return mismatch();
        const scoped = { ...effective, fetch: { ...effective.fetch, file_scopes: effective.fetch.file_scopes.map((scope) => {
          if (scope.id !== admission.source.scope) return scope;
          if ('canonical_target' in scope && scope.canonical_target !== undefined && scope.canonical_target !== admission.path) throw new Error2(ErrorCodes.REQUEST_INVALID, 'FETCH_FILE_BLOCKED: configured canonical target does not match admission.');
          if (admission.identity === undefined) throw new Error2(ErrorCodes.REQUEST_INVALID, 'FETCH_FILE_BLOCKED: approved file identity is missing. Retry file admission.');
          if ('approved_identity' in scope && scope.approved_identity !== undefined && JSON.stringify(scope.approved_identity) !== JSON.stringify(admission.identity)) throw new Error2(ErrorCodes.REQUEST_INVALID, 'FETCH_FILE_BLOCKED: configured file identity does not match admission.');
          return { ...scope, canonical_target: admission.path, approved_identity: admission.identity };
        }) } };
        const runtime = createNbSearchRuntime({ ...captured, config: scoped, config_revision: nbSearchConfigRevision(scoped), config_fingerprint: stableFingerprint(scoped) }, env);
        if ((await runtime.capabilities({})).revision !== nbSearchConfigRevision(scoped)) return mismatch();
        return { runtime, status };
      } catch (error) {
        if (error instanceof Error2 && error.code === ErrorCodes.REQUEST_INVALID) throw error;
        if (generation === this.#generation) this.#runtimeCache = undefined;
        return {
          status: {
            ...status,
            availability: 'unavailable',
            issues: nbSearchConfigIssues(error, source.config ?? config),
          },
        };
      }
    }, compat);
  }

  async #strictRuntime(resolved: import('@nb-corp/nb-search').ResolvedConfiguration, source: NbSearchSource): Promise<NbSearchRuntime | undefined> {
    const created = createNbSearchRuntime(resolved, source.env);
    if (source.expectedRevision !== undefined && (await created.capabilities({})).revision !== source.expectedRevision) return undefined;
    return created;
  }

  async #sharedRuntime(source: NbSearchSource, config: NbSearchConfig | undefined, generation: number): Promise<NbSearchRuntime | undefined> {
    const resolved = capturedSource(source, config);
    const names = new Set([
      ...Object.keys(source.env).filter((name) => name.toUpperCase().startsWith('NB_SEARCH_')),
      ...Object.values(resolved.config.credential_slots).map((slot) => slot.env),
      'HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy',
    ]);
    const signature = stableFingerprint({
      reuse_local_config: source.status.reuse_local_config,
      fingerprint: resolved.config_fingerprint,
      revision: source.expectedRevision,
      environment: Object.fromEntries([...names].toSorted().map((name) => [name, source.env[name] ?? null])),
    });
    const previous = generation === this.#generation ? this.#runtimeCache : undefined;
    if (previous?.signature === signature) return previous.runtime;
    const runtime = (async () => {
      const created = createNbSearchRuntime(resolved, source.env);
      if (source.expectedRevision !== undefined && (await created.capabilities({})).revision !== source.expectedRevision) return undefined;
      return created;
    })();
    const entry = { signature, runtime };
    if (generation === this.#generation) this.#runtimeCache = entry;
    try {
      const ready = await runtime;
      if (ready === undefined && this.#runtimeCache === entry) this.#runtimeCache = undefined;
      return ready;
    } catch (error) {
      if (this.#runtimeCache === entry) this.#runtimeCache = undefined;
      throw error;
    }
  }
}

interface FetchFileAdmission {
  readonly source: Extract<import('@nb-corp/nb-search').FetchRunInput['source'], { kind: 'file' }>;
  readonly path: string;
  readonly identity?: import('./nbSearch').FetchFileIdentity;
}

function capturedSource(source: NbSearchSource, config: NbSearchConfig | undefined, compat: NbSearchCompatMode = 'auto') {
  return source.resolved ?? resolveNbSearchCapturedConfig(source.env, source.config, config, compat);
}

function collectRuntimeWarnings(
  sourceWarnings: readonly NbSearchConfigWarning[] | undefined,
  configuration: NbSearchConfigurationView | undefined,
  capabilities: import('@nb-corp/nb-search').CapabilityEnvelope,
): NbSearchConfigWarning[] {
  const warnings: NbSearchConfigWarning[] = [];
  const seen = new Set<string>();
  const add = (warning: NbSearchConfigWarning) => {
    const key = `${warning.code}|${warning.path}|${warning.target ?? ''}|${warning.fallback ?? ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    warnings.push(warning);
  };
  for (const warning of sourceWarnings ?? []) add(warning);
  for (const instance of capabilities.providers.instances) {
    if (instance.issues.some((issue) => issue.code === 'PROVIDER_NOT_REGISTERED')) {
      add({
        code: 'UNKNOWN_PROVIDER',
        path: `provider_instances.${instance.id}`,
        target: instance.provider_id,
        message: `Provider "${instance.provider_id}" on instance "${instance.id}" is not registered.`,
      });
    }
  }
  const configuredDefault = configuration?.default_search_lane;
  const activeDefault = capabilities.search.default_lane;
  if (activeDefault !== undefined) {
    const unknownDefault = warnings.find((warning) => warning.code === 'UNKNOWN_LANE' && warning.path === 'defaults.search_lane');
    if (unknownDefault !== undefined) {
      add({
        code: 'FALLBACK_SELECTED',
        path: 'defaults.search_lane',
        target: unknownDefault.target,
        fallback: activeDefault,
        message: `Fell back from "${unknownDefault.target ?? '<unset>'}" to ready lane "${activeDefault}".`,
      });
    } else if (configuredDefault !== undefined && configuredDefault !== activeDefault) {
      add({
        code: 'FALLBACK_SELECTED',
        path: 'defaults.search_lane',
        target: configuredDefault,
        fallback: activeDefault,
        message: `Fell back from "${configuredDefault}" to ready lane "${activeDefault}".`,
      });
    }
  }
  return warnings;
}

function configurationView(config: import('@nb-corp/nb-search').CanonicalConfig): NbSearchConfigurationView {
  return nbSearchConfigurationViewSchema.parse({
    lanes: config.lanes, presets: config.presets,
    provider_instance_ids: Object.keys(config.provider_instances),
    default_search_lane: config.defaults.search_lane,
    ...(config.defaults.search_lane_fallbacks === undefined ? {} : { default_search_lane_fallbacks: [...config.defaults.search_lane_fallbacks] }),
    fetch_chains: config.defaults.fetch_chain ?? [],
    routing: config.fetch.routing,
    file_scopes: config.fetch.file_scopes.map((scope) => ({ id: scope.id, root: scope.root, media_types: scope.media_types })),
  });
}

function fetchFilePath(config: import('@nb-corp/nb-search').CanonicalConfig, source: FetchFileAdmission['source']): string {
  const scope = config.fetch.file_scopes.find((candidate) => candidate.id === source.scope);
  if (scope === undefined) throw new Error2(ErrorCodes.REQUEST_INVALID, 'FETCH_SCOPE_NOT_FOUND: the selected file scope is not configured.');
  const root = resolve(scope.root);
  const path = resolve(root, source.path);
  const inside = relative(root, path);
  if (isAbsolute(source.path) || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) throw new Error2(ErrorCodes.REQUEST_INVALID, 'FETCH_FILE_BLOCKED: file path must remain relative to its configured scope.');
  return path;
}

const CREDENTIAL_MISMATCH_HINT_CODES = new Set([
  'LANE_NOT_CONFIGURED',
  'PRESET_UNAVAILABLE',
  'DEFAULT_NOT_CONFIGURED',
  'FETCH_DEFAULT_NOT_CONFIGURED',
  'FETCH_CHAIN_UNAVAILABLE',
  'PIPELINE_NOT_CONFIGURED',
  'NO_AVAILABLE_PIPELINE',
]);

function managedCredentialMismatchIssues(issues: readonly string[] | undefined): string[] {
  if (issues === undefined) return [];
  return issues.filter((issue) => issue.startsWith('MANAGED_CREDENTIALS_MISMATCH:'));
}

function mergeIssues(base: readonly string[], extra: readonly string[]): string[] {
  const merged = new Set(base);
  for (const issue of extra) merged.add(issue);
  return [...merged];
}

function withManagedCredentialMismatchHint<T extends object>(
  envelope: T,
  issues: readonly string[] | undefined,
): T {
  if (!('error' in envelope)) return envelope;
  const err = (envelope as { readonly error?: { readonly code?: unknown; readonly message?: unknown } }).error;
  if (err === undefined || typeof err.code !== 'string' || typeof err.message !== 'string') return envelope;
  if (!CREDENTIAL_MISMATCH_HINT_CODES.has(err.code)) {
    return envelope;
  }
  const hint = formatManagedCredentialMismatchHint(issues);
  if (hint.length === 0 || err.message.includes(hint)) return envelope;
  return {
    ...envelope,
    error: {
      ...err,
      message: `${err.message} ${hint}`,
    },
  };
}

function configurationError(status: NbSearchConfigSourceStatus): Error2 {
  return new Error2(ErrorCodes.CONFIG_INVALID, `nb-search configuration unavailable (${status.issues.join(', ')}). Check the selected configuration source and retry.`);
}

function serializeProviderMetadata(): NonNullable<NbSearchCapabilities['providers']['metadata']> {
  return listProviderMetadata().map((entry) => ({
    ...entry,
    supported_auth_modes: [...entry.supported_auth_modes],
  }));
}

function unavailableCapabilities(status: NbSearchConfigSourceStatus): NbSearchCapabilities {
  return {
    config_source: status,
    schema_version: '3.0',
    revision: 'unavailable',
    providers: { descriptors: [], instances: [], metadata: serializeProviderMetadata() },
    ...(status.warnings !== undefined && status.warnings.length > 0 ? { warnings: status.warnings } : {}),
    search: { lanes: [], presets: [], limits: { max_queries: 0, max_results: 0, max_timeout_ms: 0, max_inline_bytes: 0 } },
    fetch: {
      default_representation: 'markdown', inputs: [], chains: [], pipelines: [],
      limits: { max_source_bytes: 0, max_response_bytes: 0, max_content_chars: 0, max_redirects: 0, max_timeout_ms: 0, max_inline_bytes: 0 },
    },
    jobs: { result_ttl_seconds: 0, cancel_supported: true },
  };
}

function searchReadiness(capabilities: NbSearchCapabilities): NbSearchReadiness {
  const mismatchIssues = managedCredentialMismatchIssues(capabilities.config_source?.issues);
  const selection = capabilities.search.default_lane;
  if (selection === undefined) {
    return { configured: false, available: false, issues: mergeIssues(['DEFAULT_NOT_CONFIGURED'], mismatchIssues) };
  }
  const lane = capabilities.search.lanes.find((candidate) => candidate.id === selection);
  const issues = lane?.issues.map((issue) => issue.code) ?? ['LANE_NOT_REGISTERED'];
  const available = lane?.availability === 'ready' && lane.execution_modes.includes('sync');
  return {
    configured: true,
    available,
    selection,
    issues: available ? issues : mergeIssues(issues, mismatchIssues),
  };
}

function fetchReadiness(capabilities: NbSearchCapabilities): NbSearchReadiness {
  const mismatchIssues = managedCredentialMismatchIssues(capabilities.config_source?.issues);
  const chain = capabilities.fetch.chains.find(
    (candidate) => candidate.input_kind === 'url' && candidate.representation === 'markdown',
  );
  if (chain === undefined) {
    return { configured: false, available: false, issues: mergeIssues(['FETCH_DEFAULT_NOT_CONFIGURED'], mismatchIssues) };
  }
  const pipelines = chain.pipelines.map((id) =>
    capabilities.fetch.pipelines.find((candidate) => candidate.id === id),
  );
  const issues = pipelines.flatMap(
    (pipeline) => pipeline?.issues.map((issue) => issue.code) ?? ['LANE_NOT_REGISTERED'],
  );
  const available = pipelines.some(
    (pipeline) => pipeline?.availability === 'ready' && pipeline.execution_modes.includes('sync'),
  );
  return {
    configured: true,
    available,
    selection: chain.pipelines.join(' -> '),
    issues: available ? issues : mergeIssues([...issues, 'FETCH_CHAIN_UNAVAILABLE'], mismatchIssues),
  };
}

registerScopedService(
  LifecycleScope.App,
  INbSearchService,
  NbSearchService,
  ScopeActivation.OnScopeCreated,
  'nbSearch',
);
