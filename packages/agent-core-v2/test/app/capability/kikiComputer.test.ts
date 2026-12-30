import { describe, expect, it } from 'vitest';
import { isToolActiveComposed } from '#/agent/toolPolicy/evaluate';
import { namesOptionalCapability, optionalCapabilityForTool } from '#/app/optionalCapability/admit';
import { ComputerAdmissionController, computerSelectionAdmits } from '#/mcpCore/computer';

const tool = 'plugin__kiki_dive__dive_act';
const namespace = 'plugin__kiki_dive__*';

describe('computer control projection', () => {
  it('isolates local computer controls and requires a specific child opt-in', () => {
    expect(optionalCapabilityForTool(tool)).toBe('computer');
    expect(optionalCapabilityForTool(`remote:other:${tool}`)).toBeUndefined();
    expect(namesOptionalCapability('computer', ['*', 'plugin__*'])).toBe(false);
    expect(namesOptionalCapability('computer', [namespace])).toBe(true);
    const profile = { tools: ['plugin__*'] };
    expect(isToolActiveComposed({ profile }, tool, 'plugin')).toBe(true);
    for (const pattern of ['*', 'plugin__*', 'plugin__kiki_dive__dive_observe', namespace, tool]) {
      const subagent = { explicitProfileTools: [pattern] };
      expect(isToolActiveComposed({ profile, subagent }, tool, 'plugin')).toBe(pattern === namespace || pattern === tool);
    }
    const subagent = { allowedTools: [namespace] };
    expect(isToolActiveComposed({ profile, subagent }, tool, 'plugin')).toBe(true);
    const disabled = ['mcp__kiki-computer__click'];
    expect(isToolActiveComposed({ profile, global: { disabled }, computerActions: ['click'] }, tool, 'plugin')).toBe(false);
    expect(isToolActiveComposed({ profile, global: { disabled }, computerActions: ['scroll'] }, tool, 'plugin')).toBe(true);
    for (const denied of ['ComputerControl', 'mcp__kiki-computer__*', namespace, tool]) {
      expect(isToolActiveComposed({ profile, subagent, global: { disabled: [denied] } }, tool, 'plugin')).toBe(false);
    }
    expect(isToolActiveComposed({ profile: { ...profile, executionRestriction: 'research-readonly' }, subagent }, tool, 'plugin')).toBe(false);
  });

  it('withdraws legacy stdio without editing its saved selection', async () => {
    const admission = new ComputerAdmissionController();
    const config = { transport: 'stdio' as const, command: 'cua-driver', args: ['mcp'] };
    const available = () => computerSelectionAdmits('custom', config, admission.selection());
    admission.setSelection('custom');
    expect(available()).toBe(true);
    await admission.setDiveActive(true);
    expect(available()).toBe(false);
    await admission.setDiveActive(false);
    expect(admission.selection()).toBe('custom');
    expect(available()).toBe(true);
  });
});
