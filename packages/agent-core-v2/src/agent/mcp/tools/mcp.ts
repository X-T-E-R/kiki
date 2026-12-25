import { open, realpath, type FileHandle } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { Readable } from 'node:stream';

import type { Tool as KosongTool } from '#/kosong/contract/tool';
import type { ITelemetryService } from '#/app/telemetry/telemetry';
import { Error2, ErrorCodes, toErrorMessage } from '#/errors';
import { isAbortError } from '#/_base/utils/abort';
import {
  inspectAgentRuntime,
  inspectAgentWorkspaceRoots,
  type IAgentRuntimeService,
} from '#/agent/runtimeBinding/agentRuntime';
import type { IHostFileSystem } from '#/os/interface/hostFileSystem';
import { HostFileSystem } from '#/os/backends/node-local/hostFsService';
import { RuntimeWorkspaceView, runtimeShellPathBridge } from '#/runtime/runtimeWorkspaceView';
import type { ISessionWorkspaceContext } from '#/session/workspaceContext/workspaceContext';
import {
  PathSecurityError,
  resolveRealPathAccess,
  resolveRealPathAccessPath,
  type ResolvePathAccessPathOptions,
  type WorkspaceConfig,
} from '#/tool/path-access';
import type {
  ExecutableTool,
  ExecutableToolContext,
  ToolExecution,
  ToolFileAccess,
} from '#/tool/toolContract';
import { mcpResultToExecutableOutput, type McpOutputOptions } from '#/agent/mcp/output';
import type {
  MCPClient,
  MCPToolAnnotations,
  MCPToolDefinition,
  MCPToolResult,
} from '#/mcpCore/types';
import { computerToolDescription } from '#/mcpCore/computer';
import {
  collectOpenAiFileParamTargets,
  OpenAiFileUploadError,
  parseOpenAiFileParams,
  rewriteOpenAiFileParamArguments,
  type OpenAiFileParamTarget,
  type OpenAiFileReader,
} from '#/mcpCore/openai-file-params';
import {
  formatMcpHttpResponseErrorMessage,
  isMcpConnectionClosedError,
  isMcpHttpResponseError,
  isMcpMalformedResultError,
  isMcpNotSentTransportError,
  isMcpToolReplaySafe,
  isMcpTransportFailure,
  probeMcpLiveness,
} from '#/mcpCore/client-shared';

const RUNTIME_STREAM_CHUNK_BYTES = 512 * 1024;

interface McpToolOptions {
  readonly attachmentStore?: () => McpOutputOptions['attachmentStore'];
  readonly originalsDir?: string;
  readonly telemetry?: ITelemetryService;
  readonly providerType?: () => string | undefined;
  readonly reconnect?: (signal?: AbortSignal) => Promise<MCPClient | undefined>;
  readonly isRemoved?: () => boolean;
  readonly admitCall?: () => Promise<{ release(): void } | undefined>;
  readonly unavailableReason?: () => string | undefined;
  readonly computerControl?: boolean;
  readonly computerUsagePreference?: () => 'avoid' | 'prefer';
  readonly annotations?: MCPToolAnnotations;
  readonly rawTool?: Pick<MCPToolDefinition, 'inputSchema' | '_meta'>;
  readonly cwd?: () => string | undefined;
  readonly runtime?: () => IAgentRuntimeService | undefined;
  readonly workspace?: () => ISessionWorkspaceContext | undefined;
  readonly serverName?: string;
  readonly sessionId?: string;
  readonly agentId?: string;
  readonly subagentDefault?: 'opt-in';
  readonly onUnauthorized?: (error: unknown, client: MCPClient) => Promise<boolean>;
  readonly fetch?: McpOutputOptions['fetch'];
  readonly resourceLinkMaxBytes?: number;
  readonly resourceLinkDownloadTimeoutMs?: number;
  readonly fileUploadMaxBytes?: number;
  readonly fileUploadPollIntervalMs?: number;
  readonly fileUploadPollTimeoutMs?: number;
  readonly fileUploadPutTimeoutMs?: number;
}

interface AdmittedFilePlan {
  readonly resolvedPaths: ReadonlyMap<string, string>;
  readonly accesses: readonly ToolFileAccess[];
  readonly runtimeCheck?: {
    readonly runtime: IAgentRuntimeService;
    readonly generation: string;
    readonly pathOptions: ResolvePathAccessPathOptions;
    readonly targets: readonly { readonly key: string; readonly rawPath: string; readonly path: string }[];
  };
}

