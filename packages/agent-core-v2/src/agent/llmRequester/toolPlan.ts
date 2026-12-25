import { createHash } from 'node:crypto';
import {
  buildNativeToolRequestPlan,
  compileNativeToolDescriptors,
  extractNativeToolSlotPolicyMetadata,
  isNativeToolProtocol,
  type NativeToolDescriptor,
  type NativeToolsConfig,
  type NativeToolRequestPlan,
} from '#/kosong/protocol/nativeTools';
import type { ToolChoice } from '#/kosong/contract/provider';
import type { Tool } from '#/kosong/contract/tool';

/** Unified per-turn tool plan combining admitted native descriptors with surviving local tools. */
export interface ToolPlan {
  readonly localTools: readonly Tool[];
  readonly nativePlan?: NativeToolRequestPlan;
  readonly suppressedLocalToolNames: readonly string[];
  readonly digest: string;
}

/** Input parameters for resolving a turn's native and local tool plan. */
export interface ResolveToolPlanOptions {
  readonly protocol: string | undefined;
  readonly modelNativeTools?: NativeToolsConfig;
  readonly legacyRequestParamsTools?: readonly Readonly<Record<string, unknown>>[];
  readonly localTools: readonly Tool[];
  readonly requireTextOnly?: boolean;
  readonly isReadonlyCompaction?: boolean;
  readonly toolChoice?: ToolChoice;
  readonly admitNativeToolDescriptor?: (descriptor: NativeToolDescriptor) => NativeToolDescriptor | undefined;
}

function resolveLocalSuppression(
  descriptors: readonly NativeToolDescriptor[],
  localTools: readonly Tool[],
): { readonly effectiveLocalTools: readonly Tool[]; readonly suppressedLocalToolNames: readonly string[] } {
  if (descriptors.some((descriptor) => descriptor.localPolicy === 'exclusive_native')) {
    return {
      effectiveLocalTools: [],
      suppressedLocalToolNames: [...new Set(localTools.map((tool) => tool.name))],
    };
  }

  const suppressKeys = new Set<string>();
  const reportedNames = new Map<string, string>();
  const markSuppress = (name: string): void => {
    const key = name.toLowerCase();
    suppressKeys.add(key);
    if (!reportedNames.has(key)) reportedNames.set(key, name);
  };

  for (const descriptor of descriptors) {
    if (descriptor.localPolicy === 'replace') {
      const names = descriptor.explicitConflictNames.length > 0
        ? descriptor.explicitConflictNames
        : descriptor.defaultConflictNames;
      for (const name of names) markSuppress(name);
      continue;
    }
    if (descriptor.localPolicy === 'coexist') {
      for (const name of descriptor.explicitConflictNames) markSuppress(name);
      const wireNames = new Set(
        [descriptor.rawName, descriptor.rawType]
          .filter((value): value is string => typeof value === 'string' && value.length > 0)
          .map((value) => value.toLowerCase()),
      );
      for (const tool of localTools) {
        if (wireNames.has(tool.name.toLowerCase())) markSuppress(tool.name);
      }
    }
  }

  const effectiveLocalTools = suppressKeys.size === 0
    ? localTools
    : localTools.filter((tool) => !suppressKeys.has(tool.name.toLowerCase()));
  for (const tool of localTools) {
    if (suppressKeys.has(tool.name.toLowerCase())) markSuppress(tool.name);
  }
  return { effectiveLocalTools, suppressedLocalToolNames: [...reportedNames.values()] };
}

function stableSerialize(value: unknown): string {
  if (value === undefined || value === null || typeof value === 'number' || typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value ?? null) ?? 'null';
  }
  if (typeof value !== 'object') return JSON.stringify(typeof value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableSerialize(item)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .toSorted(([left], [right]) => left.localeCompare(right));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableSerialize(item)}`).join(',')}}`;
}

/** Computes a deterministic digest over effective local tools and the native request plan. */
export function computeToolPlanDigest(
  localTools: readonly Tool[],
  nativePlan: NativeToolRequestPlan | undefined,
): string {
  return createHash('sha256').update(stableSerialize({ localTools, nativePlan: nativePlan ?? null })).digest('hex');
}

/** Resolves the unified native + local tool plan for one turn under protocol, text-only, and local-policy rules. */
export function resolveToolPlan(options: ResolveToolPlanOptions): ToolPlan {
  const {
    protocol,
    modelNativeTools,
    legacyRequestParamsTools,
    localTools,
    requireTextOnly = false,
    isReadonlyCompaction = false,
    toolChoice,
  } = options;

  let effectiveLocalTools: readonly Tool[];
  let nativePlan: NativeToolRequestPlan | undefined;
  let suppressedLocalToolNames: readonly string[];
  const nativeProtocol = isNativeToolProtocol(protocol) ? protocol : undefined;
  const meta = nativeProtocol !== undefined
    ? extractNativeToolSlotPolicyMetadata(nativeProtocol, modelNativeTools)
    : undefined;

  if (requireTextOnly || isReadonlyCompaction || toolChoice === 'none' || nativeProtocol === undefined || meta === undefined) {
    effectiveLocalTools = requireTextOnly ? [] : localTools;
    nativePlan = nativeProtocol !== undefined && meta !== undefined && meta.hasExplicitMetadata
      ? buildNativeToolRequestPlan(nativeProtocol, [], meta.replayScopeHeaders, {
          maxPauseTurns: meta.maxPauseTurns,
          summaryLimits: meta.summaryLimits,
        })
      : undefined;
    suppressedLocalToolNames = [];
  } else {
    const admit = options.admitNativeToolDescriptor;
    const descriptors = compileNativeToolDescriptors(nativeProtocol, modelNativeTools, legacyRequestParamsTools)
      .map((descriptor) => (admit !== undefined ? admit(descriptor) : descriptor))
      .filter((descriptor): descriptor is NativeToolDescriptor => descriptor !== undefined);
    const suppression = resolveLocalSuppression(descriptors, localTools);
    effectiveLocalTools = suppression.effectiveLocalTools;
    suppressedLocalToolNames = suppression.suppressedLocalToolNames;
    const finalDescriptors = effectiveLocalTools.length > 0
      ? descriptors.filter((descriptor) => descriptor.localPolicy !== 'skip_when_client_tools_present')
      : descriptors;
    nativePlan = finalDescriptors.length > 0 || meta.hasExplicitMetadata
      ? buildNativeToolRequestPlan(nativeProtocol, finalDescriptors, meta.replayScopeHeaders, {
          maxPauseTurns: meta.maxPauseTurns,
          summaryLimits: meta.summaryLimits,
        })
      : undefined;
  }

  return {
    localTools: effectiveLocalTools,
    nativePlan,
    suppressedLocalToolNames,
    digest: computeToolPlanDigest(effectiveLocalTools, nativePlan),
  };
}
