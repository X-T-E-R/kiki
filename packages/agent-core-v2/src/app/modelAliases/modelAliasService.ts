import { createHash } from 'node:crypto';

import {
  createModelAliasRequestSchema,
  createModelRoutingScriptRequestSchema,
  patchModelAliasRequestSchema,
  patchModelRoutingScriptRequestSchema,
  type CreateModelAliasRequest,
  type CreateModelRoutingScriptRequest,
  type DeleteModelAliasResponse,
  type DeleteModelRoutingScriptResponse,
  type ModelAliasCatalogItem,
  type ModelAliasCatalogTarget,
  type ModelAliasEntity,
  type ModelBindingEffortSource,
  type ModelRoutingScriptEntity,
  type PatchModelAliasRequest,
  type PatchModelRoutingScriptRequest,
} from '@kiki/protocol';

import { Disposable } from '#/_base/di/lifecycle';
import { ref, type LiveRef } from '#/_base/di/instantiation';
import { registerScopedService, ScopeActivation } from '#/_base/di/scope';
import { ILogService } from '#/_base/log/log';
import { IAgentProfileRegistry } from '#/app/agentProfileCatalog/agentProfileRegistry';
import { ConfigTarget, IConfigService } from '#/app/config/config';
import { MODEL_SWITCH_SECTION, type ModelSwitchPreferencesConfig } from '#/app/modelSwitchPreferences/configSection';
import { LifecycleScope } from '#/app/scopes';
import { Error2, ErrorCodes } from '#/errors';
import { IModelCatalog, modelCapabilityNames } from '#/kosong/model/catalog';
import { IModelService } from '#/kosong/model/model';
import { resolveThinkingEffortNearestForModel } from '#/kosong/model/thinking';
import { IHostProcessService } from '#/os/interface/hostProcess';

