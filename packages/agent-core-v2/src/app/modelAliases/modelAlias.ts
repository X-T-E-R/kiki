import type {
  CreateModelAliasRequest,
  CreateModelRoutingScriptRequest,
  DeleteModelAliasResponse,
  DeleteModelRoutingScriptResponse,
  EffortMismatchPolicy,
  ModelAliasCatalogItem,
  ModelAliasEntity,
  ModelAliasStrategy,
  ModelBindingEffortSource,
  ModelRoutingScriptEntity,
  ModelSwitchMode,
  ModelSwitchOverflowMode,
  PatchModelAliasRequest,
  PatchModelRoutingScriptRequest,
} from '@kiki/protocol';

import { createDecorator, type ServiceIdentifier } from '#/_base/di/instantiation';
import type { ThinkingEffort } from '#/kosong/contract/provider';

import type { ModelAliasConfig, ModelRoutingScriptConfig } from './configSection';

export interface ModelAliasAdmissionContext {
  readonly sessionId?: string;
  readonly agentId?: string;
  readonly callerKind?: string;
  readonly currentModel?: string;
  readonly estimatedTokens?: number;
  readonly hasMedia?: boolean;
}

export interface ResolveModelAliasOptions {
  readonly requestedEffort?: string | null;
  readonly effortSource?: ModelBindingEffortSource;
  readonly signal?: AbortSignal;
}

export interface ResolvedModelAlias {
  readonly aliasName: string;
  readonly revision: string;
  readonly strategy: ModelAliasStrategy;
  readonly switchMode?: ModelSwitchMode;
  readonly overflowMode?: ModelSwitchOverflowMode;
  readonly effortMismatch?: EffortMismatchPolicy;
  readonly concreteModel: string;
  readonly thinkingEffort: ThinkingEffort;
  readonly targetThinkingEffort?: string;
  readonly requestedEffort?: string | null;
  readonly effortSource: ModelBindingEffortSource;
  readonly reason?: string;
}

export interface IModelAliasService {
  readonly _serviceBrand: undefined;

  has(name: string): boolean;
  get(name: string): ModelAliasConfig | undefined;
  revisionOfAlias(name: string): string | undefined;
  list(): readonly ModelAliasEntity[];
  listCatalog(): readonly ModelAliasCatalogItem[];
  getCatalogItem(name: string): ModelAliasCatalogItem | undefined;
  resolvePrimary(name: string, options?: ResolveModelAliasOptions): ResolvedModelAlias | undefined;
  resolveForAdmission(
    name: string,
    context: ModelAliasAdmissionContext,
    options?: ResolveModelAliasOptions,
  ): Promise<ResolvedModelAlias | undefined>;

  createAlias(input: CreateModelAliasRequest): Promise<ModelAliasEntity>;
  updateAlias(name: string, patch: PatchModelAliasRequest): Promise<ModelAliasEntity>;
  deleteAlias(name: string): Promise<DeleteModelAliasResponse>;

  listScripts(): readonly ModelRoutingScriptEntity[];
  getScript(id: string): ModelRoutingScriptEntity | undefined;
  getScriptConfig(id: string): ModelRoutingScriptConfig | undefined;
  createScript(input: CreateModelRoutingScriptRequest): Promise<ModelRoutingScriptEntity>;
  updateScript(id: string, patch: PatchModelRoutingScriptRequest): Promise<ModelRoutingScriptEntity>;
  deleteScript(id: string): Promise<DeleteModelRoutingScriptResponse>;
}

export const IModelAliasService: ServiceIdentifier<IModelAliasService> =
  createDecorator<IModelAliasService>('modelAliasService');
