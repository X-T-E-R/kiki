import type { ProviderConfig } from '#/kosong/provider/provider';

/** Minimal model reference carrying provider binding fields for trust-tier resolution. */
export interface TrustTierModelRef {
  readonly providerId?: string;
  readonly provider?: string;
}

/** Supported provider trust tiers aligned with Axon gateway `settings.trust_tier`. */
export const PROVIDER_TRUST_TIERS = [
  'trusted_paid',
  'shared_lab',
  'untrusted_ephemeral',
] as const;

/** Trust tier declared on a `[providers.*]` configuration entry. */
export type ProviderTrustTier = (typeof PROVIDER_TRUST_TIERS)[number];

/** Default trust tier applied when a provider omits `trust_tier`. */
export const DEFAULT_PROVIDER_TRUST_TIER: ProviderTrustTier = 'trusted_paid';

const FAIL_CLOSED_TRUST_TIER: ProviderTrustTier = 'untrusted_ephemeral';

/** Honest notice emitted when switching an active conversation in place to an untrusted tier. */
export const UNTRUSTED_MODEL_SWITCH_NOTICE =
  'Switched to an untrusted_ephemeral model; earlier messages in this session remain in context. Start a new session for full isolation. Branches can inherit recent turns or a summary, along with notes and todos.';

const TRUST_TIER_RISK: Readonly<Record<ProviderTrustTier, number>> = {
  trusted_paid: 0,
  shared_lab: 1,
  untrusted_ephemeral: 2,
};

/** Model lookup surface accepted by pure trust-tier helpers. */
export type TrustTierModelSource =
  | {
      get(id: string): TrustTierModelRef | undefined;
      resolveId?(id: string): string | undefined;
    }
  | Readonly<Record<string, TrustTierModelRef | undefined>>;

/** Provider lookup surface accepted by pure trust-tier helpers. */
export type TrustTierProviderSource =
  | {
      get(name: string): Pick<ProviderConfig, 'trustTier'> | undefined;
      getDefaultProvider?(): string | undefined;
    }
  | Readonly<Record<string, Pick<ProviderConfig, 'trustTier'> | undefined>>;

/** Returns true only when `tier` activates untrusted-ephemeral isolation. */
export function isUntrustedTrustTier(tier: ProviderTrustTier | undefined): boolean {
  return tier === 'untrusted_ephemeral';
}

/** Returns the more restrictive (higher-risk) of two trust tiers. */
export function moreRestrictiveTrustTier(
  left: ProviderTrustTier,
  right: ProviderTrustTier,
): ProviderTrustTier {
  return TRUST_TIER_RISK[left] >= TRUST_TIER_RISK[right] ? left : right;
}

/** Resolves a model alias to its provider's declared `trust_tier`, defaulting to `'trusted_paid'` when omitted and failing closed to `'untrusted_ephemeral'` when a non-empty alias cannot be resolved. */
export function resolveTrustTier(
  modelAlias: string | undefined,
  models: TrustTierModelSource | undefined,
  providers: TrustTierProviderSource | undefined,
  defaultProvider?: string,
): ProviderTrustTier {
  if (modelAlias === undefined || modelAlias.trim().length === 0) {
    return DEFAULT_PROVIDER_TRUST_TIER;
  }
  if (models === undefined || providers === undefined) {
    return FAIL_CLOSED_TRUST_TIER;
  }
  try {
    const record = lookupModel(models, modelAlias);
    if (record === undefined) return FAIL_CLOSED_TRUST_TIER;
    const resolvedDefaultProvider = defaultProvider ?? (hasProviderGetter(providers) ? providers.getDefaultProvider?.() : undefined);
    const providerId = record.providerId ?? record.provider ?? resolvedDefaultProvider;
    if (providerId === undefined || providerId.trim().length === 0) return FAIL_CLOSED_TRUST_TIER;
    const provider = lookupProvider(providers, providerId);
    if (provider === undefined) return FAIL_CLOSED_TRUST_TIER;
    if (provider.trustTier === undefined) return DEFAULT_PROVIDER_TRUST_TIER;
    return isProviderTrustTier(provider.trustTier) ? provider.trustTier : FAIL_CLOSED_TRUST_TIER;
  } catch {
    return FAIL_CLOSED_TRUST_TIER;
  }
}

/** Resolves an agent's effective trust tier with downward ancestor floor inheritance and fail-closed lookup semantics. */
export function resolveEffectiveTrustTier(input: {
  readonly modelAlias?: string;
  readonly models?: TrustTierModelSource;
  readonly providers?: TrustTierProviderSource;
  readonly defaultProvider?: string;
  readonly parentTier?: ProviderTrustTier;
  readonly ancestorModelAliases?: readonly (string | undefined)[];
}): ProviderTrustTier {
  let effective = resolveTrustTier(
    input.modelAlias,
    input.models,
    input.providers,
    input.defaultProvider,
  );
  if (input.parentTier !== undefined) {
    effective = moreRestrictiveTrustTier(effective, input.parentTier);
  }
  if (input.ancestorModelAliases !== undefined) {
    for (const ancestorAlias of input.ancestorModelAliases) {
      if (effective === 'untrusted_ephemeral') break;
      const ancestorTier = resolveTrustTier(
        ancestorAlias,
        input.models,
        input.providers,
        input.defaultProvider,
      );
      effective = moreRestrictiveTrustTier(effective, ancestorTier);
    }
  }
  return effective;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isProviderTrustTier(value: unknown): value is ProviderTrustTier {
  return typeof value === 'string' && (PROVIDER_TRUST_TIERS as readonly string[]).includes(value);
}

function hasModelGetter(
  source: TrustTierModelSource,
): source is { get(id: string): TrustTierModelRef | undefined; resolveId?(id: string): string | undefined } {
  return typeof (source as { get?: unknown }).get === 'function';
}

function lookupModel(
  source: TrustTierModelSource,
  alias: string,
): TrustTierModelRef | undefined {
  if (hasModelGetter(source)) {
    const canonical = source.resolveId?.(alias) ?? alias;
    const primary = source.get(canonical);
    if (isPlainRecord(primary)) return primary;
    if (canonical === alias) return undefined;
    const fallback = source.get(alias);
    return isPlainRecord(fallback) ? fallback : undefined;
  }
  if (!Object.hasOwn(source, alias)) return undefined;
  const record = source[alias];
  return isPlainRecord(record) ? record : undefined;
}

function hasProviderGetter(
  source: TrustTierProviderSource,
): source is { get(name: string): Pick<ProviderConfig, 'trustTier'> | undefined; getDefaultProvider?(): string | undefined } {
  return typeof (source as { get?: unknown }).get === 'function';
}

function lookupProvider(
  source: TrustTierProviderSource,
  providerId: string,
): Pick<ProviderConfig, 'trustTier'> | undefined {
  if (hasProviderGetter(source)) {
    const provider = source.get(providerId);
    return isPlainRecord(provider) ? provider : undefined;
  }
  if (!Object.hasOwn(source, providerId)) return undefined;
  const provider = source[providerId];
  return isPlainRecord(provider) ? provider : undefined;
}
