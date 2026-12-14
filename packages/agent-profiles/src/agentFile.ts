import { dirname } from 'pathe';
import { normalizeEndpointLayer } from '@kiki/protocol/adhoc-endpoint';
import { recipeOptionValuesSchema } from '@kiki/protocol/recipe';
import { executorInstanceChoiceSchema, executorLaunchPatchSchema } from '@kiki/protocol/rest/executor';
import { AGENT_NAME_PATTERN } from '@kiki/protocol/agentName';

import { AgentSystemPromptModeSchema, KikiContextSchema } from './agentProfile';
import { executorPromptSchema } from './executorPrompt';
import type { AgentFileDefinition, AgentFileSource } from './agentFileTypes';
import { FrontmatterError, parseFrontmatter } from './frontmatter';
import { parsePromptOverrides, type PromptOverrides } from './promptOverrides';
import { normalizeModelAllowlist, openIfEmpty, parseSpawnConstraints, parseSubagentList, parseSubagentPermissions, SubagentLeaseParseError } from './subagentLease';
import { isToolGroupId } from './toolGroups';
import { MODEL_CONSTRAINT_KEYS, ModelConstraintParseError, parseModelConstraintFields } from './modelConstraintFields';
import { redactProfileEndpoint } from './endpointCredential';
import { isPlainRecord, isRecord } from './parseHelpers';

export class AgentFileParseError extends Error {
  readonly code = 'validation.failed';
  readonly reason?: unknown;

  constructor(message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'AgentFileParseError';
    if (cause !== undefined) this.reason = cause;
  }
}

export interface ParseAgentFileOptions {
  readonly path: string;
  readonly source: AgentFileSource;
  readonly text: string;
  readonly definitionId?: string;
  readonly contributionRoot?: string;
  readonly sourceProfile?: boolean;
  readonly warn?: (message: string) => void;
  readonly fallbackDescription?: string;
  readonly forceName?: string;
  readonly forceOverride?: boolean;
  /**
   * Lenient parsing for foreign-harness shared roots (`.agents/agents`):
   * unknown frontmatter keys are ignored, and a lone `model` key without any
   * endpoint field no longer counts as an endpoint declaration. Only pass
   * this for generic roots; Kiki-owned surfaces keep the closed-key contract.
   */
  readonly allowForeignKeys?: boolean;
}

export { AGENT_NAME_PATTERN };

const AGENT_FILE_KEYS = new Set([
  'name',
  'description',
  'override',
  'main',
  'private',
  'allow_parent_notify',
  'parent_steering',
  'permission_mode',
  'delegation_notice',
  'tools',
  'disallowedTools',
  'disabled-tool-groups',
  'subagent_policy',
  'subagents',
  'can_spawn_subagents',
  'allowed_subagents',
  'preferred_subagents',
  'deny_subagents',
  'spawn_constraints',
  'executor',
  'executor_options',
  'executor_instance',
  'executor_launch',
  'executor_prompt',
  'allow_kiki_subagents',
  'kiki_context',
  'inject_kiki_mcp',
  'model_alias',
  'model_selection',
  'recipe',
  'recipe_options',
  'endpoint',
  'base_url',
  'provider_type',
  'api_key',
  'api_key_env',
  'model',
  'capabilities',
  'support_efforts',
  'max_context_size',
  'restrict_models_to_menu',
  'thinking_effort',
  'preferred_models',
  'discouraged_models',
  'preferred_efforts',
  'allowed_models',
  'deny_models',
  'allowed_efforts',
  'model_profiles',
  'service_tier',
  'request_params',
  'context_budget',
  'auto_compact',
  'context_strategy',
  'max_completion_tokens',
  'prompt_overrides',
  'system_prompt_mode',
  'model_preference',
  'whenToUse',
]);

function parseKikiContext(value: unknown, path: string): AgentFileDefinition['kikiContext'] {
  if (value === undefined) return undefined;
  const parsed = KikiContextSchema.safeParse(value);
  if (!parsed.success) throw new AgentFileParseError(`kiki_context in ${path} must be a list of memory, board, cron, threads, history, or hooks`);
  return parsed.data;
}

