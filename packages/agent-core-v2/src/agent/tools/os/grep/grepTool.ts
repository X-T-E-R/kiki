import { normalize, resolve } from 'pathe';
import { parseNonNegativeIntEnv } from '#/_base/utils/env';
import type { WorkspacePathIndex } from '#/os/backends/node-local/workspacePathIndex';

import { ToolOutputAccumulator } from '#/tool/output-accumulator';
import {
  ToolAccesses,
  type ExecutableToolResult,
  type ToolExecution,
} from '#/tool/toolContract';
import { ITelemetryService } from '#/app/telemetry/telemetry';
import { ILogService } from '#/_base/log/log';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import { kikiDefinitionReadRoots } from '#/app/bootstrap/definitionReadRoots';
import { resolveSpaceInheritance } from '#/app/bootstrap/spaceInheritance';
import { registerAgentToolService } from '#/agent/toolRegistry/toolContribution';
import type { IHostEnvironment } from '#/os/interface/hostEnvironment';
import type { IHostFileSystem } from '#/os/interface/hostFileSystem';
import type { IHostProcessService } from '#/os/interface/hostProcess';
import { HostFileSystem } from '#/os/backends/node-local/hostFsService';
import { HostProcessService } from '#/os/backends/node-local/hostProcessService';
import { SshHostProcessService } from '#/os/backends/ssh/sshHostServices';
import { IAgentRuntimeService, inspectAgentWorkspaceRoots } from '#/agent/runtimeBinding/agentRuntime';
import { RuntimeWorkspaceView, runtimeShellPathBridge } from '#/runtime/runtimeWorkspaceView';
import { acquireToolRuntime, prepareToolRuntime, resolveSshToolTarget, tagSshResult, toolApprovalRule, hostToolParameters } from '#/agent/tools/os/sshToolTarget';
import { ISessionSkillCatalog } from '#/session/sessionSkillCatalog/skillCatalog';
import { ISessionWorkspaceContext } from '#/session/workspaceContext/workspaceContext';
import {
  hasVcsMetadataPathSegment,
  VCS_METADATA_DIRECTORIES,
} from '#/_base/security/sensitiveFile';
import {
  resolveRealPathAccess,
  resolveRealPathAccessPath,
  withDefinitionReadRoots,
  type PathClass,
  isSensitiveFile,
  SENSITIVE_DOT_VARIANT_SUFFIXES,
  type WorkspaceConfig,
} from '#/tool/path-access';
import { matchesStringRuleSubject } from '#/tool/rule-match';
import {
  ensureRgPath,
  invalidateRgPathCache,
  rgUnavailableMessage,
  type EnsureRgPathOptions,
  type RgProbe,
} from '#/os/backends/node-local/tools/rgLocator';
import {
  DEFAULT_TIMEOUT_MS,
  MAX_OUTPUT_BYTES,
  formatRgSpawnError,
  rgErrorCode,
  runRgOnce,
  shouldRetryRipgrepEagain,
  type RunRgResult,
} from '#/os/backends/node-local/tools/runRg';
import {
  getSearchNative,
  isSearchNativeUnavailableError,
} from '#/os/backends/node-local/tools/searchNative';
import GREP_DESCRIPTION from './grep.md?raw';
import { type GrepInput, GrepInputSchema, IGrepTool } from './grep';

const RG_MAX_COLUMNS = 500;
const RG_HEAP_FALLBACK_PREVIEW_COLUMNS = 64 * 1024;
const DEFAULT_HEAD_LIMIT = 250;
const MTIME_STAT_CONCURRENCY = 32;
const GREP_SLOW_PHASE_MS = 1000;

type GrepPhase = 'rg_resolve' | 'rg_execute' | 'postprocess';

const VCS_DIRECTORIES_TO_EXCLUDE = VCS_METADATA_DIRECTORIES;
const SENSITIVE_KEY_BASENAMES = ['id_rsa', 'id_ed25519', 'id_ecdsa'] as const;
const SENSITIVE_KEY_GLOBS_TO_EXCLUDE = SENSITIVE_KEY_BASENAMES.flatMap((name) => [
  `**/${name}`,
  `**/${name}[-_]*`,
  ...SENSITIVE_DOT_VARIANT_SUFFIXES.map((suffix) => `**/${name}${suffix}`),
]);
const SENSITIVE_GLOBS_TO_EXCLUDE = [
  '**/.env',
  ...SENSITIVE_KEY_GLOBS_TO_EXCLUDE,
  '**/.aws/credentials',
  '**/.aws/credentials/**',
  '**/.gcp/credentials',
  '**/.gcp/credentials/**',
] as const;

const CONTENT_LINE_RE = /^(.*?)([:-])(\d+)\2/;

interface RgSearchPlan {
  readonly target: string;
  readonly cwd?: string;
  readonly pathClass: PathClass;
  readonly escapeLiteral: boolean;
  readonly nativeHeapExceeded: boolean;
  readonly candidates?: readonly string[];
}

export class GrepTool implements IGrepTool {
  declare readonly _serviceBrand: undefined;
  readonly name = 'Grep' as const;
  readonly foregroundPolicy = 'bounded_io' as const;
  readonly description = GREP_DESCRIPTION;
  get parameters(): Record<string, unknown> {
    return hostToolParameters(GrepInputSchema, this.runtime.nativeSshEnabled?.() === true);
  }
  constructor(
    @IAgentRuntimeService private readonly runtime: IAgentRuntimeService,
    @ISessionWorkspaceContext private readonly workspaceCtx: ISessionWorkspaceContext,
    @ITelemetryService private readonly telemetry: ITelemetryService,
    @ISessionSkillCatalog private readonly skillCatalog?: ISessionSkillCatalog,
    @IBootstrapService private readonly bootstrap?: IBootstrapService,
    @ILogService private readonly log?: ILogService,
  ) {}

