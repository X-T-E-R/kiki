import { ref, type LiveRef } from '#/_base/di/instantiation';
import { Disposable, type IDisposable } from '#/_base/di/lifecycle';
import { registerScopedService, ScopeActivation } from '#/_base/di/scope';
import { Emitter } from '#/_base/event';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import { IConfigService } from '#/app/config/config';
import { LifecycleScope } from '#/app/scopes';
import type { ModelRecord } from '#/kosong/model/model';
import { IModelRecipeNativeToolsResolver } from '#/kosong/model/modelRecipeSettingsResolver';
import { composeRecipeLayers } from './recipeOverlay';
import { resolveModelRecipeReference } from './recipeReferenceResolution';
import { IRecipeService } from './recipes';

/** App-scoped adapter resolving recipe-declared native tool settings for ModelCatalog without upward kosong imports. */
export class ModelRecipeNativeToolsResolverService extends Disposable implements IModelRecipeNativeToolsResolver {
  declare readonly _serviceBrand: undefined;
  private readonly changed = this._register(new Emitter<void>());
  readonly onDidChange = this.changed.event;
  private recipeSubscription: IDisposable | undefined;
  private subscribedRecipeService: IRecipeService | undefined;

  constructor(
    @ref(IRecipeService) private readonly recipeService?: LiveRef<IRecipeService>,
    @ref(IConfigService) private readonly configService?: LiveRef<IConfigService>,
    @ref(IBootstrapService) private readonly bootstrapService?: LiveRef<IBootstrapService>,
  ) {
    super();
    const bindRecipeService = () => {
      this.syncRecipeSubscription();
      this.changed.fire();
    };
    this.syncRecipeSubscription();
    if (this.recipeService !== undefined) {
      this._register(this.recipeService.onDidChange(bindRecipeService));
      this._register({
        dispose: () => {
          void this.recipeSubscription?.dispose();
          this.recipeSubscription = undefined;
          this.subscribedRecipeService = undefined;
        },
      });
    }
  }

  private syncRecipeSubscription(): void {
    const current = this.recipeService?.current;
    if (current === this.subscribedRecipeService) return;
    void this.recipeSubscription?.dispose();
    this.recipeSubscription = undefined;
    this.subscribedRecipeService = current;
    if (current !== undefined) {
      this.recipeSubscription = current.onDidChange(() => this.changed.fire());
    }
  }

  async resolveModelRecipeNativeSettings(
    modelId: string,
    record: Pick<ModelRecord, 'recipe' | 'recipeOptions' | 'overrides'>,
  ): Promise<Record<string, unknown> | undefined> {
    this.syncRecipeSubscription();
    const rawRecipe = record.recipe?.trim();
    if (rawRecipe === undefined || rawRecipe === '' || rawRecipe === 'off') return undefined;
    const service = this.recipeService?.current;
    if (service === undefined) return undefined;
    try {
      const config = this.configService?.current;
      const bootstrap = this.bootstrapService?.current;
      const resolvedRef =
        config !== undefined && bootstrap !== undefined
          ? resolveModelRecipeReference(rawRecipe, modelId, config, bootstrap)
          : rawRecipe;
      const resolved = await service.resolve(resolvedRef, undefined, record.recipeOptions);
      const composed = composeRecipeLayers(
        [{ surface: 'model', installation_id: rawRecipe, resolved }],
        record.overrides,
      );
      const nativeTools = composed?.model['nativeTools'];
      const requestParams = resolved.model['requestParams'];
      return {
        ...resolved.model,
        ...(nativeTools !== undefined ? { nativeTools } : {}),
        ...(requestParams !== undefined ? { requestParams } : {}),
      };
    } catch {
      return undefined;
    }
  }
}

registerScopedService(
  LifecycleScope.App,
  IModelRecipeNativeToolsResolver,
  ModelRecipeNativeToolsResolverService,
  ScopeActivation.OnScopeCreated,
  'recipes',
);