export function parseAgentFileText(options: ParseAgentFileOptions): AgentFileDefinition {
  try {
    return parseAgentFileTextUnchecked(options);
  } catch (error) {
    if (error instanceof ModelConstraintParseError) throw new AgentFileParseError(error.message, error);
    throw error;
  }
}

function parseAgentFileTextUnchecked(options: ParseAgentFileOptions): AgentFileDefinition {
  let parsed;
  try {
    parsed = parseFrontmatter(options.text);
  } catch (error) {
    if (error instanceof FrontmatterError) {
      throw new AgentFileParseError(
        `Invalid frontmatter in ${options.path}: ${error.message}`,
        error,
      );
    }
    throw error;
  }

  const frontmatter = parsed.data;
  if (frontmatter === null) {
    throw new AgentFileParseError(`Missing frontmatter in ${options.path}`);
  }
  if (!isRecord(frontmatter)) {
    throw new AgentFileParseError(
      `Frontmatter in ${options.path} must be a mapping at the top level`,
    );
  }
  if (options.allowForeignKeys !== true) {
    for (const key of Object.keys(frontmatter)) {
      if (!AGENT_FILE_KEYS.has(key)) {
        throw new AgentFileParseError(
          `Unknown frontmatter field "${key}" in ${options.path}; remove or migrate unsupported keys before loading this closed-key profile`,
        );
      }
    }
  }
  if (
    options.sourceProfile === true &&
    (Object.hasOwn(frontmatter, 'main') || Object.hasOwn(frontmatter, 'override'))
  ) {
    throw new AgentFileParseError(
      `Scoped source profile ${options.path} cannot declare "main" or "override"`,
    );
  }

  const nameField = frontmatter['name'];
  if (nameField !== undefined && nameField !== null && typeof nameField !== 'string') {
    throw new AgentFileParseError(
      `Frontmatter field "name" in ${options.path} must be a non-empty string`,
    );
  }
  const name =
    options.forceName ?? nonEmptyString(nameField) ?? deriveNameFromPath(options.path);
  if (name === undefined) {
    throw new AgentFileParseError(`Missing required frontmatter field "name" in ${options.path}`);
  }
  if (options.forceName === undefined && !AGENT_NAME_PATTERN.test(name)) {
    throw new AgentFileParseError(
      `Invalid agent name "${name}" in ${options.path}: expected lowercase letters and digits separated by hyphens or underscores (e.g. "code-reviewer" or "code_reviewer")`,
    );
  }

  if (
    frontmatter['description'] !== undefined &&
    frontmatter['description'] !== null &&
    typeof frontmatter['description'] !== 'string'
  ) {
    throw new AgentFileParseError(
      `Frontmatter field "description" in ${options.path} must be a non-empty string`,
    );
  }
  const description =
    nonEmptyString(frontmatter['description']) ?? options.fallbackDescription;
  if (description === undefined) {
    throw new AgentFileParseError(
      `Missing required frontmatter field "description" in ${options.path}`,
    );
  }

  const override =
    options.forceOverride === true
      ? true
      : parseBoolean(frontmatter['override'], 'override', options.path);
  const main = parseBoolean(frontmatter['main'], 'main', options.path);
  const privateProfile = parseBoolean(frontmatter['private'], 'private', options.path);
  const allowParentNotify = parseOptionalBoolean(
    frontmatter['allow_parent_notify'],
    'allow_parent_notify',
    options.path,
  );
  const parentSteering = optionalNonEmptyStringField(
    frontmatter['parent_steering'],
    'parent_steering',
    options.path,
  );
  const delegationNotice = parseDelegationNotice(
    frontmatter['delegation_notice'],
    options.path,
  );
  const permissionMode = parsePermissionMode(frontmatter['permission_mode'], options.path);
  const rawTools = parseStringList(frontmatter['tools'], 'tools', options.path);
  const tools = rawTools?.length === 1 && rawTools[0] === '*' ? undefined : rawTools;
  const disallowedTools = parseStringList(
    frontmatter['disallowedTools'],
    'disallowedTools',
    options.path,
  );
  const disabledToolGroups = parseDisabledToolGroups(frontmatter['disabled-tool-groups'], options.path);
  let parsedSubagents;
  let subagentPermissions;
  let spawnConstraints;
  try {
    parsedSubagents = parseSubagentList(frontmatter['allowed_subagents'], options.path);
    subagentPermissions = parseSubagentPermissions({ ...frontmatter, allowed_subagents: parsedSubagents.allowedSubagents }, options.path);
    spawnConstraints = parseSpawnConstraints(frontmatter['spawn_constraints'], options.path);
  } catch (error) {
    if (error instanceof SubagentLeaseParseError) {
      throw new AgentFileParseError(error.message, error);
    }
    throw error;
  }
  const subagentLeases = parsedSubagents.subagentLeases;
  const executor = optionalNonEmptyStringField(
    frontmatter['executor'],
    'executor',
    options.path,
  );
  const executorOptions = parseExecutorOptions(
    frontmatter['executor_options'],
    options.path,
  );
  if (executorOptions !== undefined && executor === undefined) {
    throw new AgentFileParseError(
      `Frontmatter field "executor" in ${options.path} is required when executor_options is set`,
    );
  }
  const parsedInstance = frontmatter['executor_instance'] === undefined ? undefined : executorInstanceChoiceSchema.safeParse(frontmatter['executor_instance']);
  if (parsedInstance !== undefined && !parsedInstance.success) {
    throw new AgentFileParseError(`Frontmatter field "executor_instance" in ${options.path} is invalid: ${parsedInstance.error.message}`);
  }
  const parsedLaunch = frontmatter['executor_launch'] === undefined ? undefined : executorLaunchPatchSchema.safeParse(frontmatter['executor_launch']);
  if (parsedLaunch !== undefined && !parsedLaunch.success) {
    throw new AgentFileParseError(`Frontmatter field "executor_launch" in ${options.path} is invalid: ${parsedLaunch.error.message}`);
  }
  const rawExecutorPrompt = frontmatter['executor_prompt'];
  const parsedExecutorPrompt = rawExecutorPrompt === undefined
    ? undefined : executorPromptSchema.safeParse(rawExecutorPrompt);
  if (parsedExecutorPrompt !== undefined && !parsedExecutorPrompt.success) {
    throw new AgentFileParseError(
      `Frontmatter field "executor_prompt" in ${options.path} is invalid: ${parsedExecutorPrompt.error.message}`,
    );
  }
  rejectModelPreference(frontmatter['model_preference'], options.path);
  const modelAlias = optionalNonEmptyStringField(
    frontmatter['model_alias'],
    'model_alias',
    options.path,
  );
  const modelSelection = frontmatter['model_selection'];
  if (modelSelection !== undefined && modelSelection !== 'static' && modelSelection !== 'auto') {
    throw new AgentFileParseError(`Frontmatter field "model_selection" in ${options.path} must be "static" or "auto"`);
  }
  const recipeOptions = parseRecipeOptions(frontmatter['recipe_options'], options.path);
  const thinkingEffort = optionalNonEmptyStringField(
    frontmatter['thinking_effort'],
    'thinking_effort',
    options.path,
  );
  const allowedModels = normalizeModelAllowlist(
    parseStringList(frontmatter['allowed_models'], 'allowed_models', options.path),
  );
  const denyModels = openIfEmpty(parseStringList(frontmatter['deny_models'], 'deny_models', options.path));

  warnIncoherentModelConstraints(
    modelAlias,
    allowedModels,
    denyModels,
    options.path,
    options.warn,
  );
  const modelProfiles = resolveModelProfiles(frontmatter, options.path);
  const serviceTier = parseServiceTier(frontmatter['service_tier'], options.path);
  let requestParams = parseRequestParams(frontmatter['request_params'], options.path);
  if (
    serviceTier !== undefined &&
    requestParams !== undefined &&
    Object.hasOwn(requestParams, 'service_tier')
  ) {
    options.warn?.(
      `Frontmatter field "service_tier" in ${options.path} overrides request_params.service_tier; ignoring the nested value`,
    );
    const withoutServiceTier: Record<string, string | number | boolean> = {
      ...requestParams,
    };
    delete withoutServiceTier['service_tier'];
    requestParams = withoutServiceTier;
  }
  const promptOverrides = Object.hasOwn(frontmatter, 'prompt_overrides')
    ? parsePromptOverridesField(frontmatter['prompt_overrides'], 'prompt_overrides', options.path)
    : undefined;
  const systemPromptModeValue = frontmatter['system_prompt_mode'];
  const systemPromptMode =
    systemPromptModeValue === undefined || systemPromptModeValue === null
      ? undefined
      : AgentSystemPromptModeSchema.safeParse(systemPromptModeValue);
  if (systemPromptMode !== undefined && !systemPromptMode.success) {
    throw new AgentFileParseError(
      `Frontmatter field "system_prompt_mode" in ${options.path} must be replace, prepend, append, or inherit`,
    );
  }
  const endpointKeys = options.allowForeignKeys === true
    ? ['endpoint', 'base_url', 'provider_type', 'api_key', 'api_key_env']
    : ['endpoint', 'base_url', 'provider_type', 'api_key', 'api_key_env', 'model'];
  const endpointDeclared = endpointKeys.some((key) => Object.hasOwn(frontmatter, key));
  let endpoint;
  if (options.allowForeignKeys === true && !endpointDeclared) {
    endpoint = undefined;
  } else {
    try {
      endpoint = normalizeEndpointLayer(frontmatter);
    } catch {
      throw new AgentFileParseError(`Invalid endpoint configuration in ${options.path}`);
    }
  }
  if (endpointDeclared && (endpoint === undefined || endpoint.base_url === undefined || endpoint.model === undefined)) {
    throw new AgentFileParseError(`Profile endpoint in ${options.path} requires base_url and model`);
  }
  endpoint = endpoint === undefined ? undefined : redactProfileEndpoint(endpoint);

  const prompt = parsed.body.trim();
  const resolvedSystemPromptMode = systemPromptMode?.data;
  if (resolvedSystemPromptMode === 'inherit') {
    if (prompt.length > 0) {
      throw new AgentFileParseError(
        `Prompt body in ${options.path} must be empty when system_prompt_mode is "inherit"`,
      );
    }
    if (promptOverrides === undefined || [promptOverrides, promptOverrides.main, promptOverrides.independent].every((content) => typeof content !== 'object' || ((content.files?.length ?? 0) === 0 && Object.keys(content.fields ?? {}).length === 0))) {
      throw new AgentFileParseError(
        `Frontmatter field "prompt_overrides" in ${options.path} is required when system_prompt_mode is "inherit"`,
      );
    }
  } else if (prompt.length === 0) {
    throw new AgentFileParseError(`Missing prompt body in ${options.path}`);
  }
  if (
    resolvedSystemPromptMode !== undefined &&
    resolvedSystemPromptMode !== 'replace' &&
    resolvedSystemPromptMode !== 'inherit' &&
    countParentPromptTokens(prompt) !== 0
  ) {
    throw new AgentFileParseError(
      `Prompt body in ${options.path} with system_prompt_mode "${resolvedSystemPromptMode}" does not allow \${parent_prompt} or \${base_prompt}`,
    );
  }

  return {
    name,
    definitionId: options.definitionId ?? options.path,
    contributionRoot: options.contributionRoot ?? dirname(options.path),
    private: privateProfile,
    allowParentNotify,
    parentSteering,
    permissionMode,
    description,
    whenToUse: nonEmptyString(frontmatter['whenToUse']),
    override,
    main: typeof frontmatter['main'] === 'boolean' ? main : undefined,
    tools,
    disallowedTools,
    disabledToolGroups,
    ...subagentPermissions,
    subagentLeases,
    spawnConstraints,
    executor,
    executorOptions,
    executorInstance: parsedInstance?.data,
    executorLaunch: parsedLaunch?.data,
    executorPrompt: parsedExecutorPrompt?.data,
    allowKikiSubagents: parseOptionalBoolean(frontmatter['allow_kiki_subagents'], 'allow_kiki_subagents', options.path),
    kikiContext: parseKikiContext(frontmatter['kiki_context'], options.path),
    injectKikiMcp: parseOptionalBoolean(frontmatter['inject_kiki_mcp'], 'inject_kiki_mcp', options.path),
    modelAlias,
    modelSelection,
    recipe: optionalNonEmptyStringField(frontmatter['recipe'], 'recipe', options.path),
    recipeOptions,
    endpoint,
    restrictModelsToMenu: parseOptionalBoolean(frontmatter['restrict_models_to_menu'], 'restrict_models_to_menu', options.path) ?? false,
    thinkingEffort,
    ...parseModelConstraintFields(frontmatter, options.path),
    modelProfiles,
    serviceTier,
    requestParams,
    contextBudget: parseTokenBudget(frontmatter['context_budget'], 'context_budget', options.path),
    autoCompact: parseAutoCompactTokens(frontmatter['auto_compact'], 'profile auto_compact', options.path),
    contextStrategy: parseContextStrategy(frontmatter['context_strategy'], 'context_strategy', options.path),
    maxCompletionTokens: parseTokenBudget(frontmatter['max_completion_tokens'], 'max_completion_tokens', options.path),
    promptOverrides,
    systemPromptMode: resolvedSystemPromptMode,
    prompt,
    path: options.path,
    source: options.source,
    ...(delegationNotice === undefined ? {} : { delegationNotice }),
  };
}

