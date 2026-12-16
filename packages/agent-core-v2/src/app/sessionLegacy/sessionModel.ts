import type { ExecutionBinding } from '@kiki/protocol';
import type { ProfileModelBinding } from '#/agent/profile/profileOps';
import type { IModelAliasService } from '#/app/modelAliases/modelAlias';
import type { IModelService } from '#/kosong/model/model';
import { effectiveModelConfig } from '#/kosong/model/modelAuth';

export function resolveEffectiveSessionModel(
  models: IModelService,
  binding: {
    readonly modelAlias?: string;
    readonly modelBinding?: ProfileModelBinding;
    readonly executorId?: string;
    readonly source?: 'wire' | 'metadata';
    readonly profileName?: string;
    readonly execution?: ExecutionBinding;
  },
  selected?: { readonly modelAlias?: string; readonly executor?: string },
  modelAliases?: Pick<IModelAliasService, 'resolvePrimary'>,
): { model: string | undefined; executorId: string; modelBinding?: ProfileModelBinding } {
  const placeholder = binding.source === 'metadata' && !binding.modelAlias && binding.profileName === undefined
    && binding.execution === undefined && binding.executorId === 'native';
  const executorId = (placeholder ? undefined : binding.executorId) ?? selected?.executor ?? 'native';
  const alias = binding.modelAlias || ((selected?.executor ?? 'native') === executorId ? selected?.modelAlias : undefined);
  if (executorId !== 'native') return { model: alias || undefined, executorId };
  const candidate = alias || models.getDefaultModel();
  if (candidate !== undefined && modelAliases !== undefined) {
    const resolved = modelAliases.resolvePrimary(candidate);
    if (resolved !== undefined) {
      return {
        model: resolved.concreteModel,
        executorId,
        modelBinding: binding.modelBinding ?? {
          kind: 'alias',
          ref: resolved.aliasName,
          revision: resolved.revision,
          requestedEffort: null,
          effortSource: resolved.targetThinkingEffort !== undefined ? 'target' : 'default',
        },
      };
    }
  }
  return {
    model: candidate ? models.resolveId(candidate) ?? candidate : undefined,
    executorId,
    ...(binding.modelBinding !== undefined ? { modelBinding: binding.modelBinding } : {}),
  };
}

function nonEmptyDisplayName(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** Resolves a human-friendly display name for a native model using overrides, catalog, and effective model config fallbacks. */
export function resolveModelDisplayName(
  models: Pick<IModelService, 'resolveId' | 'get' | 'getEffective'> | undefined,
  modelAlias: string | undefined,
  configured?: {
    readonly displayName?: string;
    readonly name?: string;
    readonly providerType?: string;
    readonly overrides?: { readonly displayName?: string };
  },
): string | null {
  const fromConfigured =
    nonEmptyDisplayName(configured?.overrides?.displayName) ??
    nonEmptyDisplayName(configured?.displayName);
  if (fromConfigured !== undefined) return fromConfigured;
  if (modelAlias !== undefined && modelAlias.length > 0 && models !== undefined) {
    const resolvedId = models.resolveId?.(modelAlias) ?? modelAlias;
    const record = models.getEffective?.(resolvedId) ?? models.get?.(resolvedId);
    if (record !== undefined) {
      const effective = effectiveModelConfig(record, configured?.providerType);
      const fromEffective =
        nonEmptyDisplayName(effective.displayName) ??
        nonEmptyDisplayName(configured?.name) ??
        nonEmptyDisplayName(effective.name) ??
        nonEmptyDisplayName(effective.model);
      if (fromEffective !== undefined) return fromEffective;
    }
  }
  return nonEmptyDisplayName(configured?.name) ?? null;
}