  private rgShareOptions(): Pick<EnsureRgPathOptions, 'shareDir' | 'fallbackShareDirs'> {
    if (this.bootstrap === undefined) return {};
    const baseHomeDir = resolveSpaceInheritance(this.bootstrap).baseHomeDir;
    return {
      shareDir: this.bootstrap.homeDir,
      fallbackShareDirs: baseHomeDir === undefined ? [] : [baseHomeDir],
    };
  }

  private workspace(view: RuntimeWorkspaceView): WorkspaceConfig {
    return { workspaceDir: view.workDir, additionalDirs: view.additionalDirs };
  }

  async resolveExecution(args: GrepInput): Promise<ToolExecution> {
    const target = resolveSshToolTarget(args.host, args.path);
    args = { ...args, path: target.path };
    const inspected = await prepareToolRuntime(this.runtime, target.host);
    const generation = inspected.identity.generation;
    const view = new RuntimeWorkspaceView(inspected, inspectAgentWorkspaceRoots(this.runtime, this.workspaceCtx));
    const env = { _serviceBrand: undefined, ...inspected.environment, ready: Promise.resolve() };
    const roots = inspected.identity.runtimeId.startsWith('ssh:') ? [] : this.skillCatalog?.catalog.getSkillRoots() ?? [];
    const workspace = withDefinitionReadRoots(this.workspace(view), roots, env.homeDir,
      inspected.identity.runtimeId === 'local' ? kikiDefinitionReadRoots(this.bootstrap) : []);
    const pathOptions = { env, workspace, operation: 'search' as const, shellPathBridge: runtimeShellPathBridge(inspected) };
    let path: string | undefined;
    let implicitExternal = false;
    if (args.path !== undefined) {
      const preparation = acquireToolRuntime(this.runtime, target.host, ['fs']);
      try {
        if (preparation.runtime.identity.generation !== generation) {
          return { isError: true, output: 'Runtime changed before execution. Retry the tool call.' };
        }
        const admitted = await resolveRealPathAccess(args.path, pathOptions, preparation.runtime.fs!);
        path = admitted.path;
        implicitExternal = admitted.implicitExternal === true ||
          (inspected.identity.runtimeId.startsWith('ssh:') && admitted.outsideWorkspace);
      } finally {
        preparation.dispose();
      }
    }
    const searchRoot = path ?? workspace.workspaceDir;
    const searchPath = args.path ?? workspace.workspaceDir;
    return {
      accesses: ToolAccesses.searchTree(searchRoot, implicitExternal),
      description: `Searching for '${args.pattern}' in ${searchPath}`,
      display: { kind: 'file_io', operation: 'grep', path: searchRoot },
      approvalRule: toolApprovalRule(this.name, args.pattern, inspected, target.host),
      matchesRule: (ruleArgs) => matchesStringRuleSubject(ruleArgs, args.pattern),
      execute: async ({ signal, toolCallId }) => {
        const lease = target.host === undefined
          ? this.runtime.acquire(['fs', 'process']) : acquireToolRuntime(this.runtime, target.host, ['fs', 'process']);
        try {
          if (lease.runtime.identity.generation !== generation) {
            return { isError: true, output: 'Runtime changed before execution. Retry the tool call.' };
          }
          if (args.path !== undefined) {
            try {
              const currentPath = await resolveRealPathAccessPath(args.path, pathOptions, lease.runtime.fs!);
              if ((env.pathClass === 'win32' ? currentPath.toLowerCase() : currentPath) !==
                (env.pathClass === 'win32' ? path?.toLowerCase() : path)) {
                return { isError: true, output: `Search target changed after path admission: admitted "${path}", actual "${currentPath}". Use the actual absolute path or resolve a changed link first.` };
              }
            } catch (error) {
              return { isError: true, output: error instanceof Error ? error.message : String(error) };
            }
          }
          return tagSshResult(await this.execution(lease.runtime.process!, lease.runtime.fs!, env, workspace, args, signal, searchRoot, toolCallId, lease.runtime.pathIndex), inspected);
        } finally {
          lease.dispose();
        }
      },
    };
  }