interface ClosableOpenAiFileReader extends OpenAiFileReader {
  close(): Promise<void>;
}

function isEisdirError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'EISDIR'
  );
}

function createPinnedLocalFileReader(): ClosableOpenAiFileReader {
  const handles = new Map<string, { readonly handle: FileHandle; readonly isFile: boolean; readonly size: number }>();

  return {
    async stat(path: string) {
      const existing = handles.get(path);
      if (existing !== undefined) {
        return { isFile: existing.isFile, size: existing.size };
      }
      let handle: FileHandle;
      try {
        handle = await open(path, 'r');
      } catch (error) {
        if (isEisdirError(error)) {
          return { isFile: false, size: 0 };
        }
        throw error;
      }
      try {
        const info = await handle.stat();
        const isFile = info.isFile();
        if (!isFile) {
          await handle.close().catch(() => undefined);
          return { isFile: false, size: info.size };
        }
        handles.set(path, { handle, isFile: true, size: info.size });
        return { isFile: true, size: info.size };
      } catch (error) {
        await handle.close().catch(() => undefined);
        throw error;
      }
    },
    openStream(path: string, size: number) {
      const entry = handles.get(path);
      if (entry === undefined) {
        throw new OpenAiFileUploadError(
          `Approved file handle is not available for ${path}. Retry the tool call.`,
          { stage: 'validate' },
        );
      }
      const generate = async function* (): AsyncGenerator<Uint8Array> {
        if (size === 0) return;
        let offset = 0;
        while (offset < size) {
          const toRead = Math.min(RUNTIME_STREAM_CHUNK_BYTES, size - offset);
          const buffer = Buffer.allocUnsafe(toRead);
          const { bytesRead } = await entry.handle.read(buffer, 0, toRead, offset);
          if (bytesRead === 0) break;
          offset += bytesRead;
          yield bytesRead === toRead ? buffer : buffer.subarray(0, bytesRead);
        }
      };
      return Readable.from(generate());
    },
    async close() {
      const toClose = [...handles.values()];
      handles.clear();
      await Promise.allSettled(toClose.map((entry) => entry.handle.close()));
    },
  };
}

function createRuntimeFileReader(
  fs: IHostFileSystem,
  runtimeId: string,
  verifyTarget?: (resolvedPath: string) => Promise<void>,
): ClosableOpenAiFileReader {
  if (runtimeId === 'local' && fs instanceof HostFileSystem) {
    return createPinnedLocalFileReader();
  }
  return {
    async stat(path: string) {
      await verifyTarget?.(path);
      const info = await fs.stat(path);
      return { isFile: info.isFile, size: info.size };
    },
    async openStream(path: string, size: number) {
      await verifyTarget?.(path);
      const generate = async function* (): AsyncGenerator<Uint8Array> {
        if (size === 0) return;
        let offset = 0;
        while (offset < size) {
          await verifyTarget?.(path);
          const remaining = size - offset;
          const chunk = await fs.readBytes(path, Math.min(RUNTIME_STREAM_CHUNK_BYTES, remaining), offset);
          if (chunk.byteLength === 0) break;
          offset += chunk.byteLength;
          yield chunk;
        }
      };
      return Readable.from(generate());
    },
    async close() {},
  };
}

