import { describe, expect, it } from 'vitest';

import { AgentFileParseError, parseAgentFileText } from '#/agentFile';
import type { AgentFileDefinition, AgentFileDiscoveryResult } from '#/agentFileTypes';
import { agentProfileFromFile, profilesFromDiscovery } from '#/agentProfileFromFile';
import { readProfileEndpointSecret } from '#/endpointCredential';
import type { SystemPromptRenderResult } from '#/agentProfile';

const FULL_FILE = `---
name: code-reviewer
description: 严格的代码审查 agent
whenToUse: 代码评审、PR 检查
override: true
tools:
  - Read
  - Grep
  - mcp__github__*
disallowedTools:
  - Bash
allowed_subagents:
  - explore
  - plan
---

你是严格的代码审查者。
`;

function parse(text: string): AgentFileDefinition {
  return parseAgentFileText({ path: '/tmp/agents/reviewer.md', source: 'project', text });
}

describe('parseAgentFileText', () => {
  it('keeps AgentRun selection mode distinct from the fixed model alias', () => {
    expect(parse(FULL_FILE).modelSelection).toBeUndefined();
    for (const mode of ['auto', 'static']) {
      const definition = parse(`---\nname: helper\ndescription: d\nmodel_selection: ${mode}\nmodel_alias: fixed-model\n---\nbody`);
      expect(definition).toMatchObject({ modelSelection: mode, modelAlias: 'fixed-model' });
      expect(agentProfileFromFile(definition, () => ({ text: 'base', environment: { cwd: '', date: { disclosed: false } } }))).toMatchObject({ modelSelection: mode, modelAlias: 'fixed-model' });
    }
    expect(() => parse(`---\nname: helper\ndescription: d\nmodel_selection: random\n---\nbody`)).toThrow(/must be "static" or "auto"/);
  });

  it('defaults menu restriction off and accepts only top-level booleans', () => {
    expect(parse(FULL_FILE).restrictModelsToMenu).toBe(false);
    for (const flag of [true, false]) {
      const definition = parse(`---\nname: helper\ndescription: d\nrestrict_models_to_menu: ${flag}\n---\nbody`);
      expect(definition.restrictModelsToMenu).toBe(flag);
      expect(agentProfileFromFile(definition, () => ({ text: 'base', environment: { cwd: '', date: { disclosed: false } } })).restrictModelsToMenu).toBe(flag);
    }
    for (const value of ['"true"', 'null', '1', '[]']) {
      expect(() => parse(`---\nname: helper\ndescription: d\nrestrict_models_to_menu: ${value}\n---\nbody`)).toThrow(/must be a boolean/);
    }
    for (const nested of ['spawn_constraints:\n  restrict_models_to_menu: true', 'allowed_subagents:\n  - name: child\n    restrict_models_to_menu: true', 'model_profiles:\n  - alias: fast\n    restrict_models_to_menu: true']) {
      expect(() => parse(`---\nname: helper\ndescription: d\n${nested}\n---\nbody`)).toThrow(/restrict_models_to_menu/);
    }
  });
  it('parses recipe_options with strict ids and booleans and projects them onto profiles', () => {
    const definition = parse(`---
name: helper
description: d
recipe: example
recipe_options:
  research: true
  citations.v2: false
model_profiles:
  - alias: sol
    recipe_options:
      review_calibration: true
allowed_subagents:
  - name: reviewer
    model_profiles:
      - alias: sol
        recipe_options:
          review_calibration: false
---
body`);
    expect(definition.recipeOptions).toEqual({ research: true, 'citations.v2': false });
    expect(definition.modelProfiles?.[0]?.recipeOptions).toEqual({ review_calibration: true });
    expect(definition.subagentLeases?.['reviewer']?.modelProfiles?.[0]?.recipeOptions).toEqual({ review_calibration: false });
    const projected = agentProfileFromFile(definition, () => ({ text: 'base', environment: { cwd: '', date: { disclosed: false } } }));
    expect(projected.recipeOptions).toEqual({ research: true, 'citations.v2': false });
    expect(projected.modelProfiles?.[0]?.recipeOptions).toEqual({ review_calibration: true });
    for (const value of ['research: "true"', 'research: 1', 'Research: true', '- research']) {
      expect(() => parse(`---
name: helper
description: d
recipe_options:
  ${value}
---
body`)).toThrow(/recipe_options.*mapping of recipe ids to booleans/);
      expect(() => parse(`---
name: helper
description: d
model_profiles:
  - alias: sol
    recipe_options:
      ${value}
---
body`)).toThrow(/recipe_options.*mapping of recipe ids to booleans/);
    }
  });
  it('parses literal hard rules and named soft recommendations in every model scope', () => {
    const rules = 'allowed_models: [fast, premium]\ndeny_models: [blocked]\nallowed_efforts: []\npreferred_models: [fast]\ndiscouraged_models: [premium]\npreferred_efforts: [max]';
    const text = `---\nname: helper\ndescription: d\n${rules}\nspawn_constraints:\n${rules.split('\n').map((line) => `  ${line}`).join('\n')}\nallowed_subagents:\n  - name: explore\n${rules.split('\n').map((line) => `    ${line}`).join('\n')}\nmodel_profiles:\n  - alias: fast\n${rules.split('\n').map((line) => `    ${line}`).join('\n')}\n---\nbody`;
    const definition = parse(text);
    for (const scope of [definition, definition.spawnConstraints, definition.subagentLeases?.['explore'], definition.modelProfiles?.[0]]) {
      expect(scope).toMatchObject({ allowedModels: ['fast', 'premium'], denyModels: ['blocked'], allowedEfforts: [], preferredModels: ['fast'], discouragedModels: ['premium'], preferredEfforts: ['max'] });
    }
    expect(agentProfileFromFile(definition, () => ({ text: 'base', environment: { cwd: '', date: { disclosed: false } } }))).toMatchObject({ preferredModels: ['fast'], allowedEfforts: [] });
  });

  it.each(['allowed_models: [fast, "*"]', 'deny_models: ["*"]', 'allowed_efforts: 42', 'preferred_models: [false]', 'preferred_efforts: ["*", max]'])('rejects malformed model policy %s', (rule) => {
    expect(() => parse(`---\nname: helper\ndescription: d\n${rule}\n---\nbody`)).toThrow();
  });
  it('keeps context groups opt-in and round-trips each explicit group', () => {
    expect(parse('---\nname: solo\ndescription: d\n---\nbody\n').kikiContext).toBeUndefined();
    for (const group of ['memory', 'board', 'cron', 'threads', 'history', 'hooks']) {
      const definition = parse(`---\nname: solo\ndescription: d\nkiki_context: [${group}]\n---\nbody\n`);
      expect(definition.kikiContext).toEqual([group]);
      expect(agentProfileFromFile(definition, () => ({ text: 'base', environment: { cwd: '', date: { disclosed: false } } })).kikiContext).toEqual([group]);
    }
    expect(parse('---\nname: solo\ndescription: d\nkiki_context: []\n---\nbody\n').kikiContext).toEqual([]);
    expect(() => parse('---\nname: solo\ndescription: d\nkiki_context: [filesystem]\n---\nbody\n')).toThrow();
    expect(() => parse('---\nname: solo\ndescription: d\nkiki_context: true\n---\nbody\n')).toThrow();
  });
  it('keeps Kiki harness delegation opt-in and preserves explicit false', () => {
    expect(parse('---\nname: solo\ndescription: d\n---\nbody\n').allowKikiSubagents).toBeUndefined();
    for (const flag of [true, false]) {
      const def = parse(`---\nname: solo\ndescription: d\nallow_kiki_subagents: ${flag}\n---\nbody\n`);
      expect(def.allowKikiSubagents).toBe(flag);
      expect(agentProfileFromFile(def, () => ({ text: 'base', environment: { cwd: '', date: { disclosed: false } } })).allowKikiSubagents).toBe(flag);
    }
    expect(() => parse('---\nname: solo\ndescription: d\nallow_kiki_subagents: "true"\n---\nbody\n')).toThrow(/boolean/);
  });
  it('keeps Kiki MCP injection opt-in and preserves an explicit false beside context groups', () => {
    expect(parse('---\nname: solo\ndescription: d\nkiki_context: [memory]\n---\nbody\n').injectKikiMcp).toBeUndefined();
    for (const flag of [true, false]) {
      const definition = parse(`---\nname: solo\ndescription: d\ninject_kiki_mcp: ${flag}\nkiki_context: [memory]\nexecutor_prompt:\n  include: [memory_snapshot]\n---\nbody\n`);
      expect(definition.injectKikiMcp).toBe(flag);
      expect(definition.kikiContext).toEqual(['memory']);
      expect(definition.executorPrompt).toMatchObject({ include: ['memory_snapshot'] });
      expect(agentProfileFromFile(definition, () => ({ text: 'base', environment: { cwd: '', date: { disclosed: false } } })).injectKikiMcp).toBe(flag);
    }
    expect(() => parse('---\nname: solo\ndescription: d\ninject_kiki_mcp: "false"\n---\nbody\n')).toThrow(/boolean/);
  });
  it('accepts token-only profile and model-profile auto_compact values', () => {
    const def = parse('---\nname: solo\ndescription: d\nauto_compact: 400000\nmodel_profiles:\n  - alias: opus\n    auto_compact: 300000\n---\nbody\n');
    expect(def.autoCompact).toBe(400_000);
    expect(def.modelProfiles?.[0]?.autoCompact).toBe(300_000);
    expect(agentProfileFromFile(def, () => ({ text: 'base', environment: { cwd: '', date: { disclosed: false } } })).autoCompact).toBe(400_000);
    expect(() => parse('---\nname: solo\ndescription: d\nauto_compact: "85%"\n---\nbody\n')).toThrow(/profile auto_compact.*absolute positive integer token count/);
    expect(() => parse('---\nname: solo\ndescription: d\nmodel_profiles:\n  - alias: opus\n    auto_compact: "85%"\n---\nbody\n')).toThrow(/profile model_profiles\[0\]\.auto_compact.*absolute positive integer token count/);
  });

  it('parses context_strategy at profile and model levels and rejects invalid values', () => {
    const def = parse('---\nname: solo\ndescription: d\ncontext_strategy: auto\nmodel_profiles:\n  - alias: opus\n    context_strategy: fresh\n---\nbody\n');
    const profile = agentProfileFromFile(def, () => ({ text: 'base', environment: { cwd: '', date: { disclosed: false } } }));
    expect(profile.contextStrategy).toBe('auto');
    expect(profile.modelProfiles?.[0]?.contextStrategy).toBe('fresh');
    expect(() => parse('---\nname: solo\ndescription: d\ncontext_strategy: relay\n---\nbody\n')).toThrow(/"context_strategy".*must be/);
    expect(() => parse('---\nname: solo\ndescription: d\nmodel_profiles:\n  - alias: opus\n    context_strategy: invalid\n---\nbody\n')).toThrow(/model_profiles\[0\]\.context_strategy.*must be/);
  });

  it('normalizes structured and flat profile endpoints and keeps literal credentials private', () => {
    const structured = parse(`---
name: structured
description: d
endpoint:
  provider_type: openai-chat
  base_url: https://api.example.test/v1
  model: chat
  api_key: structured-secret
---
body`);
    expect(structured.endpoint).toEqual({
      provider_type: 'openai',
      base_url: 'https://api.example.test/v1',
      model: 'chat',
      api_key: '[REDACTED]',
    });
    expect(readProfileEndpointSecret(structured.endpoint!)).toBe('structured-secret');
    expect(JSON.stringify(structured)).not.toContain('structured-secret');

    const flat = parse(`---
name: flat
description: d
provider_type: openai-legacy
base_url: https://api.example.test/v1
model: chat
api_key_env: PROFILE_API_KEY
capabilities: [tool_use, thinking]
support_efforts: [low, high]
max_context_size: 65536
max_completion_tokens: 32768
request_params: {preserve_thinking: true, temperature: 0}
---
body`);
    expect(flat.endpoint).toEqual({
      provider_type: 'openai',
      base_url: 'https://api.example.test/v1',
      model: 'chat',
      api_key_env: 'PROFILE_API_KEY',
      capabilities: ['tool_use', 'thinking'],
      support_efforts: ['low', 'high'],
      max_context_size: 65536,
      max_completion_tokens: 32768,
      request_params: { preserve_thinking: true, temperature: 0 },
    });
    expect(flat.endpoint?.api_key).toBeUndefined();

    const profile = agentProfileFromFile(structured, () => ({ text: 'base', environment: { cwd: '', date: { disclosed: false } } }));
    expect(profile.endpoint).toBe(structured.endpoint);
    expect(readProfileEndpointSecret(profile.endpoint!)).toBe('structured-secret');
    expect(JSON.stringify(profile)).not.toContain('structured-secret');
  });

  it('requires a complete endpoint when profile endpoint fields are declared', () => {
    expect(() => parse('---\nname: helper\ndescription: d\napi_key: partial-secret\n---\nbody')).toThrow(/requires base_url and model/);
    expect(() => parse('---\nname: helper\ndescription: d\nendpoint:\n  base_url: https://api.example.test/v1\n---\nbody')).toThrow(/requires base_url and model/);
  });

  it('does not expose endpoint secrets in malformed YAML or endpoint schema errors', () => {
    const secret = 'yaml-secret-value';
    let yamlError: unknown;
    try {
      parse(`---\nname: helper\ndescription: d\napi_key: "${secret}\n---\nbody`);
    } catch (error) {
      yamlError = error;
    }
    expect(yamlError).toBeInstanceOf(AgentFileParseError);
    expect(String(yamlError)).not.toContain(secret);
    expect(JSON.stringify(yamlError)).not.toContain(secret);

    const schemaSecret = 'schema-secret-value';
    let schemaError: unknown;
    try {
      parse(`---\nname: helper\ndescription: d\nendpoint:\n  base_url: https://api.example.test/v1\n  model: chat\n  api_key: [${schemaSecret}]\n---\nbody`);
    } catch (error) {
      schemaError = error;
    }
    expect(schemaError).toBeInstanceOf(AgentFileParseError);
    expect(String(schemaError)).not.toContain(schemaSecret);
    expect(JSON.stringify(schemaError)).not.toContain(schemaSecret);
  });

  it('parses a full agent file', () => {
    const def = parse(FULL_FILE);

    expect(def.name).toBe('code-reviewer');
    expect(def.description).toBe('严格的代码审查 agent');
    expect(def.whenToUse).toBe('代码评审、PR 检查');
    expect(def.override).toBe(true);
    expect(def.tools).toEqual(['Read', 'Grep', 'mcp__github__*']);
    expect(def.disallowedTools).toEqual(['Bash']);
    expect(def.allowedSubagents).toEqual(['explore', 'plan']);
    expect(def.prompt).toBe('你是严格的代码审查者。');
    expect(def.source).toBe('project');
  });

  it('parses disabled-tool-groups as a list or comma-separated string', () => {
    const listed = parse('---\nname: solo\ndescription: d\ndisabled-tool-groups: [shell, web]\n---\n\nbody\n');
    expect(listed.disabledToolGroups).toEqual(['shell', 'web']);

    const commaSeparated = parse('---\nname: solo\ndescription: d\ndisabled-tool-groups: shell, fsWrite\n---\n\nbody\n');
    expect(commaSeparated.disabledToolGroups).toEqual(['shell', 'fsWrite']);

    const omitted = parse('---\nname: solo\ndescription: d\n---\n\nbody\n');
    expect(omitted.disabledToolGroups).toBeUndefined();
  });

  it('rejects an unknown tool group in disabled-tool-groups', () => {
    expect(() =>
      parse('---\nname: solo\ndescription: d\ndisabled-tool-groups: [shells]\n---\n\nbody\n'),
    ).toThrow(AgentFileParseError);
  });

  it('projects disabledToolGroups onto the parsed profile', () => {
    const def = parse('---\nname: solo\ndescription: d\ndisabled-tool-groups: [shell]\n---\n\nbody\n');
    const profile = agentProfileFromFile(def, () => ({ text: 'base', environment: { cwd: '', date: { disclosed: false } } }));
    expect(profile.disabledToolGroups).toEqual(['shell']);
  });

  it('leaves optional fields undefined when omitted', () => {
    const def = parse('---\nname: solo\ndescription: d\n---\n\nbody\n');

    expect(def.override).toBe(false);
    expect(def.serviceTier).toBeUndefined();
    expect(def.requestParams).toBeUndefined();
    expect(def.modelProfiles).toBeUndefined();
    expect(def.allowedModels).toBeUndefined();
    expect(def.denyModels).toBeUndefined();
    expect(def.allowedEfforts).toBeUndefined();
    expect(def.tools).toBeUndefined();
    expect(def.disallowedTools).toBeUndefined();
    expect(def.allowedSubagents).toBeUndefined();
    expect(def.whenToUse).toBeUndefined();
    expect(def.prompt).toBe('body');
    expect(def.main).toBeUndefined();
    expect(def.delegationNotice).toBeUndefined();
    expect(def.executor).toBeUndefined();
    expect(def.executorOptions).toBeUndefined();
  });

  it('parses executor and scalar executor options', () => {
    const def = parse(`---
name: solo
description: d
executor: grok-acp
executor_options:
  mode: default
  retries: 2
  enabled: true
---

body
`);

    expect(def.executor).toBe('grok-acp');
    expect(def.executorOptions).toEqual({
      mode: 'default',
      retries: 2,
      enabled: true,
    });
  });

  it('rejects executor_options without an executor', () => {
    expect(() =>
      parse('---\nname: solo\ndescription: d\nexecutor_options:\n  mode: default\n---\n\nbody\n'),
    ).toThrow(/"executor".*required/);
  });

  it('admits an external main without implicitly granting Kiki subagent delegation', () => {
    const profile = parse('---\nname: solo\ndescription: d\nmain: true\nexecutor: grok-acp\n---\n\nbody\n');
    expect(profile).toMatchObject({ main: true, executor: 'grok-acp' });
    expect(profile.allowKikiSubagents).toBeUndefined();
  });

  it('preserves explicit main: false separately from omission', () => {
    expect(parse('---\nname: agent\ndescription: d\nmain: false\n---\nbody').main).toBe(false);
  });

  it('preserves allow_parent_notify values and omission', () => {
    expect(parse('---\nname: solo\ndescription: d\n---\nbody').allowParentNotify).toBeUndefined();
    expect(parse('---\nname: solo\ndescription: d\nallow_parent_notify: false\n---\nbody').allowParentNotify).toBe(false);
    expect(parse('---\nname: solo\ndescription: d\nallow_parent_notify: true\n---\nbody').allowParentNotify).toBe(true);
  });

  it('rejects a non-boolean allow_parent_notify field', () => {
    expect(() => parse('---\nname: solo\ndescription: d\nallow_parent_notify: 1\n---\nbody')).toThrow(
      /"allow_parent_notify".*boolean/,
    );
  });

  it('parses parent_steering inline and multiline strings and rejects invalid values', () => {
    expect(parse('---\nname: solo\ndescription: d\n---\nbody').parentSteering).toBeUndefined();
    expect(
      parse('---\nname: solo\ndescription: d\nparent_steering: Calibrate review findings.\n---\nbody').parentSteering,
    ).toBe('Calibrate review findings.');
    expect(
      parse('---\nname: solo\ndescription: d\nparent_steering: |\n  Line one.\n  Line two.\n---\nbody').parentSteering,
    ).toBe('Line one.\nLine two.');
    expect(() => parse('---\nname: solo\ndescription: d\nparent_steering: "   "\n---\nbody')).toThrow(
      /"parent_steering".*non-empty string/,
    );
    expect(() => parse('---\nname: solo\ndescription: d\nparent_steering: 42\n---\nbody')).toThrow(
      /"parent_steering".*non-empty string/,
    );
  });

  it('parses main: true as a curation flag', () => {
    const def = parse('---\nname: solo\ndescription: d\nmain: true\n---\n\nbody\n');
    expect(def.main).toBe(true);
  });

  it('parses delegation_notice off', () => {
    const def = parse('---\nname: solo\ndescription: d\ndelegation_notice: off\n---\n\nbody\n');
    expect(def.delegationNotice).toBe('off');
  });

  it('rejects an unsupported delegation_notice', () => {
    expect(() =>
      parse('---\nname: solo\ndescription: d\ndelegation_notice: always\n---\n\nbody\n'),
    ).toThrow(/"delegation_notice"/);
  });

  it('parses permission_mode and rejects unsupported values', () => {
    expect(parse('---\nname: solo\ndescription: d\npermission_mode: manual\n---\n\nbody\n').permissionMode).toBe('manual');
    expect(() => parse('---\nname: solo\ndescription: d\npermission_mode: unsafe\n---\n\nbody\n')).toThrow(/"permission_mode"/);
  });

  it('parses exact model, effort, and service tier fields', () => {
    const def = parse(
      '---\nname: solo\ndescription: d\nmodel_alias: fast-model\nthinking_effort: low\nservice_tier: priority\n---\n\nbody\n',
    );
    expect(def).toMatchObject({
      modelAlias: 'fast-model',
      thinkingEffort: 'low',
      serviceTier: 'priority',
    });
  });

  it('parses model_profiles as advisory entries without consuming model_alias', () => {
    const def = parse(`---
name: solo
description: d
model_alias: gpt-5.6-sol
thinking_effort: high
model_profiles:
  - alias: axon-message/grok-4.6
    when: Scope and acceptance checks are already named and a fast decisive pass beats waiting.
    thinking_effort: high
  - alias: axon-message/deepseek-v4-pro-0813
    when: Ordinary coding where DeepSeek Pro can finish the acceptance checks.
---

body
`);

    expect(def.modelAlias).toBe('gpt-5.6-sol');
    expect(def.thinkingEffort).toBe('high');
    expect(def.modelProfiles).toEqual([
      {
        alias: 'axon-message/grok-4.6',
        when: 'Scope and acceptance checks are already named and a fast decisive pass beats waiting.',
        thinkingEffort: 'high',
      },
      {
        alias: 'axon-message/deepseek-v4-pro-0813',
        when: 'Ordinary coding where DeepSeek Pro can finish the acceptance checks.',
      },
    ]);
  });

  it('keeps two model_profiles entries that share an alias with different thinking_effort', () => {
    const def = parse(`---
name: solo
description: d
model_profiles:
  - alias: shared-model
    when: Fast pass.
    thinking_effort: low
  - alias: shared-model
    when: Careful pass.
    thinking_effort: high
---

body
`);

    expect(def.modelProfiles).toEqual([
      { alias: 'shared-model', when: 'Fast pass.', thinkingEffort: 'low' },
      { alias: 'shared-model', when: 'Careful pass.', thinkingEffort: 'high' },
    ]);
  });

  it('accepts alias-only model-profile candidates', () => {
    const definition = parse('---\nname: solo\ndescription: d\nmodel_profiles:\n  - alias: other-model\n---\n\nbody\n');
    expect(definition.modelProfiles).toEqual([{ alias: 'other-model' }]);
  });

  it('parses independent profile budgets and per-model request overrides', () => {
    const definition = parse(`---
name: solo
description: d
context_budget: 64000
max_completion_tokens: 8000
model_profiles:
  - alias: other-model
    context_budget: 32000
    max_completion_tokens: 4000
    service_tier: flex
    request_params:
      temperature: 0.4
      top_p: 0.8
---
body
`);
    expect(definition).toMatchObject({ contextBudget: 64000, maxCompletionTokens: 8000 });
    expect(definition.modelProfiles?.[0]).toMatchObject({
      alias: 'other-model', contextBudget: 32000, maxCompletionTokens: 4000,
      serviceTier: 'flex', requestParams: { temperature: 0.4, top_p: 0.8 },
    });
    expect(() => parse('---\nname: solo\ndescription: d\ncontext_budget: 0\n---\nbody')).toThrow(/positive integer/);
  });

  it('rejects a model_profiles entry with an unknown key', () => {
    expect(() =>
      parse(
        '---\nname: solo\ndescription: d\nmodel_profiles:\n  - alias: other-model\n    when: now\n    rank: 1\n---\n\nbody\n',
      ),
    ).toThrow(/unknown key "rank"/);
  });

  it.each([
    ['bare string', 'model_profiles: other-model'],
    ['scalar', 'model_profiles: 42'],
    ['mapping', 'model_profiles:\n  alias: other-model\n  when: now'],
  ])('rejects model_profiles when it is a %s rather than a list', (_label, field) => {
    expect(() => parse(`---\nname: solo\ndescription: d\n${field}\n---\n\nbody\n`)).toThrow(
      /"model_profiles"/,
    );
  });

  it('parses model_profiles with prompt delta and allowed_efforts', () => {
    const def = parse(`---
name: solo
description: d
model_profiles:
  - alias: k3-256k
    when: System-level reasoning.
    thinking_effort: max
    allowed_efforts: [max]
    prompt_mode: prepend
    prompt: |
      Reason at the system level.
---

body
`);

    expect(def.modelProfiles).toEqual([
      {
        alias: 'k3-256k',
        when: 'System-level reasoning.',
        thinkingEffort: 'max',
        allowedEfforts: ['max'],
        promptMode: 'prepend',
        prompt: 'Reason at the system level.',
      },
    ]);
  });

  it('accepts wrap prompt with parent_prompt exactly once', () => {
    const def = parse(`---
name: solo
description: d
model_profiles:
  - alias: k3-256k
    when: wrap it
    prompt_mode: wrap
    prompt: |
      BEFORE
      \${parent_prompt}
      AFTER
---

body
`);

    expect(def.modelProfiles?.[0]).toMatchObject({
      promptMode: 'wrap',
      prompt: 'BEFORE\n${parent_prompt}\nAFTER',
    });
  });

  it('rejects wrap prompt without a parent token', () => {
    expect(() =>
      parse(`---
name: solo
description: d
model_profiles:
  - alias: k3-256k
    when: wrap it
    prompt_mode: wrap
    prompt: no parent
---

body
`),
    ).toThrow(/exactly once/);
  });

  it('rejects the removed recommended_models key', () => {
    expect(() => parseAgentFileText({
      path: '/tmp/agents/reviewer.md',
      source: 'project',
      text: '---\nname: solo\ndescription: d\nrecommended_models:\n  - alias: other-model\n---\n\nbody\n',
    })).toThrow('Unknown frontmatter field "recommended_models"');
  });

  it.each(['auto', 'default', 'flex', 'priority'] as const)(
    'accepts the %s service tier',
    (serviceTier) => {
      const def = parse(
        `---\nname: solo\ndescription: d\nservice_tier: ${serviceTier}\n---\n\nbody\n`,
      );
      expect(def.serviceTier).toBe(serviceTier);
    },
  );

  it('rejects unsupported or non-string service tiers', () => {
    expect(() =>
      parse('---\nname: solo\ndescription: d\nservice_tier: premium\n---\n\nbody\n'),
    ).toThrow(/"service_tier"/);
    expect(() =>
      parse('---\nname: solo\ndescription: d\nservice_tier: 42\n---\n\nbody\n'),
    ).toThrow(/"service_tier"/);
  });

  it.each([
    [
      'block',
      'request_params:\n  seed: 42\n  enabled: true\n  label: fast',
    ],
    [
      'inline',
      'request_params: { seed: 42, enabled: true, label: fast }',
    ],
  ])('parses a %s scalar request_params map', (_style, field) => {
    const def = parse(`---\nname: solo\ndescription: d\n${field}\n---\n\nbody\n`);

    expect(def.requestParams).toEqual({ seed: 42, enabled: true, label: 'fast' });
  });

  it('keeps __proto__ as data without polluting the request-params prototype', () => {
    const def = parse(
      '---\nname: solo\ndescription: d\nrequest_params:\n  __proto__: polluted\n  seed: 42\n---\n\nbody\n',
    );

    expect(Object.hasOwn(def.requestParams!, '__proto__')).toBe(true);
    expect(def.requestParams?.['__proto__']).toBe('polluted');
    expect(Object.getPrototypeOf(def.requestParams)).toBe(Object.prototype);
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
  });

  it.each([
    'request_params:\n  nested:\n    value: true',
    'request_params:\n  values: [one, two]',
    'request_params: null',
  ])('rejects non-scalar request_params values: %s', (field) => {
    expect(() =>
      parse(`---\nname: solo\ndescription: d\n${field}\n---\n\nbody\n`),
    ).toThrow(AgentFileParseError);
  });

  it('warns and lets service_tier override request_params.service_tier', () => {
    const warnings: string[] = [];
    const def = parseAgentFileText({
      path: '/tmp/agents/reviewer.md',
      source: 'project',
      text: '---\nname: solo\ndescription: d\nservice_tier: priority\nrequest_params:\n  service_tier: flex\n  seed: 42\n---\n\nbody\n',
      warn: (message) => warnings.push(message),
    });

    expect(def.serviceTier).toBe('priority');
    expect(def.requestParams).toEqual({ seed: 42 });
    expect(warnings).toEqual([
      expect.stringContaining('service_tier" in /tmp/agents/reviewer.md overrides request_params.service_tier'),
    ]);
  });

  it('rejects the removed model_preference field outright', () => {
    expect(() =>
      parse('---\nname: solo\ndescription: d\nmodel_preference: primary\n---\n\nbody\n'),
    ).toThrow(/"model_preference".+has been removed/);
  });

  it('rejects missing frontmatter', () => {
    expect(() => parse('no frontmatter here')).toThrow(AgentFileParseError);
  });

  it('rejects non-mapping frontmatter', () => {
    expect(() => parse('---\n- just\n- a\n- list\n---\n\nbody\n')).toThrow(/mapping/);
  });

  it('rejects invalid yaml frontmatter', () => {
    expect(() => parse('---\nfoo: [unclosed\n---\n\nbody\n')).toThrow(AgentFileParseError);
  });

  it('derives the name from the file name when omitted', () => {
    const def = parse('---\ndescription: d\n---\n\nbody\n');

    expect(def.name).toBe('reviewer');
  });

  it('rejects when the name is neither provided nor derivable', () => {
    expect(() =>
      parseAgentFileText({
        path: '/tmp/agents/.md',
        source: 'project',
        text: '---\ndescription: d\n---\n\nbody\n',
      }),
    ).toThrow(/"name"/);
  });

  it('accepts underscore names from frontmatter and filenames, but rejects invalid separators', () => {
    expect(parse('---\nname: contestant_deepseek\ndescription: d\n---\nbody\n').name).toBe('contestant_deepseek');
    expect(parseAgentFileText({
      path: '/tmp/agents/contestant_deepseek.md',
      source: 'project',
      text: '---\ndescription: d\n---\nbody\n',
    }).name).toBe('contestant_deepseek');
    for (const name of ['CodeReviewer', 'code__reviewer', 'code-_reviewer', 'code reviewer']) {
      expect(() => parse(`---\nname: ${name}\ndescription: d\n---\nbody\n`)).toThrow(/hyphens or underscores/);
    }
  });

  it('rejects a missing description', () => {
    expect(() => parse('---\nname: solo\n---\n\nbody\n')).toThrow(/"description"/);
  });

  it('accepts mixed lowercase hyphen/underscore names', () => {
    expect(parse('---\nname: code-reviewer_deepseek\ndescription: d\n---\nbody\n').name).toBe('code-reviewer_deepseek');
  });

  it('rejects unknown top-level frontmatter keys', () => {
    expect(() =>
      parse('---\nname: solo\ndescription: d\nmode: subagent\n---\n\nbody\n'),
    ).toThrow(/Unknown frontmatter field "mode"/);
  });

  it('rejects a non-boolean override field', () => {
    expect(() => parse('---\nname: solo\ndescription: d\noverride: yes\n---\n\nbody\n')).toThrow(
      /"override"/,
    );
  });

  it('accepts a comma-separated tools string (Claude Code style)', () => {
    const def = parse(
      '---\nname: solo\ndescription: d\ntools: Read, Grep,mcp__github__*\ndisallowedTools: Bash\n---\n\nbody\n',
    );

    expect(def.tools).toEqual(['Read', 'Grep', 'mcp__github__*']);
    expect(def.disallowedTools).toEqual(['Bash']);
  });

  it('treats a lone "*" tools field as all tools', () => {
    const fromString = parse('---\nname: solo\ndescription: d\ntools: "*"\n---\n\nbody\n');
    const fromList = parse('---\nname: solo\ndescription: d\ntools:\n  - "*"\n---\n\nbody\n');

    expect(fromString.tools).toBeUndefined();
    expect(fromList.tools).toBeUndefined();
  });

  it('accepts a comma-separated subagents string', () => {
    const def = parse('---\nname: solo\ndescription: d\nallowed_subagents: explore, plan\n---\n\nbody\n');

    expect(def.allowedSubagents).toEqual(['explore', 'plan']);
  });

  it('accepts native engine identities in preset permission lists without permitting virtual profile definitions', () => {
    const def = parse('---\nname: lead\ndescription: d\nallowed_subagents: ["engine:codex-app-server", helper]\npreferred_subagents: ["engine:claude-acp"]\ndeny_subagents: ["engine:agy-cli"]\n---\nbody');
    expect(def).toMatchObject({ allowedSubagents: ['engine:codex-app-server', 'helper'],
      preferredSubagents: ['engine:claude-acp'], denySubagents: ['engine:agy-cli'] });
    for (const invalid of ['engine:', 'engine:has space']) expect(() => parse(`---\nname: lead\ndescription: d\nallowed_subagents: ["${invalid}"]\n---\nbody`)).toThrow();
    expect(() => parse('---\nname: engine:codex-app-server\ndescription: d\n---\nbody')).toThrow(/Invalid agent name/);
  });

  it('treats a lone "*" subagents field as all subagent types', () => {
    const def = parse('---\nname: solo\ndescription: d\nallowed_subagents: "*"\n---\n\nbody\n');

    expect(def.allowedSubagents).toBeUndefined();
  });

  it('rejects a non-string, non-list subagents field', () => {
    expect(() => parse('---\nname: solo\ndescription: d\nallowed_subagents: 42\n---\n\nbody\n')).toThrow(
      /"allowed_subagents"/,
    );
  });

  it('keeps preset permission, preference and the spawn switch independent', () => {
    const definition = parse('---\nname: solo\ndescription: d\nallowed_subagents: [explore, worker]\npreferred_subagents: [worker]\ndeny_subagents: [reviewer]\ncan_spawn_subagents: false\n---\nbody');
    expect(definition).toMatchObject({ allowedSubagents: ['explore', 'worker'], preferredSubagents: ['worker'], denySubagents: ['reviewer'], canSpawnSubagents: false });
    for (const fields of ['', 'allowed_subagents: null', 'allowed_subagents: ["*"]']) {
      const parsed = parse(`---\nname: solo\ndescription: d\n${fields}\n---\nbody`);
      expect(parsed.allowedSubagents).toBeUndefined();
      expect(parsed.canSpawnSubagents).toBeUndefined();
    }
    const empty = parse('---\nname: solo\ndescription: d\nallowed_subagents: []\npreferred_subagents: []\n---\nbody');
    expect(empty.allowedSubagents).toEqual([]);
    expect(empty.preferredSubagents).toEqual([]);
    expect(empty.canSpawnSubagents).toBeUndefined();
  });

  it.each(['subagents: []', 'subagent_policy: advisory'])('rejects removed author fields with migration guidance: %s', (fields) => {
    expect(() => parse(`---\nname: solo\ndescription: d\n${fields}\n---\nbody`)).toThrow(/has been removed; use allowed_subagents/);
  });

  it.each(['allowed_subagents: 42', 'preferred_subagents: ["*"]', 'deny_subagents: [false]', 'can_spawn_subagents: "false"'])('rejects malformed declarations: %s', (fields) => {
    expect(() => parse(`---\nname: solo\ndescription: d\n${fields}\n---\nbody`)).toThrow();
  });

  it('rejects a non-string, non-list tools field', () => {
    expect(() => parse('---\nname: solo\ndescription: d\ntools: 42\n---\n\nbody\n')).toThrow(
      /"tools"/,
    );
  });

  it('parses allowed_models and deny_models as a YAML list or comma-separated string', () => {
    const fromList = parse(`---
name: solo
description: d
allowed_models:
  - fast-model
  - k3-review
deny_models:
  - heavy-model
---

body
`);
    const fromString = parse(
      '---\nname: solo\ndescription: d\nallowed_models: fast-model, k3-review\ndeny_models: heavy-model\n---\n\nbody\n',
    );

    expect(fromList.allowedModels).toEqual(['fast-model', 'k3-review']);
    expect(fromList.denyModels).toEqual(['heavy-model']);
    expect(fromString.allowedModels).toEqual(['fast-model', 'k3-review']);
    expect(fromString.denyModels).toEqual(['heavy-model']);
  });

  it('warns when model_alias is excluded by the profile\'s own constraints and still loads', () => {
    const denyWarnings: string[] = [];
    const denied = parseAgentFileText({
      path: '/tmp/agents/reviewer.md',
      source: 'project',
      text: '---\nname: solo\ndescription: d\nmodel_alias: heavy-model\ndeny_models: [heavy-model]\n---\n\nbody\n',
      warn: (message) => denyWarnings.push(message),
    });
    expect(denied.modelAlias).toBe('heavy-model');
    expect(denied.denyModels).toEqual(['heavy-model']);
    expect(denyWarnings).toEqual([
      expect.stringContaining('model_alias" in /tmp/agents/reviewer.md is listed in deny_models'),
    ]);

    const allowWarnings: string[] = [];
    const excluded = parseAgentFileText({
      path: '/tmp/agents/reviewer.md',
      source: 'project',
      text: '---\nname: solo\ndescription: d\nmodel_alias: k3-review\nallowed_models: [fast-model]\n---\n\nbody\n',
      warn: (message) => allowWarnings.push(message),
    });
    expect(excluded.modelAlias).toBe('k3-review');
    expect(excluded.allowedModels).toEqual(['fast-model']);
    expect(allowWarnings).toEqual([
      expect.stringContaining('model_alias" in /tmp/agents/reviewer.md is not in allowed_models'),
    ]);
  });

  it('does not warn when model_alias and a constraint entry are equivalent spellings', () => {
    const warnings: string[] = [];
    const parsed = parseAgentFileText({
      path: '/tmp/agents/reviewer.md',
      source: 'project',
      text: '---\nname: solo\ndescription: d\nmodel_alias: fast-model\nallowed_models: [vendor/fast-model]\n---\n\nbody\n',
      warn: (message) => warnings.push(message),
    });
    expect(parsed.modelAlias).toBe('fast-model');
    expect(warnings).toEqual([]);
  });

  it('warns when an allowlist is declared without model_alias', () => {
    const warnings: string[] = [];
    const parsed = parseAgentFileText({
      path: '/tmp/agents/reviewer.md',
      source: 'project',
      text: '---\nname: solo\ndescription: d\nallowed_models: [fast-model]\n---\n\nbody\n',
      warn: (message) => warnings.push(message),
    });
    expect(parsed.modelAlias).toBeUndefined();
    expect(parsed.allowedModels).toEqual(['fast-model']);
    expect(warnings).toEqual([
      expect.stringContaining('allowed_models" in /tmp/agents/reviewer.md is set without "model_alias"'),
    ]);
  });

  it('does not warn when only deny_models is declared without model_alias', () => {
    const warnings: string[] = [];
    parseAgentFileText({
      path: '/tmp/agents/reviewer.md',
      source: 'project',
      text: '---\nname: solo\ndescription: d\ndeny_models: [heavy-model]\n---\n\nbody\n',
      warn: (message) => warnings.push(message),
    });
    expect(warnings).toEqual([]);
  });

  it('rejects a non-string, non-list allowed_models field', () => {
    expect(() =>
      parse('---\nname: solo\ndescription: d\nallowed_models: 42\n---\n\nbody\n'),
    ).toThrow(/"allowed_models"/);
  });

  it('rejects non-string tool entries', () => {
    expect(() =>
      parse('---\nname: solo\ndescription: d\ntools:\n  - 42\n---\n\nbody\n'),
    ).toThrow(/non-empty strings/);
  });

  it('rejects an empty prompt body', () => {
    expect(() => parse('---\nname: solo\ndescription: d\n---\n')).toThrow(/prompt body/);
  });

  it('parses a mixed subagents list into names plus leases', () => {
    const def = parse(`---
name: grok-play
description: d
spawn_constraints:
  allowed_models: [grok-4.6, grok-4.6-fast]
  allowed_efforts: [low, medium, high]
allowed_subagents:
  - explore
  - name: worker-lite
    model_alias: grok-4.6-fast
    thinking_effort: high
    allowed_models: [grok-4.6, grok-4.6-fast]
    tools: [Bash, Read, Grep, Glob]
    prompt_mode: append
    prompt: ignore worktrees
  - name: reviewer
    deny_models: [gpt-5.6-sol]
    whenToUse: only review kiki diffs
---

body
`);
    expect(def.allowedSubagents).toEqual(['explore', 'worker-lite', 'reviewer']);
    expect(def.spawnConstraints).toEqual({
      allowedModels: ['grok-4.6', 'grok-4.6-fast'],
      allowedEfforts: ['low', 'medium', 'high'],
    });
    expect(def.subagentLeases?.['worker-lite']).toMatchObject({
      name: 'worker-lite',
      modelAlias: 'grok-4.6-fast',
      thinkingEffort: 'high',
      allowedModels: ['grok-4.6', 'grok-4.6-fast'],
      tools: ['Bash', 'Read', 'Grep', 'Glob'],
      promptMode: 'append',
      prompt: 'ignore worktrees',
    });
    expect(def.subagentLeases?.['reviewer']).toMatchObject({
      name: 'reviewer',
      denyModels: ['gpt-5.6-sol'],
      whenToUse: 'only review kiki diffs',
    });
    expect(def.subagentLeases?.['explore']).toBeUndefined();
  });

  it('keeps a string-only subagents list without a lease table', () => {
    const def = parse(FULL_FILE);
    expect(def.allowedSubagents).toEqual(['explore', 'plan']);
    expect(def.subagentLeases).toBeUndefined();
    expect(def.spawnConstraints).toBeUndefined();
  });

  it('normalizes redundant names while retaining their lease mapping', () => {
    const definition = parse(`---
name: solo
description: d
allowed_subagents:
  - explore
  - explore
  - name: explore
    model_alias: grok-4.6
---

body
`);
    expect(definition.allowedSubagents).toEqual(['explore']);
    expect(definition.subagentLeases?.['explore']?.modelAlias).toBe('grok-4.6');
  });

  it('rejects a dotted lease name', () => {
    expect(() =>
      parse(`---
name: solo
description: d
allowed_subagents:
  - name: explore.flash
    model_alias: grok-4.6
---

body
`),
    ).toThrow(/profile name, not a route id/);
  });

  it('rejects prompt_mode replace on a lease', () => {
    expect(() =>
      parse(`---
name: solo
description: d
allowed_subagents:
  - name: worker-lite
    prompt_mode: replace
    prompt: no
---

body
`),
    ).toThrow(/cannot be "replace"/);
  });

  it('rejects nested mappings inside a lease subagents overlay', () => {
    expect(() =>
      parse(`---
name: solo
description: d
allowed_subagents:
  - name: worker-lite
    allowed_subagents:
      - name: explore
        model_alias: grok-4.6
---

body
`),
    ).toThrow(/list of non-empty strings/);
  });

  it('rejects spawn_constraints nested on a lease entry', () => {
    expect(() =>
      parse(`---
name: solo
description: d
allowed_subagents:
  - name: worker-lite
    spawn_constraints:
      allowed_models: [grok-4.6]
---

body
`),
    ).toThrow(/cannot be overlaid/);
  });

  it('rejects an unknown lease key', () => {
    expect(() =>
      parse(`---
name: solo
description: d
allowed_subagents:
  - name: worker-lite
    rank: 1
---

body
`),
    ).toThrow(/unknown key "rank"/);
  });

  it.each([
    ['[]', []],
    ['"*"', undefined],
    ['["*"]', undefined],
    ['[example]', ['example']],
  ])('preserves allowed_models %s semantics for profiles, leases, and spawn constraints', (value, expected) => {
    const def = parse(`---\nname: solo\ndescription: d\nallowed_models: ${value}\nspawn_constraints:\n  allowed_models: ${value}\nallowed_subagents:\n  - name: worker\n    allowed_models: ${value}\n---\n\nbody\n`);
    expect(def.allowedModels).toEqual(expected);
    expect(def.spawnConstraints?.allowedModels).toEqual(expected);
    expect(def.subagentLeases?.['worker']?.allowedModels).toEqual(expected);
  });

  it('parses profile and model-profile prompt overrides', () => {
    const def = parse(`---
name: solo
description: d
prompt_overrides:
  files: [profile.toml]
  fields:
    system.language: profile
model_profiles:
  - alias: fast
    prompt_overrides:
      fields:
        system.language: profile-model
---
body
`);
    expect(def.promptOverrides).toEqual({
      files: ['profile.toml'],
      fields: { 'system.language': 'profile' },
    });
    expect(def.modelProfiles?.[0]?.promptOverrides).toEqual({
      fields: { 'system.language': 'profile-model' },
    });
  });

  it('accepts inherit only with an empty body and non-empty prompt overrides', () => {
    const def = parse(`---
name: solo
description: d
system_prompt_mode: inherit
prompt_overrides:
  fields:
    system.language: inherited
---
`);
    expect(def).toMatchObject({
      systemPromptMode: 'inherit',
      prompt: '',
      promptOverrides: { fields: { 'system.language': 'inherited' } },
    });
    expect(() => parse('---\nname: solo\ndescription: d\nsystem_prompt_mode: inherit\n---\n')).toThrow(/prompt_overrides/);
    expect(() => parse('---\nname: solo\ndescription: d\nsystem_prompt_mode: inherit\nprompt_overrides:\n  fields:\n    system.language: x\n---\nbody')).toThrow(/must be empty/);
  });
});

