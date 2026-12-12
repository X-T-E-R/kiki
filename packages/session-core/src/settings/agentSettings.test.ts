import { describe, expect, it } from 'vitest';

import {
  agentProfileSourceLabelKey,
  agentProfileValueOrigin,
  agentIdentitySparsePatch,
  DEFAULT_SUBAGENT_PROFILE_NAME,
  disabledProfilePatch,
  experimentalFlagRows,
  composerDefaultsForProfile,
  mergeNamedAgentProfiles,
  namedAgentNewSessionBlocked,
  namedAgentOverrideRelations,
  namedAgentSessionHref,
  partitionNamedAgentProfiles,
  projectedProfileModelState,
  projectedProfileModelRuleSource,
  resolveCatalogModel,
  resolveSelectedEffort,
  sortThinkingEffortsForDisplay,
  modelThinkingEffortsForDisplay,
  shippedEntryForProfile,
  subagentDefaultTargetFromConfig,
  subagentDefaultTargetPatch,
  subagentGovernanceFromConfig,
  subagentGovernancePatch,
  summarizeNamedAgentLease,
  summarizeNamedAgentModelProfile,
  workspaceChipDisplay,
  type SubagentGovernanceDraft,
} from './agentSettings';
import type { NamedAgentProfile, NamedAgentSubagentLease } from '@kiki/protocol';

const validDraft: SubagentGovernanceDraft = {
  denyModels: 'provider/blocked\nprovider/legacy',
};

describe('thinking effort display order', () => {
  it('adds Off only for eligible models with named effort levels', () => {
    expect(modelThinkingEffortsForDisplay(['high', 'low'], true)).toEqual(['off', 'low', 'high']);
    expect(modelThinkingEffortsForDisplay(['off', 'high'], false)).toEqual(['high']);
    expect(modelThinkingEffortsForDisplay([], true)).toEqual([]);
  });

  it('orders common tiers on a new array without changing fallback or explicit selection', () => {
    const raw = Object.freeze(['high', 'max', 'low', 'medium', 'xhigh']);
    expect(sortThinkingEffortsForDisplay(raw)).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(raw).toEqual(['high', 'max', 'low', 'medium', 'xhigh']);
    expect(resolveSelectedEffort(raw, undefined, undefined)).toBe('high');
    expect(resolveSelectedEffort(raw, 'xhigh', 'low')).toBe('xhigh');
    expect(resolveSelectedEffort(raw, undefined, 'max')).toBe('max');
  });

  it('ranks ultra and persistent above max in display order', () => {
    expect(sortThinkingEffortsForDisplay(['persistent', 'xhigh', 'ultra', 'low', 'max']))
      .toEqual(['low', 'xhigh', 'max', 'ultra', 'persistent']);
    expect(sortThinkingEffortsForDisplay(['ultra', 'none', 'persistent', 'minimal']))
      .toEqual(['none', 'minimal', 'ultra', 'persistent']);
  });

  it('places existing disabled and minimal values before stronger tiers without deduping', () => {
    expect(sortThinkingEffortsForDisplay(['max', 'none', 'low', 'off', 'minimal', 'low']))
      .toEqual(['none', 'off', 'minimal', 'low', 'low', 'max']);
  });

  it('preserves unknown values verbatim, stable and in their original slots', () => {
    expect(sortThinkingEffortsForDisplay(['high', 'vendor-ULTRA', 'max', ' low ', 'low', 'Vendor-Fast', 'medium']))
      .toEqual(['low', 'vendor-ULTRA', 'medium', ' low ', 'high', 'Vendor-Fast', 'max']);
  });

  it.each([['on', 'off'], ['off', 'on'], ['inherit', 'auto', 'adaptive', 'on']])('keeps semantic mode order (%s)', (...efforts) => {
    expect(sortThinkingEffortsForDisplay(efforts)).toEqual(efforts);
  });

  it('leaves semantic mode positions outside the intensity ladder', () => {
    expect(sortThinkingEffortsForDisplay(['high', 'auto', 'low', 'adaptive', 'none', 'on']))
      .toEqual(['none', 'auto', 'low', 'adaptive', 'high', 'on']);
    const empty: string[] = [];
    expect(sortThinkingEffortsForDisplay(empty)).toEqual([]);
    expect(sortThinkingEffortsForDisplay(empty)).not.toBe(empty);
  });
});

