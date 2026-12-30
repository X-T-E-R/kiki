import { egoHostScriptDenied, egoHostScriptExplicitlyGranted, isEgoHostScriptToolName, isPluginToolName, isToolActive as isProfileToolActive } from '@kiki/agent-profiles/toolPolicy';
import { isSubagentToolAllowed, type SubagentToolPolicy } from '@kiki/agent-profiles/subagentToolPolicy';

import { isMcpToolName, type ToolSource } from '#/tool/toolContract';
import { allowsResearchTool, type ExecutionRestriction } from '#/agent/profile/executionRestriction';
import { toolGroupForName } from '#/agent/toolRegistry/toolGroups';
import { deniesComputerAction } from './computerActions';
import { legacyToolNames } from './toolAliases';
import type { ToolGroupId } from '@kiki/agent-profiles/toolGroups';

export interface ToolActivationPolicy {
  readonly executionRestriction?: ExecutionRestriction;
  readonly tools?: readonly string[];
  readonly toolAllowPolicies?: readonly (readonly string[])[];
  readonly disallowedTools?: readonly string[];
  readonly disabledToolGroups?: readonly ToolGroupId[];
}

export function isToolActive(
  policy: ToolActivationPolicy,
  name: string,
  source: ToolSource = 'builtin',
): boolean {
  if (policy.executionRestriction === 'research-readonly' && !allowsResearchTool(name, source)) {
    return false;
  }
  if (source === 'plugin' && policy.disallowedTools?.some((item) => deniesComputerAction(item, name))) return false;
  if (!isProfileToolActive(policy, name, source)) return false;
  if (source === 'builtin' && isEgoHostScriptToolName(name) && !egoHostScriptExplicitlyGranted(policy, name)) {
    if (policy.disabledToolGroups?.includes('browser') === true) return false;
    return isToolActive(policy, 'Bash', 'builtin');
  }
  if (policy.disabledToolGroups !== undefined && policy.disabledToolGroups.length > 0) {
    const group = toolGroupForName(name);
    if (
      group !== undefined &&
      policy.disabledToolGroups.includes(group) &&
      !(source !== 'mcp' && policy.tools !== undefined &&
        (policy.tools.includes(name) || legacyToolNames(name).some((legacy) => policy.tools!.includes(legacy))))
    ) {
      return false;
    }
  }
  return true;
}

export interface GlobalToolsPolicy {
  readonly enabled?: readonly string[];
  readonly disabled?: readonly string[];
  readonly restored?: readonly string[];
}

export interface ToolPolicyLayers {
  readonly workspaceDisabledTools?: readonly string[];
  readonly platformDefaultDisabledTools?: readonly string[];
  readonly profileExplicitlyGrantedTools?: readonly string[];
  readonly profile: ToolActivationPolicy;
  readonly global?: GlobalToolsPolicy;
  readonly sessionDisabledTools?: readonly string[];
  readonly computerActions?: readonly string[];
  readonly subagent?: SubagentToolPolicy;
  readonly subagentDefault?: 'opt-in';
}

function isPlatformDefaultOverridden(layers: ToolPolicyLayers, name: string): boolean {
  if (layers.global?.enabled?.includes(name) === true) return true;
  if (layers.global?.restored?.includes(name) === true) return true;
  if (layers.profileExplicitlyGrantedTools?.includes(name) === true) return true;
  return false;
}

function effectivePlatformDisabledTools(layers: ToolPolicyLayers): readonly string[] | undefined {
  const defaults = layers.platformDefaultDisabledTools;
  if (defaults === undefined || defaults.length === 0) return undefined;
  const remaining = defaults.filter((name) => !isPlatformDefaultOverridden(layers, name));
  return remaining.length > 0 ? remaining : undefined;
}

function subagentLayer(layers: ToolPolicyLayers): SubagentToolPolicy {
  return {
    ...layers.subagent,
    allowedTools: layers.subagentDefault === undefined ? layers.subagent?.allowedTools
      : [...(layers.subagent?.allowedTools ?? []), ...(layers.global?.enabled ?? [])],
  };
}

