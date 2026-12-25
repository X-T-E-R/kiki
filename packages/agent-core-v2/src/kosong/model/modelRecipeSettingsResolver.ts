import { createDecorator } from '#/_base/di/instantiation';
import type { Event } from '#/_base/event';
import type { ModelRecord } from './model';

/** Port bridging upper-layer recipe native-tool resolution into the pure kosong/model catalog. */
export interface IModelRecipeNativeToolsResolver {
  readonly _serviceBrand: undefined;
  readonly onDidChange: Event<void>;
  resolveModelRecipeNativeSettings(
    modelId: string,
    record: Pick<ModelRecord, 'recipe' | 'recipeOptions' | 'overrides'>,
  ): Promise<Record<string, unknown> | undefined>;
}

/** DI token for the optional upper-layer model recipe native-tools resolver. */
export const IModelRecipeNativeToolsResolver =
  createDecorator<IModelRecipeNativeToolsResolver>('modelRecipeNativeToolsResolver');