describe('subagent settings projection', () => {
  it('reads the deny list from the config echo', () => {
    expect(subagentGovernanceFromConfig({
      providers: {},
      subagent: { denyModels: ['provider/blocked'] },
    })).toEqual({ denyModels: 'provider/blocked' });
    expect(subagentGovernanceFromConfig({
      providers: {},
      subagent: { deny_models: ['provider/blocked'] },
    })).toEqual({ denyModels: 'provider/blocked' });
  });

  it('falls back safely for malformed roots and canonicalizes legacy deny lists', () => {
    expect(subagentGovernanceFromConfig(null)).toEqual({ denyModels: '' });
    expect(subagentGovernanceFromConfig({
      subagent: { denyModels: 'provider/blocked' },
    })).toEqual({ denyModels: 'provider/blocked' });
  });

  it('patches only the deny list — a subagent model has no configured source', () => {
    expect(subagentGovernancePatch(validDraft)).toEqual({
      subagent: { deny_models: ['provider/blocked', 'provider/legacy'] },
    });
  });
});
describe('experimental flags projection', () => {
  it('unions effective flags with saved overrides and preserves both states', () => {
    expect(experimentalFlagRows(
      { experimental_flags: { alpha: true, beta: false } },
      { experimental: { beta: true, custom: false } },
    )).toEqual([
      { id: 'alpha', effective: true, override: undefined },
      { id: 'beta', effective: false, override: true },
      { id: 'custom', effective: false, override: false },
    ]);
  });
});

describe('disabled profile channels', () => {
  it('routes named profiles through disabled_named_profiles, deduped', () => {
    expect(disabledProfilePatch(
      {},
      { name: 'reviewer' },
      false,
    )).toEqual({ disabled_named_profiles: ['reviewer'] });
    expect(disabledProfilePatch(
      { disabled_named_profiles: ['reviewer'] },
      { name: 'reviewer' },
      false,
    )).toEqual({ disabled_named_profiles: ['reviewer'] });
    expect(disabledProfilePatch(
      { disabled_named_profiles: ['reviewer', 'frontend'] },
      { name: 'reviewer' },
      true,
    )).toEqual({ disabled_named_profiles: ['frontend'] });
  });
});

describe('agentIdentitySparsePatch', () => {
  const draft = {
    identityName: 'Example',
    identitySlug: 'example',
    advertiseAsKimiCode: false,
    extraAgentDirs: ['C:/agents'],
    disabledNamedProfiles: ['reviewer'],
  };

  it('replaces only touched domains and retains unedited identity siblings', () => {
    expect(agentIdentitySparsePatch(draft, { identityName: true })).toEqual({
      identity: { name: 'Example', slug: 'example', advertise_as_kimi_code: false },
      replace_domains: ['identity'],
    });
    expect(agentIdentitySparsePatch(draft, { disabledNamedProfiles: true })).toEqual({
      disabled_named_profiles: ['reviewer'],
      replace_domains: ['disabled_named_profiles'],
    });
    expect(agentIdentitySparsePatch(draft, {})).toEqual({ replace_domains: [] });
  });

  it('normalizes the lists it touches, the same as the shared editor', () => {
    expect(agentIdentitySparsePatch(
      { ...draft, extraAgentDirs: ['  C:/agents ', '', 'C:/agents'] },
      { extraAgentDirs: true },
    )).toEqual({
      extra_agent_dirs: ['C:/agents'],
      replace_domains: ['extra_agent_dirs'],
    });
  });

  it('clears a blank name while preserving unedited identity siblings on replacement', () => {
    expect(agentIdentitySparsePatch(
      { ...draft, identityName: '  ' },
      { identityName: true },
    )).toEqual({
      identity: { name: undefined, slug: 'example', advertise_as_kimi_code: false },
      replace_domains: ['identity'],
    });
  });
});

describe('merged named-agent view', () => {
  const row = (overrides: Partial<NamedAgentProfile>): NamedAgentProfile => ({
    name: 'reviewer',
    source: 'workspace',
    main: false,
    disabled: false,
    routes: [],
    ...overrides,
  });

  it('collapses duplicate name+source+file rows across workspaces', () => {
    const merged = mergeNamedAgentProfiles([
      row({ workspace_id: 'ws-a', source_file: '/shared/reviewer.md' }),
      row({ workspace_id: 'ws-b', source_file: '/shared/reviewer.md' }),
    ]);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.workspace_ids).toEqual(['ws-a', 'ws-b']);
  });

  it('keeps rows distinct when source or file differs, and ORs disabled', () => {
    const merged = mergeNamedAgentProfiles([
      row({ workspace_id: 'ws-a', source_file: '/a/reviewer.md' }),
      row({ workspace_id: 'ws-b', source_file: '/b/reviewer.md', disabled: true }),
      row({ name: 'agent', source: 'builtin' }),
    ]);
    expect(merged).toHaveLength(3);
    expect(merged[2]?.workspace_ids).toEqual([]);
    const disabledMerge = mergeNamedAgentProfiles([
      row({ workspace_id: 'ws-a', source_file: '/shared/reviewer.md' }),
      row({ workspace_id: 'ws-b', source_file: '/shared/reviewer.md', disabled: true }),
    ]);
    expect(disabledMerge[0]?.disabled).toBe(true);
  });

  it('is idempotent over an already-merged server payload', () => {
    const once = mergeNamedAgentProfiles([
      row({ workspace_ids: ['ws-a', 'ws-b'], source_file: '/shared/reviewer.md' }),
    ]);
    const twice = mergeNamedAgentProfiles(once);
    expect(twice).toHaveLength(1);
    expect(twice[0]?.workspace_ids).toEqual(['ws-a', 'ws-b']);
  });
});

