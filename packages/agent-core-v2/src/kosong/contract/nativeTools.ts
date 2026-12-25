/** Opaque L0 carrier for a persisted cross-model native tool fact (typed by @kiki/protocol at L1+). */
export type NativeFactEnvelope = object;

/** Opaque L0 carrier for upstream server-side tool invocation counts (typed by @kiki/protocol at L1+). */
export type NativeServerToolUsageEnvelope = object;

/** Opaque L0 carrier for an aggregated per-turn native tool request plan (typed by @kiki/protocol at L1+). */
export type NativeToolRequestPlanEnvelope = object;

/** Same-origin replay state attached to a persisted assistant message. */
export interface MessageNativeReplay {
  readonly protocol: string;
  readonly origin: string;
  readonly contentDigest: string;
  readonly items: readonly Readonly<Record<string, unknown>>[];
}

/** Dual-layer persisted native tool record on a Message: portable facts + same-origin replay. */
export interface MessageNative<TFact extends object = NativeFactEnvelope> {
  readonly facts: readonly TFact[];
  readonly replay?: MessageNativeReplay;
}

/** Input passed to NativeMediaMaterializer when an adapter persists native-generated image/audio bytes. */
export interface NativeMediaMaterializeInput {
  readonly data: Uint8Array;
  readonly mimeType: string;
  readonly name?: string;
  readonly providerItemId?: string;
  readonly signal?: AbortSignal;
}

/** Result returned by NativeMediaMaterializer with a Kiki session media reference. */
export interface NativeMediaMaterialized {
  readonly fileId: string;
  readonly url: string;
  readonly mimeType: string;
  readonly size: number;
  readonly name?: string;
  readonly providerItemId?: string;
}

/** Alias for a materialized native image media reference. */
export type NativeMaterializedImage = NativeMediaMaterialized;

/** Optional callback injected by the agent layer so provider adapters can persist native-generated media. */
export type NativeMediaMaterializer = (
  input: NativeMediaMaterializeInput,
) => Promise<NativeMediaMaterialized>;