export function isToolActiveComposed(
  layers: ToolPolicyLayers,
  name: string,
  source: ToolSource = 'builtin',
): boolean {
  if (layers.computerActions && [layers.workspaceDisabledTools, layers.profile.disallowedTools, layers.global?.disabled, layers.sessionDisabledTools]
    .some((list) => list?.some((item) => deniesComputerAction(item, name, layers.computerActions)))) return false;
  if (source === 'builtin' && isEgoHostScriptToolName(name)) {
    if (layers.subagent !== undefined && !isSubagentToolAllowed(subagentLayer(layers), name, source, layers.subagentDefault)) return false;
    if (layers.profile.executionRestriction === 'research-readonly' && !allowsResearchTool(name, source)) return false;
    if (egoHostScriptDenied(layers.workspaceDisabledTools, name) || egoHostScriptDenied(layers.profile.disallowedTools, name)
      || egoHostScriptDenied(layers.global?.disabled, name) || egoHostScriptDenied(layers.sessionDisabledTools, name)) return false;
    if (layers.profile.disabledToolGroups?.includes('browser') === true && layers.profile.tools?.includes(name) !== true) return false;
    const globalAllow = layers.global?.enabled?.length ? layers.global.enabled : undefined;
    if (egoHostScriptExplicitlyGranted({
      tools: layers.profile.tools,
      toolAllowPolicies: [
        ...(layers.profile.toolAllowPolicies ?? []),
        ...(globalAllow !== undefined ? [globalAllow] : []),
      ],
    }, name)) return true;
    return isToolActiveComposed({ ...layers, subagent: undefined, subagentDefault: undefined }, 'Bash', 'builtin');
  }
  return (
    (layers.subagent === undefined || isSubagentToolAllowed(subagentLayer(layers), name, source, layers.subagentDefault)) &&
    isToolActive({ disallowedTools: layers.workspaceDisabledTools }, name, source) &&
    isToolActive({ disallowedTools: effectivePlatformDisabledTools(layers) }, name, source) &&
    isToolActive(layers.profile, name, source) &&
    isToolActive(
      {
        tools: layers.global?.enabled?.length ? layers.global.enabled : undefined,
        disallowedTools: layers.global?.disabled,
      },
      name,
      source,
    ) &&
    isToolActive({ disallowedTools: layers.sessionDisabledTools }, name, source)
  );
}

export function resolveActiveToolNames(
  policy: ToolActivationPolicy,
): readonly string[] | undefined {
  const source = policy.tools ?? policy.toolAllowPolicies?.[0];
  if (source === undefined) return undefined;
  return source.filter((name) =>
    isToolActive(policy, name, isMcpToolName(name) ? 'mcp' : isPluginToolName(name) ? 'plugin' : 'builtin'),
  );
}

export type InactiveToolPatternKind = 'wildcard-not-mcp' | 'incomplete-mcp-name' | 'unknown-tool';

export interface InactiveToolPattern {
  readonly pattern: string;
  readonly kind: InactiveToolPatternKind;
}

const GLOB_MAGIC = /[*?[\]{}]/;

export function literalToolNames(patterns: readonly string[]): string[] {
  return patterns.filter((pattern) => !isMcpToolName(pattern) && !GLOB_MAGIC.test(pattern));
}

export function findInactiveToolPatterns(
  patterns: readonly string[],
  isKnownToolName?: (name: string) => boolean,
): InactiveToolPattern[] {
  const issues: InactiveToolPattern[] = [];
  for (const pattern of patterns) {
    if (isMcpToolName(pattern)) {
      if (!GLOB_MAGIC.test(pattern) && !pattern.slice('mcp__'.length).includes('__')) {
        issues.push({ pattern, kind: 'incomplete-mcp-name' });
      }
      continue;
    }
    if ((isPluginToolName(pattern) && GLOB_MAGIC.test(pattern)) || pattern === 'browser__*' || pattern === 'native__*') continue;
    if (GLOB_MAGIC.test(pattern)) {
      issues.push({ pattern, kind: 'wildcard-not-mcp' });
      continue;
    }
    if (isKnownToolName !== undefined && !isKnownToolName(pattern)) {
      issues.push({ pattern, kind: 'unknown-tool' });
    }
  }
  return issues;
}