describe('workspace chip display', () => {
  it('shows the first ids and compacts the overflow', () => {
    expect(workspaceChipDisplay([])).toEqual({ shown: [], extra: 0 });
    expect(workspaceChipDisplay(['ws-a', 'ws-b'])).toEqual({ shown: ['ws-a', 'ws-b'], extra: 0 });
    expect(workspaceChipDisplay(['ws-a', 'ws-b', 'ws-c', 'ws-d'])).toEqual({ shown: ['ws-a', 'ws-b'], extra: 2 });
  });
});

describe('main/subagent partition', () => {
  const row = (overrides: Partial<NamedAgentProfile>): NamedAgentProfile => ({
    name: 'reviewer',
    source: 'workspace',
    main: false,
    disabled: false,
    routes: [],
    ...overrides,
  });

  it('puts main-flagged profiles in the main bucket and keeps the rest as subagents', () => {
    const buckets = partitionNamedAgentProfiles([
      row({ name: 'agent', source: 'builtin', main: true }),
      row({ name: 'explore', source: 'builtin' }),
      row({ name: 'reviewer', main: true }),
      row({ name: 'frontend', source: 'user' }),
    ]);
    expect(buckets.main.map((profile) => profile.name)).toEqual(['agent', 'reviewer']);
    expect(buckets.sub.map((profile) => profile.name)).toEqual(['explore', 'frontend']);
  });
});

describe('same-name override relations', () => {
  const row = (overrides: Partial<NamedAgentProfile>): NamedAgentProfile => ({
    name: 'explore',
    source: 'builtin',
    main: false,
    disabled: false,
    routes: [],
    ...overrides,
  });

  it('marks an overriding file profile as effective and the built-in as overridden', () => {
    const builtin = row({ name: 'explore', source: 'builtin' });
    const file = row({
      name: 'explore',
      source: 'user',
      override: true,
      source_file: '/home/you/.kiki/agents/explore.md',
    });
    const relations = namedAgentOverrideRelations([builtin, file]);
    expect(relations.get(file)).toEqual({ kind: 'overrides_builtin', builtinName: 'explore' });
    expect(relations.get(builtin)).toEqual({
      kind: 'overridden',
      file: '/home/you/.kiki/agents/explore.md',
    });
  });

  it('marks a non-override file profile as shadowed while the built-in stays canonical', () => {
    const builtin = row({ name: 'explore', source: 'builtin' });
    const file = row({ name: 'explore', source: 'workspace', source_file: '/repo/.kiki/agents/explore.md' });
    const relations = namedAgentOverrideRelations([builtin, file]);
    expect(relations.get(file)).toEqual({ kind: 'shadowed', builtinName: 'explore' });
    expect(relations.has(builtin)).toBe(false);
  });

  it('annotates nothing when the built-in is disabled (the file profile wins outright)', () => {
    const builtin = row({ name: 'explore', source: 'builtin', disabled: true });
    const plain = row({ name: 'explore', source: 'user', source_file: '/a/explore.md' });
    const flagged = row({ name: 'explore', source: 'workspace', override: true, source_file: '/b/explore.md' });
    const relations = namedAgentOverrideRelations([builtin, plain, flagged]);
    expect(relations.size).toBe(0);
  });

  it('annotates nothing when the file profile is disabled (the built-in wins again)', () => {
    const builtin = row({ name: 'explore', source: 'builtin' });
    const file = row({ name: 'explore', source: 'user', override: true, disabled: true });
    expect(namedAgentOverrideRelations([builtin, file]).size).toBe(0);
  });

  it('leaves unrelated and builtin-free names alone, and handles several file rows per name', () => {
    const solo = row({ name: 'reviewer', source: 'user', source_file: '/a/reviewer.md' });
    const builtin = row({ name: 'explore', source: 'builtin' });
    const overriding = row({ name: 'explore', source: 'user', override: true, source_file: '/a/explore.md' });
    const plain = row({ name: 'explore', source: 'workspace', source_file: '/b/explore.md' });
    const relations = namedAgentOverrideRelations([solo, builtin, overriding, plain]);
    expect(relations.has(solo)).toBe(false);
    expect(relations.get(overriding)?.kind).toBe('overrides_builtin');
    expect(relations.get(plain)?.kind).toBe('shadowed');
    expect(relations.get(builtin)).toEqual({ kind: 'overridden', file: '/a/explore.md' });
  });

  it('falls back to the profile name when the overriding file carries no source path', () => {
    const builtin = row({ name: 'explore', source: 'builtin' });
    const file = row({ name: 'explore', source: 'user', override: true });
    expect(namedAgentOverrideRelations([builtin, file]).get(builtin)).toEqual({
      kind: 'overridden',
      file: 'explore',
    });
  });
});

