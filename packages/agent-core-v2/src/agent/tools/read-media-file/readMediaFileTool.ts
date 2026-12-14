import { onUnexpectedError } from '#/_base/errors/unexpectedError';
import type { ModelCapability } from '#/kosong/contract/capability';
import type { ResolvedImagePolicy } from '#/kosong/provider/providerImagePolicy';
import type { ContentPart } from '#/kosong/contract/message';
import { VideoUploadUnsupportedError } from '#/kosong/contract/errors';
import { inlineVideoPart, isVideoUploadAuthError } from '#/agent/media/videoUpload';
import { compressAudioForModel, compressVideoForModel, resolveAvInlineByteBudgetForMime } from '#/agent/media/av-compress';
import type { IAgentBlobService } from '#/agent/blob/agentBlobService';
import {
  HOST_PINNED_MIN_BYTES,
  formatHostPinnedUrl,
} from '#/agent/media/hostPinnedMedia';
import type { ImageDeliveryLimits } from '#/agent/media/imageConfigBridge';
import type { ITelemetryService } from '#/app/telemetry/telemetry';
import type { ICpuWorkerService } from '#/app/cpuWorker/cpuWorkerService';

import type { IHostFileSystem } from '#/os/interface/hostFileSystem';
import { RuntimeWorkspaceView, runtimeShellPathBridge } from '#/runtime/runtimeWorkspaceView';
import { acquireToolRuntime, prepareToolRuntime, resolveSshToolTarget, tagSshResult, toolApprovalRule, hostToolParameters } from '#/agent/tools/os/sshToolTarget';
import type { HostEnvironmentInfo } from '#/os/interface/hostEnvironment';
import { inspectAgentWorkspaceRoots, type IAgentRuntimeService } from '#/agent/runtimeBinding/agentRuntime';
import {
  ToolAccesses,
  type AgentTool,
  type ExecutableToolResult,
  type ToolExecution,
} from '#/tool/toolContract';
import { resolveRealPathAccess, resolveRealPathAccessPath, withDefinitionReadRoots, type WorkspaceConfig } from '#/tool/path-access';
import {
  MEDIA_SNIFF_BYTES,
  detectFileType,
  sniffImageDimensions,
} from '#/agent/media/file-type';
import { validateMediaBytesIntegrity, validateMediaFileIntegrity } from '#/agent/media/mediaIntegrity';
import {
  IMAGE_BYTE_BUDGET,
  MAX_IMAGE_DECODE_BYTES,
  compressImageForModel,
  cropImageForModel,
  formatByteSize,
  resolveMaxImageEdgePx,
  resolveReadImageByteBudget,
  type ImageCompressionTelemetry,
  type ImageCropRegion,
} from '#/agent/media/image-compress';
import {
  buildImageConversionGuidance,
  isModelAcceptedImageMime,
} from '#/agent/media/image-format-policy';
import { matchesPathRuleSubject } from '#/tool/rule-match';
import { renderPrompt } from '@kiki/agent-profiles/renderPrompt';
import { parseMediaBlobRef } from '#/agent/media/mediaRef';
import {
  MAX_MEDIA_BYTES,
  MAX_MEDIA_MEGABYTES,
  ReadMediaFileInputSchema,
  type ReadMediaFileInput,
  type VideoUploader,
} from './read-media-file';
import readMediaDescriptionHead from './read-media.md?raw';

function formatMediaKinds(kinds: readonly string[], conjunction: 'and' | 'or'): string {
  if (kinds.length <= 1) return kinds[0] ?? '';
  if (kinds.length === 2) return `${kinds[0]} ${conjunction} ${kinds[1]}`;
  return `${kinds.slice(0, -1).join(', ')}, ${conjunction} ${kinds.at(-1)}`;
}

