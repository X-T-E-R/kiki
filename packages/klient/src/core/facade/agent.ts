/**
 * The agent facade — one `session.agent(id)` handle over the agent-scope
 * services the wire exposes. Turn-driving calls (prompt / steer / cancel),
 * skill activation, permission mode, and commands go straight to their domain
 * services, as do shell commands, model, usage, plan, and task calls;
 * `getContext` merges two reads client-side. Prompt streaming is
 * NOT on this interface: it flows through the agent's `events` hub
 * (`turn.*`, `assistant.delta`, `tool.call.*`, `prompt.completed`, …).
 */

import type { IAgentLoopService } from '@kiki/agent-core-v2/agent/loop/loop';
import { createAgentMedia, type AgentMediaFacade } from './media.js';
import type { IAgentCommandService } from '@kiki/agent-core-v2/agent/command/agentCommand';
import type { IAgentContextMemoryService } from '@kiki/agent-core-v2/agent/contextMemory/contextMemory';
import type { IAgentContextInjectorService } from '@kiki/agent-core-v2/agent/contextInjector/contextInjector';
import type { IAgentContextRebuildService } from '@kiki/agent-core-v2/agent/contextRebuild/contextRebuild';
import type { IAgentConversationUndoService } from '@kiki/agent-core-v2/agent/undo/undo';
import type { IAgentFullCompactionService } from '@kiki/agent-core-v2/agent/fullCompaction/fullCompaction';
import type {
  IAgentMcpService,
  McpSessionCapability,
  McpSessionOverride,
} from '@kiki/agent-core-v2/agent/mcp/mcp';
import type { IAgentPluginCommandService } from '@kiki/agent-core-v2/agent/pluginCommand/pluginCommand';
import type { IAgentPluginService } from '@kiki/agent-core-v2/agent/plugin/agentPlugin';
import type { IAgentRuntimeBindingService } from '@kiki/agent-core-v2/agent/runtimeBinding/runtimeBinding';
import type { IAgentPromptService } from '@kiki/agent-core-v2/agent/prompt/prompt';
import type { ResumeGoalInput } from '@kiki/agent-core-v2/agent/goal/goal';
import type { IAgentTokenCountingService } from '@kiki/agent-core-v2/agent/tokenCounting/tokenCounting';
import type { IAgentPlanService } from '@kiki/agent-core-v2/features/plan/plan';
import type { IAgentProfileService } from '@kiki/agent-core-v2/agent/profile/profile';
import type { IAgentShellCommandService } from '@kiki/agent-core-v2/agent/shellCommand/shellCommand';
import type { IAgentSkillService } from '@kiki/agent-core-v2/agent/skill/skill';
import type { IAgentUsageService } from '@kiki/agent-core-v2/agent/usage/usage';
import type { ContextMessage } from '@kiki/agent-core-v2/agent/contextMemory/types';
import type { ContentPart } from '@kiki/agent-core-v2/kosong/contract/message';
import type { ModelCapability } from '@kiki/agent-core-v2/kosong/contract/capability';
import type { PermissionMode } from '@kiki/agent-core-v2/agent/permissionPolicy/types';

import type { McpServerConfig } from '../../contract/mcp.js';
import type { AgentTaskInfo } from '../../contract/agent/schemas.js';
import type { ModelSwitchMode } from '../../contract/agent/modelSwitch.js';
import type { ScopeRef, CallOptions } from '../channel.js';
import type { ScopedCaller } from './session.js';

