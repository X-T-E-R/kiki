import { escapeXml } from '#/_base/utils/xml-escape';
import { promptMetadataTextFromText } from '#/agent/prompt/promptMetadataText';
import { CALL_TOOL_NAME, SELECT_TOOLS_TOOL_NAME } from '#/agent/toolSelect/toolSelect';
import type { SkillSource } from '#/app/skillCatalog/types';

import type { PluginSkillToolsHint } from './pluginSkillUsage';
import type { SkillActivationInput } from './skill';

export function promptMetadataTextFromSkill(input: SkillActivationInput): string | undefined {
  const args = input.args?.trim();
  return promptMetadataTextFromText(
    args === undefined || args.length === 0 ? `/${input.name}` : `/${input.name} ${args}`,
  );
}

export type SkillPromptTrigger = 'user-slash' | 'model-tool' | 'nested-skill';

export interface RenderSkillPromptInput {
  readonly skillName: string;
  readonly skillArgs: string;
  readonly skillContent: string;
  readonly skillSource?: SkillSource | undefined;
  readonly skillDir?: string | undefined;
  readonly skillPath?: string;
  readonly pluginTools?: PluginSkillToolsHint;
}

interface RenderSkillLoadedBlockInput extends RenderSkillPromptInput {
  readonly trigger: SkillPromptTrigger;
}

export function renderUserSlashSkillPrompt(input: RenderSkillPromptInput): string {
  return [
    `User activated the skill "${escapeXml(input.skillName)}". Follow the loaded skill instructions.`,
    '',
    renderSkillLoadedBlock({ ...input, trigger: 'user-slash' }),
  ].join('\n');
}

export interface RenderModelToolSkillPromptInput extends RenderSkillPromptInput {
  readonly trigger: Extract<SkillPromptTrigger, 'model-tool' | 'nested-skill'>;
}

export function renderModelToolSkillPrompt(input: RenderModelToolSkillPromptInput): string {
  return [
    'Skill loaded for this request.',
    '',
    renderSkillLoadedBlock({ ...input, trigger: input.trigger }),
  ].join('\n');
}

export function renderSkillLoadedBlock(input: RenderSkillLoadedBlockInput): string {
  const pluginToolsLine = renderPluginToolsHint(input.pluginTools);
  return [
    `<skill-loaded${renderSkillAttributes(input)}>`,
    ...(pluginToolsLine === undefined ? [] : [pluginToolsLine, '']),
    input.skillContent,
    '</skill-loaded>',
  ].join('\n');
}

function renderPluginToolsHint(hint: PluginSkillToolsHint | undefined): string | undefined {
  if (hint === undefined || hint.tools.length === 0) return undefined;
  const list = hint.tools.join(', ');
  if (hint.disclosure === 'call_tool') {
    return `Active plugin tools (load with ${SELECT_TOOLS_TOOL_NAME}, then call through ${CALL_TOOL_NAME} using these exact names): ${list}`;
  }
  if (hint.disclosure === 'select') {
    return `Active plugin tools (load with ${SELECT_TOOLS_TOOL_NAME}, then call using these exact names): ${list}`;
  }
  return `Active plugin tools (use these exact names): ${list}`;
}

function renderSkillAttributes(input: RenderSkillLoadedBlockInput): string {
  const attrs: ReadonlyArray<readonly [string, string | undefined]> = [
    ['name', input.skillName],
    ['trigger', input.trigger],
    ['source', input.skillSource],
    ['dir', input.skillDir],
    ['path', input.skillPath],
    ['args', input.skillArgs],
  ];

  return attrs
    .filter((item): item is readonly [string, string] => item[1] !== undefined)
    .map(([name, value]) => ` ${name}="${escapeXml(value)}"`)
    .join('');
}