const MODEL_PROFILE_ENTRY_KEYS = new Set([
  ...MODEL_CONSTRAINT_KEYS,
  'alias',
  'when',
  'thinking_effort',
  'prompt_mode',
  'prompt',
  'allowed_efforts',
  'service_tier',
  'request_params',
  'context_budget',
  'auto_compact',
  'context_strategy',
  'max_completion_tokens',
  'prompt_overrides',
  'recipe_options',
  'main',
  'independent',
]);

function resolveModelProfiles(
  frontmatter: Record<string, unknown>,
  filePath: string,
): AgentFileDefinition['modelProfiles'] {
  if (!Object.hasOwn(frontmatter, 'model_profiles')) return undefined;
  return parseModelProfiles(frontmatter['model_profiles'], 'model_profiles', filePath);
}

function parseModelProfiles(
  value: unknown,
  field: string,
  filePath: string,
): AgentFileDefinition['modelProfiles'] {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) {
    throw new AgentFileParseError(
      `Frontmatter field "${field}" in ${filePath} must be a list of mappings`,
    );
  }
  const out: NonNullable<AgentFileDefinition['modelProfiles']>[number][] = [];
  for (const [index, item] of value.entries()) {
    if (!isRecord(item)) {
      throw new AgentFileParseError(
        `Frontmatter field "${field}[${index}]" in ${filePath} must be a mapping`,
      );
    }
    for (const key of Object.keys(item)) {
      if (!MODEL_PROFILE_ENTRY_KEYS.has(key)) {
        throw new AgentFileParseError(
          `Frontmatter field "${field}[${index}]" in ${filePath} contains unknown key "${key}"`,
        );
      }
    }
    const prefix = `${field}[${index}]`;
    const alias = requiredNonEmptyString(item['alias'], `${prefix}.alias`, filePath);
    const when = optionalNonEmptyStringField(item['when'], `${prefix}.when`, filePath);
    const thinkingEffort = optionalNonEmptyStringField(
      item['thinking_effort'],
      `${prefix}.thinking_effort`,
      filePath,
    );
    const promptMode = parseModelProfilePromptMode(item['prompt_mode'], `${prefix}.prompt_mode`, filePath);
    const prompt = optionalNonEmptyStringField(item['prompt'], `${prefix}.prompt`, filePath);
    if (promptMode !== undefined && prompt === undefined) {
      throw new AgentFileParseError(
        `Frontmatter field "${prefix}.prompt" in ${filePath} is required when prompt_mode is set`,
      );
    }
    if (prompt !== undefined && promptMode === undefined) {
      throw new AgentFileParseError(
        `Frontmatter field "${prefix}.prompt_mode" in ${filePath} is required when prompt is set`,
      );
    }
    if (promptMode !== undefined && prompt !== undefined) {
      validateModelProfilePrompt(promptMode, prompt, prefix, filePath);
    }
    out.push({
      alias,
      when,
      thinkingEffort,
      promptMode,
      prompt,
      main: parseModelPromptBranch(item['main'], prompt, `${prefix}.main`, filePath),
      independent: parseModelPromptBranch(item['independent'], prompt, `${prefix}.independent`, filePath),
      ...parseModelConstraintFields(item, filePath, `${prefix}.`),
      serviceTier: parseServiceTier(item['service_tier'], filePath),
      requestParams: parseRequestParams(item['request_params'], filePath),
      contextBudget: parseTokenBudget(item['context_budget'], `${prefix}.context_budget`, filePath),
      autoCompact: parseAutoCompactTokens(item['auto_compact'], `profile ${prefix}.auto_compact`, filePath),
      contextStrategy: parseContextStrategy(item['context_strategy'], `${prefix}.context_strategy`, filePath),
      maxCompletionTokens: parseTokenBudget(item['max_completion_tokens'], `${prefix}.max_completion_tokens`, filePath),
      promptOverrides: Object.hasOwn(item, 'prompt_overrides')
        ? parsePromptOverridesField(item['prompt_overrides'], `${prefix}.prompt_overrides`, filePath)
        : undefined,
      recipeOptions: parseRecipeOptions(item['recipe_options'], filePath, `${prefix}.recipe_options`),
    });
  }
  return out;
}