describe('new-session button blocking', () => {
  it('blocks a shadowed file profile even while it is enabled', () => {
    // A session under its name would silently run the same-named built-in.
    expect(namedAgentNewSessionBlocked(
      { disabled: false, main: false },
      { kind: 'shadowed', builtinName: 'explore' },
    )).toBe(true);
  });

  it('keeps the button for an overriding file profile and for a disabled main profile', () => {
    expect(namedAgentNewSessionBlocked(
      { disabled: false, main: false },
      { kind: 'overrides_builtin', builtinName: 'explore' },
    )).toBe(false);
    expect(namedAgentNewSessionBlocked({ disabled: true, main: true })).toBe(false);
  });

  it('blocks a disabled subagent profile without a relation', () => {
    expect(namedAgentNewSessionBlocked({ disabled: true, main: false })).toBe(true);
    expect(namedAgentNewSessionBlocked({ disabled: false, main: false })).toBe(false);
  });
});

describe('named-agent session deep link', () => {
  const row = (overrides: Partial<NamedAgentProfile>): NamedAgentProfile => ({
    name: 'reviewer',
    source: 'workspace',
    main: false,
    disabled: false,
    routes: [],
    ...overrides,
  });

  it('prefers the merged workspace ids, then the single workspace id', () => {
    expect(namedAgentSessionHref(row({ workspace_ids: ['ws-a', 'ws-b'], workspace_id: 'ws-c' })))
      .toBe('/new?workspace=ws-a&agent=reviewer');
    expect(namedAgentSessionHref(row({ workspace_id: 'ws-c' })))
      .toBe('/new?workspace=ws-c&agent=reviewer');
  });

  it('falls back to the most recent workspace and then to an agent-only link', () => {
    expect(namedAgentSessionHref(row({ name: 'agent', source: 'builtin' }), 'ws-recent'))
      .toBe('/new?workspace=ws-recent&agent=agent');
    expect(namedAgentSessionHref(row({ name: 'agent', source: 'builtin' })))
      .toBe('/new?agent=agent');
  });

  it('encodes workspace ids and profile names', () => {
    expect(namedAgentSessionHref(row({ name: 'my agent', workspace_id: 'ws/a' })))
      .toBe('/new?workspace=ws%2Fa&agent=my+agent');
  });
});