function sameAuthorizedPath(left: string, right: string, pathClass: 'posix' | 'win32'): boolean {
  return pathClass === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function resolveMcpAffinityId(
  client: MCPClient,
  options: Pick<McpToolOptions, 'sessionId' | 'agentId'>,
): string | undefined {
  const scope = client.getAffinityScope?.();
  if (scope === undefined) return undefined;
  const sessionId = options.sessionId?.trim();
  if (sessionId === undefined || sessionId.length === 0) return undefined;
  if (scope === 'session') return sessionId;
  const agentId = options.agentId?.trim();
  return `${sessionId}:${agentId !== undefined && agentId.length > 0 ? agentId : 'main'}`;
}

async function resolveFileAccessPlan(
  qualifiedName: string,
  targets: readonly OpenAiFileParamTarget[],
  options: McpToolOptions,
): Promise<{ readonly ok: true; readonly plan: AdmittedFilePlan } | { readonly ok: false; readonly message: string }> {
  for (const target of targets) {
    if (target.rawPath.trim().length === 0) {
      return {
        ok: false,
        message: `Parameter "${target.fieldName}" for tool "${qualifiedName}" must be a non-empty local file path`,
      };
    }
  }

  const runtime = options.runtime?.();
  const workspaceCtx = options.workspace?.();
  const fallbackCwd = options.cwd?.();
  const runtimeRoots =
    runtime === undefined
      ? undefined
      : workspaceCtx !== undefined
        ? inspectAgentWorkspaceRoots(runtime, workspaceCtx)
        : (runtime.workspaceRoots?.() ??
          (fallbackCwd !== undefined && fallbackCwd.length > 0 ? { workDir: fallbackCwd } : undefined));
  if (runtime !== undefined && runtimeRoots !== undefined) {
    const inspected = inspectAgentRuntime(runtime);
    const generation = inspected.identity.generation;
    const view = new RuntimeWorkspaceView(inspected, runtimeRoots);
    const workspace: WorkspaceConfig = {
      workspaceDir: view.workDir,
      additionalDirs: view.additionalDirs,
    };
    const env = { _serviceBrand: undefined, ...inspected.environment, ready: Promise.resolve() };
    const pathOptions: ResolvePathAccessPathOptions = {
      env,
      workspace,
      operation: 'read',
      shellPathBridge: runtimeShellPathBridge(inspected),
    };
    const lease = runtime.acquire(['fs']);
    const resolvedPaths = new Map<string, string>();
    const accesses: ToolFileAccess[] = [];
    const admittedTargets: { readonly key: string; readonly rawPath: string; readonly path: string }[] = [];
    try {
      if (lease.runtime.identity.generation !== generation) {
        return { ok: false, message: 'Runtime changed before file admission. Retry the tool call.' };
      }
      const fs = lease.runtime.fs;
      if (fs === undefined) {
        return { ok: false, message: 'Filesystem access is unavailable on the current runtime.' };
      }
      for (const target of targets) {
        const trimmed = target.rawPath.trim();
        let admitted;
        try {
          admitted = await resolveRealPathAccess(trimmed, pathOptions, fs);
        } catch (error) {
          if (error instanceof PathSecurityError) {
            return { ok: false, message: error.message };
          }
          throw error;
        }
        resolvedPaths.set(target.key, admitted.path);
        admittedTargets.push({ key: target.key, rawPath: trimmed, path: admitted.path });
        accesses.push({
          kind: 'file',
          operation: 'read',
          path: admitted.path,
          implicitExternal:
            admitted.implicitExternal === true ||
            (inspected.identity.runtimeId.startsWith('ssh:') && admitted.outsideWorkspace),
        });
      }
    } finally {
      lease.dispose();
    }
    return {
      ok: true,
      plan: {
        resolvedPaths,
        accesses,
        runtimeCheck: {
          runtime,
          generation,
          pathOptions,
          targets: admittedTargets,
        },
      },
    };
  }

  const baseCwd = options.cwd?.() ?? process.cwd();
  const resolvedPaths = new Map<string, string>();
  const accesses: ToolFileAccess[] = [];
  for (const target of targets) {
    const trimmed = target.rawPath.trim();
    const lexical = isAbsolute(trimmed) ? trimmed : resolve(baseCwd, trimmed);
    let canonical = lexical;
    try {
      canonical = await realpath(lexical);
    } catch {
      canonical = lexical;
    }
    resolvedPaths.set(target.key, canonical);
    accesses.push({
      kind: 'file',
      operation: 'read',
      path: canonical,
      implicitExternal: false,
    });
  }
  return {
    ok: true,
    plan: { resolvedPaths, accesses },
  };
}

export function createMcpTool(
  qualifiedName: string,
  tool: KosongTool,
  client: MCPClient,
  options: McpToolOptions = {},
): ExecutableTool {
  const openAiFileParams =
    options.rawTool === undefined
      ? undefined
      : parseOpenAiFileParams(options.rawTool.inputSchema, options.rawTool._meta);
  const callTool = async (
    activeClient: MCPClient,
    args: unknown,
    context: Pick<ExecutableToolContext, 'signal' | 'turnId' | 'toolCallId'>,
    plan: AdmittedFilePlan | undefined,
    preparedByClient?: WeakMap<MCPClient, Record<string, unknown>>,
  ) => {
    const affinityScope = activeClient.getAffinityScope?.();
    const affinityId = resolveMcpAffinityId(activeClient, options);
    let callArgs = preparedByClient?.get(activeClient);
    if (callArgs === undefined) {
      const baseArgs = (args ?? {}) as Record<string, unknown>;
      if (openAiFileParams !== undefined && openAiFileParams.size > 0) {
        if (plan?.runtimeCheck !== undefined) {
          const check = plan.runtimeCheck;
          const lease = check.runtime.acquire(['fs']);
          try {
            if (lease.runtime.identity.generation !== check.generation) {
              throw new OpenAiFileUploadError(
                'Runtime changed after file admission. Retry the tool call.',
                { stage: 'validate' },
              );
            }
            const fs = lease.runtime.fs;
            if (fs === undefined) {
              throw new OpenAiFileUploadError(
                'Filesystem access is unavailable on the current runtime.',
                { stage: 'validate' },
              );
            }
            const targetsByPath = new Map<string, readonly { readonly rawPath: string; readonly path: string }[]>();
            for (const target of check.targets) {
              const list = targetsByPath.get(target.path);
              targetsByPath.set(
                target.path,
                list === undefined
                  ? [{ rawPath: target.rawPath, path: target.path }]
                  : [...list, { rawPath: target.rawPath, path: target.path }],
              );
            }
            const verifyAdmittedTargets = async (
              targetsToCheck: readonly { readonly rawPath: string; readonly path: string }[],
            ): Promise<void> => {
              if (lease.runtime.identity.generation !== check.generation) {
                throw new OpenAiFileUploadError(
                  'Runtime changed after file admission. Retry the tool call.',
                  { stage: 'validate' },
                );
              }
              const currentFs = lease.runtime.fs;
              if (currentFs === undefined) {
                throw new OpenAiFileUploadError(
                  'Filesystem access is unavailable on the current runtime.',
                  { stage: 'validate' },
                );
              }
              for (const target of targetsToCheck) {
                let actual: string;
                try {
                  actual = await resolveRealPathAccessPath(target.rawPath, check.pathOptions, currentFs);
                } catch (error) {
                  throw new OpenAiFileUploadError(
                    error instanceof Error ? error.message : String(error),
                    { cause: error, stage: 'validate' },
                  );
                }
                if (!sameAuthorizedPath(actual, target.path, check.pathOptions.env.pathClass)) {
                  throw new OpenAiFileUploadError(
                    `File path target changed after approval (${target.rawPath}). Retry the tool call.`,
                    { stage: 'validate' },
                  );
                }
              }
            };
            await verifyAdmittedTargets(check.targets);
            const reader = createRuntimeFileReader(
              fs,
              lease.runtime.identity.runtimeId,
              async (resolvedPath) => {
                const matched = targetsByPath.get(resolvedPath);
                if (matched !== undefined) {
                  await verifyAdmittedTargets(matched);
                }
              },
            );
            try {
              callArgs = await rewriteOpenAiFileParamArguments({
                toolName: qualifiedName,
                args: baseArgs,
                descriptors: openAiFileParams,
                client: activeClient,
                affinityId,
                cwd: options.cwd?.(),
                signal: context.signal,
                maxBytes: options.fileUploadMaxBytes,
                pollIntervalMs: options.fileUploadPollIntervalMs,
                pollTimeoutMs: options.fileUploadPollTimeoutMs,
                putTimeoutMs: options.fileUploadPutTimeoutMs,
                fileReader: reader,
                resolvedPaths: plan.resolvedPaths,
              });
            } finally {
              await reader.close();
            }
          } finally {
            lease.dispose();
          }
        } else {
          const reader = createPinnedLocalFileReader();
          try {
            callArgs = await rewriteOpenAiFileParamArguments({
              toolName: qualifiedName,
              args: baseArgs,
              descriptors: openAiFileParams,
              client: activeClient,
              affinityId,
              cwd: options.cwd?.(),
              signal: context.signal,
              maxBytes: options.fileUploadMaxBytes,
              pollIntervalMs: options.fileUploadPollIntervalMs,
              pollTimeoutMs: options.fileUploadPollTimeoutMs,
              putTimeoutMs: options.fileUploadPutTimeoutMs,
              fileReader: reader,
              resolvedPaths: plan?.resolvedPaths,
            });
          } finally {
            await reader.close();
          }
        }
      } else {
        callArgs = baseArgs;
      }
      preparedByClient?.set(activeClient, callArgs);
    }
    if (affinityScope !== undefined) {
      return activeClient.callTool(
        tool.name,
        callArgs,
        context.signal,
        affinityId !== undefined ? { affinityId } : undefined,
      );
    }
    const kikiMeta: Record<string, unknown> = {
      turn_id: context.turnId,
      tool_call_id: context.toolCallId,
    };
    if (options.sessionId !== undefined) kikiMeta['session_id'] = options.sessionId;
    if (options.agentId !== undefined) kikiMeta['agent_id'] = options.agentId;
    return activeClient.callTool(
      tool.name,
      callArgs,
      context.signal,
      { meta: { kiki: kikiMeta } },
    );
  };

  const buildExecution = (args: unknown, plan?: AdmittedFilePlan): ToolExecution => ({
    approvalRule: qualifiedName,
    ...(plan !== undefined && plan.accesses.length > 0 ? { accesses: plan.accesses } : {}),
    execute: async (context) => {
      if (options.isRemoved?.() === true) {
        return {
          output:
            `MCP server for tool "${qualifiedName}" has been removed ` +
            `(plugin uninstalled or config deleted). Do not call this tool again.`,
          isError: true,
        };
      }
      const lease = await options.admitCall?.();
      if (options.admitCall !== undefined && lease === undefined) {
        const reason = options.unavailableReason?.();
        if (reason !== undefined) return { isError: true, output: reason };
        return { isError: true, output: `MCP tool "${qualifiedName}" is no longer available in this workspace. Refresh the tool list before calling it again.` };
      }
      try {
        const preparedByClient = new WeakMap<MCPClient, Record<string, unknown>>();
        const invoke = (
          activeClient: MCPClient,
          callArgs: unknown,
          callContext: Pick<ExecutableToolContext, 'signal' | 'turnId' | 'toolCallId'>,
        ) => callTool(activeClient, callArgs, callContext, plan, preparedByClient);
        let result;
        try {
          result = await invoke(client, args, context);
        } catch (error) {
          if (error instanceof OpenAiFileUploadError) {
            if (
              error.status === 401 &&
              (error.stage === 'create' || error.stage === 'finalize')
            ) {
              await throwIfUnauthorized(options, qualifiedName, error, client, context.signal);
            }
            return { isError: true, output: error.message };
          }
          await throwIfUnauthorized(options, qualifiedName, error, client, context.signal);
          if (isMcpHttpResponseError(error)) {
            return {
              isError: true,
              output: formatMcpHttpResponseErrorMessage(error, `MCP tool "${qualifiedName}"`),
            };
          }
          try {
            result = await retryAfterReconnect(error, client, args, context, options, invoke, qualifiedName);
          } catch (retryError) {
            if (retryError instanceof OpenAiFileUploadError) {
              if (
                retryError.status === 401 &&
                (retryError.stage === 'create' || retryError.stage === 'finalize')
              ) {
                await throwIfUnauthorized(options, qualifiedName, retryError, client, context.signal);
              }
              return { isError: true, output: retryError.message };
            }
            if (isMcpHttpResponseError(retryError)) {
              return {
                isError: true,
                output: formatMcpHttpResponseErrorMessage(retryError, `MCP tool "${qualifiedName}"`),
              };
            }
            throw retryError;
          }
        }
        return await mcpResultToExecutableOutput(result, qualifiedName, {
          signal: context.signal,
          attachmentStore: options.attachmentStore?.(),
          originalsDir: options.originalsDir,
          telemetry: options.telemetry,
          providerType: options.providerType?.(),
          preserveStructuredContent: options.computerControl,
          fetch: options.fetch,
          resourceLinkMaxBytes: options.resourceLinkMaxBytes,
          resourceLinkDownloadTimeoutMs: options.resourceLinkDownloadTimeoutMs,
        });
      } finally {
        lease?.release();
      }
    },
  });

  return {
    name: qualifiedName,
    foregroundPolicy: 'bounded_io',
    get description() {
      return options.computerControl === true
        ? computerToolDescription(tool.name, tool.description, options.computerUsagePreference?.())
        : tool.description;
    },
    subagentDefault: options.computerControl === true || options.subagentDefault === 'opt-in' ? 'opt-in' : undefined,
    parameters: tool.parameters,
    resolveExecution: (args) => {
      if (openAiFileParams === undefined || openAiFileParams.size === 0) {
        return buildExecution(args);
      }
      const baseArgs = (typeof args === 'object' && args !== null && !Array.isArray(args)
        ? args
        : {}) as Record<string, unknown>;
      const targets = collectOpenAiFileParamTargets(baseArgs, openAiFileParams);
      if (targets.length === 0) {
        return buildExecution(args);
      }
      return (async (): Promise<ToolExecution> => {
        const uploadContext = await client.getFileUploadContext?.();
        if (uploadContext === undefined) {
          return buildExecution(args);
        }
        const resolved = await resolveFileAccessPlan(qualifiedName, targets, options);
        if (!resolved.ok) {
          return { isError: true, output: resolved.message };
        }
        return buildExecution(args, resolved.plan);
      })();
    },
  };
}

async function throwIfUnauthorized(
  options: McpToolOptions,
  qualifiedName: string,
  error: unknown,
  client: MCPClient,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted || isAbortError(error)) return;
  if ((await options.onUnauthorized?.(error, client)) !== true) return;
  const serverName = options.serverName ?? qualifiedName;
  throw new Error2(
    ErrorCodes.MCP_OAUTH_FAILED,
    `MCP server "${serverName}" rejected the call with 401 Unauthorized and is now ` +
      `marked needs-auth. Authenticate the MCP server, then retry the original call.`,
    { cause: error },
  );
}