function parseModelPromptBranch(
  value: unknown,
  commonPrompt: string | undefined,
  field: string,
  filePath: string,
): import('./agentProfile').AgentModelProfile['main'] {
  if (value === undefined) return undefined;
  if (value === 'off') return value;
  if (value === 'same') {
    if (commonPrompt === undefined) throw new AgentFileParseError(`Frontmatter field "${field}" in ${filePath}: same requires a common prompt`);
    return value;
  }
  if (!isRecord(value) || Object.keys(value).some((key) => key !== 'prompt' && key !== 'prompt_mode')) {
    throw new AgentFileParseError(`Frontmatter field "${field}" in ${filePath} must be same, off, or a prompt_mode/prompt mapping`);
  }
  const promptMode = parseModelProfilePromptMode(value['prompt_mode'], `${field}.prompt_mode`, filePath);
  const prompt = optionalNonEmptyStringField(value['prompt'], `${field}.prompt`, filePath);
  if (promptMode === undefined || prompt === undefined) throw new AgentFileParseError(`Frontmatter field "${field}" in ${filePath} requires both prompt_mode and prompt`);
  validateModelProfilePrompt(promptMode, prompt, field, filePath);
  return { promptMode, prompt };
}

function parsePromptOverridesField(value: unknown, field: string, filePath: string): PromptOverrides {
  try {
    return parsePromptOverrides(value, `frontmatter field "${field}" in ${filePath}`);
  } catch (error) {
    throw new AgentFileParseError(
      error instanceof Error ? error.message : `Invalid frontmatter field "${field}" in ${filePath}`,
      error,
    );
  }
}

