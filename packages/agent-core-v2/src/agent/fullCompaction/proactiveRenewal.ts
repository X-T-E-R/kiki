import type { ContextMessage } from '#/agent/contextMemory/types';
import type { ProfileData } from '#/agent/profile/profile';
import type { IAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import { MAIN_AGENT_ID } from '#/session/agentLifecycle/agentLifecycle';
import { coveredMessageIndex, type NotesMeta, type TodoNotes } from '#/session/todo/todoNotes';
import { userInputSinceNotes } from './relayPackage';
import type {
  ContextBudgetSnapshot,
  ContextRenewalReadiness,
} from './fullCompaction';

export const PROACTIVE_RENEWAL_MIN_USAGE_RATIO = 0.7;
export const PROACTIVE_RENEWAL_MIN_NET_RELEASE_RATIO = 0.1;
export const PROACTIVE_RENEWAL_REJECTED_VARIANT = 'proactive_window_renewal_rejected';

export interface PendingProactiveRenewal {
  readonly turnId: number;
  readonly step: number;
  readonly historyLength: number;
  cancelled?: boolean;
  readonly toolCallId: string;
  readonly epoch: number;
  readonly reviewedMessageId: string;
  readonly notesRev: number;
  readonly notesHash: string;
}

export class ProactiveRenewalRejectedError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ProactiveRenewalRejectedError';
  }
}

export interface ContextStrategyChoice {
  readonly strategy: 'summarize' | 'auto' | 'fresh';
  readonly source: 'session' | 'profile' | 'model' | 'global' | 'default' | 'subagent' | 'executor';
  readonly shadow: boolean;
}

export interface ProactiveRenewalPrecheckInput {
  readonly scope: IAgentScopeContext;
  readonly profileData: ProfileData;
  readonly hasModel: boolean;
  readonly branchToolLocked: boolean;
  readonly strategyChoice: ContextStrategyChoice;
  readonly autoCompactTokens: number | null;
  readonly usedTokens: number;
  readonly growthSatisfied: boolean;
  readonly busyReason?: { readonly code: string; readonly reason: string };
  readonly epoch: number;
  readonly history: readonly ContextMessage[];
  readonly notes?: TodoNotes;
  readonly meta?: NotesMeta;
}

export type ProactiveRenewalPrecheckOutcome =
  | {
      readonly ok: true;
      readonly threshold: number;
      readonly epoch: number;
      readonly reviewedMessageId: string;
      readonly notesRev: number;
      readonly notesHash: string;
    }
  | {
      readonly ok: false;
      readonly code: string;
      readonly reason: string;
      readonly readiness: ContextRenewalReadiness;
    };

export function isExternalExecutorProfile(profileData: ProfileData): boolean {
  return (
    profileData.driver === 'external' ||
    (profileData.executorId !== undefined && profileData.executorId !== 'native')
  );
}

export function isRootNativeMain(
  scope: IAgentScopeContext,
  profileData: ProfileData,
  branchToolLocked: boolean,
): boolean {
  if (scope.agentId !== MAIN_AGENT_ID) return false;
  if (scope.parentAgentId !== undefined) return false;
  if (scope.isBranch === true) return false;
  if (branchToolLocked) return false;
  return !isExternalExecutorProfile(profileData);
}

export function checkStrategyForProactiveRenewal(
  choice: ContextStrategyChoice,
): { readonly code: string; readonly reason: string } | undefined {
  if (choice.source === 'executor') {
    return {
      code: 'strategy_unsupported',
      reason: 'Proactive context window renewal is unavailable for external executors.',
    };
  }
  if (choice.shadow) {
    return {
      code: 'strategy_shadow_only',
      reason: 'Proactive context window renewal is disabled while relay shadow mode is active.',
    };
  }
  if (choice.strategy === 'summarize' && choice.source !== 'default') {
    return {
      code: 'strategy_summarize',
      reason: `Proactive context window renewal is disabled because context strategy is explicitly configured as summarize (${choice.source}).`,
    };
  }
  return undefined;
}

