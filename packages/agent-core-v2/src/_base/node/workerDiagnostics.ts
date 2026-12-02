import { channel } from 'node:diagnostics_channel';

/** Channel name publishing unexpected worker thread and child indexer failure diagnostics. */
export const KIKI_WORKER_DIAGNOSTIC_CHANNEL = 'kiki:worker-diagnostic';

/** Structured diagnostic payload published when a managed worker fails or exits unexpectedly. */
export interface WorkerDiagnosticEvent {
  readonly kind: 'error' | 'exit';
  readonly worker: string;
  readonly threadId?: number;
  readonly pid?: number;
  readonly code?: number | null;
  readonly signal?: string | null;
  readonly errorName?: string;
  readonly errorMessage?: string;
  readonly stack?: string;
}

const workerDiagnosticChannel = channel(KIKI_WORKER_DIAGNOSTIC_CHANNEL);

/** Publishes an unexpected worker failure event to subscribed runtime diagnostic sinks. */
export function reportUnexpectedWorkerFailure(event: WorkerDiagnosticEvent): void {
  if (!workerDiagnosticChannel.hasSubscribers) return;
  try {
    workerDiagnosticChannel.publish(event);
  } catch {
  }
}

/** Extracts normalized error fields from an unknown worker error value. */
export function workerErrorFields(error: unknown): Pick<WorkerDiagnosticEvent, 'errorName' | 'errorMessage' | 'stack'> {
  if (error instanceof Error) {
    return {
      errorName: error.name,
      errorMessage: error.message,
      stack: error.stack,
    };
  }
  return {
    errorName: typeof error,
    errorMessage: String(error),
  };
}
