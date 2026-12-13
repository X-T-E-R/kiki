import { describe, expect, it } from 'vitest';

import {
  findInactiveToolPatterns,
  isToolActive,
  isToolActiveComposed,
  literalToolNames,
} from '#/agent/toolPolicy/evaluate';
import { optionalCapabilityForTool } from '#/app/optionalCapability/admit';

describe('research-readonly ceiling', () => {
  it('intersects builtin research tools with every existing policy layer', () => {
    const profile = { executionRestriction: 'research-readonly' as const };
    expect(isToolActive(profile, 'Read')).toBe(true);
    expect(isToolActive(profile, 'Read', 'user')).toBe(false);
    expect(isToolActive(profile, 'Read', 'mcp')).toBe(false);
    expect(isToolActive({ ...profile, tools: ['Read', 'Bash'] }, 'Bash')).toBe(false);
    expect(isToolActive({ ...profile, tools: ['Grep'] }, 'Read')).toBe(false);
    expect(isToolActive({ ...profile, toolAllowPolicies: [['Grep']] }, 'Read')).toBe(false);
    expect(isToolActiveComposed({ profile, global: { disabled: ['Read'] } }, 'Read')).toBe(false);
    expect(isToolActiveComposed({ profile, workspaceDisabledTools: ['Read'] }, 'Read')).toBe(false);
    expect(isToolActiveComposed({ profile, sessionDisabledTools: ['Read'] }, 'Read')).toBe(false);
    expect(isToolActive({ tools: undefined }, 'Bash')).toBe(true);
  });
});

describe('findInactiveToolPatterns', () => {
  const known = new Set(['Read', 'Bash', 'Skill']);
  const isKnown = (name: string): boolean => known.has(name);

  it('passes literal known tool names and MCP and plugin globs', () => {
    expect(
      findInactiveToolPatterns(['Read', 'Bash', 'mcp__github__*', 'mcp__*', 'plugin__*', 'plugin__kiki_media__*'], isKnown),
    ).toEqual([]);
  });

  it('flags a name that matches no known tool (typo, wrong case)', () => {
    expect(findInactiveToolPatterns(['Bashh', 'read'], isKnown)).toEqual([
      { pattern: 'Bashh', kind: 'unknown-tool' },
      { pattern: 'read', kind: 'unknown-tool' },
    ]);
  });

  it('matches a plugin namespace glob only within the selected plugin', () => {
    expect(isToolActive({ tools: ['plugin__kiki_media__*'] }, 'plugin__kiki_media__generate', 'plugin')).toBe(true);
    expect(isToolActive({ tools: ['plugin__kiki_media__*'] }, 'plugin__kiki_mail__Mailbox', 'plugin')).toBe(false);
    expect(isToolActive({ tools: ['plugin__*'] }, 'plugin__kiki_mail__Mailbox', 'plugin')).toBe(true);
    expect(isToolActive({ tools: ['plugin__*'], disallowedTools: ['plugin__kiki_mail__*'] }, 'plugin__kiki_mail__Mailbox', 'plugin')).toBe(false);
    expect(isToolActive({ tools: ['plugin__*'], disallowedTools: ['plugin__kiki_mail__*'] }, 'plugin__kiki_media__generate', 'plugin')).toBe(true);
  });

  it('accepts the universal allow pattern while preserving narrower policies and explicit denials', () => {
    expect(findInactiveToolPatterns(['*'], isKnown)).toEqual([
      { pattern: '*', kind: 'wildcard-not-mcp' },
    ]);
    expect(isToolActive({ tools: ['*'] }, 'Read')).toBe(true);
    expect(isToolActive({ tools: ['*'] }, 'mcp__github__create_pr', 'mcp')).toBe(true);
    expect(isToolActive({ tools: ['*'], toolAllowPolicies: [['Bash']] }, 'Read')).toBe(false);
    expect(isToolActive({ tools: ['*'], disallowedTools: ['Read'] }, 'Read')).toBe(false);
    expect(isToolActive({ disallowedTools: ['*'] }, 'Read')).toBe(true);
  });

  it('flags wildcards without the mcp__ prefix', () => {
    expect(findInactiveToolPatterns(['Bash*'])).toEqual([
      { pattern: 'Bash*', kind: 'wildcard-not-mcp' },
    ]);
  });

  it('flags an mcp__ literal that is not a full server__tool name', () => {
    expect(findInactiveToolPatterns(['mcp__github', 'mcp__'])).toEqual([
      { pattern: 'mcp__github', kind: 'incomplete-mcp-name' },
      { pattern: 'mcp__', kind: 'incomplete-mcp-name' },
    ]);
  });

  it('passes a full mcp__server__tool literal', () => {
    expect(findInactiveToolPatterns(['mcp__github__create_issue'], isKnown)).toEqual([]);
  });

  it('skips the unknown-tool check when no vocabulary is provided', () => {
    expect(findInactiveToolPatterns(['AnythingGoes'])).toEqual([]);
  });
});