  private async execution(
    processService: IHostProcessService,
    fs: IHostFileSystem,
    env: IHostEnvironment,
    workspace: WorkspaceConfig,
    args: GrepInput,
    signal: AbortSignal,
    searchRoot: string,
    toolCallId: string,
    pathIndex?: WorkspacePathIndex,
  ): Promise<ExecutableToolResult> {
    if (signal.aborted) {
      return { isError: true, output: 'Aborted before search started' };
    }

    const pathClass = env.pathClass;
    const searchesDirectory = args.path === undefined || await isDirectoryPath(fs, searchRoot);
    const nativeMod =
      fs instanceof HostFileSystem && processService instanceof HostProcessService
        ? getSearchNative()
        : undefined;
    await pathIndex?.whenSettled();
    const snapshot = pathIndex?.snapshot();
    let candidates = searchesDirectory && args.include_ignored !== true && args.glob === undefined && args.type === undefined &&
      (pathClass === 'win32' ? normalize(searchRoot).toLowerCase() === normalize(pathIndex?.root ?? '').toLowerCase()
        : normalize(searchRoot) === normalize(pathIndex?.root ?? '')) && snapshot !== undefined
      ? await pathIndex?.trigram?.candidates(snapshot, args.pattern, args.literal === true, args['-i'] === true) : undefined;
    if (nativeMod === undefined && candidates !== undefined && candidates.reduce((length, path) => length + path.length + 3, 0) > 16_000) {
      candidates = undefined;
    }
    if (candidates?.length === 0) return { output: 'No matches found' };

    const mode = args.output_mode ?? 'files_with_matches';
    let nativeHeapExceeded = false;
    if (nativeMod !== undefined) {
      try {
        const nativeRes = await this.withGrepPhase(toolCallId, 'rg_execute', () =>
          nativeMod.grepNative(
            {
              root: searchRoot,
              pattern: args.pattern,
              literal: args.literal === true,
              caseInsensitive: args['-i'] === true,
              multiline: args.multiline === true,
              outputMode: mode,
              lineNumbers: args['-n'] !== false,
              afterContext: args['-A'],
              beforeContext: args['-B'],
              context: args['-C'],
              glob:
                args.glob === undefined
                  ? undefined
                  : searchesDirectory
                    ? globUnderRoot(args.glob, searchRoot, pathClass)
                    : args.glob,
              fileType: args.type,
              includeIgnored: args.include_ignored === true,
              excludeGlobs: [...SENSITIVE_GLOBS_TO_EXCLUDE],
              vcsDirs: [...VCS_DIRECTORIES_TO_EXCLUDE],
              candidates: candidates === undefined ? undefined : [...candidates],
              timeoutMs: DEFAULT_TIMEOUT_MS,
              maxOutputBytes: MAX_OUTPUT_BYTES,
              maxHeapBytes: parseNonNegativeIntEnv(process.env['KIKI_GREP_HEAP_BYTES'], 0xffff_ffff),
            },
            signal,
          ),
        );
        if (nativeRes.aborted || signal.aborted) {
          return { isError: true, output: 'Grep aborted' };
        }
        if (nativeRes.error !== undefined) {
          return {
            isError: true,
            output: formatRipgrepError(2, nativeRes.error, false),
          };
        }
        nativeHeapExceeded = nativeRes.heapLimitExceeded === true;
        if (!nativeHeapExceeded) {
          const nativeRawLines = nativeResultToParsedLines(nativeRes, mode);
          const nativeStderr = nativeRes.stderr?.trim() ?? '';
          if (nativeRes.timedOut && nativeRawLines.length === 0) {
            return {
              isError: true,
              output: `Grep timed out after ${String(DEFAULT_TIMEOUT_MS / 1000)}s. Try a more specific path or pattern.`,
            };
          }
          if (!nativeRes.timedOut && nativeRawLines.length === 0 && nativeStderr !== '') {
            return { isError: true, output: formatRipgrepError(2, nativeStderr, false) };
          }
          return await this.postprocessGrepLines({
            toolCallId, fs, processService, workspace, pathClass, args, mode,
            rawLines: nativeRawLines,
            bufferTruncated: nativeRes.bufferTruncated,
            timedOut: nativeRes.timedOut,
            searchWarning: nativeStderr !== '' ? nativeStderr : undefined,
            alreadySorted: mode === 'files_with_matches',
            signal, pathIndex,
          });
        }
      } catch (error) {
        if (signal.aborted) {
          return { isError: true, output: 'Grep aborted' };
        }
        if (!isSearchNativeUnavailableError(error)) {
          return { isError: true, output: formatRgSpawnError(error) };
        }
      }
      if (candidates !== undefined && candidates.reduce((length, path) => length + path.length + 3, 0) > 16_000) {
        candidates = undefined;
      }
    }

    const plan: RgSearchPlan = {
      target: searchesDirectory ? '.' : searchRoot,
      cwd: searchesDirectory ? searchRoot : undefined,
      pathClass,
      escapeLiteral: processService instanceof SshHostProcessService && pathClass === 'win32',
      nativeHeapExceeded,
      candidates,
    };
    const resolveRg = async (): Promise<string> => {
      if (processService instanceof SshHostProcessService) {
        return 'rg';
      }
      const resolution = await ensureRgPath(this.createRgProbe(processService, signal), {
        signal,
        allowCachedFallback: true,
        ...this.rgShareOptions(),
      });
      if (resolution.source !== 'system-path') {
        this.telemetry.track2('grep_tool_rg_fallback', {
          source: resolution.source,
          outcome: 'resolved',
        });
      }
      return resolution.path;
    };
    let rgPath: string;
    try {
      rgPath = await this.withGrepPhase(toolCallId, 'rg_resolve', resolveRg);
    } catch (error) {
      if (signal.aborted) {
        return { isError: true, output: 'Grep aborted' };
      }
      this.telemetry.track2('grep_tool_rg_fallback', { outcome: 'failed' });
      return { isError: true, output: rgUnavailableMessage(error) };
    }

    let runResult: RunRgResult;
    let retryCount = 0;
    try {
      const runOutcome = await this.withGrepPhase(
        toolCallId,
        'rg_execute',
        async () => {
          let firstRun;
          try {
            firstRun = await runRgOnce(
              processService,
              buildRgArgs(rgPath, args, plan),
              signal,
              { cwd: plan.cwd },
            );
          } catch (error) {
            if (rgErrorCode(error) === 'ENOENT' && !(processService instanceof SshHostProcessService)) {
              invalidateRgPathCache(rgPath);
              rgPath = await resolveRg();
              firstRun = await runRgOnce(
                processService,
                buildRgArgs(rgPath, args, plan),
                signal,
                { cwd: plan.cwd },
              );
            } else {
              throw error;
            }
          }
          if (firstRun.kind === 'aborted') return firstRun;
          if (!shouldRetryRipgrepEagain(firstRun)) return firstRun;
          retryCount += 1;
          return runRgOnce(
            processService,
            buildRgArgs(rgPath, args, plan, true),
            signal,
            { cwd: plan.cwd },
          );
        },
        () => ({ retry_count: retryCount }),
      );
      if (runOutcome.kind === 'aborted') {
        return { isError: true, output: 'Grep aborted' };
      }
      runResult = runOutcome;
    } catch (error) {
      return { isError: true, output: formatRgSpawnError(error) };
    }

    let postprocessResultCount = 0;
    return this.withGrepPhase(
      toolCallId,
      'postprocess',
      async () => {
        const { exitCode, stderrText, bufferTruncated, stderrTruncated, timedOut } = runResult;
        let { stdoutText } = runResult;

        if (!timedOut && (exitCode !== 0 && exitCode !== 1 || exitCode === 1 && stderrText.trim() !== '')) {
          return {
            isError: true,
            output: formatRipgrepError(exitCode, stderrText, stderrTruncated),
          };
        }

        if (bufferTruncated || timedOut) {
          stdoutText = omitIncompleteTrailingRecord(stdoutText, mode);
        }
        if (timedOut && stdoutText.trim() === '') {
          return {
            isError: true,
            output: `Grep timed out after ${String(DEFAULT_TIMEOUT_MS / 1000)}s. Try a more specific path or pattern.`,
          };
        }
        if (signal.aborted) {
          return { isError: true, output: 'Grep aborted' };
        }

        const parsedLines = parseRipgrepOutput(stdoutText, mode);
        const searchCwd = plan.cwd;
        const rawLines = searchCwd === undefined
          ? parsedLines
          : parsedLines.map((line) => rebaseParsedLine(line, mode, searchCwd, pathClass));

        return this.formatGrepLines({
          fs,
          processService,
          workspace,
          pathClass,
          args,
          mode,
          rawLines,
          bufferTruncated,
          timedOut,
          alreadySorted: false,
          signal,
          pathIndex,
          onResultCount: (count) => {
            postprocessResultCount = count;
          },
        });
      },
      () => ({ result_count: postprocessResultCount }),
    );
  }

