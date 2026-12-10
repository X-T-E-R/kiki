import { spawn } from 'node:child_process';
import { totalmem } from 'node:os';
import { performance } from 'node:perf_hooks';
import { isSea } from 'node:sea';
import { getHeapStatistics } from 'node:v8';
import { computeMainHeapMb } from '@kiki/node-sdk/worker-heap-policy';

let initialized = false;
export let invocationStartedAtMs = performance.timeOrigin;
const heapFlag = /--max[-_]old[-_]space[-_]size(?:[-_]percentage)?(?:=|\s|$)/;

export function mainHeapMb(memoryBytes = totalmem(), isElectron = process.versions['electron'] !== undefined): number {
  return computeMainHeapMb(memoryBytes, isElectron);
}

export function legacyHeapOptions(argv: readonly string[]): { argv: string[]; options: string[] } {
  const args: string[] = [];
  const options: string[] = [];
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg !== '--node-options' && !arg.startsWith('--node-options=')) { args.push(arg); continue; }
    const value = arg === '--node-options' ? argv[++index] : arg.slice('--node-options='.length);
    if (!value) throw new Error('--node-options requires heap flags; use NODE_OPTIONS for other Node flags.');
    const tokens = value.trim().split(/\s+/);
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]!;
      const [flag, inline] = token.split('=');
      if (!/^--max[-_](?:old[-_]space[-_]size(?:[-_]percentage)?|semi[-_]space[-_]size)$/.test(flag!)) {
        throw new Error(`Unsupported --node-options flag ${JSON.stringify(token)}. Set other supported Node flags through NODE_OPTIONS.`);
      }
      const number = inline ?? tokens[++i];
      if (number === undefined || !/^\d+(?:\.\d+)?$/.test(number)) throw new Error(`Invalid heap size for ${flag}.`);
      options.push(`${flag}=${number}`);
    }
  }
  return { argv: args, options };
}

export function needsLargeHeap(args: readonly string[]): boolean {
  if (args.some(arg => ['--version', '-V', '--help', '-h'].includes(arg))) return false;
  const valued = new Set(['-m', '--model', '--effort', '--thinking', '--timeout', '--wait-for-session', '--output-format', '--skills-dir', '--agent', '--agent-file', '--persona', '--add-dir', '--permission-mode']);
  const optional = new Set(['-S', '--session', '-r', '--resume']);
  let prompt = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (['-p', '--prompt', '--prompt-file'].includes(arg)) { prompt = true; index++; continue; }
    if (arg.startsWith('--prompt=') || arg.startsWith('--prompt-file=')) { prompt = true; continue; }
    if (valued.has(arg)) { index++; continue; }
    if (optional.has(arg)) { if (args[index + 1] !== undefined && !args[index + 1]!.startsWith('-')) index++; continue; }
    if (arg.startsWith('-')) continue;
    if (arg === 'serve') return !args.slice(index + 1).some(value => ['--ensure', '--query', '--stop'].includes(value));
    if (arg === 'acp') return !args.slice(index + 1).includes('--login');
    return false;
  }
  return prompt;
}

export function mainHeapEnvironment(env: NodeJS.ProcessEnv, mb = mainHeapMb()): NodeJS.ProcessEnv {
  if (heapFlag.test(env['NODE_OPTIONS'] ?? '')) return { ...env };
  const flag = `--max-old-space-size=${mb}`;
  return { ...env, NODE_OPTIONS: `${env['NODE_OPTIONS'] ?? ''} ${flag}`, KIKI_INJECTED_HEAP_OPTION: flag };
}

export function initializeMainHeap(): boolean {
  if (initialized) return false;
  initialized = true;
  const parentStart = Number(process.env['KIKI_HEAP_REEXEC']);
  const reexecuted = Number.isFinite(parentStart) && parentStart > 0;
  if (reexecuted && parentStart > 1) invocationStartedAtMs = Math.min(parentStart, invocationStartedAtMs);
  delete process.env['KIKI_HEAP_REEXEC'];
  const legacy = legacyHeapOptions(process.argv);
  const explicit = heapFlag.test(`${process.execArgv.join(' ')} ${process.env['NODE_OPTIONS'] ?? ''}`);
  const target = mainHeapMb();
  const resize = !reexecuted && !explicit && needsLargeHeap(legacy.argv.slice(2)) && getHeapStatistics().heap_size_limit < target * 1024 * 1024 * 0.9;
  if (legacy.options.length === 0 && !resize) return false;
  if (reexecuted) throw new Error('Kiki heap launcher did not apply the requested Node options.');
  const env = legacy.options.length > 0
    ? { ...process.env, NODE_OPTIONS: `${process.env['NODE_OPTIONS'] ?? ''} ${legacy.options.join(' ')}` }
    : mainHeapEnvironment(process.env, target);
  env['KIKI_HEAP_REEXEC'] = String(invocationStartedAtMs);
  const args = isSea() ? legacy.argv.slice(2) : [...process.execArgv, ...legacy.argv.slice(1)];
  const child = spawn(process.execPath, args, {
    env,
    stdio: 'inherit',
    windowsHide: !process.stdout.isTTY && !process.stdin.isTTY,
  });
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'] as const;
  const handlers = signals.map(signal => {
    const handler = () => {
      if (process.platform !== 'win32' || signal === 'SIGTERM') child.kill(signal);
    };
    process.on(signal, handler);
    return { signal, handler };
  });
  const clear = () => { for (const { signal, handler } of handlers) process.off(signal, handler); };
  child.once('error', error => { clear(); process.stderr.write(`Cannot start Kiki with the selected heap: ${error.message}\n`); process.exitCode = 1; });
  child.once('exit', (code, signal) => {
    clear();
    if (signal !== null) process.kill(process.pid, signal);
    else process.exitCode = code ?? 1;
  });
  return true;
}