describe('literalToolNames', () => {
  it('keeps only literal non-MCP names', () => {
    expect(
      literalToolNames(['Read', 'mcp__*', 'plugin__*', 'Bash*', 'mcp__github__create_issue']),
    ).toEqual(['Read']);
  });
});

describe('isToolActiveComposed workspace veto', () => {
  it('lets the workspace layer veto a tool every other layer allows', () => {
    expect(
      isToolActiveComposed(
        {
          workspaceDisabledTools: ['Bash'],
          profile: { tools: ['Bash', 'Read'] },
          global: { enabled: ['Bash', 'Read'] },
          sessionDisabledTools: [],
        },
        'Bash',
      ),
    ).toBe(false);
    expect(
      isToolActiveComposed(
        {
          workspaceDisabledTools: ['Bash'],
          profile: { tools: ['Bash', 'Read'] },
        },
        'Read',
      ),
    ).toBe(true);
  });

  it('applies the workspace veto to MCP tools by glob', () => {
    expect(
      isToolActiveComposed(
        { workspaceDisabledTools: ['mcp__blocked__*'], profile: {} },
        'mcp__blocked__write',
        'mcp',
      ),
    ).toBe(false);
  });

  it('applies profile and global plugin globs without crossing plugin boundaries', () => {
    expect(
      isToolActiveComposed(
        { profile: { tools: ['plugin__kiki_everything__*'] }, global: { enabled: ['plugin__*'] } },
        'plugin__kiki_everything__search',
        'plugin',
      ),
    ).toBe(true);
    expect(
      isToolActiveComposed(
        { profile: { tools: ['plugin__kiki_everything__*'] }, global: { enabled: ['plugin__*'] } },
        'plugin__kiki_mail__Mailbox',
        'plugin',
      ),
    ).toBe(false);
    expect(
      isToolActiveComposed(
        { profile: { tools: ['plugin__*'] }, global: { disabled: ['plugin__kiki_mail__*'] } },
        'plugin__kiki_mail__Mailbox',
        'plugin',
      ),
    ).toBe(false);
  });

  it('stays inactive when any classic layer also denies', () => {
    expect(
      isToolActiveComposed(
        {
          workspaceDisabledTools: ['Bash'],
          profile: {},
          sessionDisabledTools: ['Bash'],
        },
        'Bash',
      ),
    ).toBe(false);
  });
});

describe('merged-tool legacy names', () => {
  it('preserves old allowlists and action-specific denials', () => {
    expect(isToolActive({ tools: ['CronCreate'] }, 'Cron')).toBe(true);
    expect(isToolActive({ tools: ['CronCreate'] }, 'CronCreate')).toBe(true);
    expect(isToolActive({ tools: ['CronCreate'] }, 'CronDelete')).toBe(false);
    expect(isToolActive({ tools: ['Cron'] }, 'CronDelete')).toBe(true);
    expect(isToolActive({ tools: ['Cron'], disallowedTools: ['CronDelete'] }, 'CronDelete')).toBe(false);
    expect(isToolActive({ tools: ['Cron'], disallowedTools: ['CronDelete'] }, 'Cron')).toBe(true);
    expect(isToolActive({ tools: ['CreateGoal'] }, 'Goal')).toBe(true);
    expect(isToolActive({ tools: ['Goal'], disallowedTools: ['SetGoalBudget'] }, 'SetGoalBudget')).toBe(false);
  });

  it('preserves old names across composed profile and workspace policy', () => {
    expect(isToolActiveComposed({ profile: { tools: ['CronCreate'] } }, 'Cron')).toBe(true);
    expect(isToolActiveComposed({ profile: { tools: ['Cron'] }, workspaceDisabledTools: ['CronDelete'] }, 'CronDelete')).toBe(false);
  });
});