  private async postprocessGrepLines(params: {
    readonly toolCallId: string;
    readonly fs: IHostFileSystem;
    readonly processService: IHostProcessService;
    readonly workspace: WorkspaceConfig;
    readonly pathClass: PathClass;
    readonly args: GrepInput;
    readonly mode: GrepMode;
    readonly rawLines: readonly ParsedGrepLine[];
    readonly bufferTruncated: boolean;
    readonly timedOut: boolean;
    readonly searchWarning?: string;
    readonly alreadySorted: boolean;
    readonly signal: AbortSignal;
    readonly pathIndex?: WorkspacePathIndex;
  }): Promise<ExecutableToolResult> {
    let postprocessResultCount = 0;
    return this.withGrepPhase(
      params.toolCallId,
      'postprocess',
      () =>
        this.formatGrepLines({
          ...params,
          onResultCount: (count) => {
            postprocessResultCount = count;
          },
        }),
      () => ({ result_count: postprocessResultCount }),
    );
  }

  private async formatGrepLines(params: {
    readonly fs: IHostFileSystem;
    readonly processService: IHostProcessService;
    readonly workspace: WorkspaceConfig;
    readonly pathClass: PathClass;
    readonly args: GrepInput;
    readonly mode: GrepMode;
    readonly rawLines: readonly ParsedGrepLine[];
    readonly bufferTruncated: boolean;
    readonly timedOut: boolean;
    readonly searchWarning?: string;
    readonly alreadySorted: boolean;
    readonly signal: AbortSignal;
    readonly pathIndex?: WorkspacePathIndex;
    readonly onResultCount: (count: number) => void;
  }): Promise<ExecutableToolResult> {
    const {
      fs,
      processService,
      workspace,
      pathClass,
      args,
      mode,
      rawLines,
      bufferTruncated,
      timedOut,
      searchWarning,
      alreadySorted,
      signal,
      pathIndex,
      onResultCount,
    } = params;
    if (signal.aborted) {
      return { isError: true, output: 'Grep aborted' };
    }

    const filteredSensitive = new Set<string>();
    const keptLines = filterSensitiveLines(rawLines, mode, filteredSensitive, pathClass);
    let orderedLines: ParsedGrepLine[];
    try {
      orderedLines =
        mode === 'files_with_matches' && !timedOut && !alreadySorted
          ? await this.sortFilesWithMatchesByMtime(fs, keptLines, signal, pathIndex)
          : keptLines;
    } catch (error) {
      if (error instanceof GrepAbortedError) {
        return { isError: true, output: 'Grep aborted' };
      }
      throw error;
    }

    const offset = args.offset ?? 0;
    const headLimit = args.head_limit ?? DEFAULT_HEAD_LIMIT;
    const afterOffset = offset > 0 ? orderedLines.slice(offset) : orderedLines;
    const limitActive = headLimit > 0;
    const limited = limitActive ? afterOffset.slice(0, headLimit) : afterOffset;
    const paginationTruncated = limitActive && afterOffset.length > headLimit;

    const headerLines: string[] = [];
    const messages: string[] = [];
    if (filteredSensitive.size > 0) {
      const displayedFilteredPaths = [...filteredSensitive].map((path) =>
        relativizeIfUnder(path, workspace.workspaceDir, pathClass),
      );
      messages.push(
        `Filtered ${String(filteredSensitive.size)} sensitive file(s): ${displayedFilteredPaths.join(', ')}`,
      );
    }
    if (mode === 'count_matches' && orderedLines.length > 0) {
      headerLines.push(formatCountSummary(orderedLines, filteredSensitive.size > 0));
    }
    if (paginationTruncated) {
      const total = afterOffset.length + offset;
      const nextOffset = offset + headLimit;
      const partialResult = bufferTruncated || timedOut ? ' of a partial result set' : '';
      const paginationNotice =
        `Results truncated to ${String(headLimit)} lines (total: ${String(total)}${partialResult}). ` +
        `Use offset=${String(nextOffset)} to see more.`;
      if (mode === 'count_matches') {
        headerLines.push(paginationNotice);
      } else {
        messages.push(paginationNotice);
      }
    }
    if (bufferTruncated) {
      messages.push(
        `[Output truncated at ${String(MAX_OUTPUT_BYTES)} bytes of rg output; the result set is incomplete.]`,
      );
    }
    if (timedOut) {
      messages.push(
        `Grep timed out after ${String(DEFAULT_TIMEOUT_MS / 1000)}s; partial results returned.`,
      );
    }
    if (searchWarning !== undefined) {
      messages.push(
        `[Some files could not be searched; results may be incomplete: ${summarizeRipgrepStderr(searchWarning)}]`,
      );
    }

    const contentIncludesLineNumbers = mode === 'content' && args['-n'] !== false;
    const displayBase = processService instanceof SshHostProcessService ? '/__ssh_display_absolute__' : workspace.workspaceDir;
    const displayedLines = limited.map((line) =>
      formatDisplayLine(
        line,
        mode,
        displayBase,
        pathClass,
        contentIncludesLineNumbers,
      ),
    );
    onResultCount(displayedLines.length);
    const contentBody = displayedLines.join('\n');
    const body = contentBody === '' && !bufferTruncated ? 'No matches found' : contentBody;
    const combined = [...headerLines, body, ...messages].filter((part) => part !== '').join('\n');

    const builder = new ToolOutputAccumulator();
    builder.write(combined);
    return builder.ok();
  }

