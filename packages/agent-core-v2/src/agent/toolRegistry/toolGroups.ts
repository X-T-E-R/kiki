import type { ToolGroupId } from '@kiki/agent-profiles/toolGroups';
import { isBrowserOperationToolName, isEgoHostScriptToolName, isRemoteBrowserToolName } from '@kiki/agent-profiles/toolPolicy';

const TOOL_GROUP_BY_NAME: Readonly<Record<string, ToolGroupId>> = {
  AgentList: 'agent',
  AgentNotify: 'agent',
  AgentRun: 'agent',
  AgentSend: 'agent',
  Branch: 'agent',
  Merge: 'agent',
  AskUserQuestion: 'question',
  Bash: 'shell',
  BrowserConnections: 'browser',
  BrowserTabs: 'browser',
  CallTool: 'toolSelect',
  CreateGoal: 'goal',
  Cron: 'cron',
  CronCreate: 'cron',
  CronDelete: 'cron',
  CronList: 'cron',
  Edit: 'fsWrite',
  EnterPlanMode: 'plan',
  ExitPlanMode: 'plan',
  FetchURL: 'web',
  GetGoal: 'goal',
  Goal: 'goal',
  Glob: 'fsRead',
  Grep: 'fsRead',
  HistoryList: 'history',
  HistoryRead: 'history',
  HistorySearch: 'history',
  MemoryRead: 'memory',
  MemorySearch: 'memory',
  MemoryWrite: 'memory',
  SendMessage: 'message',
  Read: 'fsRead',
  ReadMediaFile: 'fsRead',
  RoomRead: 'thread',
  RoomAdd: 'thread',
  SelectTools: 'toolSelect',
  SetGoalBudget: 'goal',
  Skill: 'skill',
  TaskList: 'task',
  TaskOutput: 'task',
  TaskStop: 'task',
  TaskWait: 'task',
  ThreadCreate: 'thread',
  ThreadList: 'thread',
  ThreadRead: 'thread',
  ThreadSend: 'thread',
  ThreadWait: 'thread',
  TodoList: 'plan',
  UpdateGoal: 'goal',
  WebSearch: 'web',
  Write: 'fsWrite',
};

export function toolGroupForName(name: string): ToolGroupId | undefined {
  const direct = TOOL_GROUP_BY_NAME[name];
  if (direct !== undefined) return direct;
  if (isBrowserOperationToolName(name) || isEgoHostScriptToolName(name) || isRemoteBrowserToolName(name)) {
    return 'browser';
  }
  return undefined;
}

export function toolNamesForGroup(group: ToolGroupId): readonly string[] {
  return Object.entries(TOOL_GROUP_BY_NAME)
    .filter(([, candidate]) => candidate === group)
    .map(([name]) => name)
    .toSorted((a, b) => a.localeCompare(b));
}

export function knownGroupedToolNames(): readonly string[] {
  return Object.keys(TOOL_GROUP_BY_NAME);
}