describe('disabled tool groups', () => {
  it('denies every builtin tool that belongs to a disabled group', () => {
    const policy = { disabledToolGroups: ['fsRead' as const] };
    expect(isToolActive(policy, 'Read')).toBe(false);
    expect(isToolActive(policy, 'Grep')).toBe(false);
    expect(isToolActive(policy, 'Bash')).toBe(true);
  });

  it('keeps unknown and MCP tools untouched by group disables', () => {
    const policy = { disabledToolGroups: ['fsRead' as const, 'web' as const] };
    expect(isToolActive(policy, 'mcp__github__create_issue', 'mcp')).toBe(true);
    expect(isToolActive(policy, 'SomeUserTool', 'user')).toBe(true);
  });

  it('lets an explicit tools entry re-allow a tool from a disabled group', () => {
    const policy = { tools: ['Bash', 'Read'], disabledToolGroups: ['shell' as const, 'fsRead' as const] };
    expect(isToolActive(policy, 'Bash')).toBe(true);
    expect(isToolActive(policy, 'Read')).toBe(true);
  });

  it('still applies the group deny when no explicit tools list exists', () => {
    const policy = { disabledToolGroups: ['shell' as const] };
    expect(isToolActive(policy, 'Bash')).toBe(false);
  });

  it('keeps explicit disallowedTools ahead of the explicit-tools override', () => {
    const policy = {
      tools: ['Bash'],
      disallowedTools: ['Bash'],
      disabledToolGroups: ['shell' as const],
    };
    expect(isToolActive(policy, 'Bash')).toBe(false);
  });

  it('applies group disables inside composed evaluation', () => {
    expect(
      isToolActiveComposed(
        { profile: { disabledToolGroups: ['shell' as const] } },
        'Bash',
      ),
    ).toBe(false);
    expect(
      isToolActiveComposed(
        { profile: { disabledToolGroups: ['shell' as const] }, global: { enabled: ['Bash'] } },
        'Bash',
      ),
    ).toBe(false);
  });
});

describe('contributed subagent opt-in default', () => {
  const name = 'mcp__computer__click';
  const base = { profile: {}, subagent: {}, subagentDefault: 'opt-in' as const };
  it('uses explicit global MCP enablement without dropping any deny layer', () => {
    expect(isToolActiveComposed(base, name, 'mcp')).toBe(false);
    expect(isToolActiveComposed({ ...base, global: { enabled: ['*'] } }, name, 'mcp')).toBe(false);
    const enabled = { ...base, global: { enabled: ['mcp__computer__*'] } };
    expect(isToolActiveComposed(enabled, name, 'mcp')).toBe(true);
    expect(isToolActiveComposed({ ...enabled, global: { ...enabled.global, disabled: ['mcp__computer__*'] } }, name, 'mcp')).toBe(false);
    expect(isToolActiveComposed({ ...enabled, workspaceDisabledTools: [name] }, name, 'mcp')).toBe(false);
    expect(isToolActiveComposed({ ...enabled, profile: { disallowedTools: [name] } }, name, 'mcp')).toBe(false);
    expect(isToolActiveComposed({ ...enabled, sessionDisabledTools: [name] }, name, 'mcp')).toBe(false);
    expect(isToolActiveComposed({ ...enabled, profile: { tools: [] } }, name, 'mcp')).toBe(false);
  });
});

