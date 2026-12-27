import {
  bootstrap,
  IAgentCollaborationMailboxCleanup,
  IBootstrapService,
  IConfigService,
  IEventDispatcher,
  IHistoryArchive,
  IHomeRuntimeService,
  ISessionIndex,
  ISessionManager,
  IThreadCommunicationService,
  IThreadMailboxStore,
  applyPrintModeConfigDefaults,
  logSeed,
  resolveLoggingConfig,
  type BootstrapInput,
  type Scope,
} from '@kiki/agent-core-v2';
import { IAgentLifecycleService } from '@kiki/agent-core-v2/session/agentLifecycle/agentLifecycle';
import { createKlient } from '@kiki/klient/memory';
import type { Klient } from '@kiki/klient';

import { IHistoryDirectory } from '@kiki/agent-core-v2/agent/tools/history/historyListTool';
import { createPrintHistoryDirectory } from './print-history-directory';
import { assertMailboxStartupReady } from './storage-migration';

export { PRINT_MAX_TURNS_DEFAULT, PRINT_WAIT_CEILING_S_DEFAULT, setClampedTimeout } from '@kiki/agent-core-v2';
export type { AgentTaskConfig, PrintBackgroundMode } from '@kiki/agent-core-v2';

const MAILBOX_CLEANUP_SHUTDOWN_TIMEOUT_MS = 2_000;

/** In-process print host. Sessions, prompts and resource policy remain on the returned facade. */
export interface PrintClientHost {
  readonly klient: Klient;
  readonly osHomeDir: string;
  /**
   * Awaits every live agent's wire persist queue (and the append-log store
   * behind it). A headless run dispatches its tail records — `step.end`,
   * `turn.ended`, `prompt.completed` — fire-and-forget, so a process that
   * exits right after the turn would otherwise cut those records off.
   */
  flushWires(): Promise<void>;
  dispose(): Promise<void>;
}

/**
 * Flush every live agent's event dispatcher. Each agent settles independently
 * and a failure is swallowed: the caller is exiting, and one broken journal
 * must not keep the others' records from reaching disk.
 */
export async function flushPrintWires(app: Scope): Promise<void> {
  const flushes: Promise<void>[] = [];
  for (const session of app.accessor.get(ISessionManager).list()) {
    let handles;
    try {
      handles = session.accessor.get(IAgentLifecycleService).list();
    } catch {
      continue;
    }
    for (const handle of handles) {
      try {
        flushes.push(handle.accessor.get(IEventDispatcher).flush());
      } catch {
        continue;
      }
    }
  }
  await Promise.allSettled(flushes);
}

export async function createPrintClient(
  input: BootstrapInput & { homeDir: string; interactive?: boolean },
): Promise<PrintClientHost> {
  await assertMailboxStartupReady(input.homeDir);
  let app: Scope | undefined;
  const result = bootstrap(input, [
    ...logSeed(resolveLoggingConfig({ homeDir: input.homeDir, env: process.env })),
    [IHistoryDirectory, createPrintHistoryDirectory(() => app!)],
    [IHistoryArchive, {
      _serviceBrand: undefined,
      search: async () => ({
        items: [], hasMore: false, source: 'index', incomplete: 'index_unavailable',
        indexState: { state: 'unavailable', degraded: 'Print mode has no history index' },
        coverage: { complete: false, domain: 'full_text', gaps: ['print_mode_history_unavailable'] },
        warning: 'History search is unavailable in print mode; use the interactive session or Kiki server.',
      }),
      readTurn: async () => undefined,
    }],
  ]);
  app = result.app;
  try {
    const config = app.accessor.get(IConfigService);
    await config.ready;
    await applyPrintModeConfigDefaults(config);
    await app.accessor.get(ISessionIndex).prepare();
    const klient = createKlient({ scope: app });
    let disposing: Promise<void> | undefined;
    return {
      klient,
      osHomeDir: app.accessor.get(IBootstrapService).osHomeDir,
      flushWires: () => flushPrintWires(app),
      dispose: () => disposing ??= (async () => {
        try {
          await klient.close();
        } finally {
          try {
            await app.accessor.get(IThreadCommunicationService).shutdown();
          } finally {
            try {
              await app.accessor.get(IAgentCollaborationMailboxCleanup).shutdown({
                timeoutMs: MAILBOX_CLEANUP_SHUTDOWN_TIMEOUT_MS,
              });
            } finally {
              try {
                await app.accessor.get(IThreadMailboxStore).close();
              } finally {
                try {
                  await app.accessor.get(IHomeRuntimeService).close();
                } finally {
                  await app.dispose();
                }
              }
            }
          }
        }
      })(),
    };
  } catch (error) {
    await app.dispose();
    throw error;
  }
}