describe('agentProfileFromFile', () => {
  const base: AgentFileDefinition = {
    name: 'reviewer',
    definitionId: '/tmp/agents/reviewer.md',
    contributionRoot: '/tmp/agents',
    private: false,
    description: 'd',
    whenToUse: 'reviews',
    override: false,
    prompt: 'PROMPT_BODY',
    path: '/tmp/agents/reviewer.md',
    source: 'user',
  };
  const basePrompt = (): SystemPromptRenderResult => ({
    text: 'BASE_PROMPT',
    environment: {
      cwd: '',
      date: { disclosed: false },
    },
  });

  it('projects explicit executor binding normalization from the validation port', () => {
    const definition = {
      ...base,
      executor: 'grok-acp',
      modelAlias: 'grok-4.6',
      thinkingEffort: 'xhigh',
    };
    const discovery: AgentFileDiscoveryResult = {
      agents: [definition],
      routes: [],
      skipped: [],
      scannedRoots: ['/tmp/agents'],
      scopedBindings: new Map(),
      sourceDefinitions: new Map([[definition.definitionId, definition]]),
      dependencyIndex: new Map(),
      diagnostics: [],
    };

    const contribution = profilesFromDiscovery(discovery, basePrompt, undefined, {
      allowExternal: true,
      validateExecutor: (_id, _options, binding) => ({
        ok: true,
        binding: {
          modelAlias: `${binding.modelAlias}-validated`,
          thinkingEffort: binding.thinkingEffort,
        },
      }),
    });

    expect(contribution.profiles[0]).toMatchObject({
      modelAlias: 'grok-4.6-validated',
      thinkingEffort: 'xhigh',
    });
    expect(contribution.sourceDefinitions?.get(definition.definitionId)).toMatchObject({
      modelAlias: 'grok-4.6-validated',
      thinkingEffort: 'xhigh',
    });
  });

  it('omits an external profile when the validation port returns a diagnostic', () => {
    const definition = {
      ...base,
      executor: 'missing-executor',
      modelAlias: 'external-model',
    };
    const discovery: AgentFileDiscoveryResult = {
      agents: [definition],
      routes: [],
      skipped: [],
      scannedRoots: ['/tmp/agents'],
      scopedBindings: new Map(),
      sourceDefinitions: new Map([[definition.definitionId, definition]]),
      dependencyIndex: new Map(),
      diagnostics: [],
    };

    const contribution = profilesFromDiscovery(discovery, basePrompt, undefined, {
      allowExternal: true,
      validateExecutor: () => ({ ok: false, diagnostic: 'provider missing' }),
    });

    expect(contribution.profiles).toEqual([]);
    expect(contribution.sourceDefinitions?.size).toBe(0);
    expect(contribution.skipped).toEqual([
      expect.objectContaining({ reason: 'provider missing', code: 'agent_executor.invalid_profile',
        profileName: definition.name, executor: 'missing-executor' }),
    ]);
    expect(contribution.diagnostics).toEqual([
      expect.objectContaining({ message: 'provider missing' }),
    ]);
    const legacy = profilesFromDiscovery(discovery, basePrompt, undefined, {
      allowExternal: true,
      validateExecutor: () => 'legacy provider missing',
    });
    expect(legacy.profiles).toEqual([]);
    expect(legacy.skipped).toEqual([
      expect.objectContaining({ reason: 'legacy provider missing', code: 'agent_executor.invalid_profile' }),
    ]);
    const denied = profilesFromDiscovery(discovery, basePrompt, undefined, {
      allowExternal: false,
      reason: 'source permission denied',
      validateExecutor: () => { throw new Error('denied source must not validate an executor'); },
    });
    expect(denied.profiles).toEqual([]);
    expect(denied.sourceDefinitions?.size).toBe(0);
    expect(denied.skipped).toEqual([expect.objectContaining({ reason: 'source permission denied', code: 'agent_executor.source_not_allowed' })]);
    expect(denied.diagnostics).toEqual([expect.objectContaining({ message: 'source permission denied', code: 'agent_executor.source_not_allowed' })]);
  });

  it('returns a plain body verbatim and injects no unreferenced context', () => {
    const profile = agentProfileFromFile(base, basePrompt);
    const prompt = profile.systemPrompt({
      agentsMd: 'AGENTS_MD_CONTENT',
      skills: 'SKILLS_LISTING',
      pluginSections: 'PLUGIN_INSTRUCTIONS',
    });

    expect(prompt).toBe('PROMPT_BODY');
    expect(profile.tools).toBeUndefined();
    expect(profile.sourcePath).toBe('/tmp/agents/reviewer.md');
    expect(profile.whenToUse).toBe('reviews');
    expect(profile.override).toBe(false);
  });

  it('substitutes context variables in the body', () => {
    const profile = agentProfileFromFile(
      { ...base, prompt: 'cwd=${cwd} agents=${agents_md} skills=${skills}' },
      basePrompt,
    );
    const prompt = profile.systemPrompt({
      cwd: '/work',
      agentsMd: 'AGENTS_MD_CONTENT',
      skills: 'SKILLS_LISTING',
    });

    expect(prompt).toBe('cwd=/work agents=AGENTS_MD_CONTENT skills=SKILLS_LISTING');
  });

  it('empties ${skills} when the file allowlist drops the Skill tool', () => {
    const profile = agentProfileFromFile(
      { ...base, prompt: 'skills=${skills}', tools: ['Read'] },
      basePrompt,
    );

    expect(profile.systemPrompt({ skills: 'SKILLS_LISTING' })).toBe('skills=');
  });

  it('empties ${skills} when Skill is in disallowedTools', () => {
    const profile = agentProfileFromFile(
      { ...base, prompt: 'skills=${skills}', disallowedTools: ['Skill'] },
      basePrompt,
    );

    expect(profile.systemPrompt({ skills: 'SKILLS_LISTING' })).toBe('skills=');
  });

  it('embeds the effective default prompt via ${base_prompt}', () => {
    const profile = agentProfileFromFile(
      { ...base, prompt: 'extra instructions\n\n${base_prompt}' },
      basePrompt,
    );

    expect(profile.systemPrompt({})).toBe('extra instructions\n\nBASE_PROMPT');
  });

  it('embeds the effective default prompt via ${parent_prompt} and the builtin via ${builtin_prompt}', () => {
    const profile = agentProfileFromFile(
      { ...base, prompt: 'parent=${parent_prompt} builtin=${builtin_prompt}' },
      basePrompt,
      () => ({
        text: 'BUILTIN_PROMPT',
        environment: { cwd: '', date: { disclosed: false } },
      }),
    );

    expect(profile.systemPrompt({})).toBe('parent=BASE_PROMPT builtin=BUILTIN_PROMPT');
  });

  it('forwards the base prompt environment disclosure through renderSystemPrompt', () => {
    const profile = agentProfileFromFile(
      { ...base, prompt: 'extra instructions\n\n${base_prompt}' },
      (): SystemPromptRenderResult => ({
        text: 'BASE_PROMPT',
        environment: {
          cwd: '/work',
          date: {
            disclosed: true,
            value: { localDate: '2026-07-29', timeZone: 'Asia/Shanghai' },
          },
        },
      }),
    );

    const rendered = profile.renderSystemPrompt({ cwd: '/work' });
    expect(rendered.text).toBe('extra instructions\n\nBASE_PROMPT');
    expect(rendered.environment).toEqual({
      cwd: '/work',
      date: {
        disclosed: true,
        value: { localDate: '2026-07-29', timeZone: 'Asia/Shanghai' },
      },
    });
  });

  it('places plugin instructions where ${plugin_sections} is referenced', () => {
    const profile = agentProfileFromFile(
      { ...base, prompt: 'before\n${plugin_sections}after' },
      basePrompt,
    );

    const prompt = profile.systemPrompt({ pluginSections: 'PLUGIN_INSTRUCTIONS' });

    expect(prompt).toContain('before');
    expect(prompt).toContain('# Plugin Instructions');
    expect(prompt).toContain('PLUGIN_INSTRUCTIONS');
    expect(prompt).toContain('after');
  });

  it('passes tools and disallowedTools through', () => {
    const profile = agentProfileFromFile(
      { ...base, tools: ['Read'], disallowedTools: ['Bash'] },
      basePrompt,
    );

    expect(profile.tools).toEqual(['Read']);
    expect(profile.disallowedTools).toEqual(['Bash']);
  });

  it('passes subagents through', () => {
    const profile = agentProfileFromFile({ ...base, allowedSubagents: ['explore'] }, basePrompt);

    expect(profile.allowedSubagents).toEqual(['explore']);
  });

  it('passes exact model, effort, service tier, and request params through', () => {
    const profile = agentProfileFromFile(
      {
        ...base,
        modelAlias: 'fast-model',
        thinkingEffort: 'low',
        serviceTier: 'priority',
        requestParams: { seed: 42, enabled: true },
      },
      basePrompt,
    );
    expect(profile).toMatchObject({
      modelAlias: 'fast-model',
      thinkingEffort: 'low',
      serviceTier: 'priority',
      requestParams: { seed: 42, enabled: true },
    });
  });

  it('passes model profiles through without injecting when into the prompt', () => {
    const modelProfiles = [
      { alias: 'other-model', when: 'When the task is already scoped.' },
    ];
    const profile = agentProfileFromFile(
      { ...base, modelProfiles, prompt: 'PROMPT_BODY' },
      basePrompt,
    );

    expect(profile.modelProfiles).toEqual(modelProfiles);
    expect(profile.systemPrompt({})).toBe('PROMPT_BODY');
    expect(profile.systemPrompt({})).not.toContain('already scoped');
  });

  it('passes allowed_models and deny_models through', () => {
    const profile = agentProfileFromFile(
      { ...base, allowedModels: ['fast-model'], denyModels: ['heavy-model'] },
      basePrompt,
    );

    expect(profile.allowedModels).toEqual(['fast-model']);
    expect(profile.denyModels).toEqual(['heavy-model']);
  });

  it('passes allowed_efforts through', () => {
    const profile = agentProfileFromFile(
      { ...base, allowedEfforts: ['max', 'high'] },
      basePrompt,
    );

    expect(profile.allowedEfforts).toEqual(['max', 'high']);
  });

  it('passes subagent leases and spawn_constraints through', () => {
    const profile = agentProfileFromFile(
      {
        ...base,
        allowedSubagents: ['explore', 'worker-lite'],
        subagentLeases: {
          'worker-lite': { name: 'worker-lite', modelAlias: 'grok-4.6-fast' },
        },
        spawnConstraints: { allowedModels: ['grok-4.6'] },
      },
      basePrompt,
    );

    expect(profile.allowedSubagents).toEqual(['explore', 'worker-lite']);
    expect(profile.subagentLeases?.['worker-lite']?.modelAlias).toBe('grok-4.6-fast');
    expect(profile.spawnConstraints).toEqual({ allowedModels: ['grok-4.6'] });
  });

  it('passes main through', () => {
    const profile = agentProfileFromFile({ ...base, main: true }, basePrompt);

    expect(profile.main).toBe(true);
  });

  it('passes allow_parent_notify through', () => {
    const profile = agentProfileFromFile({ ...base, allowParentNotify: false }, basePrompt);

    expect(profile.allowParentNotify).toBe(false);
  });

  it('passes parent_steering through', () => {
    const profile = agentProfileFromFile({ ...base, parentSteering: 'Calibrate findings.' }, basePrompt);

    expect(profile.parentSteering).toBe('Calibrate findings.');
  });

  it('passes delegation_notice through', () => {
    const profile = agentProfileFromFile(
      { ...base, delegationNotice: 'off' },
      basePrompt,
    );

    expect(profile.delegationNotice).toBe('off');
  });

  it('treats an explicit file as an override intent', () => {
    const profile = agentProfileFromFile({ ...base, source: 'explicit' }, basePrompt);

    expect(profile.override).toBe(true);
  });
});