  private async withGrepPhase<T>(
    toolCallId: string,
    phase: GrepPhase,
    action: () => Promise<T>,
    details: () => Record<string, unknown> = () => ({}),
  ): Promise<T> {
    const startedAt = Date.now();
    try {
      return await action();
    } finally {
      this.logGrepPhase(toolCallId, phase, startedAt, details());
    }
  }

  private logGrepPhase(
    toolCallId: string,
    phase: GrepPhase,
    startedAt: number,
    details: Record<string, unknown> = {},
  ): void {
    const durationMs = Math.max(0, Date.now() - startedAt);
    const data = { tool_name: this.name, tool_call_id: toolCallId, phase, duration_ms: durationMs, ...details };
    if (durationMs >= GREP_SLOW_PHASE_MS) this.log?.warn('slow grep phase', data);
    else this.log?.debug('grep phase', data);
  }

  private createRgProbe(processService: IHostProcessService, signal?: AbortSignal): RgProbe {
    return {
      exec: async (args) => {
        const [command, ...rest] = args;
        if (command === undefined) return { exitCode: -1 };
        const proc = await processService.spawn(command, rest, { signal });
        const onAbort = (): void => {
          void proc.kill('SIGTERM').catch(() => undefined);
        };
        if (signal?.aborted === true) {
          onAbort();
        } else {
          signal?.addEventListener('abort', onAbort, { once: true });
        }
        try {
          try {
            proc.stdin.end();
          } catch {
          }
          proc.stdout.resume();
          proc.stderr.resume();
          const exitCode = await proc.wait();
          return { exitCode };
        } finally {
          signal?.removeEventListener('abort', onAbort);
          try {
            void proc.dispose();
          } catch {
          }
        }
      },
    };
  }

  private async sortFilesWithMatchesByMtime(
    fs: IHostFileSystem,
    lines: readonly ParsedGrepLine[],
    signal: AbortSignal,
    pathIndex?: WorkspacePathIndex,
  ): Promise<ParsedGrepLine[]> {
    const entries = await mapWithConcurrency(
      lines,
      MTIME_STAT_CONCURRENCY,
      signal,
      async (line, index) => {
        const path =
          line.kind === 'record' ? line.filePath : line.kind === 'legacy' ? line.text : undefined;
        let mtime = 0;
        if (path !== undefined) {
          try {
            const mtimeMs = pathIndex?.mtime(path) ?? (await fs.stat(path)).mtimeMs ?? 0;
            mtime = Math.trunc(mtimeMs / 1000);
          } catch {
          }
        }
        return { line, mtime, index };
      },
    );
    entries.sort((a, b) => b.mtime - a.mtime || a.index - b.index);
    return entries.map((entry) => entry.line);
  }
}

registerAgentToolService(IGrepTool, GrepTool, {
  name: 'Grep',
  domain: 'os/backends',
  requiredRuntimeCapabilities: ['fs', 'process'],
});