export type PromptLaunchResult = Awaited<ReturnType<IAgentPromptService['submit']>>;
export type PromptWithSkillsInput = Parameters<IAgentSkillService['promptWithSkills']>[0];
export type PromptWithSkillsResult = Awaited<ReturnType<IAgentSkillService['promptWithSkills']>>;
export type SkillActivationResult = Awaited<ReturnType<IAgentSkillService['activate']>>;
export type ShellCommandResult = Awaited<ReturnType<IAgentShellCommandService['run']>>;
export type SetModelResult = Awaited<ReturnType<IAgentProfileService['setModel']>>;
export type SetEffortResult = ReturnType<IAgentProfileService['setEffort']>;
export type ThinkingLevel = ReturnType<IAgentProfileService['getEffectiveThinkingLevel']>;
export type AgentLoopStatus = ReturnType<IAgentLoopService['status']>;
export type UsageStatus = Awaited<ReturnType<IAgentUsageService['status']>>;
export type AgentContextData = {
  history: ReturnType<IAgentContextMemoryService['get']>;
  tokenCount: ReturnType<IAgentTokenCountingService['statusSize']>;
};
export type ContextRebuildResult = Awaited<ReturnType<IAgentContextRebuildService['rebuild']>>;
export type ContextRebuildControl = ReturnType<IAgentContextRebuildService['control']>;
export type AgentCommandInfo = Awaited<ReturnType<IAgentCommandService['list']>>[number];
export type RuntimeBinding = ReturnType<IAgentRuntimeBindingService['get']>;
export type PlanData = Awaited<ReturnType<IAgentPlanService['status']>>;
export type { AgentTaskInfo } from '../../contract/agent/schemas.js';
export type McpServerEntry = ReturnType<IAgentMcpService['list']>[number];
export type { McpSessionCapability, McpSessionOverride } from '@kiki/agent-core-v2/agent/mcp/mcp';
export type ContextStrategy = ReturnType<IAgentFullCompactionService['getContextStrategy']>['strategy'];
export type ContextStrategyStatus = ReturnType<IAgentFullCompactionService['getContextStrategy']>;

