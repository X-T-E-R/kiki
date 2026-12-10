interface CatalogModelTraits {
  readonly id?: string;
  readonly name?: string;
  readonly family?: string;
  readonly status?: string;
  readonly modalities?: { readonly output?: readonly string[] };
}

function hasEmbeddingMarker(value: string | undefined): boolean {
  if (value === undefined) return false;
  const lower = value.toLowerCase();
  return lower.includes('embedding') || /(?:^|[-_/])embed(?:$|[-_/])/.test(lower);
}

export function isUsableChatModel(model: CatalogModelTraits): boolean {
  const output = model.modalities?.output;
  if (output !== undefined && !output.includes('text')) return false;
  if (model.status === 'deprecated' || model.status === 'alpha') return false;
  return !hasEmbeddingMarker(model.family) && !hasEmbeddingMarker(model.id) && !hasEmbeddingMarker(model.name);
}

export function adaptBaseUrlForWire(baseUrl: string, wire: string): string {
  return wire === 'anthropic' ? baseUrl.replace(/\/v1\/?$/, '') : baseUrl;
}

export function inferOverrideWire(npm: string): 'anthropic' | 'vertexai' | 'google-genai' | 'openai' | undefined {
  const normalized = npm.toLowerCase();
  if (normalized.includes('anthropic')) return 'anthropic';
  if (normalized.includes('vertex')) return 'vertexai';
  if (normalized.includes('google')) return 'google-genai';
  if (normalized.includes('openai')) return 'openai';
  return undefined;
}