describe('subagent lease read-only summary', () => {
  it('surfaces every non-empty field of a full protocol lease', () => {
    const lease: NamedAgentSubagentLease = {
      name: 'explore',
      description: 'Read-only exploration.',
      when_to_use: 'Mapping unfamiliar code.',
      model_alias: 'fixture/kiki-lite',
      thinking_effort: 'low',
      allowed_models: ['fixture/kiki-lite'],
      deny_models: ['fixture/kiki-pro'],
      allowed_efforts: ['low', 'medium'],
      tools: ['Read', 'Glob'],
      disallowed_tools: ['Bash'],
      allowed_subagents: ['scout'],
      preferred_subagents: ['scout'],
      deny_subagents: ['legacy'],
      prompt_mode: 'append',
      prompt: 'Stay read-only.',
      delegation_notice: 'off',
      service_tier: 'flex',
      request_params: { temperature: 0.2, stream: true },
      model_profiles: [
        {
          alias: 'deep',
          when: 'Thorough pass',
          thinking_effort: 'high',
          allowed_efforts: ['medium', 'high'],
          prompt_mode: 'prepend',
          prompt: 'Check twice.',
        },
      ],
    };
    const summary = summarizeNamedAgentLease(lease);
    expect(summary.headline).toBe('explore · fixture/kiki-lite · low');
    expect(summary.details).toEqual([
      { label: 'description', value: 'Read-only exploration.' },
      { label: 'whenToUse', value: 'Mapping unfamiliar code.' },
      { label: 'serviceTier', value: 'flex' },
      { label: 'delegationNotice', value: 'off' },
      { label: 'promptMode', value: 'append' },
      { label: 'allowedModels', value: 'fixture/kiki-lite' },
      { label: 'deniedModels', value: 'fixture/kiki-pro' },
      { label: 'allowedEfforts', value: 'low, medium' },
      { label: 'tools', value: 'Read, Glob' },
      { label: 'disallowedTools', value: 'Bash' },
      { label: 'presetList', value: 'scout' },
      { label: 'recommendedFirst', value: 'scout' },
      { label: 'neverDispatch', value: 'legacy' },
      { label: 'prompt', value: 'Stay read-only.' },
      { label: 'requestParams', value: '{"temperature":0.2,"stream":true}' },
      { label: 'modelProfile', value: 'deep → Thorough pass · high' },
      { label: 'allowedEfforts', value: 'medium, high' },
      { label: 'promptMode', value: 'prepend' },
      { label: 'prompt', value: 'Check twice.' },
    ]);
  });

  it('renders nothing but the headline for empty and explicitly cleared fields', () => {
    const summary = summarizeNamedAgentLease({
      name: 'explore',
      tools: null,
      allowed_subagents: null,
      preferred_subagents: null,
      deny_subagents: null,
      service_tier: null,
      request_params: null,
      allowed_models: [],
    });
    expect(summary.headline).toBe('explore');
    expect(summary.details).toEqual([]);
  });

  it('marks a scoped source lease and surfaces its source path, status, and diagnostic', () => {
    const ready = summarizeNamedAgentLease({
      name: 'writer',
      source: './_private/research/writer.md',
      scope: 'private',
      status: 'ready',
      model_alias: 'fixture/kiki-lite',
    });
    expect(ready.headline).toBe('writer · fixture/kiki-lite');
    expect(ready.scoped).toBe(true);
    expect(ready.status).toBe('ready');
    expect(ready.diagnostic).toBeUndefined();
    expect(ready.details).toEqual([
      { label: 'leaseSource', value: './_private/research/writer.md' },
    ]);

    const unavailable = summarizeNamedAgentLease({
      name: 'archivist',
      source: './_private/research/archivist.md',
      scope: 'private',
      status: 'unavailable',
      diagnostic: 'source file missing: ./_private/research/archivist.md',
    });
    expect(unavailable.scoped).toBe(true);
    expect(unavailable.status).toBe('unavailable');
    expect(unavailable.diagnostic).toBe('source file missing: ./_private/research/archivist.md');
    expect(unavailable.details).toEqual([
      { label: 'leaseSource', value: './_private/research/archivist.md' },
    ]);
  });

  it('ignores stray projection fields on a lease without private scope', () => {
    const summary = summarizeNamedAgentLease({
      name: 'explore',
      source: './_private/research/writer.md',
      status: 'unavailable',
      diagnostic: 'should not surface',
    });
    expect(summary.scoped).toBe(false);
    expect(summary.status).toBeUndefined();
    expect(summary.diagnostic).toBeUndefined();
    expect(summary.details).toEqual([]);
  });
});

describe('model profile read-only summary', () => {
  it('keeps the headline shape and surfaces optional contract fields', () => {
    const summary = summarizeNamedAgentModelProfile({
      alias: 'fast',
      when: 'Quick tweaks',
      thinking_effort: 'low',
      allowed_efforts: ['low', 'medium'],
      prompt_mode: 'wrap',
      prompt: 'Be terse.',
    });
    expect(summary.headline).toBe('fast → Quick tweaks · low');
    expect(summary.details).toEqual([
      { label: 'allowedEfforts', value: 'low, medium' },
      { label: 'promptMode', value: 'wrap' },
      { label: 'prompt', value: 'Be terse.' },
    ]);
  });

  it('surfaces budgets, service tier, and request params without requiring when', () => {
    const summary = summarizeNamedAgentModelProfile({
      alias: 'fast',
      context_budget: 4096,
      max_completion_tokens: 512,
      service_tier: 'flex',
      request_params: { temperature: 0.2, stream: true },
    });
    expect(summary.headline).toBe('fast');
    expect(summary.details).toEqual([
      { label: 'contextBudget', value: '4096' },
      { label: 'maxCompletionTokens', value: '512' },
      { label: 'serviceTier', value: 'flex' },
      { label: 'requestParams', value: '{"temperature":0.2,"stream":true}' },
    ]);
  });

  it('omits the effort suffix and every detail when fields are empty', () => {
    const summary = summarizeNamedAgentModelProfile({
      alias: 'fast',
      when: 'Quick tweaks',
      allowed_efforts: [],
      prompt: '',
    });
    expect(summary.headline).toBe('fast → Quick tweaks');
    expect(summary.details).toEqual([]);
  });
});