function parseTokenBudget(value: unknown, field: string, filePath: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return value;
  throw new AgentFileParseError(`Frontmatter field "${field}" in ${filePath} must be a positive integer token budget`);
}

function parseAutoCompactTokens(value: unknown, field: string, filePath: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return value;
  throw new AgentFileParseError(`Frontmatter field "${field}" in ${filePath} must be an absolute positive integer token count, not a percentage`);
}

function parseModelProfilePromptMode(
  value: unknown,
  field: string,
  filePath: string,
): 'prepend' | 'append' | 'wrap' | undefined {
  if (value === undefined || value === null) return undefined;
  if (value === 'prepend' || value === 'append' || value === 'wrap') return value;
  throw new AgentFileParseError(
    `Frontmatter field "${field}" in ${filePath} must be "prepend", "append", or "wrap"`,
  );
}

function countParentPromptTokens(prompt: string): number {
  return prompt.split('${base_prompt}').length - 1 + (prompt.split('${parent_prompt}').length - 1);
}

function validateModelProfilePrompt(
  mode: 'prepend' | 'append' | 'wrap',
  prompt: string,
  prefix: string,
  filePath: string,
): void {
  const count = countParentPromptTokens(prompt);
  if (mode === 'wrap') {
    if (count !== 1) {
      throw new AgentFileParseError(
        `Frontmatter field "${prefix}.prompt" in ${filePath} with prompt_mode "wrap" requires \${parent_prompt} (or \${base_prompt}) exactly once`,
      );
    }
    return;
  }
  if (count !== 0) {
    throw new AgentFileParseError(
      `Frontmatter field "${prefix}.prompt" in ${filePath} with prompt_mode "${mode}" does not allow \${parent_prompt} or \${base_prompt}`,
    );
  }
}