type GrepMode = 'content' | 'files_with_matches' | 'count_matches';

type ParsedGrepLine =
  | {
      readonly kind: 'record';
      readonly filePath: string;
      readonly payload: string;
    }
  | {
      readonly kind: 'separator';
    }
  | {
      readonly kind: 'legacy';
      readonly text: string;
    };

class GrepAbortedError extends Error {
  constructor() {
    super('Grep aborted');
    this.name = 'GrepAbortedError';
  }
}

async function mapWithConcurrency<T, U>(
  items: readonly T[],
  concurrency: number,
  signal: AbortSignal,
  mapper: (item: T, index: number) => Promise<U>,
): Promise<U[]> {
  if (signal.aborted) throw new GrepAbortedError();
  if (items.length === 0) return [];

  const results: U[] = [];
  results.length = items.length;
  let nextIndex = 0;
  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        if (signal.aborted) return;
        const index = nextIndex;
        nextIndex += 1;
        if (index >= items.length) return;
        results[index] = await mapper(items[index] as T, index);
      }
    }),
  );
  if (signal.aborted) throw new GrepAbortedError();
  return results;
}

async function isDirectoryPath(fs: IHostFileSystem, path: string): Promise<boolean> {
  try {
    return (await fs.stat(path)).isDirectory;
  } catch {
    return false;
  }
}

function escapeRegexLiteral(text: string): string {
  return text.replaceAll(/[\\^$.|?*+()[\]{}]/g, String.raw`\$&`);
}

function globUnderRoot(glob: string, root: string, pathClass: PathClass): string {
  const negated = glob.startsWith('!');
  const body = negated ? glob.slice(1) : glob;
  const relative = relativizeIfUnder(body, root, pathClass);
  if (relative === normalize(body) || relative === '.') return glob;
  return negated ? `!${relative}` : relative;
}

function rebaseParsedLine(line: ParsedGrepLine, mode: GrepMode, base: string, pathClass: PathClass): ParsedGrepLine {
  if (line.kind === 'record') return { ...line, filePath: resolve(base, line.filePath) };
  if (line.kind === 'separator') return line;
  const filePath = rawFilePath(line, mode, pathClass);
  if (filePath === undefined) return line;
  return { kind: 'legacy', text: resolve(base, filePath) + line.text.slice(filePath.length) };
}

function buildRgArgs(
  rgPath: string,
  args: GrepInput,
  plan: RgSearchPlan,
  singleThreaded = plan.nativeHeapExceeded,
): string[] {
  const cmd: string[] = [rgPath];
  if (singleThreaded) cmd.push('-j', '1');
  cmd.push('--hidden');
  const mode = args.output_mode ?? 'files_with_matches';
  if (mode !== 'content') {
    cmd.push('--max-columns', String(RG_MAX_COLUMNS));
  } else if (plan.nativeHeapExceeded) {
    cmd.push('--max-columns', String(RG_HEAP_FALLBACK_PREVIEW_COLUMNS), '--max-columns-preview');
  }
  cmd.push('--null');
  for (const dir of VCS_DIRECTORIES_TO_EXCLUDE) {
    cmd.push('--glob', `!${dir}`);
  }

  if (mode === 'files_with_matches') cmd.push('-l');
  else if (mode === 'count_matches') {
    cmd.push('--count-matches', '--with-filename');
  }

  if (args['-i']) cmd.push('-i');
  if (mode === 'content') {
    cmd.push('--with-filename');
    if (args['-n'] !== false) {
      cmd.push('-n');
    } else {
      cmd.push('--field-context-separator', ':');
    }
    if (args['-C'] !== undefined) {
      cmd.push('-C', String(args['-C']));
    } else {
      if (args['-A'] !== undefined) cmd.push('-A', String(args['-A']));
      if (args['-B'] !== undefined) cmd.push('-B', String(args['-B']));
    }
  }
  if (args.glob !== undefined) {
    cmd.push('--glob', plan.cwd === undefined ? args.glob : globUnderRoot(args.glob, plan.cwd, plan.pathClass));
  }
  if (args.type !== undefined) cmd.push('--type', args.type);
  if (args.multiline) cmd.push('-U', '--multiline-dotall');
  if (args.include_ignored) cmd.push('--no-ignore');
  if (args.literal === true && !plan.escapeLiteral) cmd.push('-F');
  for (const glob of SENSITIVE_GLOBS_TO_EXCLUDE) {
    cmd.push('--glob', `!${glob}`);
  }

  const pattern = args.literal === true && plan.escapeLiteral ? escapeRegexLiteral(args.pattern) : args.pattern;
  cmd.push('--', pattern, ...(plan.candidates ?? [plan.target]));
  return cmd;
}

function splitRgLines(text: string): string[] {
  if (text === '') return [];
  const lines = text.split('\n');
  while (lines.length > 0 && lines.at(-1) === '') {
    lines.pop();
  }
  return lines.map((line) => stripTrailingCarriageReturn(line));
}