function buildDescription(capabilities: ModelCapability): string {
  const head = renderPrompt(readMediaDescriptionHead, { MAX_MEDIA_MEGABYTES });
  const supported: string[] = [];
  const unsupported: string[] = [];
  for (const [enabled, label] of [
    [capabilities.image_in, 'image'],
    [capabilities.video_in, 'video'],
    [capabilities.audio_in, 'audio'],
  ] as const) {
    (enabled ? supported : unsupported).push(label);
  }
  if (supported.length === 0) {
    return `${head}\n- The current model does not support image, video, or audio input.`;
  }
  const lines = [
    head,
    `- This tool supports ${formatMediaKinds(supported, 'and')} files for the current model.`,
  ];
  if (unsupported.length > 0) {
    const prefix = formatMediaKinds(unsupported, 'and');
    lines.push(
      `- ${prefix[0]!.toUpperCase()}${prefix.slice(1)} files are not supported by the current model.`,
    );
  }
  return lines.join('\n');
}

function imageOutputMimes(policy: ResolvedImagePolicy | undefined): ReadonlySet<string> | undefined {
  if (policy === undefined) return undefined;
  if (policy.convertUnsupported === 'png') return new Set(['image/png']);
  if (policy.convertUnsupported === 'jpeg') return new Set(['image/jpeg']);
  const outputs = new Set<string>();
  if (policy.acceptedTypes.has('image/png')) outputs.add('image/png');
  if (policy.acceptedTypes.has('image/jpeg')) outputs.add('image/jpeg');
  return outputs;
}

interface ImageDelivery {
  readonly kind: 'untouched' | 'downsampled' | 'crop' | 'full';
  readonly width: number;
  readonly height: number;
  readonly byteLength: number;
  readonly mimeType: string;
  readonly region?: ImageCropRegion;
  readonly resized?: boolean;
}

interface AvDelivery {
  readonly kind: 'untouched' | 'compressed' | 'full' | 'host_pinned';
  readonly byteLength: number;
  readonly mimeType: string;
}

function buildMediaNote(input: {
  readonly kind: 'image' | 'video' | 'audio';
  readonly mimeType: string;
  readonly byteSize: number;
  readonly dimensions: { readonly width: number; readonly height: number } | null;
  readonly delivery?: ImageDelivery;
  readonly avDelivery?: AvDelivery;
}): string {
  const parts: string[] = [
    `Read ${input.kind} file.`,
    `Mime type: ${input.mimeType}.`,
    `Size: ${String(input.byteSize)} bytes.`,
  ];
  if (input.kind === 'image' && input.dimensions) {
    parts.push(
      `Original dimensions: ${String(input.dimensions.width)}x${String(input.dimensions.height)} pixels.`,
    );
  }
  const delivery = input.delivery;
  if (delivery?.kind === 'downsampled') {
    parts.push(
      `The attached image was downsampled to ${String(delivery.width)}x${String(delivery.height)} pixels ` +
        `(${delivery.mimeType}, ${formatByteSize(delivery.byteLength)}) to fit model limits; ` +
        'fine detail may be lost.',
      'To inspect fine detail, call ReadMediaFile again with the region parameter ' +
        '(original-image pixel coordinates) to view a crop at full fidelity.',
    );
  } else if (delivery?.kind === 'crop' && delivery.region) {
    const { x, y, width, height } = delivery.region;
    parts.push(
      `Showing region (x=${String(x)}, y=${String(y)}, width=${String(width)}, height=${String(height)}) ` +
        `of the original image${
          delivery.resized === true
            ? `, downsampled to ${String(delivery.width)}x${String(delivery.height)} pixels`
            : ' at native resolution'
        }.`,
      'To output coordinates in original-image pixels, locate them within this crop and add ' +
        `the region offset (x=${String(x)}, y=${String(y)}).`,
    );
  } else if (delivery?.kind === 'full') {
    parts.push('Shown at native resolution; no downscaling applied.');
  }
  const avDelivery = input.avDelivery;
  if (avDelivery?.kind === 'compressed') {
    parts.push(
      `The attached ${input.kind} was pre-compressed to ${avDelivery.mimeType} (${formatByteSize(avDelivery.byteLength)}) ` +
        'to fit inline payload limits. Call ReadMediaFile again with full_resolution=true if you need the original uncompressed bytes.',
    );
  } else if (avDelivery?.kind === 'full') {
    parts.push('Sent at original quality; local pre-compression skipped.');
  } else if (avDelivery?.kind === 'host_pinned') {
    parts.push('Referenced via non-archived host-pinned handle; becomes unavailable if the source file changes or is deleted.');
  }
  if (input.kind === 'image' && input.dimensions && delivery?.kind !== 'crop') {
    parts.push(
      'If you need to output coordinates, output relative coordinates first ' +
        'and compute absolute coordinates using the original image size.',
    );
  }
  return `<system>${parts.join(' ')}</system>`;
}

