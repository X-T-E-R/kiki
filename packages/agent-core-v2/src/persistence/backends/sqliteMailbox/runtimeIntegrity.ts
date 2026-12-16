import { HomeRuntimeError } from '#/app/runtimeHost/errors';
import { MailboxWorker } from './host';
import { mailboxRevision } from './revision';
import { inspectRuntimeMailbox } from './startupReadiness';

interface Verification {
  readonly clients: Set<AbortSignal>;
  readonly controller: AbortController;
  readonly release: () => void;
  readonly result: Promise<string>;
}

const verifications = new Map<string, Verification>();

async function check(database: string, homeDir: string, signal: AbortSignal): Promise<string> {
  try {
    const before = mailboxRevision(database);
    const worker = new MailboxWorker(database, false, true);
    const stop = () => { void worker.close(0); };
    signal.addEventListener('abort', stop, { once: true });
    try {
      const result = await worker.request<string>({ type: 'quick_check' }, signal);
      if (result !== 'ok') throw new Error(result ?? 'Mailbox integrity check failed');
    } finally {
      signal.removeEventListener('abort', stop);
      await worker.close();
    }
    signal.throwIfAborted();
    if (inspectRuntimeMailbox(homeDir, database) !== database || mailboxRevision(database) !== before) {
      throw new Error('Mailbox changed during integrity verification');
    }
    return before;
  } catch (error) {
    signal.throwIfAborted();
    throw new HomeRuntimeError('mailbox.migration_required', `Cannot verify the canonical mailbox database at ${database}. Keep the database and its WAL and restore a consistent backup before writing.`, { cause: error });
  }
}

function verification(homeDir: string, database: string): Verification {
  const existing = verifications.get(database);
  if (existing !== undefined) return existing;
  const gate = Promise.withResolvers<void>();
  const flight: Verification = {
    clients: new Set(), controller: new AbortController(), release: gate.resolve,
    result: gate.promise.then(() => {
      flight.controller.signal.throwIfAborted();
      return check(database, homeDir, flight.controller.signal);
    }),
  };
  verifications.set(database, flight);
  return flight;
}

export function prepareRuntimeMailbox(homeDir: string, afterFirstView: Promise<void>, signal: AbortSignal): Promise<void> | undefined {
  signal.throwIfAborted();
  const database = inspectRuntimeMailbox(homeDir);
  if (database === undefined) return;
  const flight = verification(homeDir, database);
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
  if (inspectRuntimeMailbox(homeDir, database) === undefined) return;
  const flight = verification(homeDir, database);
  flight.release();
  try {
    const verified = await flight.result;
    if (inspectRuntimeMailbox(homeDir, database) !== database || verified !== mailboxRevision(database)) {
      throw new HomeRuntimeError('mailbox.migration_required', 'The verified canonical mailbox has changed; reopen it to verify the current database and WAL before writing.');
    }
    return verified;
  } finally {
    if (verifications.get(database) === flight) verifications.delete(database);
  }
}
