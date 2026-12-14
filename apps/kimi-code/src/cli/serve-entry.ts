import {
  parsePort,
  runServeClientAction,
  type ServeClientOptions,
} from '../kiki/serve';

const PROXY_ENV_KEYS = [
  'http_proxy',
  'HTTP_PROXY',
  'https_proxy',
  'HTTPS_PROXY',
  'all_proxy',
  'ALL_PROXY',
] as const;

function hasAnyProxyEnv(env: NodeJS.ProcessEnv): boolean {
  return PROXY_ENV_KEYS.some((key) => {
    const value = env[key]?.trim();
    return value !== undefined && value.length > 0;
  });
}

function readValueArg(args: readonly string[], index: number, flag: string): { value: string; nextIndex: number } | null {
  const token = args[index]!;
  if (token.startsWith(`${flag}=`)) {
    return { value: token.slice(flag.length + 1), nextIndex: index };
  }
  if (index + 1 >= args.length) return null;
  const next = args[index + 1]!;
  if (next.startsWith('-')) return null;
  return { value: next, nextIndex: index + 1 };
}

/**
 * Parse `kiki serve` args for client-only modes (`--query`, `--stop`, `--ensure`).
 * Returns `null` when the invocation requires the full runtime (foreground daemon,
 * `--debug-endpoints`, `--log-level`, `--help`, unknown flags, or malformed syntax).
 */
export function parseLightServeArgs(args: readonly string[]): ServeClientOptions | null {
  if (args[0] !== 'serve') return null;

  let home: string | undefined;
  let workspace: string | undefined;
  const rawPorts: string[] = [];
  let idleExit = '30m';
  let ensure = false;
  let query = false;
  let stop = false;
  let json = false;

  for (let i = 1; i < args.length; i += 1) {
    const token = args[i]!;
    if (token === '--query') {
      query = true;
      continue;
    }
    if (token === '--stop') {
      stop = true;
      continue;
    }
    if (token === '--ensure') {
      ensure = true;
      continue;
    }
    if (token === '--json') {
      json = true;
      continue;
    }
    if (token === '--home' || token.startsWith('--home=')) {
      const read = readValueArg(args, i, '--home');
      if (read === null) return null;
      home = read.value;
      i = read.nextIndex;
      continue;
    }
    if (token === '--workspace' || token.startsWith('--workspace=')) {
      const read = readValueArg(args, i, '--workspace');
      if (read === null) return null;
      workspace = read.value;
      i = read.nextIndex;
      continue;
    }
    if (token === '--port' || token.startsWith('--port=')) {
      const read = readValueArg(args, i, '--port');
      if (read === null) return null;
      rawPorts.push(read.value);
      i = read.nextIndex;
      continue;
    }
    if (token === '--idle-exit' || token.startsWith('--idle-exit=')) {
      const read = readValueArg(args, i, '--idle-exit');
      if (read === null) return null;
      idleExit = read.value;
      i = read.nextIndex;
      continue;
    }
    // Any other option (`--debug-endpoints`, `--log-level`, `--help`, `-h`,
    // unknown options, or positional arguments) falls back to main-runtime.ts.
    return null;
  }

  if (!ensure && !query && !stop) return null;

  let port: number | undefined;
  for (const raw of rawPorts) {
    port = parsePort(raw);
  }

  return {
    home,
    workspace,
    port,
    idleExit,
    ensure: ensure || undefined,
    query: query || undefined,
    stop: stop || undefined,
    json: json || undefined,
  };
}

export async function tryRunLightServeCommand(args: readonly string[]): Promise<boolean> {
  const options = parseLightServeArgs(args);
  if (options === null) return false;
  if (hasAnyProxyEnv(process.env)) {
    const { installGlobalProxyDispatcher } = await import('@kiki/node-sdk/proxy');
    installGlobalProxyDispatcher(process.env);
  }
  return runServeClientAction(options);
}