function buildImageDeliveryLimitError(input: {
  readonly finalBytes: number;
  readonly readByteBudget: number;
  readonly maxEdge: number;
}): string {
  return (
    `Image is too large to send safely after compression (${String(input.finalBytes)} bytes; ` +
    `limit ${String(input.readByteBudget)} bytes and ${String(input.maxEdge)}px on the longest edge). ` +
    'The original image was not sent to the model. Do not retry the same file unchanged. ' +
    'Use Bash or an available image-processing tool to create a smaller copy within both limits, ' +
    'then call ReadMediaFile on the smaller copy.'
  );
}

function buildImageDecodeLimitError(finalBytes: number): string {
  return (
    `Image is too large to process safely for region or full_resolution (${String(finalBytes)} bytes; ` +
    `safe decode limit ${String(MAX_IMAGE_DECODE_BYTES)} bytes). ` +
    'The original image was not sent to the model. Do not retry the same file unchanged. ' +
    'Use Bash or an available image-processing tool to create a smaller copy or crop the needed ' +
    'region into a separate image, then call ReadMediaFile on the resulting file.'
  );
}

function buildFullResolutionLimitError(path: string, finalBytes: number): string {
  return (
    `"${path}" is ${String(finalBytes)} bytes (${formatByteSize(finalBytes)}), ` +
    `over the ${String(IMAGE_BYTE_BUDGET)}-byte (${formatByteSize(IMAGE_BYTE_BUDGET)}) ` +
    'per-image limit, so full_resolution cannot be honored. ' +
    'Use region to view a crop at full fidelity instead.'
  );
}

function shouldSurfaceVideoUploadError(error: unknown, inlineVideoSupported: boolean): boolean {
  if (error instanceof VideoUploadUnsupportedError) return !inlineVideoSupported;
  return isVideoUploadAuthError(error);
}

const SMALL_MEDIA_READ_BYTES = 256 * 1024;