export interface AgentFacade {
  readonly media: AgentMediaFacade;
  switchModel(input: Parameters<IAgentPromptService['switchModel']>[0]): ReturnType<IAgentPromptService['switchModel']>;
  getModelSwitch(operationId: string): Promise<ReturnType<IAgentPromptService['getModelSwitch']>>;
  listModelSwitches(options?: CallOptions): Promise<ReturnType<IAgentPromptService['listModelSwitches']>>;
  /** Reads one cold-history slice; retry model_switch_queue_preparing to continue to the full queue. */
  observeModelSwitches(options?: CallOptions): Promise<ReturnType<IAgentPromptService['listModelSwitches']>>;
  updateModelSwitch(input: Parameters<IAgentPromptService['switchModel']>[0], expectedRevision?: number): ReturnType<IAgentPromptService['updateModelSwitch']>;
  cancelModelSwitch(operationId: string): ReturnType<IAgentPromptService['cancelModelSwitch']>;
  recoverModelSwitch(operationId: string, action: 'retry' | 'keep_original', mode?: ModelSwitchMode): ReturnType<IAgentPromptService['recoverModelSwitch']>;
  prompt(input: Parameters<IAgentPromptService['submit']>[0]): Promise<PromptLaunchResult>;
  /** Wait for this prompt's terminal receipt, not ordinary turn events. Aborting stops only the wait. */
  prompt(
    input: Parameters<IAgentPromptService['submit']>[0],
    options: { waitFor: 'terminal'; signal?: AbortSignal },
  ): Promise<Awaited<ReturnType<IAgentPromptService['submitAndWait']>>>;
  /**
   * Submit one prompt with one or more skill activations bundled into the
   * same user message: the skills are validated up front (an unknown name or
   * an empty list rejects the whole submission), rendered ahead of the
   * caller's parts in the same turn, and the bundle undoes as a single
   * anchor. Resolves with the submitted bundle's queue identity (`prompt_id`
   * / `created_at` / `state`), plus `turn_id` once launched — `state` is
   * `queued` when the submission queued behind a running turn.
   */
  promptWithSkills(input: PromptWithSkillsInput): Promise<PromptWithSkillsResult>;
  steer(input: { input: readonly ContentPart[] }): Promise<PromptLaunchResult>;
  resumeRecoveredPromptQueue(): Promise<void>;
  /**
   * Activate a skill as a user-slash activation: the engine renders the skill
   * prompt and drives it as a normal turn (same settlement/event flow as
   * `prompt`). An optional model-switch dependency queues the skill until the
   * target agent's switch completes. Resolves with an accepted activation
   * receipt; `turn_id` is present once a turn has launched. Rejects when the
   * skill is unknown or the agent is busy.
   */
  activateSkill(input: { name: string; args?: string; afterModelSwitch?: string }): Promise<SkillActivationResult>;
  activatePluginCommand(
    input: Parameters<IAgentPluginCommandService['activate']>[0],
  ): Promise<void>;
  refreshPluginSessionStart(): ReturnType<IAgentPluginService['refreshSessionStart']>;
  cancel(input?: { turnId?: number }): Promise<void>;
  /** Cancel an in-flight external executor turn without closing the executor session. */
  cancelExecution(reason?: string): Promise<boolean>;
  /** Permanently close this agent's local executor without deleting its history or closing the session. */
  shutdownExecution(reason?: string): Promise<void>;
  getLoopStatus(): Promise<AgentLoopStatus>;
  runShellCommand(input: { command: string; commandId?: string }): Promise<ShellCommandResult>;
  cancelShellCommand(input: { commandId: string }): Promise<void>;
  getModel(): Promise<string>;
  setModel(model: string): Promise<SetModelResult>;
  setEffort(effort: string): Promise<SetEffortResult>;
  getThinking(): Promise<ThinkingLevel>;
  setThinking(level: string): Promise<void>;
  getModelCapabilities(): Promise<ModelCapability>;
  getAgentsMdWarning(): Promise<string | undefined>;
  /** Preview this main binding's saved tools and the current profile source; never expands a legacy binding implicitly. */
  inspectToolPolicy(): ReturnType<IAgentProfileService['inspectToolPolicy']>;
  /** Explicit tool-only refresh using the preview revision. Rejects source/binding drift and preserves prompt, model, history and deny ceilings. */
  refreshToolPolicy(revision: string): ReturnType<IAgentProfileService['refreshToolPolicy']>;
  isToolEnabled(name: string, source?: 'builtin' | 'user' | 'mcp' | 'plugin'): Promise<boolean>;
  getPermission(): Promise<PermissionMode>;
  /** Defaults to broadcasting to live agents; false changes only this agent's mode. */
  setPermission(mode: PermissionMode, options?: { broadcast?: boolean }): Promise<void>;
  getGoal(): Promise<import('@kiki/agent-core-v2/agent/goal/types').GoalToolResult>;
  createGoal(input: import('@kiki/agent-core-v2/agent/goal/types').CreateGoalInput): Promise<import('@kiki/agent-core-v2/agent/goal/types').GoalSnapshot>;
  updateGoal(input: import('@kiki/agent-core-v2/agent/goal/types').UpdateGoalInput): Promise<import('@kiki/agent-core-v2/agent/goal/types').GoalSnapshot>;
  pauseGoal(): Promise<import('@kiki/agent-core-v2/agent/goal/types').GoalSnapshot>;
  resumeGoal(input?: ResumeGoalInput): Promise<import('@kiki/agent-core-v2/agent/goal/types').GoalSnapshot>;
  completeGoal(): Promise<import('@kiki/agent-core-v2/agent/goal/types').GoalSnapshot>;
  cancelGoal(): Promise<import('@kiki/agent-core-v2/agent/goal/types').GoalSnapshot>;
  getUsage(): Promise<UsageStatus>;
  getContext(): Promise<AgentContextData>;
  appendContext(message: ContextMessage): Promise<void>;
  appendImportedContext(message: ContextMessage): Promise<void>;
  clearContext(): Promise<void>;
  rebuildContext(options?: CallOptions): Promise<ContextRebuildResult>;
  contextRebuildControl(options?: CallOptions): Promise<ContextRebuildControl>;
  /** Persists this agent's switch. Enabling does not rebuild immediately. */
  setContextRebuildEnabled(enabled: boolean): Promise<void>;
  undo(count: Parameters<IAgentConversationUndoService['undo']>[0]): Promise<number>;
  listCommands(): Promise<readonly AgentCommandInfo[]>;
  runCommand(input: { name: string; args?: string }): Promise<void>;
  getRuntime(): Promise<RuntimeBinding>;
  switchRuntime(runtimeId: string): Promise<RuntimeBinding>;
  getPlan(): Promise<PlanData>;
  enterPlan(): Promise<void>;
  exitPlan(): Promise<void>;
  clearPlan(): Promise<void>;
  cancelPlan(input?: { id?: string }): Promise<void>;
  reconcileContextWhenIdle(
    name: Parameters<IAgentContextInjectorService['reconcileWhenIdle']>[0],
  ): Promise<void>;
  getTasks(input?: { activeOnly?: boolean; limit?: number }): Promise<readonly AgentTaskInfo[]>;
  stopTask(input: { taskId: string; reason?: string }): Promise<void>;
  stopTaskWithReason(input: { taskId: string; reason?: string }): Promise<void>;
  detachTask(taskId: string): Promise<AgentTaskInfo | undefined>;
  getTaskOutput(input: { taskId: string; tail?: number }): Promise<string>;
  /**
   * Session-merged MCP server entries (workspace set + ephemeral session
   * overlay). This is a live snapshot, so entries may still be pending while
   * the initial connection attempt runs.
   */
  getMcpServers(): Promise<readonly McpServerEntry[]>;
  waitForMcpInitialLoad(): Promise<void>;
  getMcpStartupDuration(): Promise<number>;
  reconnectMcpServer(name: string): Promise<void>;
  connectMcpServer(input: { name: string; config: McpServerConfig }): Promise<void>;
  /** Lists safe configured locators and known local state without connection/auth probes. */
  listMcpSessionCapabilities(): Promise<readonly McpSessionCapability[]>;
  /** Changes only this session's persisted selection; resolves config server-side and never accepts credentials. */
  setMcpSessionOverride(input: McpSessionOverride): Promise<McpSessionCapability>;
  /**
   * Trigger a manual full compaction. Async: `true` means the compaction was
   * started (it runs in the background); `false` means one is already running.
   * Throws when there is nothing to compact or a turn is active.
   */
  compact(input?: { instruction?: string }): Promise<boolean>;
  cancelCompaction(): Promise<void>;
  isCompacting(): Promise<boolean>;
  getAutoCompact(): Promise<import('@kiki/agent-core-v2/agent/fullCompaction/autoCompact').ResolvedAutoCompact>;
  getDefaultAutoCompact(): Promise<import('@kiki/agent-core-v2/agent/fullCompaction/autoCompact').ResolvedAutoCompact>;
  setAutoCompactOverride(tokens: number | null): Promise<void>;
  /**
   * Effective context-window strategy for this agent and where it comes from
   * (`session` override, profile, global config, subagent default, executor
   * pin, or the built-in default). Mirrors
   * `GET /sessions/{id}/agents/{agent}/context-strategy`.
   */
  getContextStrategy(): Promise<ContextStrategyStatus>;
  /**
   * Set this session's strategy override for the main agent; `null` clears it
   * so the profile or global default applies again. Mirrors the `strategy`
   * field of `PATCH /sessions/{id}/agents/{agent}/context-strategy` — saving
   * the selection as the global default stays on that REST route.
   */
  setContextStrategyOverride(strategy: ContextStrategy | null): Promise<void>;
}

