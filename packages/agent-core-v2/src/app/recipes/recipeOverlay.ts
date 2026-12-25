import { mergeModelSteeringSources, type RecipeResolvedLayer, type ResolvedRecipe, type ResolvedRecipeBranch } from '@kiki/protocol';
import type { ModelOverride } from '#/kosong/model/model';
import { resolveGenerationParameters } from '#/kosong/model/parameters';
import { mergeRecipeModelSettings, recipeModelLeaves } from './recipeModelSettings';
import { recipeDigest } from './recipeParser';

export function composeRecipeLayers(layers: RecipeResolvedLayer[], overrides?: ModelOverride): ResolvedRecipe | undefined {
  if (layers.length === 0) return undefined;
  let model: Record<string, unknown> = {};
  let model_origins: ResolvedRecipe['model_origins'] = {};
  for (const layer of layers) {
    model = mergeRecipeModelSettings(model, layer.resolved.model);
    model_origins = { ...model_origins, ...layer.resolved.model_origins };
    if (layer.surface === 'model' && overrides !== undefined) {
      const parameters = Object.fromEntries(Object.entries(resolveGenerationParameters(undefined, { overrides }).values).filter(([, value]) => value !== undefined));
      const localOverrides = { ...overrides };
      delete localOverrides.nativeTools;
      if (localOverrides.requestParams !== undefined) {
        const requestParams = { ...localOverrides.requestParams };
        delete requestParams['tools'];
        if (Object.keys(requestParams).length > 0) localOverrides.requestParams = requestParams;
        else delete localOverrides.requestParams;
      }
      const local = { ...localOverrides, parameters };
      model = mergeRecipeModelSettings(model, local);
      for (const key of recipeModelLeaves(local)) delete model_origins[key];
    }
  }
  const branch = (position: 'main' | 'sub' | 'independent'): ResolvedRecipeBranch => {
    const result: ResolvedRecipeBranch = { fields: {} };
    for (const layer of layers) {
      const value = layer.resolved.branches[position];
      for (const [key, content] of Object.entries(value)) if (content !== undefined && key !== 'fields' && key !== 'steering_sources') Object.assign(result, { [key]: structuredClone(content) });
      result.steering_sources = mergeModelSteeringSources(result.steering_sources, value.steering_sources);
      Object.assign(result.fields, value.fields);
    }
    return result;
  };
  const hooks = layers.flatMap((layer) => layer.resolved.hooks ?? []);
  const content = { model, model_origins, hooks: hooks.length === 0 ? undefined : hooks, branches: { main: branch('main'), sub: branch('sub'), independent: branch('independent') },
    origins: layers.flatMap((layer) => layer.resolved.origins), dependencies: layers.flatMap((layer) => layer.resolved.dependencies), layers };
  const diagnostics = layers.flatMap((layer) => layer.resolved.diagnostics ?? []);
  return { ...content, revision: recipeDigest(recipeRevisionContent(content)), diagnostics: diagnostics.length === 0 ? undefined : diagnostics };
}

export function recipeRevisionContent<T extends { name?: string; layers?: readonly RecipeResolvedLayer[] }>(recipe: T): T {
  const content = structuredClone(recipe);
  delete content.name;
  for (const layer of content.layers ?? []) delete layer.resolved.name;
  return content;
}

export function recipeReferences(recipe: import('#/state/state').DeepReadonly<ResolvedRecipe>) {
  return recipe.layers?.map((layer) => ({ surface: layer.surface, installation_id: layer.installation_id, revision: layer.resolved.revision, name: layer.resolved.name }));
}
