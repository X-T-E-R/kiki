import type { ContextMessage } from '#/agent/contextMemory/types';

export const PLUGIN_PROMPT_SECTIONS_INJECTOR = 'plugin_prompt_sections';

export type PluginPromptSectionsDisclosure = Record<string, { readonly body: string; readonly hostTopology: boolean }>;

export function isSensitivePromptSectionInjection(origin: unknown): boolean {
  if (origin === null || typeof origin !== 'object') return false;
  const candidate = origin as { readonly kind?: unknown; readonly variant?: unknown; readonly disclosure?: unknown };
  if (candidate.kind !== 'injection' || candidate.variant !== PLUGIN_PROMPT_SECTIONS_INJECTOR) return false;
  const disclosure = candidate.disclosure;
  if (disclosure === null || typeof disclosure !== 'object' || Array.isArray(disclosure)) return true;
  for (const value of Object.values(disclosure as Record<string, unknown>)) {
    if (value === null || typeof value !== 'object') return true;
    if ((value as { readonly hostTopology?: unknown }).hostTopology !== false) return true;
  }
  return false;
}

export function stripSensitivePromptSectionMessages(messages: readonly ContextMessage[]): ContextMessage[] {
  return messages.filter((message) => !isSensitivePromptSectionInjection(message.origin));
}