function parseRipgrepOutput(text: string, mode: GrepMode): ParsedGrepLine[] {
  if (text === '') return [];
  if (!text.includes('\0')) {
    return splitRgLines(text).map((line) =>
      mode === 'content' && line === '--' ? { kind: 'separator' } : { kind: 'legacy', text: line },
    );
  }

  if (mode === 'files_with_matches') {
    return text
      .split('\0')
      .map((filePath) => stripTrailingCarriageReturn(filePath))
      .filter((filePath) => filePath !== '')
      .map((filePath) => ({ kind: 'record', filePath, payload: '' }));
  }

  const records: ParsedGrepLine[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    if (text[cursor] === '\n') {
      cursor += 1;
      continue;
    }
    if (text.startsWith('--\r\n', cursor)) {
      records.push({ kind: 'separator' });
      cursor += 4;
      continue;
    }
    if (text.startsWith('--\n', cursor)) {
      records.push({ kind: 'separator' });
      cursor += 3;
      continue;
    }

    const nulIndex = text.indexOf('\0', cursor);
    if (nulIndex < 0) {
      const tail = stripTrailingCarriageReturn(text.slice(cursor));
      if (tail !== '') records.push({ kind: 'legacy', text: tail });
      break;
    }

    const lineEnd = text.indexOf('\n', nulIndex + 1);
    const payloadEnd = lineEnd >= 0 ? lineEnd : text.length;
    const filePath = text.slice(cursor, nulIndex);
    const payload = stripTrailingCarriageReturn(text.slice(nulIndex + 1, payloadEnd));
    records.push({ kind: 'record', filePath, payload });
    cursor = lineEnd >= 0 ? lineEnd + 1 : text.length;
  }
  return records;
}

function formatDisplayLine(
  line: ParsedGrepLine,
  mode: GrepMode,
  workspaceDir: string,
  pathClass: PathClass,
  contentIncludesLineNumbers: boolean,
): string {
  if (line.kind === 'separator') return '--';
  if (line.kind === 'record') {
    const displayPath = relativizeIfUnder(line.filePath, workspaceDir, pathClass);
    if (mode === 'files_with_matches') return displayPath;
    if (mode === 'count_matches') return `${displayPath}:${line.payload}`;
    const separator = contentIncludesLineNumbers ? contentPayloadPathSeparator(line.payload) : ':';
    return `${displayPath}${separator}${line.payload}`;
  }

  const text = line.text;
  if (mode === 'files_with_matches') {
    return relativizeIfUnder(text, workspaceDir, pathClass);
  }
  if (mode === 'count_matches') {
    const idx = text.lastIndexOf(':');
    if (idx <= 0) return text;
    return relativizeIfUnder(text.slice(0, idx), workspaceDir, pathClass) + text.slice(idx);
  }

  const filePath = extractContentFilePath(text, pathClass);
  if (filePath !== undefined) {
    return relativizeIfUnder(filePath, workspaceDir, pathClass) + text.slice(filePath.length);
  }
  return text;
}

function relativizeIfUnder(candidate: string, base: string, pathClass: PathClass): string {
  const normCandidate = normalize(candidate);
  const normBase = normalize(base);
  const comparableCandidate = pathClass === 'win32' ? normCandidate.toLowerCase() : normCandidate;
  const comparableBase = pathClass === 'win32' ? normBase.toLowerCase() : normBase;
  if (comparableCandidate === comparableBase) return '.';
  const prefix = comparableBase.endsWith('/') ? comparableBase : comparableBase + '/';
  if (comparableCandidate.startsWith(prefix)) {
    return normCandidate.slice(prefix.length);
  }
  return normCandidate;
}

function omitIncompleteTrailingRecord(text: string, mode: GrepMode): string {
  if (!text.includes('\0')) return omitIncompleteTrailingLine(text);
  if (mode === 'files_with_matches') {
    const lastNul = text.lastIndexOf('\0');
    return lastNul >= 0 ? text.slice(0, lastNul + 1) : '';
  }

  let cursor = 0;
  let lastCompleteEnd = 0;
  while (cursor < text.length) {
    if (text[cursor] === '\n') {
      cursor += 1;
      lastCompleteEnd = cursor;
      continue;
    }
    if (text.startsWith('--\r\n', cursor)) {
      cursor += 4;
      lastCompleteEnd = cursor;
      continue;
    }
    if (text.startsWith('--\n', cursor)) {
      cursor += 3;
      lastCompleteEnd = cursor;
      continue;
    }

    const nulIndex = text.indexOf('\0', cursor);
    if (nulIndex < 0) break;
    const lineEnd = text.indexOf('\n', nulIndex + 1);
    if (lineEnd < 0) break;
    cursor = lineEnd + 1;
    lastCompleteEnd = cursor;
  }
  return text.slice(0, lastCompleteEnd);
}

function omitIncompleteTrailingLine(text: string): string {
  const lastNewline = text.lastIndexOf('\n');
  return lastNewline >= 0 ? text.slice(0, lastNewline) : '';
}

function formatRipgrepError(
  exitCode: number,
  stderrText: string,
  stderrTruncated: boolean,
): string {
  const stderr = stderrText.trim();
  if (stderr.length === 0) {
    return `Failed to grep: ripgrep exited with code ${String(exitCode)}`;
  }

  const summary = summarizeRipgrepStderr(stderr);
  const lines = [`Failed to grep: ${summary}`, '', 'ripgrep stderr:', stderr];
  if (stderrTruncated) {
    lines.push(`[stderr truncated at ${String(MAX_OUTPUT_BYTES)} bytes]`);
  }
  return lines.join('\n');
}

function summarizeRipgrepStderr(stderr: string): string {
  const lines = splitRgLines(stderr)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const errorLine = lines.findLast((line) => line.toLowerCase().startsWith('error:'));
  return errorLine ?? lines.at(-1) ?? 'ripgrep error';
}

