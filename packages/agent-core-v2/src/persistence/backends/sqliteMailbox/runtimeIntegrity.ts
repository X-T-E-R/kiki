import { HomeRuntimeError } from '#/app/runtimeHost/errors';
import { parseNonNegativeIntEnv } from '#/_base/utils/env';
import { MAILBOX_WORKER_REQUEST_TIMEOUT_MS, MailboxWorker, MailboxWorkerTimeoutError } from './host';
import { mailboxRevision } from './revision';
import { type DeferredMailbox, inspectRuntimeMailbox } from './startupReadiness';

interface Verification {
  readonly clients: Set<AbortSignal>;
  readonly controller: AbortController;
  readonly release: () => void;
  readonly result: Promise<string>;
}

const verifications = new Map<string, Verification>();

export function quickCheckTimeoutMs(bytes: number): number {
  const maxTimerMs = 2_147_483_647;
  const scanMs = Math.ceil(bytes / (8 * 1024 * 1024) * 1000);
  return parseNonNegativeIntEnv(process.env['KIKI_MAILBOX_QUICK_CHECK_TIMEOUT_MS'], maxTimerMs)
    ?? Math.min(maxTimerMs, MAILBOX_WORKER_REQUEST_TIMEOUT_MS + scanMs);
}

async function check({ database, bytes }: DeferredMailbox, homeDir: string, signal: AbortSignal): Promise<string> {
  const before = mailboxRevision(database);
  try {
    const worker = new MailboxWorker(database, false, true, quickCheckTimeoutMs(bytes));
    const stop = () => { void worker.close(0); };
    signal.addEventListener('abort', stop, { once: true });
    try {
      const result = await worker.request<string>({ type: 'quick_check' }, signal);
      if (result !== 'ok') throw new Error(result ?? 'Mailbox integrity check failed');
    } finally {
      signal.removeEventListener('abort', stop);
      await worker.close();
    }
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof MailboxWorkerTimeoutError) {
      throw new HomeRuntimeError('runtime.timeout', `${error.message}; writes require a successful mailbox integrity check. Retry to verify again.`, { cause: error });
    }
    throw new HomeRuntimeError('mailbox.migration_required', `Cannot verify the canonical mailbox database at ${database}. Keep the database and its WAL and restore a consistent backup before writing.`, { cause: error });
  }
  signal.throwIfAborted();
  if (inspectRuntimeMailbox(homeDir, database) === undefined || mailboxRevision(database) !== before) {
    throw new HomeRuntimeError('mailbox.migration_required', 'Mailbox changed during integrity verification; reopen to verify the current database and WAL.');
  }
  return before;
}

function verification(homeDir: string, target: DeferredMailbox): Verification {
  const { database } = target;
  const existing = verifications.get(database);
  if (existing !== undefined) return existing;
  const gate = Promise.withResolvers<void>();
  const flight: Verification = {
    clients: new Set(), controller: new AbortController(), release: gate.resolve,
    result: gate.promise.then(() => {
      flight.controller.signal.throwIfAborted();
      return check(target, homeDir, flight.controller.signal);
    }).catch((error: unknown) => {
      if (verifications.get(database) === flight) verifications.delete(database);
      throw error;
    }),
  };
  verifications.set(database, flight);
  return flight;
}

export function prepareRuntimeMailbox(homeDir: string, afterFirstView: Promise<void>, signal: AbortSignal): Promise<void> | undefined {
  signal.throwIfAborted();
  const target = inspectRuntimeMailbox(homeDir);
  if (target === undefined) return;
  const { database } = target;
  const flight = verification(homeDir, target);
  flight.clients.add(signal);
  signal.addEventListener('abort', () => {
    flight.clients.delete(signal);
    if (flight.clients.size === 0 && verifications.get(database) === flight) {
      verifications.delete(database);
      flight.controller.abort();
      flight.release();
    }
  }, { once: true });
  void afterFirstView.then(() => { if (!signal.aborted) flight.release(); });
  return flight.result.then(() => undefined);
}

export async function verifyRuntimeMailbox(homeDir: string, database: string): Promise<string | undefined> {
  const target = inspectRuntimeMailbox(homeDir, database);
  if (target === undefined) return;
  const flight = verification(homeDir, target);
  flight.release();
  try {
    const verified = await flight.result;
    if (inspectRuntimeMailbox(homeDir, database) === undefined || verified !== mailboxRevision(database)) {
      throw new HomeRuntimeError('mailbox.migration_required', 'The verified canonical mailbox has changed; reopen it to verify the current database and WAL before writing.');
    }
    return verified;
  } finally {
    if (verifications.get(database) === flight) verifications.delete(database);
  }
}
