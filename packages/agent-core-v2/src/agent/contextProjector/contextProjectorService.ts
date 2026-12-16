import { ref, type LiveRef } from '#/_base/di/instantiation';
import { LifecycleScope } from '#/app/scopes';
import { ScopeActivation, registerScopedService } from '#/_base/di/scope';
import { ILogService } from '#/_base/log/log';
import { defineState } from '#/state/state';
import type { ContextMessage } from '#/agent/contextMemory/types';
import { IAgentStateService } from '#/agent/state/agentState';
import type { ContentPart, Message } from '#/kosong/contract/message';
import { ITelemetryService } from '#/app/telemetry/telemetry';
import { IFlagService } from '#/app/flag/flag';
import { projectCurrentMemory } from '#/app/memory/memoryProjection';
import { IAgentMemorySnapshot } from '#/app/memory/memorySnapshot';
import './flag';
import {
  IAgentContextProjectorService,
  type MediaStripSnapshot,
  type ProjectionPolicy,
} from './contextProjector';
import {
  MEDIA_DEGRADE_KEEP_RECENT,
  captureMediaStripSnapshot,
  collectCurrentTurnMediaParts,
  degradeOlderAudioVideoParts,
  degradeOlderMediaParts,
  omitUnsupportedAudio,
  stripMediaPartsBySnapshot,
} from './mediaProjection';
import {
  project,
  projectStrict,
  summarizeProjectionRepairs,
  type ProjectionAnomaly,
} from './projection';

export const contextProjectorLastRepairSignatureKey = defineState<string | null>(
  'contextProjector.lastRepairSignature',
  () => null,
);

export class AgentContextProjectorService implements IAgentContextProjectorService {
  declare readonly _serviceBrand: undefined;

  constructor(
    @ILogService private readonly log: ILogService,
    @ITelemetryService private readonly telemetry: ITelemetryService,
    @IAgentStateService private readonly states: IAgentStateService,
    @ref(IAgentMemorySnapshot) private readonly memory: LiveRef<IAgentMemorySnapshot>,
    @ref(IFlagService) private readonly flags?: LiveRef<IFlagService>,
  ) {
    this.states.contributeState(contextProjectorLastRepairSignatureKey);
  }

  private get lastRepairSignature(): string | null {
    return this.states.get(contextProjectorLastRepairSignatureKey);
  }

  private set lastRepairSignature(value: string | null) {
    this.states.set(contextProjectorLastRepairSignatureKey, value);
  }

  project(
    messages: readonly ContextMessage[],
    policy: ProjectionPolicy = {},
    currentTurnId?: number,
  ): readonly Message[] {
    const media = policy.media;
    let protectedParts: ReadonlySet<ContentPart> | undefined;
    if (media !== undefined || policy.staleHeavyMedia === 'degrade' || this.flags?.current?.enabled('degrade_stale_heavy_media') === true) {
      protectedParts = collectCurrentTurnMediaParts(messages, currentTurnId);
    }
    let projected = this.projectWithTrace(messages, policy, currentTurnId);
    if (media === 'degraded' || (media !== undefined && 'degrade' in media)) {
      projected = degradeOlderMediaParts(projected, MEDIA_DEGRADE_KEEP_RECENT, undefined, protectedParts);
    } else if (media !== undefined) {
      projected = stripMediaPartsBySnapshot(projected, media.strip, protectedParts);
    } else if (
      policy.staleHeavyMedia === 'degrade' ||
      this.flags?.current?.enabled('degrade_stale_heavy_media') === true
    ) {
      projected = degradeOlderAudioVideoParts(projected, MEDIA_DEGRADE_KEEP_RECENT, protectedParts);
    }
    if (policy.audio === 'omit_unsupported') projected = omitUnsupportedAudio(projected);
    return projected;
  }

  captureMediaStripSnapshot(
    messages: readonly ContextMessage[],
    currentTurnId?: number,
  ): MediaStripSnapshot {
    return captureMediaStripSnapshot(messages, currentTurnId);
  }

  private projectWithTrace(
    messages: readonly ContextMessage[],
    policy: ProjectionPolicy = {},
    currentTurnId?: number,
  ): readonly Message[] {
    const anomalies: ProjectionAnomaly[] = [];
    const fn = policy.structure === 'strict' ? projectStrict : project;
    const result = fn(
      projectCurrentMemory(messages, this.memory.current?.projectionView),
      (anomaly) => anomalies.push(anomaly),
      {
        toolResultAppendix: policy.toolResultAppendix,
        appendixHistory: policy.toolResultAppendixHistory,
        currentTurnId,
        sealedToolBatchAppendixCounts: policy.sealedToolBatchAppendixCounts,
        onToolResultAppendix: policy.onToolResultAppendix,
        onToolResultAppendixBatches: policy.onToolResultAppendixBatches,
      },
    );
    this.reportProjectionRepairs(anomalies);
    return result;
  }

  private reportProjectionRepairs(anomalies: readonly ProjectionAnomaly[]): void {
    const notable = anomalies.filter(
      (anomaly) => !(anomaly.kind === 'tool_result_synthesized' && anomaly.trailing),
    );
    if (notable.length === 0) {
      this.lastRepairSignature = null;
      return;
    }
    const signature = notable
      .map((anomaly) => ('toolCallId' in anomaly ? `${anomaly.kind}:${anomaly.toolCallId}` : anomaly.kind))
      .toSorted()
      .join('|');
    if (signature === this.lastRepairSignature) return;
    this.lastRepairSignature = signature;

    const {
      reordered,
      synthesized,
      droppedOrphan,
      duplicateCallsDropped,
      duplicateResultsDropped,
      leadingDropped,
      assistantsMerged,
      whitespaceDropped,
      vacuousDropped,
    } = summarizeProjectionRepairs(notable);
    const toolCallIds = [
      ...new Set(
        notable.flatMap((anomaly) => ('toolCallId' in anomaly ? [anomaly.toolCallId] : [])),
      ),
    ].slice(0, 5);
    this.log.warn('repaired the request to keep it wire-valid', {
      reordered,
      synthesized,
      droppedOrphan,
      duplicateCallsDropped,
      duplicateResultsDropped,
      leadingDropped,
      assistantsMerged,
      whitespaceDropped,
      vacuousDropped,
      toolCallIds,
    });
    this.telemetry.track2('context_projection_repaired', {
      reordered,
      synthesized,
      dropped_orphan: droppedOrphan,
      duplicate_calls_dropped: duplicateCallsDropped,
      duplicate_results_dropped: duplicateResultsDropped,
      leading_dropped: leadingDropped,
      assistants_merged: assistantsMerged,
      whitespace_dropped: whitespaceDropped,
      vacuous_dropped: vacuousDropped,
    });
  }
}

registerScopedService(
  LifecycleScope.Agent,
  IAgentContextProjectorService,
  AgentContextProjectorService,
  ScopeActivation.OnScopeCreated,
  'contextProjector',
);