function filterSensitiveLines(
  lines: readonly ParsedGrepLine[],
  mode: GrepMode,
  filteredPaths: Set<string>,
  pathClass: PathClass,
): ParsedGrepLine[] {
  const kept: ParsedGrepLine[] = [];
  const sensitivity = new Map<string, string | undefined>();
  for (const line of lines) {
    if (line.kind === 'separator') {
      kept.push(line);
      continue;
    }
    const rawPath = rawFilePath(line, mode, pathClass);
    if (rawPath !== undefined) {
      if (hasVcsMetadataPathSegment(rawPath, pathClass === 'win32')) {
        continue;
      }
      let sensitivePath = sensitivity.get(rawPath);
      if (!sensitivity.has(rawPath)) {
        const filePath = normalize(rawPath);
        sensitivePath = isSensitiveFile(filePath) ? filePath : undefined;
        sensitivity.set(rawPath, sensitivePath);
      }
      if (sensitivePath !== undefined) {
        filteredPaths.add(sensitivePath);
        continue;
      }
    }
    kept.push(line);
  }
  return mode === 'content' ? normalizeContextSeparators(kept) : kept;
}

function normalizeContextSeparators(lines: readonly ParsedGrepLine[]): ParsedGrepLine[] {
  const normalized: ParsedGrepLine[] = [];
  for (const line of lines) {
    if (
      line.kind === 'separator' &&
      (normalized.length === 0 || normalized.at(-1)?.kind === 'separator')
    ) {
      continue;
    }
    normalized.push(line);
  }
  while (normalized.length > 0 && normalized.at(-1)?.kind === 'separator') {
    normalized.pop();
  }
  return normalized;
}

function rawFilePath(
  line: ParsedGrepLine,
  mode: GrepMode,
  pathClass: PathClass,
): string | undefined {
  if (line.kind === 'record') return line.filePath;
  if (line.kind === 'separator') return undefined;
  const text = line.text;
  if (mode === 'files_with_matches') return text;
  if (mode === 'count_matches') {
    const idx = text.lastIndexOf(':');
    return idx > 0 ? text.slice(0, idx) : text;
  }
  return extractContentFilePath(text, pathClass);
}

function extractContentFilePath(line: string, pathClass: PathClass): string | undefined {
  const m = CONTENT_LINE_RE.exec(line);
  if (m?.[1] !== undefined) return m[1];

  const separatorIndex = noLineNumberContentSeparatorIndex(line, pathClass);
  return separatorIndex > 0 ? line.slice(0, separatorIndex) : undefined;
}

function noLineNumberContentSeparatorIndex(line: string, pathClass: PathClass): number {
  const searchFrom = pathClass === 'win32' && /^[A-Za-z]:/.test(line) ? 2 : 0;
  return line.indexOf(':', searchFrom);
}

function contentPayloadPathSeparator(payload: string): ':' | '-' {
  const m = /^(\d+)([:-])/.exec(payload);
  return m?.[2] === '-' ? '-' : ':';
}

function stripTrailingCarriageReturn(value: string): string {
  return value.endsWith('\r') ? value.slice(0, -1) : value;
}

function formatCountSummary(lines: readonly ParsedGrepLine[], redactedSensitive: boolean): string {
  let totalMatches = 0;
  let totalFiles = 0;
  for (const line of lines) {
    const rawCount =
      line.kind === 'record'
        ? line.payload
        : line.kind === 'legacy'
          ? countPayloadFromLegacyLine(line.text)
          : undefined;
    if (rawCount === undefined) continue;
    const count = Number(rawCount);
    if (!Number.isSafeInteger(count) || count < 0) continue;
    totalMatches += count;
    totalFiles++;
  }

  const occurrenceWord = totalMatches === 1 ? 'occurrence' : 'occurrences';
  const fileWord = totalFiles === 1 ? 'file' : 'files';
  const scope = redactedSensitive ? 'total non-sensitive' : 'total';
  return `Found ${String(totalMatches)} ${scope} ${occurrenceWord} across ${String(totalFiles)} ${fileWord}.`;
}

function nativeResultToParsedLines(
  result: {
    readonly files?: ReadonlyArray<{ readonly path: string }>;
    readonly counts?: ReadonlyArray<{ readonly path: string; readonly count: number }>;
    readonly matches?: ReadonlyArray<{
      readonly kind: 'match' | 'context' | 'separator';
      readonly path?: string;
      readonly lineNumber?: number;
      readonly text?: string;
    }>;
  },
  mode: GrepMode,
): ParsedGrepLine[] {
  if (mode === 'files_with_matches') {
    return (result.files ?? []).map((entry) => ({
      kind: 'record',
      filePath: entry.path,
      payload: '',
    }));
  }
  if (mode === 'count_matches') {
    return (result.counts ?? []).map((entry) => ({
      kind: 'record',
      filePath: entry.path,
      payload: String(entry.count),
    }));
  }
  const lines: ParsedGrepLine[] = [];
  for (const record of result.matches ?? []) {
    if (record.kind === 'separator') {
      lines.push({ kind: 'separator' });
      continue;
    }
    const text = record.text ?? '';
    const payload =
      record.lineNumber !== undefined
        ? `${String(record.lineNumber)}${record.kind === 'context' ? '-' : ':'}${text}`
        : text;
    lines.push({
      kind: 'record',
      filePath: record.path ?? '',
      payload,
    });
  }
  return lines;
}

function countPayloadFromLegacyLine(line: string): string | undefined {
  const idx = line.lastIndexOf(':');
  return idx > 0 ? line.slice(idx + 1) : undefined;
}