export function createAgentFacade(call: ScopedCaller, scope: ScopeRef): AgentFacade {
  function prompt(input: Parameters<IAgentPromptService['submit']>[0]): Promise<PromptLaunchResult>;
  function prompt(input: Parameters<IAgentPromptService['submit']>[0], options: { waitFor: 'terminal'; signal?: AbortSignal }): ReturnType<IAgentPromptService['submitAndWait']>;
  function prompt(input: Parameters<IAgentPromptService['submit']>[0], options?: { waitFor: 'terminal'; signal?: AbortSignal }) {
    return call(scope, 'agentPromptService', options?.waitFor === 'terminal' ? 'submitAndWait' : 'submit', [input],
      options === undefined ? undefined : { timeoutMs: 0, signal: options.signal },
    ) as Promise<PromptLaunchResult | Awaited<ReturnType<IAgentPromptService['submitAndWait']>>>;
  }
  return {
    media: createAgentMedia((service, method, args, options) => call(scope, service, method, args, options)),
    switchModel: (input) => call(scope, 'agentPromptService', 'switchModel', [input]) as ReturnType<AgentFacade['switchModel']>,
    getModelSwitch: (id) => call(scope, 'agentPromptService', 'getModelSwitch', [id]) as ReturnType<AgentFacade['getModelSwitch']>,
    listModelSwitches: (options) => call(scope, 'agentPromptService', 'listModelSwitches', [], options) as ReturnType<AgentFacade['listModelSwitches']>,
    observeModelSwitches: (options) => call(scope, 'agentPromptService', 'listModelSwitches', [{ observe: true }], options) as ReturnType<AgentFacade['observeModelSwitches']>,
    updateModelSwitch: (input, revision) => call(scope, 'agentPromptService', 'updateModelSwitch', revision === undefined ? [input] : [input, revision]) as ReturnType<AgentFacade['updateModelSwitch']>,
    cancelModelSwitch: (id) => call(scope, 'agentPromptService', 'cancelModelSwitch', [id]) as ReturnType<AgentFacade['cancelModelSwitch']>,
    recoverModelSwitch: (id, action, mode) => call(scope, 'agentPromptService', 'recoverModelSwitch', mode === undefined ? [id, action] : [id, action, mode]) as ReturnType<AgentFacade['recoverModelSwitch']>,
    prompt,
    promptWithSkills: (input) =>
      call(scope, 'agentSkillService', 'promptWithSkills', [input]) as Promise<PromptWithSkillsResult>,
    steer: (input) =>
      call(scope, 'agentPromptService', 'submitSteer', [input]) as Promise<PromptLaunchResult>,
    resumeRecoveredPromptQueue: () =>
      call(scope, 'agentPromptService', 'resumeRecoveredQueue', []) as Promise<void>,
    activateSkill: (input) =>
      call(scope, 'agentSkillService', 'activate', [input]) as Promise<SkillActivationResult>,
    activatePluginCommand: (input) =>
      call(scope, 'agentPluginCommandService', 'activate', [input]) as Promise<void>,
    refreshPluginSessionStart: () =>
      call(scope, 'agentPluginService', 'refreshSessionStart', []) as Promise<void>,
    cancel: (input) =>
      // No turnId sends an empty arg list: `[undefined]` would cross the wire
      // as `[null]`, and `cancelFromUser(null)` would not match the active turn.
      call(scope, 'agentLoopService', 'cancelFromUser', input?.turnId === undefined ? [] : [input.turnId]) as Promise<void>,
    cancelExecution: (reason) =>
      call(scope, 'agentExecutionService', 'cancel', reason === undefined ? [] : [reason]) as Promise<boolean>,
    shutdownExecution: (reason) =>
      call(scope, 'agentExecutionService', 'shutdown', reason === undefined ? [] : [reason]) as Promise<void>,
    getLoopStatus: () =>
      call(scope, 'agentLoopService', 'status', []) as Promise<AgentLoopStatus>,
    runShellCommand: (input) =>
      call(scope, 'agentShellCommandService', 'run', [input]) as Promise<ShellCommandResult>,
    cancelShellCommand: (input) =>
      call(scope, 'agentShellCommandService', 'cancel', [input.commandId]) as Promise<void>,
    getModel: () => call(scope, 'agentProfileService', 'getModel', []) as Promise<string>,
    setModel: (model) =>
      call(scope, 'agentProfileService', 'setModel', [model]) as Promise<SetModelResult>,
    setEffort: (effort) =>
      call(scope, 'agentProfileService', 'setEffort', [effort]) as Promise<SetEffortResult>,
    getThinking: () =>
      call(scope, 'agentProfileService', 'getEffectiveThinkingLevel', []) as Promise<ThinkingLevel>,
    setThinking: (level) =>
      call(scope, 'agentProfileService', 'setThinking', [level]) as Promise<void>,
    getModelCapabilities: () =>
      call(scope, 'agentProfileService', 'getModelCapabilities', []) as Promise<ModelCapability>,
    getAgentsMdWarning: () =>
      call(scope, 'agentProfileService', 'getAgentsMdWarning', []) as Promise<string | undefined>,
    inspectToolPolicy: () => call(scope, 'agentProfileService', 'inspectToolPolicy', []) as ReturnType<AgentFacade['inspectToolPolicy']>,
    refreshToolPolicy: (revision) => call(scope, 'agentProfileService', 'refreshToolPolicy', [revision]) as ReturnType<AgentFacade['refreshToolPolicy']>,
    isToolEnabled: (name, source) => call(scope, 'agentToolPolicyService', 'isToolActive', [name, source]) as Promise<boolean>,
    getPermission: () => call(scope, 'agentPermissionModeService', 'mode', []) as Promise<PermissionMode>,
    setPermission: (mode, options) =>
      call(scope, 'agentPermissionModeService', options?.broadcast === false ? 'setMode' : 'setModeAndBroadcast', [mode]) as Promise<void>,
    getGoal: () => call(scope, 'agentGoalService', 'getGoal', []) as ReturnType<AgentFacade['getGoal']>,
    createGoal: (input) => call(scope, 'agentGoalService', 'createGoal', [input]) as ReturnType<AgentFacade['createGoal']>,
    updateGoal: (input) => call(scope, 'agentGoalService', 'updateGoal', [input]) as ReturnType<AgentFacade['updateGoal']>,
    pauseGoal: () => call(scope, 'agentGoalService', 'pauseGoal', []) as ReturnType<AgentFacade['pauseGoal']>,
    resumeGoal: (input) => call(
      scope,
      'agentGoalService',
      'resumeGoal',
      input === undefined ? [] : [input],
    ) as ReturnType<AgentFacade['resumeGoal']>,
    completeGoal: () => call(scope, 'agentGoalService', 'completeGoal', []) as ReturnType<AgentFacade['completeGoal']>,
    cancelGoal: () => call(scope, 'agentGoalService', 'cancelGoal', []) as ReturnType<AgentFacade['cancelGoal']>,
    getUsage: () => call(scope, 'agentUsageService', 'status', []) as Promise<UsageStatus>,
    getContext: async () => {
      const [history, tokenCount] = await Promise.all([
        call(scope, 'agentContextMemoryService', 'get', []),
        call(scope, 'agentTokenCountingService', 'statusSize', []),
      ]);
      return { history, tokenCount } as AgentContextData;
    },
    appendContext: (message) =>
      call(scope, 'agentContextMemoryService', 'append', [message]) as Promise<void>,
    appendImportedContext: (message) =>
      call(scope, 'agentContextMutationService', 'appendImported', [message]) as Promise<void>,
    clearContext: () =>
      call(scope, 'agentContextMemoryService', 'clear', []) as Promise<void>,
    rebuildContext: (options) =>
      call(scope, 'agentContextRebuildService', 'rebuild', [], options) as Promise<ContextRebuildResult>,
    contextRebuildControl: (options) =>
      call(scope, 'agentContextRebuildService', 'control', [], options) as Promise<ContextRebuildControl>,
    setContextRebuildEnabled: (enabled) =>
      call(scope, 'agentContextRebuildService', 'setEnabled', [enabled]) as Promise<void>,
    undo: (count) =>
      call(scope, 'agentConversationUndoService', 'undo', [count]) as Promise<number>,
    listCommands: () =>
      call(scope, 'agentCommandService', 'list', []) as Promise<readonly AgentCommandInfo[]>,
    runCommand: (input) =>
      // Same `[undefined]` → `[null]` wire hazard as `cancel`: the engine's
      // `args = ''` default only applies to a missing arg.
      call(
        scope,
        'agentCommandService',
        'run',
        input.args === undefined ? [input.name] : [input.name, input.args],
      ) as Promise<void>,
    getRuntime: () =>
      call(scope, 'agentRuntimeBindingService', 'get', []) as Promise<RuntimeBinding>,
    switchRuntime: (runtimeId) =>
      call(scope, 'agentRuntimeBindingService', 'switch', [runtimeId]) as Promise<RuntimeBinding>,
    getPlan: () => call(scope, 'agentPlanService', 'status', []) as Promise<PlanData>,
    enterPlan: () => call(scope, 'agentPlanService', 'enter', []) as Promise<void>,
    exitPlan: () => call(scope, 'agentPlanService', 'exit', []) as Promise<void>,
    clearPlan: () => call(scope, 'agentPlanService', 'clear', []) as Promise<void>,
    cancelPlan: (input) =>
      call(scope, 'agentPlanService', 'cancel', [input?.id]) as Promise<void>,
    reconcileContextWhenIdle: (name) =>
      call(scope, 'agentContextInjectorService', 'reconcileWhenIdle', [name]) as Promise<void>,
    getTasks: (input) =>
      call(scope, 'agentTaskService', 'list', [
        input?.activeOnly ?? false,
        input?.limit,
      ]) as Promise<readonly AgentTaskInfo[]>,
    stopTask: async (input) => {
      if (input.reason === undefined) {
        await call(scope, 'agentTaskService', 'stopByUser', [input.taskId]);
        return;
      }
      await call(scope, 'agentTaskService', 'stop', [input.taskId, input.reason]);
    },
    stopTaskWithReason: (input) =>
      call(
        scope,
        'agentTaskService',
        'stop',
        input.reason === undefined ? [input.taskId] : [input.taskId, input.reason],
      ).then(() => undefined),
    detachTask: (taskId) =>
      call(scope, 'agentTaskService', 'detach', [taskId]) as Promise<AgentTaskInfo | undefined>,
    getTaskOutput: (input) =>
      call(scope, 'agentTaskService', 'readOutput', [input.taskId, input.tail]) as Promise<string>,
    getMcpServers: () =>
      call(scope, 'agentMcpService', 'list', []) as Promise<readonly McpServerEntry[]>,
    waitForMcpInitialLoad: () =>
      call(scope, 'agentMcpService', 'waitForInitialLoad', []) as Promise<void>,
    getMcpStartupDuration: () =>
      call(scope, 'agentMcpService', 'initialLoadDurationMs', []) as Promise<number>,
    reconnectMcpServer: (name) =>
      call(scope, 'agentMcpService', 'reconnect', [name]) as Promise<void>,
    connectMcpServer: (input) =>
      call(scope, 'agentMcpService', 'connect', [input.name, input.config]) as Promise<void>,
    listMcpSessionCapabilities: () =>
      call(scope, 'agentMcpService', 'listMcpSessionCapabilities', []) as Promise<readonly McpSessionCapability[]>,
    setMcpSessionOverride: (input) =>
      call(scope, 'agentMcpService', 'setMcpSessionOverride', [input]) as Promise<McpSessionCapability>,
    compact: (input) =>
      call(scope, 'agentFullCompactionService', 'begin', [
        { source: 'manual', instruction: input?.instruction },
      ]) as Promise<boolean>,
    cancelCompaction: () =>
      call(scope, 'agentFullCompactionService', 'cancel', []) as Promise<void>,
    isCompacting: () =>
      call(scope, 'agentFullCompactionService', 'isCompacting', []) as Promise<boolean>,
    getAutoCompact: () =>
      call(scope, 'agentFullCompactionService', 'getAutoCompact', []) as ReturnType<AgentFacade['getAutoCompact']>,
    getDefaultAutoCompact: () =>
      call(scope, 'agentFullCompactionService', 'getDefaultAutoCompact', []) as ReturnType<AgentFacade['getDefaultAutoCompact']>,
    setAutoCompactOverride: (tokens) =>
      call(scope, 'agentFullCompactionService', 'setAutoCompactOverride', [tokens]) as Promise<void>,
    getContextStrategy: () =>
      call(scope, 'agentFullCompactionService', 'getContextStrategy', []) as Promise<ContextStrategyStatus>,
    setContextStrategyOverride: (strategy) =>
      call(scope, 'agentFullCompactionService', 'setContextStrategyOverride', [strategy]) as Promise<void>,
  };
}