async function withSignal<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return promise;
  if (signal.aborted) {
    throw signal.reason ?? new DOMException('Aborted', 'AbortError');
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

export class ReadMediaFileTool implements AgentTool<ReadMediaFileInput> {
  declare readonly _serviceBrand: undefined;
  readonly name = 'ReadMediaFile' as const;
  readonly foregroundPolicy = 'bounded_io' as const;
  readonly description: string;
  get parameters(): Record<string, unknown> {
    return hostToolParameters(ReadMediaFileInputSchema, this.runtime.nativeSshEnabled?.() === true);
  }
  private readonly compressTelemetry: ImageCompressionTelemetry | undefined;
  private readonly inlineVideoSupported: boolean;
  constructor(
    private readonly runtime: IAgentRuntimeService,
    private readonly workspace: WorkspaceConfig,
    private readonly capabilities: ModelCapability,
    private readonly videoUploader?: VideoUploader,
    telemetry?: ITelemetryService,
    inlineVideoSupported?: boolean,
    private readonly providerType?: string,
    private readonly imagePolicy?: ResolvedImagePolicy,
    private readonly cpuWorker?: ICpuWorkerService,
    private readonly imageLimits?: ImageDeliveryLimits,
    private readonly blobService?: IAgentBlobService,
    private readonly agentId?: string,
  ) {
    this.description = buildDescription(capabilities);
    this.compressTelemetry =
      telemetry === undefined ? undefined : { client: telemetry, source: 'read_media' };
    this.inlineVideoSupported = inlineVideoSupported ?? false;
  }

  private async videoContentPart(
    data: Buffer,
    mimeType: string,
    safePath: string,
    fullResolution: boolean,
    signal: AbortSignal | undefined,
  ): Promise<{ readonly part: ContentPart; readonly avDelivery?: AvDelivery }> {
    if (this.videoUploader !== undefined) {
      try {
        const uploadInput = {
          data,
          mimeType,
          filename: safePath.split(/[\\/]/).at(-1),
        };
        const part =
          signal === undefined
            ? await this.videoUploader(uploadInput)
            : await this.videoUploader(uploadInput, { signal });
        return { part };
      } catch (error) {
        if (signal?.aborted === true) throw error;
        if (shouldSurfaceVideoUploadError(error, this.inlineVideoSupported)) throw error;
      }
    }
    if (fullResolution) {
      return {
        part: inlineVideoPart(data, mimeType, { size: data.length }),
        avDelivery: { kind: 'full', byteLength: data.length, mimeType },
      };
    }
    const compressed = await compressVideoForModel(data, mimeType, { signal });
    if (compressed.changed && !validateMediaBytesIntegrity(compressed.data, compressed.mimeType).valid) {
      return {
        part: inlineVideoPart(data, mimeType, {
          size: data.length,
          durationSeconds: compressed.durationSeconds,
        }),
        avDelivery: {
          kind: 'untouched',
          byteLength: data.length,
          mimeType,
        },
      };
    }
    return {
      part: inlineVideoPart(compressed.data, compressed.mimeType, {
        size: compressed.finalByteLength,
        durationSeconds: compressed.durationSeconds,
      }),
      avDelivery: {
        kind: compressed.changed ? 'compressed' : 'untouched',
        byteLength: compressed.finalByteLength,
        mimeType: compressed.mimeType,
      },
    };
  }

  async resolveExecution(args: ReadMediaFileInput): Promise<ToolExecution> {
    if (!args.path) {
      return { isError: true, output: 'File path cannot be empty.' };
    }
    const target = resolveSshToolTarget(args.host, args.path);
    args = { ...args, path: target.path ?? args.path };
    const inspected = await prepareToolRuntime(this.runtime, target.host);
    const generation = inspected.identity.generation;
    const env = inspected.environment;
    const view = new RuntimeWorkspaceView(inspected, inspectAgentWorkspaceRoots(this.runtime, {
      workDir: this.workspace.workspaceDir,
      additionalDirs: this.workspace.additionalDirs,
    }));
    const roots = inspected.identity.runtimeId.startsWith('ssh:') ? [] : this.workspace.definitionReadRoots ?? [];
    const workspace = withDefinitionReadRoots(
      {
        workspaceDir: view.workDir,
        additionalDirs: view.additionalDirs,
        sessionAttachmentsReadRoot: inspected.identity.runtimeId === 'local'
          ? this.workspace.sessionAttachmentsReadRoot
          : undefined,
      },
      roots, env.homeDir,
    );
    const pathOptions = { env, workspace, operation: 'read' as const, shellPathBridge: runtimeShellPathBridge(inspected) };
    const preparation = acquireToolRuntime(this.runtime, target.host, ['fs']);
    let path: string;
    let implicitExternal: boolean;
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
    return {
      accesses: ToolAccesses.readFile(path, implicitExternal),
      description: `Reading media: ${args.path}`,
      display: { kind: 'file_io', operation: 'read', path },
      approvalRule: toolApprovalRule(this.name, path, inspected, target.host),
      matchesRule: (ruleArgs) =>
        matchesPathRuleSubject(ruleArgs, path, {
          cwd: workspace.workspaceDir,
          pathClass: env.pathClass,
          homeDir: env.homeDir,
        }),
      execute: async (ctx) => {
        const signal = ctx?.signal;
        const lease = target.host === undefined
          ? this.runtime.acquire(['fs']) : acquireToolRuntime(this.runtime, target.host, ['fs']);
        try {
          if (lease.runtime.identity.generation !== generation) {
            return { isError: true, output: 'Runtime changed before execution. Retry the tool call.' };
          }
          try {
            const currentPath = await withSignal(
              resolveRealPathAccessPath(args.path, pathOptions, lease.runtime.fs!),
              signal,
            );
            if ((env.pathClass === 'win32' ? currentPath.toLowerCase() : currentPath) !==
              (env.pathClass === 'win32' ? path.toLowerCase() : path)) {
              return { isError: true, output: `File target changed after path admission: admitted "${path}", actual "${currentPath}". Use the actual absolute path or resolve a changed link first.` };
            }
          } catch (error) {
            if (signal?.aborted === true) throw error;
            return { isError: true, output: error instanceof Error ? error.message : String(error) };
          }
          return tagSshResult(
            await withSignal(
              this.execution(
                args,
                path,
                lease.runtime.fs!,
                env,
                !inspected.identity.runtimeId.startsWith('ssh:'),
                [
                  workspace.workspaceDir,
                  ...workspace.additionalDirs,
                  ...(workspace.definitionReadRoots ?? []),
                  ...(workspace.sessionAttachmentsReadRoot === undefined ? [] : [workspace.sessionAttachmentsReadRoot]),
                ],
                signal,
              ),
              signal,
            ),
            inspected,
          );
        } finally {
          lease.dispose();
        }
      },
    };
  }

  private async execution(
    args: ReadMediaFileInput,
    safePath: string,
    fs: IHostFileSystem,
    env: HostEnvironmentInfo,
    isLocalRuntime = true,
    allowedRoots: readonly string[] = [],
    signal?: AbortSignal,
  ): Promise<ExecutableToolResult> {
    if (!args.path) {
      return { isError: true, output: 'File path cannot be empty.' };
    }

    try {
      const stat = await withSignal(fs.stat(safePath), signal);
      const data = stat.size <= SMALL_MEDIA_READ_BYTES && stat.size <= MAX_MEDIA_BYTES
        ? Buffer.from(await withSignal(fs.readBytes(safePath), signal))
        : undefined;
      const header = data?.subarray(0, MEDIA_SNIFF_BYTES)
        ?? await withSignal(fs.readBytes(safePath, MEDIA_SNIFF_BYTES), signal);
      const fileType = detectFileType(safePath, header, 'media');

      if (fileType.kind === 'text') {
        return {
          isError: true,
          output: `"${args.path}" is a text file. Use Read to read text files.`,
        };
      }
      if (fileType.kind === 'unknown') {
        return {
          isError: true,
          output:
            `"${args.path}" is not a supported image, video, or audio file. ` +
            'Use Read for text files, or Bash or an MCP tool for other binary formats.',
        };
      }

      if (fileType.kind === 'image' && !this.capabilities.image_in) {
        return {
          isError: true,
          output:
            'The current model does not support image input. ' +
            'Tell the user to use a model with image input capability.',
        };
      }
      if (
        fileType.kind === 'image' &&
        !isModelAcceptedImageMime(
          fileType.mimeType,
          this.providerType,
          this.imagePolicy?.acceptedTypes,
        ) &&
        (this.imagePolicy?.convertUnsupported ?? 'off') === 'off'
      ) {
        return {
          isError: true,
          output: buildImageConversionGuidance(args.path, fileType.mimeType, env.osKind),
        };
      }
      if (fileType.kind === 'video' && !this.capabilities.video_in) {
        return {
          isError: true,
          output:
            'The current model does not support video input. ' +
            'Tell the user to use a model with video input capability.',
        };
      }
      if (fileType.kind === 'audio' && !this.capabilities.audio_in) {
        return {
          isError: true,
          output:
            'The current model does not support audio input. ' +
            'Tell the user to use a model with audio input capability.',
        };
      }

      if (stat.size === 0) {
        return { isError: true, output: `"${args.path}" is empty.` };
      }
      if (stat.size > MAX_MEDIA_BYTES) {
        return {
          isError: true,
          output:
            `"${args.path}" is ${String(stat.size)} bytes, which exceeds the ` +
            `maximum ${String(MAX_MEDIA_MEGABYTES)}MB for media files.`,
        };
      }

      if (
        (fileType.kind === 'video' || fileType.kind === 'audio') &&
        args.region !== undefined
      ) {
        return {
          isError: true,
          output: 'region applies only to image files.',
        };
      }

      if (
        fileType.kind === 'image' &&
        stat.size > MAX_IMAGE_DECODE_BYTES &&
        (args.region !== undefined || args.full_resolution === true)
      ) {
        return {
          isError: true,
          output: buildImageDecodeLimitError(stat.size),
        };
      }

      if (
        fileType.kind === 'image' &&
        args.region === undefined &&
        args.full_resolution === true &&
        stat.size > IMAGE_BYTE_BUDGET
      ) {
        return {
          isError: true,
          output: buildFullResolutionLimitError(args.path, stat.size),
        };
      }

      const imageDeliveryLimits = {
        readByteBudget: resolveReadImageByteBudget(this.imageLimits?.readByteBudget),
        maxEdge: resolveMaxImageEdgePx(this.imageLimits?.maxEdgePx),
      };
      if (
        fileType.kind === 'image' &&
        args.region === undefined &&
        args.full_resolution !== true &&
        stat.size > MAX_IMAGE_DECODE_BYTES &&
        stat.size > imageDeliveryLimits.readByteBudget
      ) {
        return {
          isError: true,
          output: buildImageDeliveryLimitError({
            finalBytes: stat.size,
            ...imageDeliveryLimits,
          }),
        };
      }

      let dimensions: { readonly width: number; readonly height: number } | null = null;
      let mediaPart: ContentPart;
      let delivery: ImageDelivery | undefined;
      let avDelivery: AvDelivery | undefined;
      if (args.pin_host_file === true && fileType.kind === 'image') {
        return {
          isError: true,
          output: 'pin_host_file applies only to unmodified local audio or video files (>= 4 MiB).',
        };
      }
      if (fileType.kind === 'video' || fileType.kind === 'audio') {
        const integrity = data !== undefined
          ? validateMediaBytesIntegrity(data, fileType.mimeType)
          : await validateMediaFileIntegrity(
              (offset, length) => fs.readBytes(safePath, length, offset),
              stat.size,
              fileType.mimeType,
            );
        if (!integrity.valid) {
          return {
            isError: true,
            output:
              `"${args.path}" is empty, truncated, or unfinalized (${integrity.reason}). ` +
              'If an encoder or writer is still producing this file, wait until it finishes before calling ReadMediaFile again.',
          };
        }
        if (args.pin_host_file === true) {
          if (!isLocalRuntime) {
            return {
              isError: true,
              output: 'pin_host_file is only supported for local files, not SSH targets. Omit pin_host_file to archive into session storage.',
            };
          }
          if (stat.size < HOST_PINNED_MIN_BYTES) {
            return {
              isError: true,
              output: `pin_host_file requires files >= ${String(HOST_PINNED_MIN_BYTES)} bytes. Omit pin_host_file to archive smaller files.`,
            };
          }
          if (this.blobService?.registerHostPinnedRef === undefined) {
            return {
              isError: true,
              output: 'pin_host_file is unavailable in this runtime context. Omit pin_host_file to archive into session storage.',
            };
          }
          const pinned = await this.blobService.registerHostPinnedRef({
            path: safePath,
            mimeType: fileType.mimeType,
            allowedRoots,
            signal,
          });
          const pinnedUrl = formatHostPinnedUrl(pinned.refId);
          mediaPart = fileType.kind === 'video'
            ? { type: 'video_url', videoUrl: { url: pinnedUrl, size: pinned.size } }
            : { type: 'audio_url', audioUrl: { url: pinnedUrl, size: pinned.size } };
          avDelivery = {
            kind: 'host_pinned',
            byteLength: pinned.size,
            mimeType: pinned.mimeType,
          };
        } else {
          const inlineBudget = resolveAvInlineByteBudgetForMime(fileType.mimeType);
          const canStreamArchiveDirectly =
            isLocalRuntime &&
            this.blobService?.offloadFile !== undefined &&
            (args.full_resolution === true ||
              stat.size <= inlineBudget ||
              (fileType.kind === 'video' && this.videoUploader !== undefined));
          if (canStreamArchiveDirectly) {
            const refUrl = await this.blobService!.offloadFile!(fileType.mimeType, safePath, { signal });
            mediaPart = fileType.kind === 'video'
              ? { type: 'video_url', videoUrl: { url: refUrl, size: stat.size } }
              : { type: 'audio_url', audioUrl: { url: refUrl, size: stat.size } };
            avDelivery = {
              kind: args.full_resolution === true ? 'full' : 'untouched',
              byteLength: stat.size,
              mimeType: fileType.mimeType,
            };
          } else {
            const mediaData = data ?? Buffer.from(await withSignal(fs.readBytes(safePath), signal));
            if (fileType.kind === 'video') {
              const videoOutcome = await this.videoContentPart(
                mediaData,
                fileType.mimeType,
                safePath,
                args.full_resolution === true,
                signal,
              );
              mediaPart = await this.maybeDehydratePart(videoOutcome.part, signal);
              avDelivery = videoOutcome.avDelivery;
            } else if (args.full_resolution === true) {
              mediaPart = await this.buildAudioPart(mediaData, fileType.mimeType, signal);
              avDelivery = {
                kind: 'full',
                byteLength: mediaData.length,
                mimeType: fileType.mimeType,
              };
            } else {
              const compressed = await compressAudioForModel(mediaData, fileType.mimeType, { byteBudget: inlineBudget, signal });
              const useCompressed =
                compressed.changed && validateMediaBytesIntegrity(compressed.data, compressed.mimeType).valid;
              const finalAudioBytes = useCompressed ? compressed.data : mediaData;
              const finalAudioMime = useCompressed ? compressed.mimeType : fileType.mimeType;
              mediaPart = await this.buildAudioPart(finalAudioBytes, finalAudioMime, signal, compressed.durationSeconds, useCompressed ? compressed.truncated : undefined);
              avDelivery = {
                kind: useCompressed ? 'compressed' : 'untouched',
                byteLength: finalAudioBytes.length,
                mimeType: finalAudioMime,
              };
            }
          }
        }
      } else {
        const mediaData = data ?? Buffer.from(await withSignal(fs.readBytes(safePath), signal));
        dimensions = sniffImageDimensions(mediaData);
        if (args.region !== undefined) {
          const outcome = await cropImageForModel(mediaData, fileType.mimeType, args.region, {
            maxEdge: imageDeliveryLimits.maxEdge,
            skipResize: args.full_resolution === true,
            telemetry: this.compressTelemetry,
            acceptedMimes: this.imagePolicy?.acceptedTypes,
            outputMimes: imageOutputMimes(this.imagePolicy),
            cpuWorker: this.cpuWorker,
            signal,
          });
          signal?.throwIfAborted();
          if (!outcome.ok) {
            return { isError: true, output: `Cannot read region from "${args.path}": ${outcome.error}` };
          }
          mediaPart = await this.buildImagePart(outcome.data, outcome.mimeType, signal);
          delivery = {
            kind: 'crop',
            width: outcome.width,
            height: outcome.height,
            byteLength: outcome.finalByteLength,
            mimeType: outcome.mimeType,
            region: outcome.region,
            resized: outcome.resized,
          };
          dimensions = { width: outcome.originalWidth, height: outcome.originalHeight };
        } else if (args.full_resolution === true) {
          if (mediaData.length > IMAGE_BYTE_BUDGET) {
            return {
              isError: true,
              output: buildFullResolutionLimitError(args.path, mediaData.length),
            };
          }
          mediaPart = await this.buildImagePart(mediaData, fileType.mimeType, signal);
          delivery = {
            kind: 'full',
            width: dimensions?.width ?? 0,
            height: dimensions?.height ?? 0,
            byteLength: mediaData.length,
            mimeType: fileType.mimeType,
          };
        } else {
          const { readByteBudget, maxEdge } = imageDeliveryLimits;
          const compressed = await compressImageForModel(mediaData, fileType.mimeType, {
            byteBudget: readByteBudget,
            maxEdge,
            telemetry: this.compressTelemetry,
            acceptedMimes: this.imagePolicy?.acceptedTypes,
            outputMimes: imageOutputMimes(this.imagePolicy),
            cpuWorker: this.cpuWorker,
            signal,
          });
          signal?.throwIfAborted();
          if (
            compressed.finalByteLength > readByteBudget ||
            Math.max(compressed.width, compressed.height) > maxEdge
          ) {
            return {
              isError: true,
              output: buildImageDeliveryLimitError({
                finalBytes: compressed.finalByteLength,
                readByteBudget,
                maxEdge,
              }),
            };
          }
          mediaPart = await this.buildImagePart(compressed.data, compressed.mimeType, signal);
          delivery = {
            kind: compressed.changed ? 'downsampled' : 'untouched',
            width: compressed.width,
            height: compressed.height,
            byteLength: compressed.finalByteLength,
            mimeType: compressed.mimeType,
          };
          if (compressed.changed) {
            dimensions = { width: compressed.originalWidth, height: compressed.originalHeight };
            const originalFileId = await this.archiveOriginalImage(mediaData, fileType.mimeType, signal);
            if (originalFileId !== undefined && mediaPart.type === 'image_url') {
              mediaPart = {
                type: 'image_url',
                imageUrl: { ...mediaPart.imageUrl, originalFileId },
              };
            }
          }
        }
      }

      const tag = fileType.kind;
      const openText = `<${tag} path="${safePath}">`;
      const closeText = `</${tag}>`;

      const note = buildMediaNote({
        kind: fileType.kind,
        mimeType: fileType.mimeType,
        byteSize: stat.size,
        dimensions,
        delivery,
        avDelivery,
      });

      const output: ContentPart[] = [
        { type: 'text', text: openText },
        mediaPart,
        { type: 'text', text: closeText },
      ];

      return { output, note, isError: false };
    } catch (error) {
      if (signal?.aborted === true) throw error;
      return {
        isError: true,
        output: `Failed to read ${args.path}: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  private async archiveOriginalImage(
    bytes: Uint8Array,
    mimeType: string,
    signal: AbortSignal | undefined,
  ): Promise<string | undefined> {
    if (this.blobService?.offloadBytes === undefined || this.agentId === undefined) return undefined;
    try {
      const refUrl = await this.blobService.offloadBytes(mimeType, bytes, { signal });
      const hash = parseMediaBlobRef(refUrl)?.hash;
      return hash === undefined ? undefined : `blobref:${this.agentId}:${hash}`;
    } catch (error) {
      signal?.throwIfAborted();
      onUnexpectedError(new Error('ReadMediaFile failed to archive the uncompressed original image', { cause: error }));
      return undefined;
    }
  }

  private async buildImagePart(
    bytes: Uint8Array,
    mimeType: string,
    signal: AbortSignal | undefined,
  ): Promise<ContentPart> {
    if (this.blobService?.offloadBytes !== undefined && bytes.byteLength >= 3072) {
      const url = await this.blobService.offloadBytes(mimeType, bytes, { signal });
      return { type: 'image_url', imageUrl: { url } };
    }
    const base64 = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
    return { type: 'image_url', imageUrl: { url: `data:${mimeType};base64,${base64}` } };
  }

  private async buildAudioPart(
    bytes: Uint8Array,
    mimeType: string,
    signal: AbortSignal | undefined,
    durationSeconds?: number,
    truncated?: boolean,
  ): Promise<ContentPart> {
    if (this.blobService?.offloadBytes !== undefined && bytes.byteLength >= 3072) {
      const url = await this.blobService.offloadBytes(mimeType, bytes, { signal });
      return {
        type: 'audio_url',
        audioUrl: { url, size: bytes.byteLength, durationSeconds, truncated },
      };
    }
    const base64 = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
    return {
      type: 'audio_url',
      audioUrl: { url: `data:${mimeType};base64,${base64}`, size: bytes.byteLength, durationSeconds, truncated },
    };
  }

  private async maybeDehydratePart(part: ContentPart, signal: AbortSignal | undefined): Promise<ContentPart> {
    if (this.blobService === undefined) return part;
    signal?.throwIfAborted();
    const offloaded = await this.blobService.offloadParts([part], { signal });
    return offloaded[0] ?? part;
  }
}
