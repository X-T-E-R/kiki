import { type SpawnOptionsWithoutStdio } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants as fsConstants, existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

import { bundledWindowsToolchainCandidates, mergeChildEnv } from '@kiki/kaos/exec-env';
import { z } from 'zod';

import { HostProcessService } from '#/os/backends/node-local/hostProcessService';
import { ensureKikiNodeShimSync } from '#/os/backends/node-local/kikiCliPath';
import { type IHostProcess, IHostProcessService } from '#/os/interface/hostProcess';
import { toErrorMessage } from '#/_base/errors/errorMessage';
import { toErrorPayload } from '#/_base/errors/serialize';
import { isPlainObject } from '#/_base/utils/types';

import { isExplicitHookBlock, type HookResult } from './types';

export interface RunHookOptions {
  readonly timeout: number;
  readonly cwd?: string;
  readonly env?: Record<string, string>;
  readonly signal?: AbortSignal;
  readonly failClosed?: boolean;
  readonly pluginId?: string;
  readonly hookId?: string;
  readonly nodeCompileCacheDir?: string;
}

const SAFE_BASENAME_RE = /^[A-Za-z0-9._-]+$/;
const KNOWN_SCRIPT_EXT_RE = /\.(?:mjs|js|cjs|sh|bash|ps1|py|cmd)$/i;
const INTERPRETER_BASENAMES = new Set([
  'node',
  'node.exe',
  'python',
  'python.exe',
  'python3',
  'python3.exe',
  'sh',
  'sh.exe',
  'bash',
  'bash.exe',
  'pwsh',
  'pwsh.exe',
  'powershell',
  'powershell.exe',
  'cmd',
  'cmd.exe',
]);
const POSIX_SHELL_META_RE = /[|&;<>()$`!*?~#\r\n]/;
const WIN_SHELL_META_RE = /[|&;<>()$`!*?~#%^'\r\n]/;
const DEFAULT_WIN_PATHEXT = '.COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC';

function safeScriptBasename(token: string): string | undefined {
  if (token.startsWith('-') || token.includes('=')) return undefined;
  if (!KNOWN_SCRIPT_EXT_RE.test(token)) return undefined;
  const base = path.basename(token);
  return base.length > 0 && base.length <= 64 && SAFE_BASENAME_RE.test(base) ? base : undefined;
}

function extractSafeScriptLabel(command: string): string | undefined {
  const tokens = tokenizeLeadingTokens(command);
  const first = tokens[0];
  if (first === undefined || first.startsWith('-') || first.includes('=')) return undefined;
  const firstBase = path.basename(first).toLowerCase();
  if (INTERPRETER_BASENAMES.has(firstBase)) {
    const entry = tokens[1];
    if (entry === undefined) return undefined;
    return safeScriptBasename(entry);
  }
  return safeScriptBasename(first);
}

function tokenizeLeadingTokens(command: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | undefined;
  for (let i = 0; i < command.length && tokens.length < 2; i += 1) {
    const ch = command[i]!;
    if (quote !== undefined) {
      if (ch === quote) quote = undefined;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0 && tokens.length < 2) tokens.push(current);
  return tokens;
}

/** Builds a safe whitelist diagnostic identifier for a hook without including command-line arguments. */
export function deriveHookId(command: string, pluginId?: string): string {
  const hash = createHash('sha256').update(command).digest('hex').slice(0, 8);
  const label = extractSafeScriptLabel(command) ?? 'hook';
  const base = `${label}#${hash}`;
  return pluginId !== undefined && pluginId.length > 0 ? `${pluginId}:${base}` : base;
}

export interface DirectNodeCommand {
  readonly execPath: string;
  readonly args: readonly string[];
}

export interface DirectNodeResolveContext {
  readonly cwd?: string;
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
  readonly execPath?: string;
}

function isNodeExecutable(execPath: string, isWin: boolean): boolean {
  const pathImpl = isWin ? path.win32 : path.posix;
  const base = pathImpl.basename(execPath).toLowerCase();
  return base === 'node' || (isWin && base === 'node.exe');
}

function isExistingFile(candidate: string): boolean {
  try {
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function isPosixExecutableFile(candidate: string): boolean {
  try {
    if (!statSync(candidate).isFile()) return false;
    accessSync(candidate, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveBareNodeExecutable(
  token: string,
  envOverrides: Readonly<Record<string, string>> | undefined,
  context: DirectNodeResolveContext,
): string | undefined {
  const platform = context.platform ?? process.platform;
  const isWin = platform === 'win32';
  const baseEnv = context.baseEnv ?? process.env;
  const rawPath = findPathEntry(envOverrides, isWin)?.value ?? findPathEntry(baseEnv, isWin)?.value ?? '';
  const sep = isWin ? ';' : ':';
  const effectiveCwd = context.cwd ?? process.cwd();

  if (isWin) {
    const rawPathExt =
      getEnvValue(envOverrides, 'PATHEXT', true) ??
      getEnvValue(baseEnv, 'PATHEXT', true) ??
      DEFAULT_WIN_PATHEXT;
    const pathExts = rawPathExt
      .split(';')
      .map((ext) => ext.trim())
      .filter((ext) => ext.length > 0);
    const hasExplicitExe = token.toLowerCase() === 'node.exe';
    const dirs = [
      effectiveCwd,
      ...rawPath
        .split(sep)
        .map((entry) => entry.trim().replace(/^"(.*)"$/, '$1'))
        .filter((entry) => entry.length > 0),
    ];
    for (const dir of dirs) {
      if (hasExplicitExe) {
        const candidate = path.win32.join(dir, 'node.exe');
        if (isExistingFile(candidate)) return candidate;
        continue;
      }
      for (const ext of pathExts) {
        const lowerExt = ext.toLowerCase();
        const suffix = lowerExt.startsWith('.') ? lowerExt : `.${lowerExt}`;
        const candidate = path.win32.join(dir, `node${suffix}`);
        if (!isExistingFile(candidate)) continue;
        return suffix === '.exe' ? candidate : undefined;
      }
    }
    return undefined;
  }

  const segments = rawPath.split(sep);
  for (const segment of segments) {
    const dir = segment.length === 0 ? effectiveCwd : segment;
    const candidate = path.posix.join(dir, 'node');
    if (isPosixExecutableFile(candidate)) return candidate;
  }
  return undefined;
}

function resolveDirectNodeExecPath(
  token: string,
  envOverrides: Readonly<Record<string, string>> | undefined,
  context: DirectNodeResolveContext,
): string | undefined {
  const platform = context.platform ?? process.platform;
  const isWin = platform === 'win32';
  const hostExecPath = context.execPath ?? process.execPath;
  const normalized = isWin ? token.toLowerCase() : token;
  if (normalized === 'node' || (isWin && normalized === 'node.exe')) {
    return resolveBareNodeExecutable(token, envOverrides, context);
  }
  const resolvedHost = isWin ? hostExecPath.toLowerCase() : hostExecPath;
  if (normalized === resolvedHost && isNodeExecutable(hostExecPath, isWin)) {
    return hostExecPath;
  }
  return undefined;
}

function expandPluginRootVars(
  command: string,
  envOverrides: Readonly<Record<string, string>> | undefined,
  baseEnv: Readonly<Record<string, string | undefined>>,
  isWin: boolean,
): string {
  let next = command;
  const kikiRoot = envOverrides?.['KIKI_PLUGIN_ROOT'] ?? baseEnv['KIKI_PLUGIN_ROOT'];
  if (kikiRoot !== undefined) {
    next = next.replaceAll('${KIKI_PLUGIN_ROOT}', kikiRoot);
    if (isWin) {
      next = next.replaceAll('%KIKI_PLUGIN_ROOT%', kikiRoot);
    }
  }
  const claudeRoot = envOverrides?.['CLAUDE_PLUGIN_ROOT'] ?? baseEnv['CLAUDE_PLUGIN_ROOT'];
  if (claudeRoot !== undefined) {
    next = next.replaceAll('${CLAUDE_PLUGIN_ROOT}', claudeRoot);
    if (isWin) {
      next = next.replaceAll('%CLAUDE_PLUGIN_ROOT%', claudeRoot);
    }
  }
  return next;
}

function tokenizeSimpleCommand(command: string, isWin: boolean): string[] | undefined {
  const metaRe = isWin ? WIN_SHELL_META_RE : POSIX_SHELL_META_RE;
  const tokens: string[] = [];
  let current = '';
  let hasToken = false;
  let quote: '"' | "'" | undefined;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (quote !== undefined) {
      if (ch === quote) {
        quote = undefined;
        continue;
      }
      if (quote === '"' && ch === '\\') {
        const next = command[i + 1];
        if (isWin) {
          if (next === undefined || next === '"' || next === '\\') return undefined;
          current += ch;
          continue;
        }
        if (next === undefined) return undefined;
        if (next === '"' || next === '\\' || next === '$' || next === '`') {
          current += next;
          i += 1;
          continue;
        }
      }
      if (quote === '"' && (ch === '$' || ch === '`' || (isWin && (ch === '%' || ch === '!')))) {
        return undefined;
      }
      current += ch;
      continue;
    }
    if (ch === '"' || (!isWin && ch === "'")) {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    if (metaRe.test(ch)) return undefined;
    if (ch === '\\' && !isWin) {
      const next = command[i + 1];
      if (next === undefined) return undefined;
      current += next;
      hasToken = true;
      i += 1;
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (quote !== undefined) return undefined;
  if (hasToken) tokens.push(current);
  return tokens.length > 0 ? tokens : undefined;
}

/** Parses an unambiguous shell-free `node ...` command for direct `shell: false` spawning while preserving shell `PATH` runtime resolution. */
export function parseDirectNodeCommand(
  command: string,
  envOverrides: Readonly<Record<string, string>> | undefined,
  context: DirectNodeResolveContext = {},
): DirectNodeCommand | undefined {
  const platform = context.platform ?? process.platform;
  const isWin = platform === 'win32';
  const baseEnv = context.baseEnv ?? process.env;
  const expanded = expandPluginRootVars(command, envOverrides, baseEnv, isWin).trim();
  if (expanded.length === 0) return undefined;
  const tokens = tokenizeSimpleCommand(expanded, isWin);
  if (tokens === undefined || tokens.length < 2) return undefined;
  const execPath = resolveDirectNodeExecPath(tokens[0]!, envOverrides, context);
  if (execPath === undefined) return undefined;
  return { execPath, args: tokens.slice(1) };
}

function formatSafeSpawnError(error: unknown): string {
  if (typeof error === 'object' && error !== null) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && /^[A-Za-z0-9._-]+$/.test(code)) {
      return `Hook process spawn failed (${code})`;
    }
  }
  return 'Hook process spawn failed';
}

export interface HookEnvContext {
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
  readonly execPath?: string;
  readonly homeDir?: string;
  readonly pathExists?: (candidate: string) => boolean;
  readonly ensureNodeShimDir?: (kikiHome: string, seaExecutable: string) => string | undefined;
  readonly nodeCompileCacheDir?: string;
}

export function resolveHookEnvOverrides(
  overrides?: Readonly<Record<string, string>>,
  context: HookEnvContext = {},
): Record<string, string> | undefined {
  const platform = context.platform ?? process.platform;
  const isWindows = platform === 'win32';
  const baseEnv = context.baseEnv ?? process.env;
  const execPath = context.execPath ?? process.execPath;
  const pathExists = context.pathExists ?? safeExistsSync;
  const sep = isWindows ? ';' : ':';

  const overridePath = findPathEntry(overrides, isWindows);
  const basePath = findPathEntry(baseEnv, isWindows);
  const pathKey = overridePath?.key ?? basePath?.key ?? 'PATH';
  const currentPath = overridePath?.value ?? basePath?.value ?? '';
  const existing = currentPath.split(sep).filter((entry) => entry.length > 0);
  const seen = new Set(existing.map((entry) => normalizePathSegment(entry, isWindows)));
  const added: string[] = [];
  const extraEnv: Record<string, string> = {};

  const pluginRoot = overrides?.['KIKI_PLUGIN_ROOT'] ?? baseEnv['KIKI_PLUGIN_ROOT'];
  if (
    pluginRoot !== undefined &&
    pluginRoot.trim().length > 0 &&
    overrides?.['CLAUDE_PLUGIN_ROOT'] === undefined &&
    baseEnv['CLAUDE_PLUGIN_ROOT'] === undefined
  ) {
    extraEnv['CLAUDE_PLUGIN_ROOT'] = pluginRoot;
  }

  const compileCacheDir = context.nodeCompileCacheDir?.trim();
  if (
    compileCacheDir !== undefined &&
    compileCacheDir.length > 0 &&
    !hasEnvKey(overrides, 'NODE_COMPILE_CACHE', isWindows) &&
    !hasEnvKey(baseEnv, 'NODE_COMPILE_CACHE', isWindows) &&
    getEnvValue(overrides, 'NODE_DISABLE_COMPILE_CACHE', isWindows) !== '1' &&
    getEnvValue(baseEnv, 'NODE_DISABLE_COMPILE_CACHE', isWindows) !== '1'
  ) {
    extraEnv['NODE_COMPILE_CACHE'] = compileCacheDir;
  }

  const appendIfMissing = (candidate: string): void => {
    if (candidate.length === 0) return;
    const key = normalizePathSegment(candidate, isWindows);
    if (seen.has(key)) return;
    seen.add(key);
    added.push(candidate);
  };

  const pathImpl = isWindows ? path.win32 : path.posix;
  const execBase = pathImpl.basename(execPath).toLowerCase();
  if (execBase === 'node' || execBase === 'node.exe') {
    const nodeDir = pathImpl.dirname(execPath);
    if (nodeDir.length > 0 && nodeDir !== '.') {
      appendIfMissing(nodeDir);
    }
  } else if (isWindows) {
    const mergedLookup: Record<string, string | undefined> = { ...baseEnv, ...overrides };
    let hasToolchainNodeShim = false;
    for (const root of bundledWindowsToolchainCandidates(mergedLookup, execPath, {
      resourcesPath: (process as { readonly resourcesPath?: string }).resourcesPath,
      entryScriptPath: process.argv[1],
    })) {
      const gitCmd = path.win32.join(root, 'git', 'cmd');
      if (pathExists(path.win32.join(gitCmd, 'git.exe'))) appendIfMissing(gitCmd);
      for (const sysPrefix of ['ucrt64', 'mingw64', 'clang64', 'clangarm64']) {
        const sysBin = path.win32.join(root, 'git', sysPrefix, 'bin');
        if (pathExists(path.win32.join(sysBin, 'git.exe')) || pathExists(path.win32.join(sysBin, 'curl.exe'))) {
          appendIfMissing(sysBin);
        }
      }
      const usrBin = path.win32.join(root, 'git', 'usr', 'bin');
      if (pathExists(path.win32.join(usrBin, 'bash.exe'))) appendIfMissing(usrBin);
      const toolBin = path.win32.join(root, 'bin');
      const hasNodeCmd = pathExists(path.win32.join(toolBin, 'node.cmd'));
      if (hasNodeCmd || pathExists(path.win32.join(toolBin, 'rg.exe'))) {
        appendIfMissing(toolBin);
        if (hasNodeCmd) hasToolchainNodeShim = true;
      }
    }

    const hasSystemNode = existing.some((entry) => {
      const clean = entry.trim().replace(/^"(.*)"$/, '$1');
      return clean.length > 0 && pathExists(path.win32.join(clean, 'node.exe'));
    });
    if (!hasSystemNode) {
      const isElectronBinary =
        execBase === 'kiki-desktop.exe' ||
        execBase === 'electron.exe' ||
        (context.execPath === undefined && process.versions['electron'] !== undefined);
      if (isElectronBinary) {
        const unpackedEntry = path.win32.join(
          path.win32.dirname(execPath),
          'resources',
          'app.asar.unpacked',
          'dist',
          'server',
          'server-entry.mjs',
        );
        const currentArgv1 = process.argv[1];
        const serverEntry =
          pathExists(unpackedEntry)
            ? unpackedEntry
            : currentArgv1 !== undefined &&
                currentArgv1.toLowerCase().endsWith('server-entry.mjs') &&
                pathExists(currentArgv1)
              ? currentArgv1
              : undefined;
        if (
          serverEntry !== undefined &&
          overrides?.['KIKI_ELECTRON_NODE_EXEC'] === undefined &&
          baseEnv['KIKI_ELECTRON_NODE_EXEC'] === undefined
        ) {
          extraEnv['KIKI_ELECTRON_NODE_EXEC'] = execPath;
          extraEnv['KIKI_ELECTRON_SERVER_ENTRY'] = serverEntry;
        }
      } else {
        if (overrides?.['KIKI_SEA_EXEC'] === undefined && baseEnv['KIKI_SEA_EXEC'] === undefined) {
          extraEnv['KIKI_SEA_EXEC'] = execPath;
        }
        if (!hasToolchainNodeShim) {
          const home = context.homeDir ?? safeHomedir();
          const kikiHome =
            overrides?.['KIKI_HOME']?.trim() ||
            baseEnv['KIKI_HOME']?.trim() ||
            (home.length > 0 ? path.win32.join(home, '.kiki') : '');
          const shimBuilder =
            context.ensureNodeShimDir ??
            ((resolvedHome: string, seaExec: string) => ensureKikiNodeShimSync(resolvedHome, seaExec, 'win32'));
          const nodeShimDir = kikiHome.length > 0 ? shimBuilder(kikiHome, execPath) : undefined;
          if (nodeShimDir !== undefined) {
            appendIfMissing(nodeShimDir);
          }
        }
      }
    }
  }

  if (platform === 'darwin' || platform === 'linux') {
    const home = context.homeDir ?? safeHomedir();
    const candidates = [
      ...(home.length > 0 ? [path.posix.join(home, '.local', 'bin')] : []),
      '/opt/homebrew/bin',
      '/usr/local/bin',
    ];
    for (const candidate of candidates) {
      if (!seen.has(normalizePathSegment(candidate, false)) && pathExists(candidate)) {
        appendIfMissing(candidate);
      }
    }
  }

  if (added.length === 0 && Object.keys(extraEnv).length === 0) {
    return overrides === undefined ? undefined : { ...overrides };
  }
  const result: Record<string, string> = {
    ...overrides,
    ...extraEnv,
  };
  if (added.length > 0) {
    result[pathKey] = [...existing, ...added].join(sep);
  }
  return result;
}

export function buildHookSpawnOptions(
  options: {
    cwd?: string;
    env?: Record<string, string>;
  },
  context: HookEnvContext = {},
): SpawnOptionsWithoutStdio {
  const platform = context.platform ?? process.platform;
  const isWindows = platform === 'win32';
  const baseEnv = context.baseEnv ?? process.env;
  const overrides = resolveHookEnvOverrides(options.env, context);
  return {
    shell: true,
    cwd: options.cwd,
    stdio: 'pipe',
    detached: !isWindows,
    windowsHide: true,
    env: overrides === undefined ? undefined : mergeChildEnv(baseEnv, {}, overrides, [], isWindows),
  };
}

function hasEnvKey(
  env: Readonly<Record<string, string | undefined>> | undefined,
  name: string,
  isWindows: boolean,
): boolean {
  if (env === undefined) return false;
  if (!isWindows) return env[name] !== undefined;
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && key.toLowerCase() === target) return true;
  }
  return false;
}

function getEnvValue(
  env: Readonly<Record<string, string | undefined>> | undefined,
  name: string,
  isWindows: boolean,
): string | undefined {
  if (env === undefined) return undefined;
  if (!isWindows) return env[name];
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && key.toLowerCase() === target) return value;
  }
  return undefined;
}

function findPathEntry(
  env: Readonly<Record<string, string | undefined>> | undefined,
  isWindows: boolean,
): { readonly key: string; readonly value: string } | undefined {
  if (env === undefined) return undefined;
  let found: { readonly key: string; readonly value: string } | undefined;
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (key === 'PATH' || (isWindows && key.toLowerCase() === 'path')) {
      found = { key, value };
    }
  }
  return found;
}

function normalizePathSegment(segment: string, isWindows: boolean): string {
  if (isWindows) return segment.replace(/[\\/]+$/, '').toLowerCase();
  return segment === '/' ? '/' : segment.replace(/\/+$/, '');
}

function safeHomedir(): string {
  try {
    return homedir();
  } catch {
    return '';
  }
}

function safeExistsSync(candidate: string): boolean {
  try {
    return existsSync(candidate);
  } catch {
    return false;
  }
}

const DEFAULT_TIMEOUT_SECONDS = 30;
const KILL_GRACE_MS = 1000;
const KILL_CONFIRM_MS = 1000;
const HOOK_MAX_STREAM_BYTES = 1024 * 1024;
const STREAM_DRAIN_GRACE_MS = 250;
const STREAM_DRAIN_MAX_MS = 500;
const OptionalStringSchema = z.preprocess(
  (value) => (value === null ? undefined : value),
  z
    .union([z.string(), z.number(), z.boolean()])
    .transform((value) => String(value))
    .optional(),
);
const HookSpecificOutputSchema = z.strictObject({
  hookEventName: z.string().optional(),
  message: OptionalStringSchema,
  additionalContext: OptionalStringSchema,
  permissionDecision: z.enum(['allow', 'deny']).optional(),
  permissionDecisionReason: z.string().optional(),
  recovery: z.discriminatedUnion('action', [
    z.strictObject({ action: z.literal('retry') }),
    z.strictObject({
      action: z.enum(['continue', 'auto']),
      userMessage: z.string().refine((value) => value.trim().length > 0 && Buffer.byteLength(value, 'utf8') <= 8192),
    }),
  ]).optional(),
});
const HookJsonOutputSchema = z.strictObject({
  decision: z.enum(['allow', 'approve', 'block']).optional(),
  reason: z.string().optional(),
  message: OptionalStringSchema,
  additionalContext: OptionalStringSchema,
  hookSpecificOutput: HookSpecificOutputSchema.optional(),
});

function translateWindowsPluginRootVars(
  command: string,
  overrides: Readonly<Record<string, string>> | undefined,
): string {
  if (process.platform !== 'win32') return command;
  let next = command;
  if ((overrides?.['KIKI_PLUGIN_ROOT'] ?? process.env['KIKI_PLUGIN_ROOT']) !== undefined) {
    next = next.replaceAll('${KIKI_PLUGIN_ROOT}', '%KIKI_PLUGIN_ROOT%');
  }
  if ((overrides?.['CLAUDE_PLUGIN_ROOT'] ?? process.env['CLAUDE_PLUGIN_ROOT']) !== undefined) {
    next = next.replaceAll('${CLAUDE_PLUGIN_ROOT}', '%CLAUDE_PLUGIN_ROOT%');
  }
  return next;
}

export async function runHook(
  hostProcess: IHostProcessService,
  command: string,
  input: Record<string, unknown>,
  options: RunHookOptions,
): Promise<HookResult> {
  const startedAt = Date.now();
  const failClosed = options.failClosed;
  const hookId = options.hookId ?? deriveHookId(command, options.pluginId);
  const pluginId = options.pluginId;
  const withDiagnostics = (result: HookResult): HookResult => ({
    ...result,
    hookId,
    pluginId,
    durationMs: Date.now() - startedAt,
  });

  const envOverrides = resolveHookEnvOverrides(options.env, {
    nodeCompileCacheDir: options.nodeCompileCacheDir,
  });
  const timeoutMs = timeoutSeconds(options.timeout) * 1000;
  const inputJson = JSON.stringify(input);
  const directNode = hostProcess instanceof HostProcessService
    ? parseDirectNodeCommand(command, envOverrides, { cwd: options.cwd })
    : undefined;

  let proc: IHostProcess;
  try {
    if (directNode !== undefined) {
      proc = await hostProcess.spawn(directNode.execPath, [...directNode.args], {
        shell: false,
        ownedProcessTree: true,
        cwd: options.cwd,
        env: envOverrides,
      });
    } else {
      const effectiveCommand = translateWindowsPluginRootVars(command, envOverrides);
      proc = await hostProcess.spawn(effectiveCommand, [], {
        shell: true,
        ownedProcessTree: true,
        cwd: options.cwd,
        env: envOverrides,
      });
    }
  } catch (error) {
    const message = formatSafeSpawnError(error);
    return withDiagnostics(blockResult({ message, reason: message, stderr: message, failClosed }));
  }

  return new Promise<HookResult>((resolve) => {
    const stdoutBuf = new BoundedHookStream(HOOK_MAX_STREAM_BYTES);
    const stderrBuf = new BoundedHookStream(HOOK_MAX_STREAM_BYTES);
    const activity = createStreamActivityTracker();
    let settled = false;

    const cleanup = (): void => {
      clearTimeout(timeout);
      options.signal?.removeEventListener('abort', onAbort);
      proc.stdout.removeListener('data', onStdoutData);
      proc.stderr.removeListener('data', onStderrData);
    };

    const settle = async (result: HookResult, terminate = false): Promise<void> => {
      if (settled) return;
      settled = true;
      cleanup();
      if (terminate) {
        proc.stdout.destroy();
        proc.stderr.destroy();
      }
      const errors = terminate ? await killProcess(proc) : [];
      try { await proc.dispose(); }
      catch (error) { errors.push(error); }
      if (errors.length > 0) {
        resolve(withDiagnostics(applyCleanupErrors(result, errors, failClosed)));
        return;
      }
      resolve(withDiagnostics(result));
    };

    const handleStreamData = (
      streamName: 'stdout' | 'stderr',
      buffer: BoundedHookStream,
      chunk: Buffer | string,
    ): void => {
      if (settled) return;
      try {
        activity.touch();
        if (buffer.push(chunk)) {
          const message = `output_limit_exceeded: Hook ${streamName} exceeded ${HOOK_MAX_STREAM_BYTES} bytes`;
          void settle(
            blockResult({
              message,
              reason: message,
              stdout: stdoutBuf.text(),
              stderr: stderrBuf.text(),
              failClosed,
            }),
            true,
          );
        }
      } catch (error) {
        const message = toErrorMessage(error);
        void settle(
          blockResult({
            message,
            reason: message,
            stdout: stdoutBuf.text(),
            stderr: stderrBuf.text(),
            failClosed,
          }),
          true,
        );
      }
    };

    const onStdoutData = (chunk: Buffer | string): void => {
      handleStreamData('stdout', stdoutBuf, chunk);
    };
    const onStderrData = (chunk: Buffer | string): void => {
      handleStreamData('stderr', stderrBuf, chunk);
    };

    proc.stdout.on('error', () => {});
    proc.stderr.on('error', () => {});
    proc.stdout.on('data', onStdoutData);
    proc.stderr.on('data', onStderrData);

    const streamsDrained = Promise.all([
      waitForStreamEnd(proc.stdout),
      waitForStreamEnd(proc.stderr),
    ]).then(() => undefined);

    void proc.wait().then(
      async (code) => {
        if (settled) return;
        await waitForStreamDrain(streamsDrained, activity);
        if (settled) return;
        await settle(resultFromExitCode(code, stdoutBuf.text(), stderrBuf.text(), failClosed));
      },
      (error) => {
        const message = toErrorMessage(error);
        return settle(
          blockResult({
            message,
            reason: message,
            stdout: stdoutBuf.text(),
            stderr: stderrBuf.text() + message,
            failClosed,
          }),
          true,
        );
      },
    );

    const timeout = setTimeout(() => {
      void settle(blockResult({ stdout: stdoutBuf.text(), stderr: stderrBuf.text(), timedOut: true, failClosed }), true);
    }, timeoutMs);

    const onAbort = (): void => {
      void settle(blockResult({ stdout: stdoutBuf.text(), stderr: stderrBuf.text(), failClosed }), true);
    };

    options.signal?.addEventListener('abort', onAbort, { once: true });
    if (options.signal?.aborted === true) {
      onAbort();
      return;
    }

    proc.stdin.on('error', () => {});
    proc.stdin.end(inputJson);
  });
}

function applyCleanupErrors(
  result: HookResult,
  errors: readonly unknown[],
  failClosed?: boolean,
): HookResult {
  const diagnostic = `Hook process cleanup failed: ${errors.map((error) => JSON.stringify(toErrorPayload(error))).join('; ')}`;
  const combinedStderr = [result.stderr, diagnostic].filter(Boolean).join('\n');
  if (isExplicitHookBlock(result) || (result.action === 'allow' && failClosed !== true)) {
    return { ...result, cleanupError: diagnostic, stderr: combinedStderr };
  }
  const reason = result.reason?.trim() ? `${result.reason.trim()}; ${diagnostic}` : diagnostic;
  return {
    ...result,
    action: 'block',
    structuredOutput: undefined,
    cleanupError: diagnostic,
    reason,
    message: result.message?.trim() ? result.message : diagnostic,
    stderr: combinedStderr,
  };
}

function timeoutSeconds(timeout: number): number {
  return Number.isFinite(timeout) && timeout > 0 ? timeout : DEFAULT_TIMEOUT_SECONDS;
}

function resultFromExitCode(
  exitCode: number,
  stdout: string,
  stderr: string,
  failClosed?: boolean,
): HookResult {
  if (exitCode !== 0) {
    const message = stderr.trim();
    return blockResult({ message, reason: message, stdout, stderr, exitCode, failClosed });
  }

  const structured = structuredOutput(stdout);
  if (structured.kind === 'invalid') {
    return blockResult({
      reason: 'Hook produced invalid protocol JSON output',
      stdout,
      stderr,
      exitCode,
      failClosed,
    });
  }
  if (structured.kind === 'structured' && structured.action === 'block') {
    return blockResult({
      message: structured.message ?? structured.reason,
      reason: structured.reason,
      stdout,
      stderr,
      exitCode,
      structuredOutput: true,
      failClosed,
    });
  }

  return {
    ...allowResult({
      message: structured.kind === 'structured' ? structured.message : undefined,
      stdout,
      stderr,
      exitCode,
      structuredOutput: structured.kind === 'structured' ? true : undefined,
      failClosed,
    }),
    recovery: structured.kind === 'structured' ? structured.recovery : undefined,
  };
}

type StructuredOutputResult =
  | { readonly kind: 'unstructured' }
  | { readonly kind: 'invalid' }
  | {
      readonly kind: 'structured';
      readonly action?: 'block';
      readonly reason?: string;
      readonly message?: string;
      readonly recovery?: HookResult['recovery'];
    };

function structuredOutput(stdout: string): StructuredOutputResult {
  const text = stdout.trim();
  if (text.length === 0) return { kind: 'unstructured' };

  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return attemptsHookProtocol(text) ? { kind: 'invalid' } : { kind: 'unstructured' };
  }

  if (!containsHookProtocolField(parsed)) return { kind: 'unstructured' };
  if (!isPlainObject(parsed)) return { kind: 'invalid' };
  const output = HookJsonOutputSchema.safeParse(parsed);
  if (!output.success) return { kind: 'invalid' };

  const { decision, reason, message, additionalContext, hookSpecificOutput } = output.data;
  const resolvedMessage =
    hookSpecificOutput?.additionalContext ??
    additionalContext ??
    message ??
    hookSpecificOutput?.message;
  const result = {
    kind: 'structured' as const,
    message: resolvedMessage,
    recovery: hookSpecificOutput?.recovery,
  };
  if (hookSpecificOutput?.permissionDecision === 'deny') {
    return {
      ...result,
      action: 'block',
      reason: hookSpecificOutput.permissionDecisionReason ?? reason,
    };
  }
  if (decision === 'block') {
    return {
      ...result,
      action: 'block',
      reason: reason ?? hookSpecificOutput?.permissionDecisionReason,
    };
  }
  return result;
}

function containsHookProtocolField(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(containsHookProtocolField);
  if (!isPlainObject(value)) return false;
  if (
    Object.hasOwn(value, 'decision') ||
    Object.hasOwn(value, 'message') ||
    Object.hasOwn(value, 'additionalContext') ||
    Object.hasOwn(value, 'hookSpecificOutput')
  ) {
    return true;
  }
  return Object.values(value).some(containsHookProtocolField);
}

function attemptsHookProtocol(text: string): boolean {
  const objectShaped = text.startsWith('{') || /^\[\s*(?:\{|\[|["']|-|\d|[tfn])/.test(text);
  if (!objectShaped) return false;
  const strings = scanJsonLikeStrings(text);
  if (strings.invalid) return true;
  if (strings.values.some(isHookProtocolField)) return true;
  return /(?:^|[,{]|\s)(?:decision|message|additionalContext|hookSpecificOutput)\s*:/.test(text);
}

function scanJsonLikeStrings(text: string): {
  readonly values: readonly string[];
  readonly invalid: boolean;
} {
  const values: string[] = [];
  for (let i = 0; i < text.length; i++) {
    const quote = text[i];
    if (quote !== '"' && quote !== "'") continue;
    const token = readJsonLikeString(text, i, quote);
    if (token === undefined) return { values, invalid: true };
    values.push(token.value);
    i = token.end;
  }
  return { values, invalid: false };
}

function readJsonLikeString(
  text: string,
  start: number,
  quote: '"' | "'",
): { readonly value: string; readonly end: number } | undefined {
  let value = '';
  let i = start + 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === undefined) return undefined;
    if (ch === quote) return { value, end: i };
    if (ch !== '\\') {
      const code = text.codePointAt(i);
      if (code === undefined || code < 0x20 || (code >= 0xd800 && code <= 0xdfff)) return undefined;
      value += String.fromCodePoint(code);
      i += code > 0xffff ? 2 : 1;
      continue;
    }

    const escaped = text[i + 1];
    if (escaped === undefined) return undefined;
    if (escaped !== 'u') {
      const decoded = decodeSimpleEscape(escaped, quote);
      if (decoded === undefined) return undefined;
      value += decoded;
      i += 2;
      continue;
    }

    const firstHex = text.slice(i + 2, i + 6);
    if (!/^[0-9a-fA-F]{4}$/.test(firstHex)) return undefined;
    const first = Number.parseInt(firstHex, 16);
    i += 6;
    if (first >= 0xd800 && first <= 0xdbff) {
      if (text.slice(i, i + 2) !== '\\u') return undefined;
      const secondHex = text.slice(i + 2, i + 6);
      if (!/^[0-9a-fA-F]{4}$/.test(secondHex)) return undefined;
      const second = Number.parseInt(secondHex, 16);
      if (second < 0xdc00 || second > 0xdfff) return undefined;
      value += String.fromCodePoint(0x10000 + ((first - 0xd800) << 10) + second - 0xdc00);
      i += 6;
      continue;
    }
    if (first >= 0xdc00 && first <= 0xdfff) return undefined;
    value += String.fromCodePoint(first);
  }
  return undefined;
}

function decodeSimpleEscape(value: string, quote: '"' | "'"): string | undefined {
  if (value === quote) return quote;
  if (value === '"') return '"';
  if (value === '\\') return '\\';
  if (value === '/') return '/';
  if (value === 'b') return '\b';
  if (value === 'f') return '\f';
  if (value === 'n') return '\n';
  if (value === 'r') return '\r';
  if (value === 't') return '\t';
  return undefined;
}

function isHookProtocolField(value: string): boolean {
  return (
    value === 'decision' ||
    value === 'message' ||
    value === 'additionalContext' ||
    value === 'hookSpecificOutput'
  );
}

function allowResult(input: {
  readonly message?: string;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly exitCode?: number;
  readonly timedOut?: boolean;
  readonly structuredOutput?: boolean;
  readonly failClosed?: boolean;
}): HookResult {
  return {
    action: 'allow',
    message: input.message,
    stdout: input.stdout,
    stderr: input.stderr,
    exitCode: input.exitCode,
    timedOut: input.timedOut,
    structuredOutput: input.structuredOutput,
    failClosed: input.failClosed,
  };
}

function blockResult(input: {
  readonly message?: string;
  readonly reason?: string;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly exitCode?: number;
  readonly timedOut?: boolean;
  readonly structuredOutput?: boolean;
  readonly failClosed?: boolean;
}): HookResult {
  return {
    action: 'block',
    message: input.message,
    reason: input.reason,
    stdout: input.stdout,
    stderr: input.stderr,
    exitCode: input.exitCode,
    timedOut: input.timedOut,
    structuredOutput: input.structuredOutput,
    failClosed: input.failClosed,
  };
}

class BoundedHookStream {
  private readonly chunks: Buffer[] = [];
  private bytes = 0;
  private exceeded = false;

  constructor(private readonly maxBytes: number) {}

  push(chunk: Buffer | string): boolean {
    if (this.exceeded) return false;
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    if (buf.byteLength === 0) return false;
    if (this.bytes + buf.byteLength > this.maxBytes) {
      const remaining = this.maxBytes - this.bytes;
      if (remaining > 0) {
        this.chunks.push(Buffer.from(buf.subarray(0, remaining)));
        this.bytes += remaining;
      }
      this.exceeded = true;
      return true;
    }
    this.chunks.push(buf);
    this.bytes += buf.byteLength;
    return false;
  }

  text(): string {
    return this.bytes === 0 ? '' : Buffer.concat(this.chunks, this.bytes).toString('utf8');
  }
}

interface StreamActivityTracker {
  touch(): void;
  subscribe(listener: () => void): () => void;
}

function createStreamActivityTracker(): StreamActivityTracker {
  const listeners = new Set<() => void>();
  return {
    touch() {
      for (const listener of listeners) listener();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

function waitForStreamEnd(stream: NodeJS.ReadableStream): Promise<void> {
  return new Promise<void>((resolve) => {
    const done = (): void => {
      stream.removeListener('end', done);
      stream.removeListener('close', done);
      stream.removeListener('error', done);
      resolve();
    };
    stream.once('end', done);
    stream.once('close', done);
    stream.once('error', done);
  });
}

async function waitForStreamDrain(
  streamDrained: Promise<void>,
  activity: StreamActivityTracker,
): Promise<void> {
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let maxTimer: ReturnType<typeof setTimeout> | undefined;
  let unsubscribe: (() => void) | undefined;
  let resolveTimeout!: () => void;
  const timeoutPromise = new Promise<void>((resolve) => {
    resolveTimeout = resolve;
  });
  let settled = false;
  const finishTimeout = (): void => {
    if (settled) return;
    settled = true;
    resolveTimeout();
  };
  try {
    const resetIdle = (): void => {
      if (idleTimer !== undefined) clearTimeout(idleTimer);
      idleTimer = setTimeout(finishTimeout, STREAM_DRAIN_GRACE_MS);
      idleTimer.unref?.();
    };
    resetIdle();
    unsubscribe = activity.subscribe(resetIdle);
    maxTimer = setTimeout(finishTimeout, STREAM_DRAIN_MAX_MS);
    maxTimer.unref?.();
    await Promise.race([streamDrained, timeoutPromise]);
  } finally {
    unsubscribe?.();
    if (idleTimer !== undefined) clearTimeout(idleTimer);
    if (maxTimer !== undefined) clearTimeout(maxTimer);
  }
}

function isEsrchError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const record = error as { code?: unknown; cause?: unknown; details?: { errno?: unknown } };
  if (record.code === 'ESRCH' || record.details?.errno === 'ESRCH') return true;
  if (typeof record.cause === 'object' && record.cause !== null) {
    return (record.cause as { code?: unknown }).code === 'ESRCH';
  }
  return false;
}

async function waitForExitWithin(proc: IHostProcess, timeoutMs: number): Promise<boolean> {
  if (proc.exitCode !== null) return true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      proc.wait().then(() => true, () => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function killProcess(proc: IHostProcess): Promise<unknown[]> {
  const errors: unknown[] = [];
  if (proc.exitCode !== null) return errors;
  try {
    await proc.kill('SIGTERM');
  } catch (error) {
    if (!isEsrchError(error)) errors.push(error);
  }
  if (await waitForExitWithin(proc, KILL_GRACE_MS)) return errors;
  try {
    await proc.kill('SIGKILL');
  } catch (error) {
    if (!isEsrchError(error)) errors.push(error);
  }
  if (!(await waitForExitWithin(proc, KILL_CONFIRM_MS))) {
    errors.push(new Error(`Hook process ${proc.pid} did not exit after SIGTERM and SIGKILL`));
  }
  return errors;
}
