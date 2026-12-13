import type { ContentWindow } from '../contract/content';
import type { StepUsage } from './turn';

export type GoalStatus = 'active' | 'paused' | 'blocked' | 'complete';

export interface GoalMarkerChange {
  readonly kind: 'created' | 'updated' | 'paused' | 'resumed' | 'blocked' | 'completed' | 'cleared';
  readonly reason?: string;
  readonly actor?: string;
}

export interface GoalMeta {
  readonly goalId?: string;
  readonly turnsUsed?: number;
  readonly wallClockMs?: number;
  readonly turnBudget?: number;
  readonly wallClockBudgetMs?: number;
  readonly terminalReason?: string;
  readonly objective: string;
  readonly status: GoalStatus;
  readonly completionCriterion?: string;
  readonly followUpTiming?: 'subagents_done' | 'tasks_done';
  readonly controlRevision?: number;
  readonly budgetUsed?: number;
  readonly budgetLimit?: number;
}

/** Mode badges (plan mode) mirrored at session level. */
export interface ModesMeta {
  readonly plan?: { readonly reviewPath?: string; readonly version?: number };
}

/**
 * Contract shape of `modes` inside a `meta.merge` op: each key may be the mode
 * object (set the badge) or `null` (the mode exited — clear it). An absent
 * key keeps the prior state.
 */
export interface ModesMetaMerge {
  readonly plan?: { readonly reviewPath?: string; readonly version?: number } | null;
}

export type ActivityMeta = 'idle' | 'turn' | 'disposing' | 'unknown';

/** Turn end reason inside the 'ended' phase; mirrors the wire `turnEndReasonSchema`. */
export type TurnEndReasonMeta = 'completed' | 'cancelled' | 'failed' | 'blocked';

/**
 * What the agent is doing right now. Same shape as the wire
 * `agentPhaseSchema` (kap-server `protocol/events-zod.ts`), copied through
 * opaquely — this package must not import the server.
 */
export type AgentPhaseMeta =
  | { readonly kind: 'idle' }
  | {
      readonly kind: 'running';
      readonly turnId: number;
      readonly step: number;
      readonly stepId: string;
      readonly since: number;
    }
  | {
      readonly kind: 'streaming';
      readonly turnId: number;
      readonly step: number;
      readonly stepId: string;
      readonly stream: 'assistant' | 'thinking' | 'tool_call';
      readonly toolCallId?: string;
      readonly toolName?: string;
      readonly since: number;
    }
  | {
      readonly kind: 'tool_call';
      readonly turnId: number;
      readonly step: number;
      readonly toolCallId: string;
      readonly name: string;
      readonly since: number;
    }
  | {
      readonly kind: 'retrying';
      readonly turnId: number;
      readonly step: number;
      readonly stepId: string;
      readonly failedAttempt: number;
      readonly nextAttempt: number;
      readonly maxAttempts: number;
      readonly delayMs: number;
      readonly errorName?: string;
      readonly statusCode?: number;
      readonly since: number;
    }
  | {
      readonly kind: 'awaiting_approval';
      readonly turnId: number;
      readonly step?: number;
      readonly approval?: unknown;
      readonly since: number;
    }
  | {
      readonly kind: 'interrupted';
      readonly turnId: number;
      readonly step?: number;
      readonly reason: 'aborted' | 'max_steps' | 'error';
      readonly message?: string;
      readonly at: number;
    }
  | {
      readonly kind: 'ended';
      readonly turnId: number;
      readonly reason: TurnEndReasonMeta;
      readonly durationMs?: number;
      readonly at: number;
    };

/** Token usage slices of the agent status (the wire `UsageStatus` shape, verbatim). */
export interface AgentUsageMeta {
  readonly byModel?: Readonly<Record<string, StepUsage>>;
  readonly currentTurn?: StepUsage;
  readonly total?: StepUsage;
}

/**
 * Agent status projected from `agent.status.updated` / `agent.activity.updated`.
 * Slices arrive piecemeal, so `meta.merge` shallow-merges this key one level
 * deep (`{...old.agent, ...new.agent}`) — a whole-object replace would drop
 * fields carried by earlier slices.
 */
export interface AgentStatusMeta {
  readonly model?: string;
  readonly thinkingEffort?: string;
  readonly usage?: AgentUsageMeta;
  readonly contextTokens?: number;
  /** Current effective input window; 0 explicitly clears a previously known limit. */
  readonly maxContextTokens?: number;
  readonly contextUsage?: number;
  readonly permission?: 'manual' | 'auto' | 'review' | 'yolo';
  readonly phase?: AgentPhaseMeta;
}

export interface PromptQueueHoldMeta {
  readonly reason: 'recovery';
  readonly count: number;
}

export interface TranscriptMeta extends ContentWindow {
  readonly branchStartOrdinal?: number;
  readonly goal?: GoalMeta;
  readonly modes?: ModesMeta;
  readonly activity?: ActivityMeta;
  readonly agent?: AgentStatusMeta;
  readonly promptQueueHold?: PromptQueueHoldMeta;
  readonly modelSwitchQueuePositions?: Readonly<Record<string, number>>;
}

/** Contract shape of a `meta.merge` payload — like {@link TranscriptMeta}, but clearable keys may be `null`. */
export type TranscriptMetaMerge = Omit<TranscriptMeta, 'modes' | 'goal' | 'promptQueueHold' | 'modelSwitchQueuePositions'> & {
  readonly modes?: ModesMetaMerge;
  readonly goal?: GoalMeta | null;
  readonly promptQueueHold?: PromptQueueHoldMeta | null;
  readonly modelSwitchQueuePositions?: Readonly<Record<string, number>> | null;
};