function rejectModelPreference(value: unknown, filePath: string): void {
  if (value === undefined || value === null) return;
  throw new AgentFileParseError(
    `Frontmatter field "model_preference" in ${filePath} has been removed. Use "model_alias: inherit" to explicitly follow the caller, or set "model_alias" to an exact [models] alias.`,
  );
}

function parseServiceTier(value: unknown, filePath: string): AgentFileDefinition['serviceTier'] {
  if (value === undefined || value === null) return undefined;
  if (value === 'auto' || value === 'default' || value === 'flex' || value === 'priority') {
    return value;
  }
  throw new AgentFileParseError(
    `Frontmatter field "service_tier" in ${filePath} must be "auto", "default", "flex", or "priority"`,
  );
}

function parseExecutorOptions(
  value: unknown,
  filePath: string,
): AgentFileDefinition['executorOptions'] {
  if (value === undefined) return undefined;
  if (!isPlainRecord(value)) {
    throw new AgentFileParseError(
      `Frontmatter field "executor_options" in ${filePath} must be a mapping of scalar string, number, or boolean values`,
    );
  }
  const out: Record<string, string | number | boolean> = {};
  for (const [key, item] of Object.entries(value)) {
    if (
      typeof item !== 'string' &&
      typeof item !== 'number' &&
      typeof item !== 'boolean'
    ) {
      throw new AgentFileParseError(
        `Frontmatter field "executor_options.${key}" in ${filePath} must be a scalar string, number, or boolean value`,
      );
    }
    out[key] = item;
  }
  return out;
}