describe('browser__ego_run host execution', () => {
  const name = 'browser__ego_run';

  it('follows a disabled shell group unless browser__ego_run or Bash is named exactly', () => {
    expect(isToolActive({ tools: ['*'], disabledToolGroups: ['shell' as const] }, name)).toBe(false);
    expect(isToolActive({ disabledToolGroups: ['shell' as const] }, name)).toBe(false);
    expect(isToolActive({ tools: [name], disallowedTools: ['Bash'], disabledToolGroups: ['shell' as const] }, name)).toBe(true);
    expect(isToolActive({ tools: ['Bash'], disabledToolGroups: ['shell' as const] }, name)).toBe(true);
  });

  it('uses the final Bash result when no layer names browser__ego_run', () => {
    expect(isToolActiveComposed({ profile: { tools: ['*'] }, sessionDisabledTools: ['Bash'] }, name)).toBe(false);
    expect(isToolActiveComposed({ profile: {}, workspaceDisabledTools: ['Bash'] }, name)).toBe(false);
    expect(isToolActiveComposed({ profile: { tools: ['*'] }, global: { disabled: ['Bash'] } }, name)).toBe(false);
    expect(isToolActiveComposed({ profile: { disabledToolGroups: ['shell' as const] } }, name)).toBe(false);
    expect(isToolActiveComposed({ profile: { tools: ['*'], toolAllowPolicies: [['Read']] } }, name)).toBe(false);
  });

  it('keeps an exact browser__ego_run grant when Bash is denied elsewhere', () => {
    expect(isToolActiveComposed({
      profile: { tools: [name] }, sessionDisabledTools: ['Bash'], workspaceDisabledTools: ['Bash'],
    }, name)).toBe(true);
    expect(isToolActiveComposed({
      profile: { tools: ['*'], disabledToolGroups: ['shell' as const] }, global: { enabled: [name] }, sessionDisabledTools: ['Bash'],
    }, name)).toBe(true);
    expect(isToolActiveComposed({ profile: { toolAllowPolicies: [[name]] }, global: { disabled: ['Bash'] } }, name)).toBe(true);
    expect(isToolActiveComposed({ profile: { tools: [name] }, global: { enabled: ['Read'] } }, name)).toBe(false);
    expect(isToolActiveComposed({ profile: { tools: [name], disallowedTools: ['browser__*'] } }, name)).toBe(false);
    expect(isToolActiveComposed({ profile: { tools: [name] }, sessionDisabledTools: ['browser__*'] }, name)).toBe(false);
    expect(isToolActiveComposed({ profile: { tools: [name], executionRestriction: 'research-readonly' } }, name)).toBe(false);
  });

  it('still requires a browser-domain opt-in or the exact name before a subagent can use it', () => {
    expect(isToolActiveComposed({
      profile: { tools: ['Bash'] },
      subagent: { allowedTools: ['Bash', '*'] },
      subagentDefault: 'opt-in',
    }, name)).toBe(false);
    expect(isToolActiveComposed({
      profile: { tools: ['Bash'] },
      subagent: { allowedTools: ['Bash', 'browser__*', '*'] },
      subagentDefault: 'opt-in',
    }, name)).toBe(true);
    expect(isToolActiveComposed({
      profile: { tools: ['Bash'] },
      subagent: { allowedTools: [name] },
      subagentDefault: 'opt-in',
    }, name)).toBe(true);
  });

  it('denies browser__ego_run when disabledToolGroups includes browser unless named explicitly', () => {
    expect(isToolActive({ tools: ['*'], disabledToolGroups: ['browser' as const] }, name)).toBe(false);
    expect(isToolActiveComposed({ profile: { tools: ['*'], disabledToolGroups: ['browser' as const] } }, name)).toBe(false);
    expect(isToolActiveComposed({ profile: { tools: [name], disabledToolGroups: ['browser' as const] } }, name)).toBe(true);
  });

  it('treats browser__* as the browser-domain opt-in for ego scripts in composed evaluation', () => {
    expect(isToolActiveComposed({ profile: { tools: ['browser__*'] } }, name)).toBe(false);
    expect(isToolActiveComposed({ profile: { tools: ['browser__*', 'Bash'], disallowedTools: ['Bash'] } }, name)).toBe(false);
    expect(isToolActiveComposed({ profile: { tools: ['browser__*', 'Bash'] } }, name)).toBe(true);
    expect(isToolActiveComposed({ profile: { tools: ['*', 'BrowserConnections', 'BrowserTabs', 'browser__*'] } }, name)).toBe(true);
    expect(isToolActiveComposed({ profile: { tools: [name] } }, name)).toBe(true);
    expect(isToolActiveComposed({ profile: { tools: [name], executionRestriction: 'research-readonly' } }, name)).toBe(false);
  });

  it('requires a real browser opt-in for subagents because a lone star never grants the browser domain', () => {
    const base = { profile: { tools: ['*'] }, subagentDefault: 'opt-in' as const };
    expect(isToolActiveComposed({ ...base, subagent: { allowedTools: ['*'] } }, name)).toBe(false);
    expect(isToolActiveComposed({ ...base, subagent: { allowedTools: ['Bash'] } }, name)).toBe(false);
    expect(isToolActiveComposed({ ...base, subagent: { allowedTools: ['browser__*'] } }, name)).toBe(true);
    expect(isToolActiveComposed({ ...base, subagent: { explicitProfileTools: ['browser__*'] } }, name)).toBe(true);
    expect(isToolActiveComposed({ ...base, subagent: { allowedTools: ['browser__*'] } }, 'browser__codex_browser_js')).toBe(true);
  });

  it('requires a real plugin pattern for opt-in plugin subagent tools because a lone star never opts in', () => {
    const pluginName = 'plugin__kiki_cua__cua_observe';
    const base = { profile: { tools: ['*'] }, subagentDefault: 'opt-in' as const };
    expect(isToolActiveComposed({ ...base, subagent: { allowedTools: ['*'] } }, pluginName, 'plugin')).toBe(false);
    expect(isToolActiveComposed({ ...base, subagent: { allowedTools: ['plugin__kiki_media__*'] } }, pluginName, 'plugin')).toBe(false);
    expect(isToolActiveComposed({ ...base, subagent: { allowedTools: ['plugin__kiki_cua__*'] } }, pluginName, 'plugin')).toBe(true);
    expect(isToolActiveComposed({ ...base, subagent: { allowedTools: ['plugin__*'] } }, pluginName, 'plugin')).toBe(true);
    expect(isToolActiveComposed({ ...base, subagent: { allowedTools: [pluginName] } }, pluginName, 'plugin')).toBe(true);
  });
});