describe('composerDefaultsForProfile', () => {
  const row = (overrides: Partial<NamedAgentProfile>): NamedAgentProfile => ({
    name: 'agent',
    source: 'builtin',
    main: true,
    disabled: false,
    routes: [],
    ...overrides,
  });

  it('returns the selected profile pins and omits blank fields', () => {
    expect(composerDefaultsForProfile([
      row({ name: 'grok-only', pinned_model_alias: 'grok-4.6', thinking_effort: 'high' }),
      row({ name: 'agent' }),
    ], 'grok-only')).toEqual({ model: 'grok-4.6', thinking: 'high' });
    expect(composerDefaultsForProfile([
      row({ name: 'agent', pinned_model_alias: '  ', thinking_effort: '' }),
    ], 'agent')).toEqual({ model: undefined, thinking: undefined });
  });

  it('returns empty defaults when the named profile is missing', () => {
    expect(composerDefaultsForProfile([row({ name: 'agent' })], 'missing')).toEqual({
      model: undefined,
      thinking: undefined,
    });
  });
});


describe('resolveCatalogModel', () => {
  const catalog = [
    { provider_id: 'alpha', id: 'alpha/k3-256k', remote_id: 'k3-256k' },
    { provider_id: 'beta', id: 'beta/k3-256k', remote_id: 'k3-256k' },
    { provider_id: 'fixture', id: 'fixture/kiki-pro', remote_id: 'kiki-pro' },
    { provider_id: 'openai', id: 'fast-model', remote_id: 'fast-model' },
    { provider_id: 'managed:kimi-code', id: 'k3-review', remote_id: 'k3-review' },
  ];

  it('prefers an exact catalog key', () => {
    expect(resolveCatalogModel(catalog, 'fixture/kiki-pro')?.provider_id).toBe('fixture');
    expect(resolveCatalogModel(catalog, 'fast-model')?.provider_id).toBe('openai');
  });

  it('resolves an ambiguous bare id to the first catalog row in server order', () => {
    expect(resolveCatalogModel(catalog, 'k3-256k')?.id).toBe('alpha/k3-256k');
  });

  it('resolves a provider-qualified id to the matching bare key', () => {
    expect(resolveCatalogModel(catalog, 'openai/fast-model')?.id).toBe('fast-model');
    expect(resolveCatalogModel(catalog, 'kimi-code/k3-review')?.id).toBe('k3-review');
    expect(resolveCatalogModel(catalog, 'anthropic/fast-model')).toBeUndefined();
  });

  it('returns undefined for unknown ids', () => {
    expect(resolveCatalogModel(catalog, 'missing')).toBeUndefined();
    expect(resolveCatalogModel(catalog, 'other/k3-256k')).toBeUndefined();
    expect(resolveCatalogModel(catalog, 'alpha/')).toBeUndefined();
  });
});

describe('subagent default target', () => {
  it('mirrors the engine fallback when the key is unset or malformed', () => {
    expect(DEFAULT_SUBAGENT_PROFILE_NAME).toBe('general');
    expect(subagentDefaultTargetFromConfig({})).toEqual({ mode: 'profile', name: 'general' });
    expect(subagentDefaultTargetFromConfig({ subagent: {} })).toEqual({ mode: 'profile', name: 'general' });
    expect(subagentDefaultTargetFromConfig({ subagent: { defaultProfile: 42 } })).toEqual({ mode: 'profile', name: 'general' });
  });

  it('treats a blank value as strict and trims profile names', () => {
    expect(subagentDefaultTargetFromConfig({ subagent: { defaultProfile: '' } })).toEqual({ mode: 'strict' });
    expect(subagentDefaultTargetFromConfig({ subagent: { defaultProfile: '   ' } })).toEqual({ mode: 'strict' });
    expect(subagentDefaultTargetFromConfig({ subagent: { defaultProfile: ' explore ' } })).toEqual({ mode: 'profile', name: 'explore' });
  });

  it('writes strict as the empty string and profile names verbatim', () => {
    expect(subagentDefaultTargetPatch({ mode: 'strict' })).toEqual({ subagent: { default_profile: '' } });
    expect(subagentDefaultTargetPatch({ mode: 'profile', name: 'explore' })).toEqual({ subagent: { default_profile: 'explore' } });
  });
});

