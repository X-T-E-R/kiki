import { createHash, createHmac } from 'node:crypto';
import { z } from 'zod';
import { usageExportBucketDataSchema, usageExportQualitySchema, usageExportTokensSchema, type UsageExportBucketData, type UsageExportQuality, type UsageExportTokens } from '@kiki/protocol';
import type { IModelPricingService } from '../../pricing/modelPricingService';
import type { UsageExportSource } from '../usageAggregationService';

const PUBLIC_MODEL_PROTOCOL = /^[A-Za-z0-9._:/-]+$/;
const HEX_64 = /^[a-f0-9]{64}$/;
export const HALF_HOUR_MS = 1_800_000;
export const contributionSchema = z.object({
  start: z.number().int().nonnegative(), model_alias: z.string().max(8192), upstream_model_id: z.string().max(8192).nullable(),
  billing_model: z.string().min(1).max(160).regex(PUBLIC_MODEL_PROTOCOL).nullable().optional(),
  tokens: usageExportTokensSchema, quality: usageExportQualitySchema, cost: z.number().finite().nonnegative().nullable(), pricing_version: z.string().regex(HEX_64),
}).strict();
export type Contribution = z.infer<typeof contributionSchema>;
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype;
}
function isSafeCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
function isStrictStoredContribution(value: unknown): value is Contribution {
  if (!isPlainObject(value)) return false;
  const hasBilling = Object.hasOwn(value, 'billing_model');
  if (Object.keys(value).length !== (hasBilling ? 8 : 7)) return false;
  if (!isSafeCount(value['start'])) return false;
  if (typeof value['model_alias'] !== 'string' || value['model_alias'].length > 8192) return false;
  const upstream = value['upstream_model_id'];
  if (upstream !== null && (typeof upstream !== 'string' || upstream.length > 8192)) return false;
  if (hasBilling) {
    const billing = value['billing_model'];
    if (billing !== null && (typeof billing !== 'string' || billing.length === 0 || billing.length > 160 || !PUBLIC_MODEL_PROTOCOL.test(billing))) return false;
  }
  const cost = value['cost'];
  if (cost !== null && (typeof cost !== 'number' || !Number.isFinite(cost) || cost < 0)) return false;
  const pricingVersion = value['pricing_version'];
  if (typeof pricingVersion !== 'string' || pricingVersion.length !== 64 || !HEX_64.test(pricingVersion)) return false;
  const tokens = value['tokens'];
  if (!isPlainObject(tokens) || Object.keys(tokens).length !== 4) return false;
  if (!isSafeCount(tokens['input_other']) || !isSafeCount(tokens['input_cache_read']) || !isSafeCount(tokens['input_cache_creation']) || !isSafeCount(tokens['output'])) return false;
  const quality = value['quality'];
  if (!isPlainObject(quality) || Object.keys(quality).length !== 8) return false;
  return isSafeCount(quality['known_records'])
    && isSafeCount(quality['missing_records'])
    && isSafeCount(quality['legacy_zero_records'])
    && isSafeCount(quality['invalid_records'])
    && isSafeCount(quality['estimated_records'])
    && typeof quality['mapping_unknown'] === 'boolean'
    && typeof quality['price_unknown'] === 'boolean'
    && typeof quality['complete'] === 'boolean';
}
export function parseStoredContribution(value: unknown): Contribution {
  return isStrictStoredContribution(value) ? value : contributionSchema.parse(value);
}
export interface SourceContribution {
  readonly key: string;
  readonly workspaceId: string;
  readonly kind: UsageExportSource['kind'];
  readonly buckets: readonly Contribution[];
  readonly invalidRecords: number;
}
export function digest(value: unknown): string { return createHash('sha256').update(JSON.stringify(value)).digest('hex'); }
export function opaqueId(secret: string, value: string): string { return createHmac('sha256', secret).update(value).digest('hex'); }
const PUBLIC_MODEL_SEGMENT = /^[A-Za-z0-9._:-]+$/;
const VERSION = '\\d+(?:[.-]\\d{1,2}){0,2}';
const TIER = '[a-z]{2,12}';
const DATE_YYYYMMDD = '20\\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\\d|3[01])';
const DATE_MMDD = '(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\\d|3[01])';
const DATE_MM_DD = '(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\\d|3[01])';
const STD_SUFFIX = `(?:preview|lite|latest|high|medium|low|fast|highspeed|pro|mini|nano|flash|code|thinking|instruct|chat|reasoner|uncensored|beta|reasoning|non-reasoning|coder|max|turbo|plus|codex|lightning|luna|256k|\\d{1,3}b|${DATE_YYYYMMDD}|${DATE_MMDD}|${DATE_MM_DD})`;
const PUBLIC_MODEL_PATTERNS = [
  new RegExp(`^gpt-${VERSION}(?:-${TIER})?(?:-${STD_SUFFIX})*$`, 'i'),
  new RegExp(`^claude-${TIER}-${VERSION}(?:-${STD_SUFFIX})*$`, 'i'),
  new RegExp(`^gemini-${VERSION}-${TIER}(?:-${STD_SUFFIX})*$`, 'i'),
  new RegExp(`^(?:deepseek|glm)-[a-z]?${VERSION}(?:-${STD_SUFFIX})*$`, 'i'),
  new RegExp(`^kimi-(?:k${VERSION}|for-coding)(?:-${STD_SUFFIX})*$`, 'i'),
  new RegExp(`^k[23](?:\\.\\d{1,2})?(?:-${STD_SUFFIX})*$`, 'i'),
  new RegExp(`^swe-${VERSION}(?:-${STD_SUFFIX})*$`, 'i'),
  new RegExp(`^MiniMax-M${VERSION}(?:-${STD_SUFFIX})*$`, 'i'),
  new RegExp(`^(?:Qwen\\/)?qwen${VERSION}(?:-${STD_SUFFIX})*$`, 'i'),
  new RegExp(`^grok-${VERSION}(?:-${STD_SUFFIX})*$`, 'i'),
];
export const PUBLIC_MODEL_RULES_REVISION = digest(PUBLIC_MODEL_PATTERNS.map((pattern) => `${pattern.source}/${pattern.flags}`));
function matchesPublicModel(candidate: string): boolean {
  return candidate.length > 0 && candidate.length <= 160 && PUBLIC_MODEL_PROTOCOL.test(candidate) && PUBLIC_MODEL_PATTERNS.some((pattern) => pattern.test(candidate));
}
export function normalizePublicModel(model: string): string | undefined {
  if (!model.includes('/')) return matchesPublicModel(model) ? model : undefined;
  const segments = model.split('/');
  if (segments.some((segment) => segment.length === 0 || segment === '.' || segment === '..' || !PUBLIC_MODEL_SEGMENT.test(segment))) return undefined;
  if (matchesPublicModel(model)) return model;
  const last = segments.at(-1)!;
  const previous = segments.at(-2);
  if (previous !== undefined) {
    const qualified = `${previous}/${last}`;
    if (matchesPublicModel(qualified)) return qualified;
  }
  return matchesPublicModel(last) ? last : undefined;
}
export function protocolPublicModel(model: string): string | undefined {
  return model.length > 0 && model.length <= 160 && PUBLIC_MODEL_PROTOCOL.test(model) ? model : undefined;
}
export function contributionPublicModel(bucket: Contribution, identitySecret: string): { model: string; mapped: boolean } {
  const explicit = bucket.billing_model ?? undefined;
  if (explicit !== undefined) return { model: explicit, mapped: true };
  const canonical = normalizePublicModel(bucket.upstream_model_id ?? bucket.model_alias);
  if (canonical !== undefined) return { model: canonical, mapped: true };
  const raw = bucket.upstream_model_id ?? bucket.model_alias;
  return { model: `custom-${opaqueId(identitySecret, `model\0${raw}`).slice(0, 32)}`, mapped: false };
}
function configuredBilling(pricing: IModelPricingService, alias: string, model: string): { key: string; name: string } | undefined {
  for (const key of alias === model ? [model] : [alias, model]) {
    const name = pricing.billingName?.(key);
    if (name !== undefined) return { key, name };
  }
  return undefined;
}
function explicitPublicModel(pricing: IModelPricingService, name: string): string | undefined {
  const derived = pricing.publicBillingName?.(name);
  if (derived !== undefined) { const published = protocolPublicModel(derived); if (published !== undefined) return published; }
  return protocolPublicModel(name);
}
export function emptyTokens(): UsageExportTokens { return { input_other: 0, input_cache_read: 0, input_cache_creation: 0, output: 0 }; }
export function emptyQuality(): UsageExportQuality { return { known_records: 0, missing_records: 0, legacy_zero_records: 0, invalid_records: 0, estimated_records: 0, mapping_unknown: false, price_unknown: false, complete: true }; }
function addTokenCounts(target: UsageExportTokens, inputOther: number, cacheRead: number, cacheCreation: number, output: number): void {
  const nextInput = target.input_other + inputOther; const nextRead = target.input_cache_read + cacheRead;
  const nextCreation = target.input_cache_creation + cacheCreation; const nextOutput = target.output + output;
  if (!Number.isSafeInteger(nextInput) || !Number.isSafeInteger(nextRead) || !Number.isSafeInteger(nextCreation) || !Number.isSafeInteger(nextOutput)) throw new Error('unsafe-token-sum');
  if (!Number.isSafeInteger(nextInput + nextRead + nextCreation + nextOutput)) throw new Error('unsafe-token-total');
  target.input_other = nextInput; target.input_cache_read = nextRead; target.input_cache_creation = nextCreation; target.output = nextOutput;
}
export function addTokens(target: UsageExportTokens, tokens: UsageExportTokens): void {
  addTokenCounts(target, tokens.input_other, tokens.input_cache_read, tokens.input_cache_creation, tokens.output);
}
export function addQuality(target: UsageExportQuality, quality: UsageExportQuality): void {
  for (const key of ['known_records', 'missing_records', 'legacy_zero_records', 'invalid_records', 'estimated_records'] as const) target[key] += quality[key];
  target.mapping_unknown ||= quality.mapping_unknown; target.price_unknown ||= quality.price_unknown; target.complete &&= quality.complete;
}
function resolvePrice(pricing: IModelPricingService, explicitKey: string | undefined, upstream: string | null, recordModel: string): { model: string; price: ReturnType<IModelPricingService['resolve']> } {
  if (explicitKey !== undefined) return { model: explicitKey, price: pricing.resolve(explicitKey) };
  if (upstream !== null) {
    const direct = pricing.resolve(upstream);
    if (direct !== undefined) return { model: upstream, price: direct };
    const normalized = normalizePublicModel(upstream);
    if (normalized !== undefined && normalized !== upstream) {
      const matched = pricing.resolve(normalized);
      if (matched !== undefined) return { model: normalized, price: matched };
    }
    return { model: upstream, price: undefined };
  }
  const direct = pricing.resolve(recordModel);
  if (direct !== undefined) return { model: recordModel, price: direct };
  const normalized = normalizePublicModel(recordModel);
  if (normalized !== undefined && normalized !== recordModel) {
    const matched = pricing.resolve(normalized);
    if (matched !== undefined) return { model: normalized, price: matched };
    return { model: normalized, price: undefined };
  }
  return { model: recordModel, price: undefined };
}
export function projectSource(source: UsageExportSource, pricing: IModelPricingService): SourceContribution {
  const buckets = new Map<string, Contribution>(); let invalidRecords = 0;
  const priceCache = new Map<string, ReturnType<typeof resolvePrice>>();
  for (const record of source.records) {
    if (!Number.isSafeInteger(record.time) || record.time < 0 || record.time > 8_640_000_000_000_000 || typeof record.model !== 'string' || record.model.length > 8192) { invalidRecords++; continue; }
    const start = Math.floor(record.time / HALF_HOUR_MS) * HALF_HOUR_MS;
    const alias = record.modelAlias ?? record.model;
    const upstream = record.upstreamModelId ?? null;
    const key = JSON.stringify([start, alias, upstream]);
    let bucket = buckets.get(key);
    const explicit = configuredBilling(pricing, alias, record.model);
    const priceCacheKey = JSON.stringify([explicit?.key ?? null, upstream, record.model]);
    let resolvedPrice = priceCache.get(priceCacheKey);
    if (resolvedPrice === undefined) {
      resolvedPrice = resolvePrice(pricing, explicit?.key, upstream, record.model);
      priceCache.set(priceCacheKey, resolvedPrice);
    }
    const priceModel = resolvedPrice.model;
    const billingModel = explicit === undefined ? undefined : explicitPublicModel(pricing, explicit.name);
    if (bucket === undefined) {
      const price = resolvedPrice.price;
      const pricingVersion = digest(price === undefined ? { unknown: true } : { model: price.catalogModel, prices: price.prices, currency: price.currency ?? 'USD' });
      bucket = { start, model_alias: alias, upstream_model_id: upstream, ...(billingModel === undefined ? {} : { billing_model: billingModel }), tokens: emptyTokens(), quality: emptyQuality(), cost: 0, pricing_version: pricingVersion }; buckets.set(key, bucket);
    }
    const input = record.usage?.inputOther; const read = record.usage?.inputCacheRead;
    const creation = record.usage?.inputCacheCreation; const output = record.usage?.output;
    if (record.invalid || !Number.isSafeInteger(input) || input < 0 || !Number.isSafeInteger(read) || read < 0 || !Number.isSafeInteger(creation) || creation < 0 || !Number.isSafeInteger(output) || output < 0 || !Number.isSafeInteger(input + read + creation + output)) {
      bucket.quality.invalid_records++; bucket.quality.complete = false; bucket.quality.price_unknown = true; bucket.cost = null; invalidRecords++; continue;
    }
    addTokenCounts(bucket.tokens, input, read, creation, output);
    const legacy = record.usageKnown === undefined && input === 0 && read === 0 && creation === 0 && output === 0;
    if (record.usageKnown === false) bucket.quality.missing_records++;
    else if (legacy) bucket.quality.legacy_zero_records++;
    else bucket.quality.known_records++;
    const cost = record.usageKnown === false || legacy ? undefined : pricing.calculate(priceModel, record.usage);
    if (cost === undefined || !Number.isFinite(cost) || cost < 0) { bucket.cost = null; bucket.quality.price_unknown = true; }
    else if (bucket.cost !== null) bucket.cost += cost;
  }
  return { key: source.key, workspaceId: source.workspaceId, kind: source.kind, buckets: [...buckets.values()].map((v) => parseStoredContribution(v)), invalidRecords };
}
export function publicBucket(contributions: readonly Contribution[], identitySecret: string): UsageExportBucketData {
  const first = contributions[0]; if (first === undefined) throw new Error('empty-contribution');
  const named = contributionPublicModel(first, identitySecret);
  const tokens = emptyTokens(); const quality = emptyQuality(); let cost: number | null = 0;
  const prices = new Set<string>();
  for (const contribution of contributions) {
    addTokens(tokens, contribution.tokens); addQuality(quality, contribution.quality); prices.add(contribution.pricing_version);
    if (contribution.cost === null) cost = null; else if (cost !== null) cost += contribution.cost;
  }
  quality.mapping_unknown = !named.mapped;
  return usageExportBucketDataSchema.parse({ start_at: new Date(first.start).toISOString(), end_at: new Date(first.start + HALF_HOUR_MS).toISOString(), source: 'kiki', model: named.model, mapping_version: 'kiki-public-model-v1', tokens, quality, cost: { usd_estimated: cost, currency: 'USD', source: 'kiki-local-estimate', pricing_version: digest([...prices].toSorted()) } });
}