import {
  MODEL_ALIASES_SECTION,
  MODEL_ROUTING_SCRIPTS_SECTION,
  ModelAliasConfigSchema,
  ModelAliasesSectionSchema,
  ModelRoutingScriptConfigSchema,
  type ModelAliasConfig,
  type ModelAliasesSection,
  type ModelRoutingScriptConfig,
  type ModelRoutingScriptsSection,
} from './configSection';
import {
  IModelAliasService,
  type ModelAliasAdmissionContext,
  type ResolvedModelAlias,
  type ResolveModelAliasOptions,
} from './modelAlias';
import {
  runModelRoutingScript,
  type ModelRoutingScriptTargetPayload,
} from './routingScriptRunner';

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries: string[] = [];
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (entry === undefined) continue;
      entries.push(`${JSON.stringify(key)}:${canonicalJson(entry)}`);
    }
    return `{${entries.toSorted().join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function revisionOf(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex').slice(0, 16);
}

function toAliasEntity(name: string, entry: ModelAliasConfig): ModelAliasEntity {
  return {
    name,
    strategy: entry.strategy,
    ...(entry.script !== undefined ? { script: entry.script } : {}),
    ...(entry.switchMode !== undefined ? { switch_mode: entry.switchMode } : {}),
    ...(entry.overflowMode !== undefined ? { overflow_mode: entry.overflowMode } : {}),
    ...(entry.effortMismatch !== undefined ? { effort_mismatch: entry.effortMismatch } : {}),
    targets: entry.targets.map((target) => ({
      model: target.model,
      ...(target.thinkingEffort !== undefined ? { thinking_effort: target.thinkingEffort } : {}),
    })),
    revision: revisionOf(entry),
  };
}

function toScriptEntity(id: string, entry: ModelRoutingScriptConfig): ModelRoutingScriptEntity {
  return {
    id,
    command: entry.command,
    ...(entry.args !== undefined ? { args: [...entry.args] } : {}),
    ...(entry.cwd !== undefined ? { cwd: entry.cwd } : {}),
    ...(entry.timeoutMs !== undefined ? { timeout_ms: entry.timeoutMs } : {}),
    ...(entry.env !== undefined ? { env: { ...entry.env } } : {}),
    revision: revisionOf(entry),
  };
}

export class ModelAliasService extends Disposable implements IModelAliasService {
  declare readonly _serviceBrand: undefined;
  private writeChain: Promise<unknown> = Promise.resolve();

  constructor(
    @IConfigService private readonly config: IConfigService,
    @IModelService private readonly models: IModelService,
    @IModelCatalog private readonly modelCatalog: IModelCatalog,
    @ILogService private readonly log: ILogService,
    @ref(IHostProcessService) private readonly hostProcess: LiveRef<IHostProcessService>,
    @ref(IAgentProfileRegistry) private readonly profileRegistry: LiveRef<IAgentProfileRegistry>,
  ) {
    super();
  }

  private effectiveAliases(): ModelAliasesSection {
    return this.config.get<ModelAliasesSection>(MODEL_ALIASES_SECTION) ?? {};
  }

  private userAliases(): ModelAliasesSection {
    const raw = this.config.inspect<Record<string, unknown>>(MODEL_ALIASES_SECTION).userValue;
    if (raw === undefined || raw === null || typeof raw !== 'object') return {};
    const effective = this.effectiveAliases();
    const valid: ModelAliasesSection = {};
    for (const [key, entry] of Object.entries(raw)) {
      if (Object.hasOwn(effective, key)) {
        valid[key] = effective[key]!;
      } else {
        const parsed = ModelAliasConfigSchema.safeParse(entry);
        if (parsed.success) valid[key] = parsed.data;
      }
    }
    const crossCheck = ModelAliasesSectionSchema.safeParse(valid);
    if (crossCheck.success) return crossCheck.data;
    const pruned: ModelAliasesSection = {};
    for (const key of Object.keys(valid)) {
      if (Object.hasOwn(effective, key)) pruned[key] = effective[key]!;
    }
    return pruned;
  }

  private effectiveScripts(): ModelRoutingScriptsSection {
    return this.config.get<ModelRoutingScriptsSection>(MODEL_ROUTING_SCRIPTS_SECTION) ?? {};
  }

  private userScripts(): ModelRoutingScriptsSection {
    const raw = this.config.inspect<Record<string, unknown>>(MODEL_ROUTING_SCRIPTS_SECTION).userValue;
    if (raw === undefined || raw === null || typeof raw !== 'object') return {};
    const effective = this.effectiveScripts();
    const valid: ModelRoutingScriptsSection = {};
    for (const [key, entry] of Object.entries(raw)) {
      if (Object.hasOwn(effective, key)) {
        valid[key] = effective[key]!;
      } else {
        const parsed = ModelRoutingScriptConfigSchema.safeParse(entry);
        if (parsed.success) valid[key] = parsed.data;
      }
    }
    return valid;
  }

  private enqueueWrite<T>(work: () => Promise<T>): Promise<T> {
    const next = this.writeChain.then(work, work);
    this.writeChain = next.catch(() => {});
    return next;
  }

  has(name: string): boolean {
    const trimmed = name.trim();
    if (trimmed.length === 0) return false;
    return Object.hasOwn(this.effectiveAliases(), trimmed);
  }

  get(name: string): ModelAliasConfig | undefined {
    const trimmed = name.trim();
    if (trimmed.length === 0) return undefined;
    const aliases = this.effectiveAliases();
    return Object.hasOwn(aliases, trimmed) ? aliases[trimmed] : undefined;
  }

  revisionOfAlias(name: string): string | undefined {
    const entry = this.get(name);
    return entry === undefined ? undefined : revisionOf(entry);
  }

  list(): readonly ModelAliasEntity[] {
    return Object.entries(this.effectiveAliases())
      .toSorted(([left], [right]) => left.localeCompare(right))
      .map(([name, entry]) => toAliasEntity(name, entry));
  }

  listCatalog(): readonly ModelAliasCatalogItem[] {
    return Object.entries(this.effectiveAliases())
      .toSorted(([left], [right]) => left.localeCompare(right))
      .map(([name, entry]) => this.projectCatalogItem(name, entry));
  }

  getCatalogItem(name: string): ModelAliasCatalogItem | undefined {
    const entry = this.get(name);
    return entry === undefined ? undefined : this.projectCatalogItem(name.trim(), entry);
  }

  private projectCatalogItem(name: string, entry: ModelAliasConfig): ModelAliasCatalogItem {
    const targets: ModelAliasCatalogTarget[] = entry.targets.map((target) => {
      const canonical = this.models.resolveId(target.model);
      const spec = canonical === undefined ? undefined : this.modelCatalog.get(canonical);
      const record = canonical === undefined ? undefined : this.models.get(canonical);
      const resolved = canonical !== undefined && (spec !== undefined || record !== undefined);
      const capabilities = spec !== undefined
        ? modelCapabilityNames(spec.capabilities)
        : record?.capabilities !== undefined
          ? [...record.capabilities]
          : undefined;
      const supportEfforts = spec?.supportEfforts !== undefined
        ? [...spec.supportEfforts]
        : record?.supportEfforts !== undefined
          ? [...record.supportEfforts]
          : undefined;
      const effectiveEffort = resolved
        ? resolveThinkingEffortNearestForModel(
            target.thinkingEffort,
            spec ?? record,
            undefined,
            entry.effortMismatch ?? this.config.get<ModelSwitchPreferencesConfig>(MODEL_SWITCH_SECTION)?.effortMismatch ?? 'nearest',
          )
        : target.thinkingEffort;
      return {
        model: canonical ?? target.model,
        ...(target.thinkingEffort !== undefined ? { thinking_effort: target.thinkingEffort } : {}),
        resolved,
        ...(spec?.providerName !== undefined
          ? { provider_id: spec.providerName }
          : record?.provider !== undefined || record?.providerId !== undefined
            ? { provider_id: record.provider ?? record.providerId }
            : {}),
        ...(spec?.displayName !== undefined
          ? { display_name: spec.displayName }
          : record?.displayName !== undefined
            ? { display_name: record.displayName }
            : {}),
        ...(spec?.maxContextSize !== undefined
          ? { max_context_size: spec.maxContextSize }
          : record?.maxContextSize !== undefined
            ? { max_context_size: record.maxContextSize }
            : {}),
        ...(capabilities !== undefined ? { capabilities } : {}),
        ...(supportEfforts !== undefined ? { support_efforts: supportEfforts } : {}),
        ...(effectiveEffort !== undefined ? { effective_effort: effectiveEffort } : {}),
      };
    });
    const primary = targets[0];
    return {
      name,
      strategy: entry.strategy,
      ...(entry.script !== undefined ? { script: entry.script } : {}),
      ...(entry.switchMode !== undefined ? { switch_mode: entry.switchMode } : {}),
      ...(entry.overflowMode !== undefined ? { overflow_mode: entry.overflowMode } : {}),
      ...(entry.effortMismatch !== undefined ? { effort_mismatch: entry.effortMismatch } : {}),
      revision: revisionOf(entry),
      targets,
      ...(primary !== undefined ? { primary_model: primary.model } : {}),
      ...(primary?.effective_effort !== undefined ? { effective_effort: primary.effective_effort } : {}),
    };
  }

  private resolveTargetResult(
    aliasName: string,
    entry: ModelAliasConfig,
    chosenModelId: string,
    scriptEffort: string | undefined,
    reason: string | undefined,
    options?: ResolveModelAliasOptions,
  ): ResolvedModelAlias {
    const concreteModel = this.models.resolveId(chosenModelId) ?? chosenModelId;
    const matchedTarget = entry.targets.find((target) => {
      const targetCanonical = this.models.resolveId(target.model) ?? target.model;
      return target.model === chosenModelId || targetCanonical === concreteModel;
    });
    const spec = this.modelCatalog.get(concreteModel);
    const record = this.models.get(concreteModel);
    const thinkingMeta = spec ?? record;

    const explicitEffort =
      options?.effortSource === 'explicit' && typeof options.requestedEffort === 'string' && options.requestedEffort.trim().length > 0
        ? options.requestedEffort.trim()
        : undefined;
    const targetEffort = matchedTarget?.thinkingEffort;
    const chosenRequested = explicitEffort ?? scriptEffort ?? targetEffort;
    const effortSource: ModelBindingEffortSource =
      explicitEffort !== undefined
        ? 'explicit'
        : scriptEffort !== undefined || targetEffort !== undefined
          ? 'target'
          : 'default';
    const effortMismatch =
      entry.effortMismatch ??
      this.config.get<ModelSwitchPreferencesConfig>(MODEL_SWITCH_SECTION)?.effortMismatch ??
      'nearest';
    const thinkingEffort = resolveThinkingEffortNearestForModel(chosenRequested, thinkingMeta, undefined, effortMismatch);
    return {
      aliasName,
      revision: revisionOf(entry),
      strategy: entry.strategy,
      ...(entry.switchMode !== undefined ? { switchMode: entry.switchMode } : {}),
      ...(entry.overflowMode !== undefined ? { overflowMode: entry.overflowMode } : {}),
      ...(entry.effortMismatch !== undefined ? { effortMismatch: entry.effortMismatch } : {}),
      concreteModel,
      thinkingEffort,
      targetThinkingEffort: scriptEffort ?? targetEffort,
      requestedEffort: explicitEffort ?? options?.requestedEffort ?? null,
      effortSource,
      ...(reason !== undefined ? { reason } : {}),
    };
  }

  resolvePrimary(name: string, options?: ResolveModelAliasOptions): ResolvedModelAlias | undefined {
    const trimmed = name.trim();
    const entry = this.get(trimmed);
    const primary = entry?.targets[0];
    if (entry === undefined || primary === undefined) return undefined;
    return this.resolveTargetResult(trimmed, entry, primary.model, undefined, undefined, options);
  }

  async resolveForAdmission(
    name: string,
    context: ModelAliasAdmissionContext,
    options?: ResolveModelAliasOptions,
  ): Promise<ResolvedModelAlias | undefined> {
    const trimmed = name.trim();
    const entry = this.get(trimmed);
    const primary = entry?.targets[0];
    if (entry === undefined || primary === undefined) return undefined;
    if (entry.strategy !== 'script') {
      return this.resolveTargetResult(trimmed, entry, primary.model, undefined, undefined, options);
    }

    const scriptId = entry.script;
    const scriptConfig = scriptId === undefined ? undefined : this.getScriptConfig(scriptId);
    const processes = this.hostProcess.current;
    if (scriptId === undefined || scriptConfig === undefined || processes === undefined) {
      this.log.warn('Model alias routing script unavailable; falling back to primary target', {
        alias: trimmed,
        scriptId,
        hasProcessService: processes !== undefined,
      });
      return this.resolveTargetResult(trimmed, entry, primary.model, undefined, undefined, options);
    }

    const payloadTargets: ModelRoutingScriptTargetPayload[] = entry.targets.map((target) => {
      const canonical = this.models.resolveId(target.model) ?? target.model;
      const spec = this.modelCatalog.get(canonical);
      const record = this.models.get(canonical);
      const capabilities = spec !== undefined
        ? modelCapabilityNames(spec.capabilities)
        : record?.capabilities !== undefined
          ? [...record.capabilities]
          : undefined;
      const supportEfforts = spec?.supportEfforts !== undefined
        ? [...spec.supportEfforts]
        : record?.supportEfforts !== undefined
          ? [...record.supportEfforts]
          : undefined;
      return {
        model: canonical,
        ...(target.thinkingEffort !== undefined ? { thinking_effort: target.thinkingEffort } : {}),
        ...(spec?.providerName !== undefined
          ? { provider_id: spec.providerName }
          : record?.provider !== undefined || record?.providerId !== undefined
            ? { provider_id: record.provider ?? record.providerId }
            : {}),
        ...(spec?.maxContextSize !== undefined
          ? { max_context_size: spec.maxContextSize }
          : record?.maxContextSize !== undefined
            ? { max_context_size: record.maxContextSize }
            : {}),
        ...(capabilities !== undefined ? { capabilities } : {}),
        ...(supportEfforts !== undefined ? { support_efforts: supportEfforts } : {}),
      };
    });

    const runResult = await runModelRoutingScript(
      processes,
      scriptConfig,
      {
        alias: trimmed,
        strategy: 'script',
        phase: 'admission',
        targets: payloadTargets,
        context: {
          ...(context.sessionId !== undefined ? { session_id: context.sessionId } : {}),
          ...(context.agentId !== undefined ? { agent_id: context.agentId } : {}),
          ...(context.callerKind !== undefined ? { caller_kind: context.callerKind } : {}),
          ...(context.currentModel !== undefined ? { current_model: context.currentModel } : {}),
          ...(context.estimatedTokens !== undefined ? { estimated_tokens: context.estimatedTokens } : {}),
          ...(context.hasMedia !== undefined ? { has_media: context.hasMedia } : {}),
        },
      },
      options?.signal,
      this.log,
    );

    if (!runResult.ok) {
      this.log.warn('Model alias routing script failed; falling back to primary target', {
        alias: trimmed,
        scriptId,
        reason: runResult.reason,
        exitCode: runResult.exitCode,
        detail: runResult.detail,
      });
      return this.resolveTargetResult(trimmed, entry, primary.model, undefined, undefined, options);
    }

    const candidates: string[] = [];
    if (runResult.output.model !== undefined) candidates.push(runResult.output.model);
    if (runResult.output.order !== undefined) candidates.push(...runResult.output.order);

    for (const candidate of candidates) {
      if (this.has(candidate)) continue;
      const canonical = this.models.resolveId(candidate);
      if (canonical !== undefined && (this.models.get(canonical) !== undefined || this.modelCatalog.get(canonical) !== undefined)) {
        return this.resolveTargetResult(
          trimmed,
          entry,
          canonical,
          runResult.output.thinking_effort,
          runResult.output.reason,
          options,
        );
      }
    }

    this.log.warn('Model alias routing script returned no known concrete model; falling back to primary target', {
      alias: trimmed,
      scriptId,
      returnedModel: runResult.output.model,
      returnedOrder: runResult.output.order,
    });
    return this.resolveTargetResult(trimmed, entry, primary.model, undefined, undefined, options);
  }

  private assertAliasNameAvailable(name: string, aliases: ModelAliasesSection): void {
    if (Object.hasOwn(aliases, name)) {
      throw new Error2(
        ErrorCodes.VALIDATION_FAILED,
        `Model alias "${name}" already exists.`,
        { details: { alias: name, reason: 'already_exists' } },
      );
    }
    const existingConcrete = this.models.resolveId(name);
    if (existingConcrete !== undefined) {
      throw new Error2(
        ErrorCodes.VALIDATION_FAILED,
        `Model alias "${name}" collides with configured model "${existingConcrete}".`,
        { details: { alias: name, model: existingConcrete, reason: 'model_collision' } },
      );
    }
    const registry = this.profileRegistry.current;
    if (registry !== undefined) {
      for (const entry of registry.entries()) {
        const collidingRoute = entry.contribution.routes?.find((route) => route.id === name);
        if (collidingRoute !== undefined) {
          throw new Error2(
            ErrorCodes.VALIDATION_FAILED,
            `Model alias "${name}" collides with subagent route "${collidingRoute.id}".`,
            { details: { alias: name, route: collidingRoute.id, reason: 'route_collision' } },
          );
        }
      }
    }
  }

  async createAlias(input: CreateModelAliasRequest): Promise<ModelAliasEntity> {
    return this.enqueueWrite(async () => {
      const parsed = createModelAliasRequestSchema.safeParse(input);
      if (!parsed.success) {
        throw new Error2(
          ErrorCodes.VALIDATION_FAILED,
          parsed.error.issues.map((issue) => issue.message).join('; '),
          { details: { issues: parsed.error.issues } },
        );
      }
      const data = parsed.data;
      const currentUser = this.userAliases();
      const currentEffective = this.effectiveAliases();
      this.assertAliasNameAvailable(data.name, currentEffective);

      const candidateEntry: ModelAliasConfig = ModelAliasConfigSchema.parse({
        strategy: data.strategy ?? 'off',
        ...(data.script !== undefined ? { script: data.script } : {}),
        ...(data.switch_mode !== undefined ? { switchMode: data.switch_mode } : {}),
        ...(data.overflow_mode !== undefined ? { overflowMode: data.overflow_mode } : {}),
        ...(data.effort_mismatch !== undefined ? { effortMismatch: data.effort_mismatch } : {}),
        targets: data.targets.map((target) => ({
          model: target.model,
          ...(target.thinking_effort !== undefined ? { thinkingEffort: target.thinking_effort } : {}),
        })),
      });

      const nextEffective: ModelAliasesSection = { ...currentEffective, [data.name]: candidateEntry };
      const validated = ModelAliasesSectionSchema.safeParse(nextEffective);
      if (!validated.success) {
        throw new Error2(
          ErrorCodes.VALIDATION_FAILED,
          validated.error.issues.map((issue) => issue.message).join('; '),
          { details: { issues: validated.error.issues } },
        );
      }

      const nextUser: ModelAliasesSection = { ...currentUser, [data.name]: candidateEntry };
      await this.config.replace(MODEL_ALIASES_SECTION, nextUser, ConfigTarget.User);
      return toAliasEntity(data.name, this.effectiveAliases()[data.name] ?? candidateEntry);
    });
  }

  async updateAlias(name: string, patch: PatchModelAliasRequest): Promise<ModelAliasEntity> {
    return this.enqueueWrite(async () => {
      const aliasName = name.trim();
      const parsed = patchModelAliasRequestSchema.safeParse(patch);
      if (!parsed.success) {
        throw new Error2(
          ErrorCodes.VALIDATION_FAILED,
          parsed.error.issues.map((issue) => issue.message).join('; '),
          { details: { issues: parsed.error.issues } },
        );
      }
      const data = parsed.data;
      const currentEffective = this.effectiveAliases();
      const existing = Object.hasOwn(currentEffective, aliasName) ? currentEffective[aliasName] : undefined;
      if (existing === undefined) {
        throw new Error2(
          ErrorCodes.MODEL_NOT_FOUND,
          `Model alias "${aliasName}" does not exist.`,
          { details: { alias: aliasName } },
        );
      }
      const currentRevision = revisionOf(existing);
      if (data.base_revision !== undefined && data.base_revision !== currentRevision) {
        throw new Error2(
          ErrorCodes.VALIDATION_FAILED,
          `Model alias "${aliasName}" changed concurrently; expected revision "${data.base_revision}" but found "${currentRevision}".`,
          { details: { alias: aliasName, expectedRevision: data.base_revision, currentRevision, conflict: true } },
        );
      }

      let nextTargets = data.targets !== undefined
        ? data.targets.map((target) => ({
            model: target.model,
            ...(target.thinking_effort !== undefined ? { thinkingEffort: target.thinking_effort } : {}),
          }))
        : existing.targets.map((target) => ({ ...target }));

      if (data.primary_model !== undefined) {
        const requestedPrimary = data.primary_model;
        const requestedCanonical = this.models.resolveId(requestedPrimary) ?? requestedPrimary;
        const idx = nextTargets.findIndex((target) => {
          const targetCanonical = this.models.resolveId(target.model) ?? target.model;
          return target.model === requestedPrimary || targetCanonical === requestedCanonical;
        });
        if (idx === -1) {
          throw new Error2(
            ErrorCodes.VALIDATION_FAILED,
            `Primary model "${requestedPrimary}" is not a target of model alias "${aliasName}".`,
            { details: { alias: aliasName, primaryModel: requestedPrimary } },
          );
        }
        if (idx > 0) {
          const [promoted] = nextTargets.splice(idx, 1);
          nextTargets = [promoted!, ...nextTargets];
        }
      }

      const nextScript =
        data.script === undefined ? existing.script : data.script === null ? undefined : data.script;
      const nextSwitchMode =
        data.switch_mode === undefined ? existing.switchMode : data.switch_mode === null ? undefined : data.switch_mode;
      const nextOverflowMode =
        data.overflow_mode === undefined ? existing.overflowMode : data.overflow_mode === null ? undefined : data.overflow_mode;
      const nextEffortMismatch =
        data.effort_mismatch === undefined ? existing.effortMismatch : data.effort_mismatch === null ? undefined : data.effort_mismatch;
      const nextStrategy = data.strategy ?? existing.strategy;
      const candidateEntry: ModelAliasConfig = ModelAliasConfigSchema.parse({
        strategy: nextStrategy,
        ...(nextScript !== undefined ? { script: nextScript } : {}),
        ...(nextSwitchMode !== undefined ? { switchMode: nextSwitchMode } : {}),
        ...(nextOverflowMode !== undefined ? { overflowMode: nextOverflowMode } : {}),
        ...(nextEffortMismatch !== undefined ? { effortMismatch: nextEffortMismatch } : {}),
        targets: nextTargets,
      });

      const nextEffective: ModelAliasesSection = { ...currentEffective, [aliasName]: candidateEntry };
      const validated = ModelAliasesSectionSchema.safeParse(nextEffective);
      if (!validated.success) {
        throw new Error2(
          ErrorCodes.VALIDATION_FAILED,
          validated.error.issues.map((issue) => issue.message).join('; '),
          { details: { issues: validated.error.issues } },
        );
      }

      const nextUser: ModelAliasesSection = { ...this.userAliases(), [aliasName]: candidateEntry };
      await this.config.replace(MODEL_ALIASES_SECTION, nextUser, ConfigTarget.User);
      return toAliasEntity(aliasName, this.effectiveAliases()[aliasName] ?? candidateEntry);
    });
  }

  async deleteAlias(name: string): Promise<DeleteModelAliasResponse> {
    return this.enqueueWrite(async () => {
      const aliasName = name.trim();
      const currentUser = this.userAliases();
      if (!Object.hasOwn(currentUser, aliasName)) {
        throw new Error2(
          ErrorCodes.MODEL_NOT_FOUND,
          `Model alias "${aliasName}" does not exist.`,
          { details: { alias: aliasName } },
        );
      }
      const nextUser: ModelAliasesSection = { ...currentUser };
      delete nextUser[aliasName];
      await this.config.replace(
        MODEL_ALIASES_SECTION,
        Object.keys(nextUser).length === 0 ? null : nextUser,
        ConfigTarget.User,
      );
      return { deleted: true, name: aliasName };
    });
  }

  listScripts(): readonly ModelRoutingScriptEntity[] {
    return Object.entries(this.effectiveScripts())
      .toSorted(([left], [right]) => left.localeCompare(right))
      .map(([id, entry]) => toScriptEntity(id, entry));
  }

  getScript(id: string): ModelRoutingScriptEntity | undefined {
    const entry = this.getScriptConfig(id);
    return entry === undefined ? undefined : toScriptEntity(id.trim(), entry);
  }

  getScriptConfig(id: string): ModelRoutingScriptConfig | undefined {
    const trimmed = id.trim();
    if (trimmed.length === 0) return undefined;
    const scripts = this.effectiveScripts();
    return Object.hasOwn(scripts, trimmed) ? scripts[trimmed] : undefined;
  }

  async createScript(input: CreateModelRoutingScriptRequest): Promise<ModelRoutingScriptEntity> {
    return this.enqueueWrite(async () => {
      const parsed = createModelRoutingScriptRequestSchema.safeParse(input);
      if (!parsed.success) {
        throw new Error2(
          ErrorCodes.VALIDATION_FAILED,
          parsed.error.issues.map((issue) => issue.message).join('; '),
          { details: { issues: parsed.error.issues } },
        );
      }
      const data = parsed.data;
      const currentEffective = this.effectiveScripts();
      if (Object.hasOwn(currentEffective, data.id)) {
        throw new Error2(
          ErrorCodes.VALIDATION_FAILED,
          `Model routing script "${data.id}" already exists.`,
          { details: { scriptId: data.id, reason: 'already_exists' } },
        );
      }
      const candidate: ModelRoutingScriptConfig = ModelRoutingScriptConfigSchema.parse({
        command: data.command,
        ...(data.args !== undefined ? { args: [...data.args] } : {}),
        ...(data.cwd !== undefined ? { cwd: data.cwd } : {}),
        ...(data.timeout_ms !== undefined ? { timeoutMs: data.timeout_ms } : {}),
        ...(data.env !== undefined ? { env: { ...data.env } } : {}),
      });
      const nextUser: ModelRoutingScriptsSection = { ...this.userScripts(), [data.id]: candidate };
      await this.config.replace(MODEL_ROUTING_SCRIPTS_SECTION, nextUser, ConfigTarget.User);
      return toScriptEntity(data.id, this.effectiveScripts()[data.id] ?? candidate);
    });
  }

  async updateScript(id: string, patch: PatchModelRoutingScriptRequest): Promise<ModelRoutingScriptEntity> {
    return this.enqueueWrite(async () => {
      const scriptId = id.trim();
      const parsed = patchModelRoutingScriptRequestSchema.safeParse(patch);
      if (!parsed.success) {
        throw new Error2(
          ErrorCodes.VALIDATION_FAILED,
          parsed.error.issues.map((issue) => issue.message).join('; '),
          { details: { issues: parsed.error.issues } },
        );
      }
      const data = parsed.data;
      const currentEffective = this.effectiveScripts();
      const existing = Object.hasOwn(currentEffective, scriptId) ? currentEffective[scriptId] : undefined;
      if (existing === undefined) {
        throw new Error2(
          ErrorCodes.MODEL_NOT_FOUND,
          `Model routing script "${scriptId}" does not exist.`,
          { details: { scriptId } },
        );
      }
      const currentRevision = revisionOf(existing);
      if (data.base_revision !== undefined && data.base_revision !== currentRevision) {
        throw new Error2(
          ErrorCodes.VALIDATION_FAILED,
          `Model routing script "${scriptId}" changed concurrently; expected revision "${data.base_revision}" but found "${currentRevision}".`,
          { details: { scriptId, expectedRevision: data.base_revision, currentRevision, conflict: true } },
        );
      }
      const nextArgs = data.args === undefined ? existing.args : data.args === null ? undefined : [...data.args];
      const nextCwd = data.cwd === undefined ? existing.cwd : data.cwd === null ? undefined : data.cwd;
      const nextTimeout = data.timeout_ms === undefined ? existing.timeoutMs : data.timeout_ms === null ? undefined : data.timeout_ms;
      const nextEnv = data.env === undefined ? existing.env : data.env === null ? undefined : { ...data.env };
      const candidate: ModelRoutingScriptConfig = ModelRoutingScriptConfigSchema.parse({
        command: data.command ?? existing.command,
        ...(nextArgs !== undefined ? { args: nextArgs } : {}),
        ...(nextCwd !== undefined ? { cwd: nextCwd } : {}),
        ...(nextTimeout !== undefined ? { timeoutMs: nextTimeout } : {}),
        ...(nextEnv !== undefined ? { env: nextEnv } : {}),
      });
      const nextUser: ModelRoutingScriptsSection = { ...this.userScripts(), [scriptId]: candidate };
      await this.config.replace(MODEL_ROUTING_SCRIPTS_SECTION, nextUser, ConfigTarget.User);
      return toScriptEntity(scriptId, this.effectiveScripts()[scriptId] ?? candidate);
    });
  }

  async deleteScript(id: string): Promise<DeleteModelRoutingScriptResponse> {
    return this.enqueueWrite(async () => {
      const scriptId = id.trim();
      const currentUser = this.userScripts();
      if (!Object.hasOwn(currentUser, scriptId)) {
        throw new Error2(
          ErrorCodes.MODEL_NOT_FOUND,
          `Model routing script "${scriptId}" does not exist.`,
          { details: { scriptId } },
        );
      }
      const nextUser: ModelRoutingScriptsSection = { ...currentUser };
      delete nextUser[scriptId];
      await this.config.replace(
        MODEL_ROUTING_SCRIPTS_SECTION,
        Object.keys(nextUser).length === 0 ? null : nextUser,
        ConfigTarget.User,
      );
      return { deleted: true, id: scriptId };
    });
  }
}

registerScopedService(
  LifecycleScope.App,
  IModelAliasService,
  ModelAliasService,
  ScopeActivation.OnScopeCreated,
  'modelAliases',
);