describe('shippedEntryForProfile', () => {
  const entry = {
    template_id: 'general',
    status: 'custom' as const,
    managed: true,
    main: false,
    active_path: 'C:/fixture/user/agents/builtin/general.md',
  };

  it('matches by the normalized on-disk path, never by name', () => {
    expect(shippedEntryForProfile(
      { source_file: 'C:\\fixture\\user\\agents\\builtin\\general.md' },
      [entry],
    )?.template_id).toBe('general');
    // A same-named file elsewhere is not the managed built-in copy.
    expect(shippedEntryForProfile({ source_file: 'C:/fixture/other/general.md' }, [entry])).toBeUndefined();
    expect(shippedEntryForProfile({ source_file: undefined }, [entry])).toBeUndefined();
  });

  it('ignores unmanaged entries and entries without an active path', () => {
    expect(shippedEntryForProfile({ source_file: 'C:/fixture/user/agents/builtin/general.md' }, [
      { ...entry, managed: false },
    ])).toBeUndefined();
    expect(shippedEntryForProfile({ source_file: 'C:/fixture/user/agents/builtin/general.md' }, [
      { ...entry, active_path: undefined },
    ])).toBeUndefined();
  });
});

describe('agentProfileValueOrigin', () => {
  it('treats a locked value as the profile binding regardless of reports', () => {
    expect(agentProfileValueOrigin({ locked: true, reported: 'route', effective: 'a', declared: 'a' }))
      .toEqual({ locked: true, labelKey: 'diagnostics.source.profile' });
  });

  it('prefers the server-reported source when it is a known provenance value', () => {
    expect(agentProfileValueOrigin({ locked: false, reported: 'model-profile', effective: 'a' }))
      .toEqual({ locked: false, labelKey: 'diagnostics.source.model-profile' });
    expect(agentProfileValueOrigin({ locked: false, reported: 'caller-lease' }))
      .toEqual({ locked: false, labelKey: 'diagnostics.source.caller-lease' });
  });

  it('ignores an unknown reported source and falls back to declaration proof', () => {
    expect(agentProfileValueOrigin({ locked: false, reported: 'nonsense', effective: 'a', declared: 'a' }))
      .toEqual({ locked: false, labelKey: 'diagnostics.source.profile' });
  });

  it('names the profile only when the declaration matches the effective value', () => {
    expect(agentProfileValueOrigin({ locked: false, effective: 'a', declared: 'b' }))
      .toEqual({ locked: false, labelKey: 'diagnostics.unknown' });
    expect(agentProfileValueOrigin({ locked: false, effective: 'a' }))
      .toEqual({ locked: false, labelKey: 'diagnostics.unknown' });
  });
});

describe('agentProfileSourceLabelKey', () => {
  it('maps the known source ids and leaves anything else raw', () => {
    expect(agentProfileSourceLabelKey('builtin')).toBe('agentPanel.sourceId.builtin');
    expect(agentProfileSourceLabelKey('user')).toBe('agentPanel.sourceId.user');
    expect(agentProfileSourceLabelKey('workspace')).toBe('agentPanel.sourceId.workspace');
    expect(agentProfileSourceLabelKey('custom')).toBe('agentPanel.sourceId.custom');
    expect(agentProfileSourceLabelKey('C:/fixture/agent.md')).toBeUndefined();
    expect(agentProfileSourceLabelKey(undefined)).toBeUndefined();
  });
});