export function evaluateProactiveRenewalPrecheck(
  input: ProactiveRenewalPrecheckInput,
): ProactiveRenewalPrecheckOutcome {
  if (!isRootNativeMain(input.scope, input.profileData, input.branchToolLocked)) {
    return {
      ok: false,
      code: 'identity_not_allowed',
      reason: 'NewContextWindow is only available to the root native main agent.',
      readiness: 'unavailable',
    };
  }
  if (!input.hasModel || input.autoCompactTokens === null || input.autoCompactTokens <= 0) {
    return {
      ok: false,
      code: 'threshold_unavailable',
      reason: 'Context window limits are unavailable for the current model.',
      readiness: 'unavailable',
    };
  }
  const strategyError = checkStrategyForProactiveRenewal(input.strategyChoice);
  if (strategyError !== undefined) {
    return {
      ok: false,
      code: strategyError.code,
      reason: strategyError.reason,
      readiness: 'unavailable',
    };
  }
  if (input.busyReason !== undefined) {
    return {
      ok: false,
      code: input.busyReason.code,
      reason: input.busyReason.reason,
      readiness: 'busy',
    };
  }
  const minUsageTokens = Math.ceil(input.autoCompactTokens * PROACTIVE_RENEWAL_MIN_USAGE_RATIO);
  if (input.usedTokens < minUsageTokens) {
    return {
      ok: false,
      code: 'below_threshold',
      reason: `Context usage (${String(input.usedTokens)} tokens) is below the proactive renewal minimum of ${String(minUsageTokens)} tokens (70% of auto_compact_tokens ${String(input.autoCompactTokens)}).`,
      readiness: 'too_early',
    };
  }
  if (!input.growthSatisfied) {
    return {
      ok: false,
      code: 'no_growth_since_compaction',
      reason: 'Context has not grown enough with non-injection content since the last compaction to renew again.',
      readiness: 'too_early',
    };
  }
  if (
    input.notes === undefined ||
    input.meta === undefined ||
    !input.notes.goal?.trim() ||
    !input.notes.next?.trim()
  ) {
    return {
      ok: false,
      code: 'notes_incomplete',
      reason: 'Working notes require non-empty notes.goal and notes.next before requesting a new context window.',
      readiness: 'review_required',
    };
  }
  if ((input.meta.reviewedWindowEpoch ?? -1) !== input.epoch) {
    return {
      ok: false,
      code: 'notes_previous_window',
      reason: 'Working notes have not been reviewed in the current context window epoch. Reconcile notes and call TodoList with review_handoff: true first.',
      readiness: 'review_required',
    };
  }
  const watermark = coveredMessageIndex(input.history, input.meta);
  if (watermark < 0 || input.meta.reviewedMessageId === undefined) {
    return {
      ok: false,
      code: 'handoff_unreviewed',
      reason: 'Current context window has no valid handoff review watermark. Call TodoList with review_handoff: true first.',
      readiness: 'review_required',
    };
  }
  if (input.history.slice(watermark + 1).some((message) => message.origin?.kind === 'compaction_summary')) {
    return {
      ok: false,
      code: 'handoff_unreviewed',
      reason: 'An earlier compaction handoff appeared after the last review watermark. Reconcile it and call TodoList with review_handoff: true first.',
      readiness: 'review_required',
    };
  }
  const postWatermarkUsers = userInputSinceNotes({
    history: input.history,
    compactCount: input.history.length,
    meta: input.meta,
  });
  if (postWatermarkUsers.length > 0) {
    return {
      ok: false,
      code: 'user_input_since_review',
      reason: `${String(postWatermarkUsers.length)} human input message(s) arrived after the last handoff review watermark. Reconcile them into TodoList notes with review_handoff: true first.`,
      readiness: 'review_required',
    };
  }
  return {
    ok: true,
    threshold: input.autoCompactTokens,
    epoch: input.epoch,
    reviewedMessageId: input.meta.reviewedMessageId,
    notesRev: input.meta.rev,
    notesHash: input.meta.hash,
  };
}

export function normalizePositiveLimit(value: number | undefined): number | null {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return null;
  return Math.floor(value);
}

export function computeRemainingTokens(
  usedTokens: number,
  autoCompactTokens: number | null,
  effectiveInputTokens: number | null,
): number | null {
  const bounds: number[] = [];
  if (autoCompactTokens !== null) bounds.push(autoCompactTokens);
  if (effectiveInputTokens !== null) bounds.push(effectiveInputTokens);
  if (bounds.length === 0) return null;
  return Math.max(0, Math.floor(Math.min(...bounds) - usedTokens));
}

export function buildUnavailableContextBudget(windowEpoch = 0): ContextBudgetSnapshot {
  return {
    used_tokens: null,
    measured_tokens: null,
    estimated_tokens: null,
    auto_compact_tokens: null,
    effective_input_tokens: null,
    remaining_tokens: null,
    window_epoch: windowEpoch,
    renewal: 'unavailable',
  };
}

export function computeProactiveNetReleaseCheck(
  effectiveTokensBefore: number,
  projectedTokens: number,
  threshold: number,
): { readonly ok: boolean; readonly netRelease: number; readonly minNetRelease: number } {
  const minNetRelease = Math.max(1, Math.ceil(threshold * PROACTIVE_RENEWAL_MIN_NET_RELEASE_RATIO));
  const netRelease = Math.floor(effectiveTokensBefore - projectedTokens);
  return {
    ok: netRelease > 0 && netRelease >= minNetRelease,
    netRelease,
    minNetRelease,
  };
}
