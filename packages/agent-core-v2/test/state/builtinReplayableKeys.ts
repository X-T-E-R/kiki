import type { ReplayableStateKey } from '#/state/state';

import { contextMemoryKey, contextRevisionKey } from '#/agent/contextMemory/contextOps';
import { contextRebuildControlKey } from '#/agent/contextRebuild/contextRebuildOps';
import { modelSwitchCompletionsKey, modelSwitchContinuityKey } from '#/agent/modelSwitch/modelSwitchOps';
import { staleGuardKey } from '#/features/staleGuard/staleGuardOps';
import { fullCompactionKey } from '#/agent/fullCompaction/compactionOps';
import { autoCompactOverrideKey } from '#/agent/fullCompaction/autoCompactOps';
import { contextStrategyOverrideKey } from '#/agent/fullCompaction/contextStrategyOps';
import { contextWindowEpochKey } from '#/agent/fullCompaction/windowEpoch';
import { goalKey } from '#/agent/goal/goalOps';
import { goalForkNoticeKey } from '#/agent/goal/goalService';
import { interruptionReminderKey } from '#/agent/interruptionReminder/interruptionReminderOps';
import { llmRequestTraceKey } from '#/agent/llmRequester/llmRequestOps';
import { turnKey } from '#/agent/loop/turnOps';
import { mcpDiscoveryKey } from '#/agent/mcp/mcpDiscoveryOps';
import {
  permissionModeConfiguredKey,
  permissionModeExternalOverrideKey,
  permissionModeKey,
  permissionModeCeilingKey,
} from '#/agent/permissionMode/permissionModeOps';
import { permissionRulesKey } from '#/agent/permissionRules/permissionRulesOps';
import { pluginSessionStartSnapshotKey } from '#/agent/plugin/agentPluginOps';
import { pluginToolContextKey } from '#/agent/plugin/pluginToolContextOps';
import { promptAdmissionKey, promptRetryReceiptKey } from '#/agent/prompt/promptOps';
import { promptIdentityKey, promptQueueKey, promptResolutionKey } from '#/agent/prompt/promptService';
import { modelSwitchQueueKey } from '#/agent/prompt/modelSwitchQueueOps';
import { profileActiveToolsKey, profileKey } from '#/agent/profile/profileOps';
import { runtimeBindingKey } from '#/agent/runtimeBinding/runtimeBindingOps';
import { skillKey } from '#/agent/skill/skillOps';
import { taskKey } from '#/agent/task/taskOps';
import { taskCompactionReminderKey, taskNotificationDeliveryKey } from '#/agent/task/taskService';
import { tokenCountingKey } from '#/agent/tokenCounting/tokenCountingOps';
import { usageKey } from '#/agent/usage/usageOps';
import { panelAccountingKey } from '#/agent/usage/panelAccounting';
import { userToolKey } from '#/agent/userTool/userToolOps';
import { planKey } from '#/features/plan/planOps';
import { agentMessageMaterializationsKey, agentMessageReceiptsKey } from '#/session/agentCollaboration/messageReceiptState';
import { cronKey } from '#/session/cron/cronOps';
import { interactionKey } from '#/session/interaction/interactionOps';
import { todoKey } from '#/session/todo/todoOps';
import { continuityClockKey } from '#/session/todo/continuityState';
import { dynamicPromptKey } from '#/agent/profile/dynamicPrompt';
import { pluginConversationStateKey, pluginWorldStateKey } from '#/agent/pluginState/pluginStateKeys';
import { hookStateKey } from '#/features/externalHooks/agent/hookState';
import { branchCoverageKey, branchSealedKey, branchToolLockKey } from '#/features/btw/branchOps';

export const BUILTIN_REPLAYABLE_STATE_KEYS: readonly ReplayableStateKey<any>[] = [
  contextMemoryKey,
  contextRevisionKey,
  contextRebuildControlKey,
  modelSwitchCompletionsKey,
  modelSwitchContinuityKey,
  staleGuardKey,
  fullCompactionKey,
  autoCompactOverrideKey,
  contextStrategyOverrideKey,
  contextWindowEpochKey,
  goalKey,
  goalForkNoticeKey,
  interruptionReminderKey,
  llmRequestTraceKey,
  turnKey,
  mcpDiscoveryKey,
  permissionModeKey,
  permissionModeConfiguredKey,
  permissionModeExternalOverrideKey,
  permissionModeCeilingKey,
  branchCoverageKey,
  branchSealedKey,
  branchToolLockKey,
  permissionRulesKey,
  pluginSessionStartSnapshotKey,
  pluginToolContextKey,
  promptAdmissionKey,
  promptRetryReceiptKey,
  promptResolutionKey,
  promptIdentityKey,
  promptQueueKey,
  modelSwitchQueueKey,
  profileKey,
  profileActiveToolsKey,
  runtimeBindingKey,
  skillKey,
  taskKey,
  taskNotificationDeliveryKey,
  taskCompactionReminderKey,
  tokenCountingKey,
  usageKey,
  panelAccountingKey,
  userToolKey,
  planKey,
  agentMessageReceiptsKey,
  agentMessageMaterializationsKey,
  cronKey,
  interactionKey,
  todoKey,
  continuityClockKey,
  dynamicPromptKey,
  pluginConversationStateKey,
  pluginWorldStateKey,
  hookStateKey,
];