function parseRecipeOptions(
  value: unknown,
  filePath: string,
  field = 'recipe_options',
): AgentFileDefinition['recipeOptions'] {
  if (value === undefined) return undefined;
  const parsed = recipeOptionValuesSchema.safeParse(value);
  if (!parsed.success) {
    throw new AgentFileParseError(
      `Frontmatter field "${field}" in ${filePath} must be a mapping of recipe ids to booleans`,
    );
  }
  return parsed.data;
}

function parseRequestParams(
  value: unknown,
  filePath: string,
): AgentFileDefinition['requestParams'] {
  if (value === undefined) return undefined;
  if (!isPlainRecord(value)) {
    throw new AgentFileParseError(
      `Frontmatter field "request_params" in ${filePath} must be a mapping of scalar string, number, or boolean values`,
    );
  }
  const out: Record<string, string | number | boolean> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item !== 'string' && typeof item !== 'number' && typeof item !== 'boolean') {
      throw new AgentFileParseError(
        `Frontmatter field "request_params.${key}" in ${filePath} must be a scalar string, number, or boolean value`,
      );
    }
    Object.defineProperty(out, key, {
      value: item,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return out;
}

function aliasTail(alias: string): string {
  return alias.slice(alias.lastIndexOf('/') + 1);
}

function listMatchesAlias(entries: readonly string[], alias: string): boolean {
  const tail = aliasTail(alias);
  return entries.some((entry) => aliasTail(entry) === tail);
}

function warnIncoherentModelConstraints(
  modelAlias: string | undefined,
  allowedModels: readonly string[] | undefined,
  denyModels: readonly string[] | undefined,
  filePath: string,
  warn?: (message: string) => void,
): void {
  if (warn === undefined) return;
  const hasAllowlist = allowedModels !== undefined && allowedModels.length > 0;
  if (modelAlias === undefined) {
    if (hasAllowlist) {
      warn(
        `Frontmatter field "allowed_models" in ${filePath} is set without "model_alias"; lists do not select a model. Supply a dispatch pin or explicit [subagent].default_model inside the hard allowlist`,
      );
    }
    return;
  }
  if (listMatchesAlias(denyModels ?? [], modelAlias)) {
    warn(
      `Frontmatter field "model_alias" in ${filePath} is listed in deny_models; the profile still loads, but binding this alias will fail`,
    );
    return;
  }
  if (hasAllowlist && !listMatchesAlias(allowedModels, modelAlias)) {
    warn(
      `Frontmatter field "model_alias" in ${filePath} is not in allowed_models; the profile still loads, but binding this alias will fail`,
    );
  }
}

function parseBoolean(value: unknown, field: string, filePath: string): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === 'boolean') return value;
  throw new AgentFileParseError(
    `Frontmatter field "${field}" in ${filePath} must be a boolean`,
  );
}

