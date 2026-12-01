import { createDecorator, type ServiceIdentifier } from '#/_base/di/instantiation';
import type { Event } from '#/_base/event';
import type { InstructionFile } from '#/agent/agentsMdReminder/instructionCoverage';
import type { LoadedAgentsMdEntry } from '#/agent/profile/context';
import type { ISessionInstructionsProvider } from '#/session/sessionInstructions/instructionsProvider';

export interface WorkspaceInstructionsSnapshot {
  readonly agentsMd: string | undefined;
  readonly agentsMdWarning: string | undefined;
  readonly agentsMdPaths: readonly string[] | undefined;
  readonly agentsMdFiles?: readonly InstructionFile[];
  readonly agentsMdEntries?: readonly LoadedAgentsMdEntry[];
}

export interface IWorkspaceInstructionsService {
  readonly _serviceBrand: undefined;

  readonly ready: Promise<void>;
  readonly snapshot: WorkspaceInstructionsSnapshot;
  readonly onDidChange: Event<void>;
  reload(): Promise<void>;
  sessionProvider(): ISessionInstructionsProvider;
}

export const IWorkspaceInstructionsService: ServiceIdentifier<IWorkspaceInstructionsService> =
  createDecorator<IWorkspaceInstructionsService>('workspaceInstructionsService');
