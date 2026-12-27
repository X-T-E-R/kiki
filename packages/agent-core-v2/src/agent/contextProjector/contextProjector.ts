import { createDecorator } from '#/_base/di/instantiation';
import type { Message } from '#/kosong/contract/message';

import type { ContextMessage } from '#/agent/contextMemory/types';

export interface MediaStripSnapshot {
  readonly keys: ReadonlySet<string>;
  readonly partCount: number;
}

export interface ProjectionPolicy {
  readonly structure?: 'strict';
  readonly media?:
    | 'degraded'
    | { readonly degrade: true }
    | { readonly strip: MediaStripSnapshot };
  readonly staleHeavyMedia?: 'degrade';
  readonly audio?: 'omit_unsupported';
  readonly video?: 'unsupported';
  readonly toolResultAppendix?: 'host_auto_injections' | 'trailing_user_text';
  readonly toolResultAppendixHistory?: {
    readonly canonical: readonly ContextMessage[];
    readonly sourceIndexes: readonly number[];
  };
  readonly sealedToolBatchAppendixCounts?: ReadonlyMap<string, number>;
  readonly onToolResultAppendix?: (stats: {
    readonly projectedBatches: number;
    readonly projectedMessages: number;
  }) => void;
  readonly onToolResultAppendixBatches?: (batchCounts: ReadonlyMap<string, number>) => void;
}

export interface IAgentContextProjectorService {
  readonly _serviceBrand: undefined;

  project(
    messages: readonly ContextMessage[],
    policy?: ProjectionPolicy,
    currentTurnId?: number,
  ): readonly Message[];
  captureMediaStripSnapshot(
    messages: readonly ContextMessage[],
    currentTurnId?: number,
  ): MediaStripSnapshot;
}

export const IAgentContextProjectorService = createDecorator<IAgentContextProjectorService>(
  'agentContextProjectorService',
);
