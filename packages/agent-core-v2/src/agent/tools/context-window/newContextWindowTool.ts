import type { ServicesAccessor } from '#/_base/di/instantiation';
import { IAgentFullCompactionService } from '#/agent/fullCompaction/fullCompaction';
import { isRootNativeMain } from '#/agent/fullCompaction/proactiveRenewal';
import { IAgentProfileService } from '#/agent/profile/profile';
import { IAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import { IAgentStateService } from '#/agent/state/agentState';
import { registerAgentToolService } from '#/agent/toolRegistry/toolContribution';
import { branchToolLockKey } from '#/features/btw/branchOps';
import { toInputJsonSchema } from '#/tool/input-schema';
import type { ToolExecution } from '#/tool/toolContract';

import {
  INewContextWindowTool,
  NEW_CONTEXT_WINDOW_TOOL_NAME,
  NewContextWindowInputSchema,
  type NewContextWindowInput,
} from './new-context-window';
import DESCRIPTION from './new-context-window.md?raw';

function rootNativeMainOnly(accessor: ServicesAccessor): boolean {
  const scope = accessor.get(IAgentScopeContext);
  const profile = accessor.get(IAgentProfileService).data();
  const states = accessor.get(IAgentStateService);
  const branchToolLocked = states.has(branchToolLockKey) && states.get(branchToolLockKey) === true;
  return isRootNativeMain(scope, profile, branchToolLocked);
}

export class NewContextWindowTool implements INewContextWindowTool {
  declare readonly _serviceBrand: undefined;
  readonly name = NEW_CONTEXT_WINDOW_TOOL_NAME;
  readonly foregroundPolicy = 'instant' as const;
  readonly description: string = DESCRIPTION;
  readonly parameters: Record<string, unknown> = toInputJsonSchema(NewContextWindowInputSchema);

  constructor(
    @IAgentFullCompactionService private readonly fullCompaction: IAgentFullCompactionService,
  ) {}

  resolveExecution(args: NewContextWindowInput): ToolExecution {
    const parsed = NewContextWindowInputSchema.safeParse(args);
    if (!parsed.success) {
      return {
        isError: true,
        output: `NewContextWindow accepts no arguments ({}). ${parsed.error.message}`,
      };
    }
    return {
      description: 'Requesting new context window',
      approvalRule: this.name,
      foregroundPolicy: 'instant',
      execute: async (ctx) => {
        const result = this.fullCompaction.requestProactiveWindowRenewal({
          turnId: ctx.turnId,
          step: ctx.step,
          toolCallId: ctx.toolCallId,
          stepToolCalls: ctx.stepToolCalls,
        });
        if (result.status === 'rejected') {
          return {
            isError: true,
            output: JSON.stringify(result),
          };
        }
        return {
          isError: false,
          allowsTurnEndWithSendMessage: true,
          output: JSON.stringify(result),
        };
      },
    };
  }
}

registerAgentToolService(INewContextWindowTool, NewContextWindowTool, {
  name: NEW_CONTEXT_WINDOW_TOOL_NAME,
  domain: 'fullCompaction',
  when: rootNativeMainOnly,
});
