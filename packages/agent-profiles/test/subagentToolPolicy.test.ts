import { describe, expect, it } from 'vitest';
import {
  isSubagentToolAllowed,
  subagentToolDefault,
  SUBAGENT_MAIN_ONLY_TOOL_NAMES,
  SUBAGENT_OPT_IN_TOOL_NAMES,
} from '#/subagentToolPolicy';

describe('subagent tool defaults', () => {
  it.each(SUBAGENT_OPT_IN_TOOL_NAMES)('requires an exact opt-in for %s', (name) => {
    expect(subagentToolDefault(name)).toBe('opt-in');
    expect(isSubagentToolAllowed({}, name)).toBe(false);
    expect(isSubagentToolAllowed({ explicitProfileTools: ['*'] }, name)).toBe(false);
    expect(isSubagentToolAllowed({ allowedTools: ['Board*'] }, name)).toBe(false);
    expect(isSubagentToolAllowed({ explicitProfileTools: [name] }, name)).toBe(true);
    expect(isSubagentToolAllowed({ allowedTools: [name] }, name)).toBe(true);
  });

  it.each(SUBAGENT_MAIN_ONLY_TOOL_NAMES)('cannot opt a child into %s', (name) => {
    expect(subagentToolDefault(name)).toBe('main-only');
    expect(isSubagentToolAllowed({ allowedTools: [name], explicitProfileTools: [name] }, name)).toBe(false);
    expect(isSubagentToolAllowed({ allowedTools: [name] }, name, 'builtin', 'opt-in')).toBe(false);
  });

  it('allows explicit MCP patterns for a contributed opt-in default, not a blanket tools list', () => {
    const name = 'mcp__computer__click';
    expect(isSubagentToolAllowed({}, name, 'mcp', 'opt-in')).toBe(false);
    expect(isSubagentToolAllowed({ explicitProfileTools: ['*'] }, name, 'mcp', 'opt-in')).toBe(false);
    expect(isSubagentToolAllowed({ explicitProfileTools: ['mcp__computer__*'] }, name, 'mcp', 'opt-in')).toBe(true);
    expect(isSubagentToolAllowed({ allowedTools: ['mcp__computer__click'] }, name, 'mcp', 'opt-in')).toBe(true);
    expect(isSubagentToolAllowed({ allowedTools: ['mcp__browser__*'] }, name, 'mcp', 'opt-in')).toBe(false);
  });

  it('keeps browser__ego_run opt-in through browser__* and exact names but ignores Bash and lone stars', () => {
    const name = 'browser__ego_run';
    const remote = 'browser__remote_macbook_air__ego_run';
    expect(subagentToolDefault(name)).toBe('opt-in');
    expect(subagentToolDefault(remote)).toBe('opt-in');
    expect(isSubagentToolAllowed({}, name)).toBe(false);
    expect(isSubagentToolAllowed({ allowedTools: ['Bash'] }, name)).toBe(false);
    expect(isSubagentToolAllowed({ explicitProfileTools: ['*'] }, name)).toBe(false);
    expect(isSubagentToolAllowed({ allowedTools: ['*'] }, remote)).toBe(false);
    expect(isSubagentToolAllowed({ allowedTools: [name] }, name)).toBe(true);
    expect(isSubagentToolAllowed({ explicitProfileTools: [name] }, name)).toBe(true);
    expect(isSubagentToolAllowed({ allowedTools: ['browser__*'] }, name)).toBe(true);
    expect(isSubagentToolAllowed({ explicitProfileTools: ['browser__*'] }, remote)).toBe(true);
    expect(isSubagentToolAllowed({ allowedTools: ['browser__*'] }, 'browser__codex_browser_js')).toBe(true);
  });

  it('allows explicit plugin patterns for a contributed opt-in default, not a blanket tools list', () => {
    const name = 'plugin__kiki_cua__cua_observe';
    expect(isSubagentToolAllowed({}, name, 'plugin', 'opt-in')).toBe(false);
    expect(isSubagentToolAllowed({ explicitProfileTools: ['*'] }, name, 'plugin', 'opt-in')).toBe(false);
    expect(isSubagentToolAllowed({ allowedTools: ['*'] }, name, 'plugin', 'opt-in')).toBe(false);
    expect(isSubagentToolAllowed({ explicitProfileTools: ['plugin__kiki_cua__*'] }, name, 'plugin', 'opt-in')).toBe(true);
    expect(isSubagentToolAllowed({ allowedTools: ['plugin__*'] }, name, 'plugin', 'opt-in')).toBe(true);
    expect(isSubagentToolAllowed({ allowedTools: [name] }, name, 'plugin', 'opt-in')).toBe(true);
    expect(isSubagentToolAllowed({ allowedTools: ['plugin__kiki_media__*'] }, name, 'plugin', 'opt-in')).toBe(false);
    expect(isSubagentToolAllowed({ allowedTools: ['plugin__kiki_cua__*'] }, 'plugin__kiki_media__generate', 'plugin', 'opt-in')).toBe(false);
  });

  it('preserves MCP, user and unknown extension defaults', () => {
    expect(isSubagentToolAllowed({}, 'mcp__example__write', 'mcp')).toBe(true);
    expect(isSubagentToolAllowed({}, 'CustomWrite', 'user')).toBe(true);
    expect(isSubagentToolAllowed({}, 'ExtensionWrite')).toBe(true);
    expect(isSubagentToolAllowed({}, 'BoardWrite', 'user')).toBe(true);
    expect(isSubagentToolAllowed({}, 'TodoList')).toBe(true);
    expect(isSubagentToolAllowed({}, 'AgentNotify')).toBe(true);
  });
});