describe('remote borrowed browser tool policy', () => {
  const remoteEgo = 'browser__remote_macbook_air__ego_run';
  const remoteEgoCustom = 'browser__remote_macbook_air__ego_run_work';
  const remoteInvoke = 'browser__remote_macbook_air__invoke';

  it('allows main agents and operator subagents with browser__* while denying explore, default subagents, research-readonly, and disabled browser groups', () => {
    expect(isToolActive({ tools: ['*'] }, remoteEgo, 'builtin')).toBe(true);
    expect(isToolActive({ tools: ['*'] }, remoteEgoCustom, 'builtin')).toBe(true);
    expect(isToolActiveComposed({ profile: { tools: ['*'] } }, remoteEgo, 'builtin')).toBe(true);
    expect(isToolActiveComposed({ profile: { tools: ['*'] } }, remoteInvoke, 'builtin')).toBe(true);

    expect(isToolActive({ tools: ['browser__*'] }, remoteEgo, 'builtin')).toBe(false);
    expect(isToolActive({ tools: ['browser__*'] }, remoteEgoCustom, 'builtin')).toBe(false);
    expect(isToolActive({ tools: ['browser__*'] }, remoteInvoke, 'builtin')).toBe(true);
    expect(isToolActive({ tools: ['*', 'browser__*'], disallowedTools: ['Bash'] }, remoteEgo, 'builtin')).toBe(false);
    expect(isToolActiveComposed({
      profile: { tools: ['*', 'browser__*'], disallowedTools: ['Bash'] },
    }, remoteEgo, 'builtin')).toBe(false);
    expect(isToolActiveComposed({
      profile: { tools: ['*', 'BrowserConnections', 'BrowserTabs', 'browser__*'], disallowedTools: ['Bash'] },
      subagent: { allowedTools: ['*', 'BrowserConnections', 'BrowserTabs', 'browser__*'] },
    }, remoteEgo, 'builtin')).toBe(false);
    expect(isToolActive({ tools: [remoteEgo] }, remoteEgo, 'builtin')).toBe(true);
    expect(isToolActiveComposed({ profile: { tools: [remoteEgo] } }, remoteEgo, 'builtin')).toBe(true);

    expect(isToolActiveComposed({
      profile: { tools: ['*', 'BrowserConnections', 'BrowserTabs', 'browser__*'] },
      subagent: { allowedTools: ['*', 'BrowserConnections', 'BrowserTabs', 'browser__*'] },
    }, remoteEgo, 'builtin')).toBe(true);

    expect(isToolActiveComposed({
      profile: { tools: ['Read', 'Glob', 'Grep'] },
      subagent: { allowedTools: ['Read', 'Glob', 'Grep'] },
    }, remoteEgo, 'builtin')).toBe(false);

    expect(isToolActiveComposed({
      profile: { tools: ['*'] },
      subagent: { allowedTools: ['*'] },
    }, remoteEgo, 'builtin')).toBe(false);

    expect(isToolActive({ tools: ['*', 'browser__*'], executionRestriction: 'research-readonly' }, remoteEgo, 'builtin')).toBe(false);
    expect(isToolActiveComposed({ profile: { tools: ['*'], executionRestriction: 'research-readonly' } }, remoteEgo, 'builtin')).toBe(false);

    expect(isToolActive({ tools: ['*'], disabledToolGroups: ['browser' as const] }, remoteEgo, 'builtin')).toBe(false);
    expect(isToolActiveComposed({ profile: { tools: ['*'], disabledToolGroups: ['browser' as const] } }, remoteEgo, 'builtin')).toBe(false);
    expect(isToolActiveComposed({ profile: { tools: ['*'], disabledToolGroups: ['browser' as const] } }, remoteInvoke, 'builtin')).toBe(false);

    expect(isToolActive({ tools: ['*'], disallowedTools: ['browser__*'] }, remoteEgo, 'builtin')).toBe(false);
    expect(isToolActiveComposed({ profile: { tools: ['*'] }, sessionDisabledTools: ['browser__*'] }, remoteEgo, 'builtin')).toBe(false);

    expect(optionalCapabilityForTool(remoteEgo)).toBeUndefined();
    expect(optionalCapabilityForTool(remoteInvoke)).toBeUndefined();
    expect(optionalCapabilityForTool('browser__ego_run')).toBe('browser');
  });
});