describe('projected profile model permission', () => {
  const models = [
    { id: 'fixture/fast', provider_id: 'fixture', remote_id: 'fast' },
    { id: 'fixture/slow', provider_id: 'fixture', remote_id: 'slow' },
  ];
  it('uses the effective server set, including canonical aliases, without choosing a fallback', () => {
    const projection = { restrict_models_to_menu: true, effective_model_aliases: ['fixture/fast'] };
    expect(projectedProfileModelState(projection, models, 'fast')).toBe('allowed');
    expect(projectedProfileModelState(projection, models, 'fixture/slow')).toBe('blocked');
    expect(projectedProfileModelState(projection, models, undefined)).toBe('blocked');
    expect(projectedProfileModelState(projection, models, undefined, 'sub', { unresolvedPending: true })).toBe('unknown');
    expect(projectedProfileModelState({ ...projection, effective_model_aliases: [] }, models, undefined, 'sub', { unresolvedPending: true })).toBe('blocked');
    expect(projectedProfileModelState({ ...projection, effective_model_aliases: [] }, models, 'fast')).toBe('blocked');
  });
  it('fails closed when an enabled restriction has no projection and preserves the disabled legacy case', () => {
    expect(projectedProfileModelState({ restrict_models_to_menu: true }, models, 'fast')).toBe('unknown');
    expect(projectedProfileModelState({ restrict_models_to_menu: false }, models, 'slow')).toBe('allowed');
    expect(projectedProfileModelState(undefined, models, 'slow')).toBe('allowed');
  });
  it('keeps other projected hard domains active while the menu switch is off', () => {
    const projection = { restrict_models_to_menu: false, effective_model_aliases: ['fast'] };
    expect(projectedProfileModelState(projection, models, 'fixture/slow')).toBe('blocked');
    expect(projectedProfileModelState(projection, models, 'fixture/fast')).toBe('allowed');
  });
  it('does not warn for main recommendations or unproven projection exclusions', () => {
    expect(projectedProfileModelState({ restrict_models_to_menu: false, effective_model_aliases: ['fast'] }, models, 'slow', 'main')).toBe('allowed');
    expect(projectedProfileModelState({ model_constraints_active: false, effective_model_aliases: [] }, models, 'slow', 'main')).toBe('allowed');
    expect(projectedProfileModelState({ restrict_models_to_menu: true }, models, 'slow', 'main')).toBe('allowed');
    expect(projectedProfileModelState(undefined, models, 'slow', 'main')).toBe('allowed');
  });
  it.each([
    { restrict_models_to_menu: true },
    { restrict_models_to_menu: false, model_constraints_active: true },
    { allowed_models: [] },
    { deny_models: ['slow'] },
  ])('only warns on main hard exclusions, and retains subagent blocking: %j', (domain) => {
    const projection = { ...domain, effective_model_aliases: ['fast'] };
    expect(projectedProfileModelState(projection, models, 'slow', 'main')).toBe('warning');
    expect(projectedProfileModelState(projection, models, 'fast', 'main')).toBe('allowed');
    expect(projectedProfileModelState(projection, models, 'slow', 'sub')).toBe('blocked');
  });
  it('does not rewrite profile defaults to the first allowed candidate', () => {
    const profile: NamedAgentProfile = { name: 'main', main: true, disabled: false, source: 'user', routes: [],
      pinned_model_alias: 'fixture/slow', restrict_models_to_menu: true, effective_model_aliases: ['fixture/fast'] };
    expect(composerDefaultsForProfile([profile], 'main')).toEqual({ model: 'fixture/slow', thinking: undefined });
    expect(projectedProfileModelState(profile, models, 'fixture/slow')).toBe('blocked');
  });
});


it('attributes only proven menu exclusions and does not mislabel another hard-domain rejection', () => {
  const models = [{ id: 'fixture/inside', provider_id: 'fixture', remote_id: 'inside' }];
  const projection = { restrict_models_to_menu: true, declared_model_menu: { identities: ['fixture/inside'] }, effective_model_aliases: [] };
  expect(projectedProfileModelRuleSource(projection, models, 'outside', 'example')).toBe('profile:example.restrict_models_to_menu');
  expect(projectedProfileModelRuleSource(projection, models, 'inside', 'example')).toBe('profile:example');
  expect(projectedProfileModelRuleSource({ restrict_models_to_menu: true }, models, 'outside', 'example')).toBe('profile:example');
});

import {
  subagentAgentListFieldsFromConfig,
  subagentAgentListFieldsPatch,
  toggleAgentListField,
} from './agentCapabilitiesSettings';

describe('subagent AgentList default fields helpers', () => {

  it('defaults to the 4 autonomous-friendly telemetry fields when unset and marks non-default lists custom', () => {
    expect(subagentAgentListFieldsFromConfig({})).toEqual({
      fields: ['model', 'elapsed_ms', 'idle_ms', 'tool_call_count'],
      isCustom: false,
    });
    expect(subagentAgentListFieldsFromConfig({ subagent: { agentListFields: ['tool_call_count', 'idle_ms', 'elapsed_ms', 'model'] } })).toEqual({
      fields: ['model', 'elapsed_ms', 'idle_ms', 'tool_call_count'],
      isCustom: false,
    });
    expect(subagentAgentListFieldsFromConfig({ subagent: { agentListFields: [] } })).toEqual({
      fields: [],
      isCustom: true,
    });
    expect(toggleAgentListField(['model', 'elapsed_ms'], 'context_tokens')).toEqual([
      'model',
      'elapsed_ms',
      'context_tokens',
    ]);
    expect(subagentAgentListFieldsPatch(null)).toEqual({ subagent: { agent_list_fields: null } });
  });
});