describe('identity-scoped profile prompts and child leases', () => {
  it('parses main-only body and field declarations without changing top-level main semantics', () => {
    const profile = parse('---\nname: lead\ndescription: d\nmain: true\nmodel_profiles:\n  - alias: fast\n    main: { prompt_mode: append, prompt: MAIN }\n    independent: off\n    prompt_overrides:\n      fields: { system.language: COMMON }\n      main: off\nprompt_overrides:\n  main:\n    fields: { system.shared: MAIN FIELD }\n---\nbody');
    expect(profile.main).toBe(true);
    expect(profile.modelProfiles?.[0]).toMatchObject({ main: { promptMode: 'append', prompt: 'MAIN' }, independent: 'off', promptOverrides: { main: 'off' } });
    expect(profile.promptOverrides?.main).toEqual({ fields: { 'system.shared': 'MAIN FIELD' } });
  });

  it('rejects empty, nested, unpaired and same-without-common model body branches', () => {
    for (const branch of ['{}', 'true', 'same', '{ prompt: ONLY }', '{ prompt_mode: append }', '{ main: off }']) expect(() => parse(`---\nname: lead\ndescription: d\nmodel_profiles:\n  - alias: fast\n    main: ${branch}\n---\nbody`)).toThrow();
  });

  it('accepts child field overrides and preserve/replace only with a menu and rejects child identity branches', () => {
    const text = '---\nname: lead\ndescription: d\nallowed_subagents:\n  - name: explore\n    model_prompts: replace\n    model_profiles:\n      - alias: fast\n        prompt_overrides:\n          fields: { system.shared: CHILD }\n---\nbody';
    expect(parse(text).subagentLeases?.['explore']).toMatchObject({ modelPrompts: 'replace', modelProfiles: [{ promptOverrides: { fields: { 'system.shared': 'CHILD' } } }] });
    expect(() => parse(text.replace('    model_profiles:\n      - alias: fast\n        prompt_overrides:\n          fields: { system.shared: CHILD }\n', ''))).toThrow(/requires model_profiles/);
    expect(() => parse(text.replace('          fields: { system.shared: CHILD }', '          main: off'))).toThrow(/only applies to children/);
    expect(() => parse(text.replace('      - alias: fast', '      - alias: fast\n        main: off'))).toThrow(/main/);
  });
});
