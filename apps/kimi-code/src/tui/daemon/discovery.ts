import type { ConnectionIdentity } from '@kiki/protocol';
import { ensureServer, findReachableServer } from '#/kiki/serve';
import { resolveKikiHome } from '#/kiki/home';

export interface DaemonConnection {
  readonly url: string;
  readonly token: string;
  readonly serverId?: string;
  readonly identity?: ConnectionIdentity;
  readonly localOwner?: boolean;
}

export interface EnsureDaemonOptions {
  readonly homeDir?: string;
  readonly workspacePath?: string;
}

export function resolveDaemonHome(env: NodeJS.ProcessEnv = process.env): string {
  return resolveKikiHome(undefined, env);
}

export async function discoverDaemon(
  homeDir: string,
  workspacePath?: string,
): Promise<DaemonConnection | null> {
  const connection = await findReachableServer(homeDir, workspacePath);
  if (connection !== undefined) return { ...connection, localOwner: true };
  return null;
}

export async function ensureDaemon(options: EnsureDaemonOptions): Promise<DaemonConnection> {
  const homeDir = options.homeDir ?? resolveDaemonHome();
  const connection = await ensureServer({
    homeDir,
    workspace: options.workspacePath,
  });
  return { ...connection, localOwner: true };
}
