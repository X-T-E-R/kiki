import { isToolActive, isToolExplicitlyNamed, isBrowserOperationToolName, isEgoHostScriptToolName, isRemoteBrowserToolName, type ToolSource } from './toolPolicy';

export const SUBAGENT_OPT_IN_TOOL_NAMES = [
  'AskUserQuestion', 'Cron', 'CronCreate', 'CronDelete', 'CronList',
  'EnterPlanMode', 'ExitPlanMode', 'ThreadCreate', 'ThreadList', 'ThreadRead', 'ThreadWait',
] as const;

export const SUBAGENT_MAIN_ONLY_TOOL_NAMES = [
  'MemoryWrite', 'ThreadSend', 'SendMessage', 'Goal', 'CreateGoal', 'GetGoal', 'SetGoalBudget', 'UpdateGoal',
] as const;

export const SUBAGENT_DEFAULT_ALLOWED_TOOL_NAMES = [
  'AgentList',
  'AgentNotify',
  'AgentRun',
  'AgentSend',
  'Bash',
  'Edit',
  'FetchURL',
  'Glob',
  'Grep',
  'MemorySearch',
  'MemoryRead',
  'Read',
  'ReadMediaFile',
  'SelectTools',
  'Skill',
  'TaskList',
  'TaskOutput',
  'TaskStop',
  'TaskWait',
  'TodoList',
  'WebSearch',
  'Write',
] as const;

export type SubagentToolDefault = 'allowed' | 'opt-in' | 'main-only';

export interface SubagentToolPolicy {
  readonly allowedTools?: readonly string[];
  readonly explicitProfileTools?: readonly string[];
}

export function subagentToolDefault(name: string, source: ToolSource = 'builtin'): SubagentToolDefault {
  if (source === 'plugin' && name.startsWith('plugin__kiki_dive__')) return 'opt-in';
  if (source !== 'builtin') return 'allowed';
  if ((SUBAGENT_MAIN_ONLY_TOOL_NAMES as readonly string[]).includes(name)) return 'main-only';
  if (name === 'BrowserConnections' || name === 'BrowserTabs' || isBrowserOperationToolName(name) || isEgoHostScriptToolName(name) || isRemoteBrowserToolName(name)
    || (SUBAGENT_OPT_IN_TOOL_NAMES as readonly string[]).includes(name)) return 'opt-in';
  return 'allowed';
}

export function isSubagentToolAllowed(
  policy: SubagentToolPolicy,
  name: string,
  source: ToolSource = 'builtin',
  defaultAccess?: 'opt-in',
): boolean {
  const baseAccess = subagentToolDefault(name, source);
  if (baseAccess === 'main-only') return false;
  const access = defaultAccess ?? baseAccess;
  if (access === 'allowed') return true;
  const explicitlyAllows = (tools: readonly string[] | undefined): boolean => {
    if (source !== 'mcp' && source !== 'plugin') return isToolExplicitlyNamed(tools, name, source);
    if (tools === undefined) return false;
    if (source === 'plugin' && name.startsWith('plugin__kiki_dive__')) {
      return tools.includes(name) || tools.includes('plugin__kiki_dive__*');
    }
    const granted = tools.filter((pattern) => pattern !== '*');
    return granted.length > 0 && isToolActive({ tools: granted }, name, source);
  };
  return explicitlyAllows(policy.allowedTools) || explicitlyAllows(policy.explicitProfileTools);
}
