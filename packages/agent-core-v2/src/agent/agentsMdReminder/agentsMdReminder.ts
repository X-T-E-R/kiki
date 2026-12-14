import { createDecorator, type ServiceIdentifier } from '#/_base/di/instantiation';

export interface FlushStepHeadOptions {
  readonly isCompactionRearm?: boolean;
  readonly step?: { readonly turnId: number; readonly step: number; readonly signal?: AbortSignal };
}

export interface IAgentAgentsMdReminderService {
  readonly _serviceBrand: undefined;

  seedInjected(paths: readonly string[], cwd: string): void;
  flushStepHead(options?: FlushStepHeadOptions): Promise<void>;
}

export const IAgentAgentsMdReminderService: ServiceIdentifier<IAgentAgentsMdReminderService> =
  createDecorator<IAgentAgentsMdReminderService>('agentAgentsMdReminderService');