async function retryAfterReconnect(
  error: unknown,
  client: MCPClient,
  args: unknown,
  context: Pick<ExecutableToolContext, 'signal' | 'onUpdate' | 'turnId' | 'toolCallId'>,
  options: McpToolOptions,
  callTool: (client: MCPClient, args: unknown, context: Pick<ExecutableToolContext, 'signal' | 'turnId' | 'toolCallId'>) => Promise<MCPToolResult>,
  qualifiedName: string,
): Promise<MCPToolResult> {
  const reconnect = options.reconnect;
  const isUnrecoverable = (e: unknown): boolean =>
    context.signal.aborted ||
    isAbortError(e) ||
    e instanceof OpenAiFileUploadError ||
    !isMcpTransportFailure(e) ||
    isMcpMalformedResultError(e);
  if (reconnect === undefined || isUnrecoverable(error)) {
    throw error;
  }
  if (options.computerControl === true) {
    throw new Error2(
      ErrorCodes.MCP_COMPUTER_OUTCOME_UNKNOWN,
      `${toErrorMessage(error)}. Computer action outcome is unknown; the call was not replayed. Reconnect and observe before a new action.`,
      { cause: error },
    );
  }

  const replaySafe = isMcpToolReplaySafe(options.annotations);
  const throwUnknownOutcome = (cause: unknown): never => {
    throw new Error(
      `${toErrorMessage(cause)}. MCP tool call outcome is unknown; the call was not replayed to avoid repeating side effects. Observe current state before deciding whether to retry.`,
      { cause },
    );
  };
  if (!replaySafe && !isMcpNotSentTransportError(error)) {
    throwUnknownOutcome(error);
  }

  let failure = error;
  if (!isMcpConnectionClosedError(failure)) {
    const alive = await probeMcpLiveness(client, context.signal);
    context.signal.throwIfAborted();
    if (alive) {
      try {
        return await callTool(client, args, context);
      } catch (retryError) {
        await throwIfUnauthorized(options, qualifiedName, retryError, client, context.signal);
        if (isUnrecoverable(retryError)) {
          throw retryError;
        }
        if (!replaySafe && !isMcpNotSentTransportError(retryError)) {
          throwUnknownOutcome(retryError);
        }
        failure = retryError;
      }
    }
  }

  context.onUpdate?.({ kind: 'status', text: 'MCP connection lost — reconnecting…' });
  let freshClient: MCPClient | undefined;
  try {
    freshClient = await reconnect(context.signal);
  } catch (reconnectError) {
    if (context.signal.aborted || isAbortError(reconnectError)) {
      throw reconnectError;
    }
    throw new Error2(
      ErrorCodes.MCP_STARTUP_FAILED,
      `${toErrorMessage(failure)} (reconnecting the MCP server also failed: ${toErrorMessage(reconnectError)})`,
      { cause: reconnectError },
    );
  }
  if (freshClient === undefined) {
    throw failure;
  }
  try {
    return await callTool(freshClient, args, context);
  } catch (finalError) {
    await throwIfUnauthorized(options, qualifiedName, finalError, freshClient, context.signal);
    throw finalError;
  }
}
