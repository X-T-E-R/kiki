import {
  startServer,
  type RunningServer,
  type ServerLogLevel,
} from '@kiki/kap-server';
import { readLocalOwnerToken } from '@kiki/kap-server/instance-discovery';

import { createKimiCodeHostIdentity, getVersion } from '../cli/version';
import { getBrowserDriverFile } from '../native/native-assets';
import { deferDesktopDocs, installDesktopDocs } from '../native/desktop-docs';
import { findServerWebAssetsDir } from '../native/web-assets';
import { installServerDiagnostics } from './server-diagnostics';
import { writeConnection } from './serve';

export interface ServeStartOptions {
  readonly homeDir: string;
  readonly port?: number;
  readonly idleExitMs: number;
  readonly debugEndpoints?: boolean;
  readonly logLevel?: ServerLogLevel;
}

export function startServeServerImpl(
  options: ServeStartOptions,
  webAssetsDir = findServerWebAssetsDir(),
  startServerImpl: typeof startServer = startServer,
): Promise<RunningServer> {
  const version = getVersion();
  return startServerImpl({
    host: '127.0.0.1',
    port: options.port,
    homeDir: options.homeDir,
    idleExitMs: options.idleExitMs === 0 ? undefined : options.idleExitMs,
    debugEndpoints: options.debugEndpoints,
    logLevel: options.logLevel,
    serverVersion: version,
    hostIdentity: createKimiCodeHostIdentity(version, { homeDir: options.homeDir }),
    webAssetsDir,
    onFirstViewReady: deferDesktopDocs ? () => installDesktopDocs(options.homeDir) : undefined,
    browserDriverPath: getBrowserDriverFile() ?? undefined,
  });
}

export async function runServeForeground(
  options: ServeStartOptions & { readonly json?: boolean },
): Promise<void> {
  const diagnostics = installServerDiagnostics(options.homeDir);
  const running = await startServeServerImpl(options);
  const token = await readLocalOwnerToken(options.homeDir);
  const connection = {
    url: `http://127.0.0.1:${running.port}`,
    token: token!,
    serverId: running.serverId,
  };
  writeConnection(connection, options.json === true);
  diagnostics.record('ready', { serverId: running.serverId });
  const shutdown = (signal: string): void => {
    diagnostics.record('shutdown_signal', { signal });
    void running.close().catch((error: unknown) => {
      diagnostics.record('close_failed', { error: String(error) });
    });
  };
  const interrupt = () => shutdown('SIGINT');
  const terminate = () => shutdown('SIGTERM');
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', terminate);
  let exitCode = 0;
  try {
    await running.closed;
    const receipt = await running.exitReceipt;
    diagnostics.record('closed', { ...receipt, activeResources: process.getActiveResourcesInfo() });
    if (receipt.callerOutcome !== 'resolved' || receipt.cleanupOutcome !== 'closed') exitCode = 1;
  } catch (error) {
    exitCode = 1;
    diagnostics.record('close_failed', { error: error instanceof Error ? error.message : String(error) });
  } finally {
    diagnostics.stopHeartbeat();
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
  }
  // A clean receipt is not process exit. Residual handles must not keep the SEA alive,
  // and a failed receipt must still be observable as a non-zero exit.
  process.exit(exitCode);
}