function parseOptionalBoolean(
  value: unknown,
  field: string,
  filePath: string,
): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'boolean') return value;
  throw new AgentFileParseError(
    `Frontmatter field "${field}" in ${filePath} must be a boolean`,
  );
}

function parseContextStrategy(
  value: unknown,
  field: string,
  filePath: string,
): AgentFileDefinition['contextStrategy'] {
  if (value === undefined) return undefined;
  if (value === 'summarize' || value === 'auto' || value === 'fresh') return value;
  throw new AgentFileParseError(
    `Frontmatter field "${field}" in ${filePath} must be "summarize", "auto", or "fresh"`,
  );
}

function parsePermissionMode(
  value: unknown,
  filePath: string,
): import('./agentProfile').AgentPermissionMode | undefined {
  if (value === undefined || value === null) return undefined;
  if (value === 'manual' || value === 'auto' || value === 'review' || value === 'yolo') return value;
  throw new AgentFileParseError(
    `Frontmatter field "permission_mode" in ${filePath} must be "manual", "auto", "review", or "yolo"`,
  );
}

function parseDelegationNotice(
  value: unknown,
  filePath: string,
): 'auto' | 'off' | undefined {
  if (value === undefined || value === null) return undefined;
  if (value === 'auto' || value === 'off') return value;
  throw new AgentFileParseError(
    `Frontmatter field "delegation_notice" in ${filePath} must be "auto" or "off"`,
  );
}

function parseStringList(
  value: unknown,
  field: string,
  filePath: string,
): readonly string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') {
    return value
      .split(',')
      .map((item) => item.trim())
      .filter((item) => item !== '');
  }
  if (!Array.isArray(value)) {
    throw new AgentFileParseError(
      `Frontmatter field "${field}" in ${filePath} must be a comma-separated string or a list of strings`,
    );
  }
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || item.trim() === '') {
      throw new AgentFileParseError(
        `Frontmatter field "${field}" in ${filePath} must be a list of non-empty strings`,
      );
    }
    out.push(item.trim());
  }
  return out;
}

function requiredNonEmptyString(value: unknown, field: string, filePath: string): string {
  if (value !== undefined && value !== null && typeof value !== 'string') {
    throw new AgentFileParseError(
      `Frontmatter field "${field}" in ${filePath} must be a non-empty string`,
    );
  }
  const parsed = nonEmptyString(value);
  if (parsed === undefined) {
    throw new AgentFileParseError(`Missing required frontmatter field "${field}" in ${filePath}`);
  }
  return parsed;
}

function optionalNonEmptyStringField(
  value: unknown,
  field: string,
  filePath: string,
): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || value.trim() === '') {
    throw new AgentFileParseError(
      `Frontmatter field "${field}" in ${filePath} must be a non-empty string`,
    );
  }
  return value.trim();
}

function parseDisabledToolGroups(
  value: unknown,
  filePath: string,
): AgentFileDefinition['disabledToolGroups'] {
  if (value === undefined || value === null) return undefined;
  const entries = parseStringList(value, 'disabled-tool-groups', filePath);
  if (entries === undefined) return undefined;
  const groups: NonNullable<AgentFileDefinition['disabledToolGroups']>[number][] = [];
  for (const entry of entries) {
    if (!isToolGroupId(entry)) {
      throw new AgentFileParseError(
        `Frontmatter field "disabled-tool-groups" in ${filePath} contains unknown tool group "${entry}"`,
      );
    }
    groups.push(entry);
  }
  return groups;
}

function deriveNameFromPath(filePath: string): string | undefined {
  const base = filePath.split(/[\\/]/).pop() ?? '';
  const name = base.replace(/\.[^.]*$/, '');
  return name !== '' ? name : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}
