import type { IAgentToolPolicyService } from '#/agent/toolPolicy/toolPolicy';
import { withToolPolicySnapshot } from '#/agent/toolPolicy/toolPolicy';
import type { IAgentToolRegistryService } from '#/agent/toolRegistry/toolRegistry';
import type { IAgentToolSelectService } from '#/agent/toolSelect/toolSelect';
import type { IPluginService } from '#/app/plugin/plugin';
import type { IPluginUsageService } from '#/app/pluginUsage/pluginUsage';
import { Error2, ErrorCodes } from '#/errors';

export type PluginSkillToolsDisclosure = 'direct' | 'select' | 'call_tool';

export interface PluginSkillToolsHint {
  readonly tools: readonly string[];
  readonly disclosure: PluginSkillToolsDisclosure;
}

export async function assertPluginSkillUsage(
  path: string,
  workspaceId: string,
  plugins: IPluginService | undefined,
  usage: IPluginUsageService | undefined,
  sessionId?: string,
): Promise<void> {
  if (plugins === undefined || usage?.enabled() !== true) return;
  const pluginId = await plugins.pluginSkillOwner(path);
  if (pluginId === undefined) return;
  const info = await plugins.getPluginInfo({ id: pluginId });
  if (!info.enabled || info.state !== 'ok' || !await usage.allows(workspaceId, pluginId, sessionId)) {
    throw new Error2(ErrorCodes.SKILL_NOT_FOUND, `Plugin ${pluginId} skills are disabled in this workspace or session.`);
  }
}

export async function resolvePluginSkillToolsHint(
  pluginId: string | undefined,
  toolRegistry: IAgentToolRegistryService | undefined,
  toolPolicy: IAgentToolPolicyService | undefined,
  toolSelect: IAgentToolSelectService | undefined,
): Promise<PluginSkillToolsHint | undefined> {
  if (pluginId === undefined || typeof toolRegistry?.list !== 'function') return undefined;
  await toolRegistry.prepare?.();
  const prefix = `plugin__${pluginId.replaceAll('-', '_')}__`;
  const entries = toolRegistry.list();
  const active = new Set<string>();
  const collect = (): void => {
    for (const entry of entries) {
      if (entry.source !== 'plugin' || !entry.name.startsWith(prefix)) continue;
      if (typeof toolPolicy?.isToolActive === 'function' && !toolPolicy.isToolActive(entry.name, entry.source)) {
        continue;
      }
      active.add(entry.name);
    }
  };
  if (typeof toolPolicy?.isToolActive === 'function') {
    withToolPolicySnapshot(toolPolicy, collect);
  } else {
    collect();
  }
  if (active.size === 0) return undefined;
  const tools = [...active].toSorted((a, b) => a.localeCompare(b));
  const disclosure: PluginSkillToolsDisclosure =
    toolSelect?.enabled?.() === true
      ? toolSelect?.usesCallTool?.() === true
        ? 'call_tool'
        : 'select'
      : 'direct';
  return { tools, disclosure };
}
