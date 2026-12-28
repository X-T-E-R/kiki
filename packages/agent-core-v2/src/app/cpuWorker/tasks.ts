import { getHeapStatistics } from 'node:v8';
import type { MessagePort } from 'node:worker_threads';
import { workspacePathInventory, workspacePathEntry, workspacePathFilter, workspacePathFilterPacked } from '#/os/backends/node-local/workspacePathInventory';
import { executeWorkspaceTrigram, type WorkspaceTrigramOperation } from '#/os/backends/node-local/workspaceTrigramStore';
import { decodeImageVerdict } from '#/agent/media/imageDecode';
import type {
  AvatarNormalizeWorkerInput,
  ImageCompressWorkerInput,
  ImageCropWorkerInput,
  ImageDimensionsWorkerInput,
  ImageToPngWorkerInput,
} from '#/agent/media/image-compress';
import { LocalLineReader, type LineRangeOptions, type TailRangeOptions } from '#/os/backends/node-local/lineReader';
import { decodeWireInput, projectWireInput } from './wireTask';
import {
  executeWireParseJournalSlice,
  executeWireParseJournalStream,
  type WireParseJournalSliceOperation,
  type WireParseJournalStreamOperation,
} from './wireJournalTask';
import { executeWireGoalScan, type WireGoalScanOperation } from './goalScanTask';
import { parseThreadTurnRecord } from '#/app/threadCommunication/threadTurnRecord';
import { checkSqliteSuccessorReady } from '#/app/storageGovernance/sqliteSuccessorCheck';
import { readCheckpointStatesFromPath, slimColdReplayCheckpoint } from '#/session/replayCheckpointArchive';
import {
  REPLAY_ABI_VERSION,
  type ReplayCheckpointWire,
} from '#/state/replayCheckpointCodec';

export interface FileLineRangeOperation {
  readonly type: 'file.lineRange';
  readonly path: string;
  readonly options: Omit<LineRangeOptions, 'signal'>;
}

export type CpuOperation =
  | { readonly type: 'image.decode'; readonly bytes: ArrayBuffer; readonly mimeType: string }
  | ({ readonly type: 'image.compress' } & ImageCompressWorkerInput)
  | ({ readonly type: 'image.crop' } & ImageCropWorkerInput)
  | ({ readonly type: 'image.normalizeAvatar' } & AvatarNormalizeWorkerInput)
  | ({ readonly type: 'image.dimensions' } & ImageDimensionsWorkerInput)
  | ({ readonly type: 'image.toPng' } & ImageToPngWorkerInput)
  | { readonly type: 'wire.context'; readonly input: MessagePort; readonly scope: string; readonly key: string; readonly omitTranscript?: boolean }
  | WireParseJournalSliceOperation
  | WireParseJournalStreamOperation
  | { readonly type: 'wire.threadTurnRecord'; readonly input: MessagePort }
  | WireGoalScanOperation
  | { readonly type: 'checkpoint.read'; readonly path: string; readonly names: readonly string[] }
  | {
      readonly type: 'checkpoint.slim';
      readonly agentDir: string;
      readonly lightweightStateNames: readonly string[];
      readonly expectedAbi: number;
    }
  | {
      readonly type: 'storage.checkSqliteSuccessor';
      readonly homeDir: string;
      readonly successorRelativePath: string;
    }
  | FileLineRangeOperation
  | { readonly type: 'file.tailRange'; readonly path: string; readonly options: Omit<TailRangeOptions, 'signal'> }
  | { readonly type: 'workspace.pathFilter'; readonly root: string; readonly paths: readonly string[] }
  | { readonly type: 'workspace.pathFilterPacked'; readonly root: string; readonly pathsText: string }
  | { readonly type: 'workspace.path'; readonly root: string; readonly path: string }
  | { readonly type: 'workspace.paths'; readonly root: string; readonly limit: number }
  | WorkspaceTrigramOperation;

const BUILTIN_CPU_OPERATION_TYPE_MAP: Readonly<Record<CpuOperation['type'], true>> = {
  'image.decode': true,
  'image.compress': true,
  'image.crop': true,
  'image.normalizeAvatar': true,
  'image.dimensions': true,
  'image.toPng': true,
  'wire.context': true,
  'wire.parseJournalSlice': true,
  'wire.parseJournalStream': true,
  'wire.threadTurnRecord': true,
  'wire.goalScan': true,
  'checkpoint.read': true,
  'checkpoint.slim': true,
  'storage.checkSqliteSuccessor': true,
  'file.lineRange': true,
  'file.tailRange': true,
  'workspace.pathFilter': true,
  'workspace.pathFilterPacked': true,
  'workspace.path': true,
  'workspace.paths': true,
  'workspace.trigram.begin': true,
  'workspace.trigram.update': true,
  'workspace.trigram.finish': true,
  'workspace.trigram.query': true,
  'workspace.trigram.maintain': true,
};

/** Normalizes any CPU worker operation type to a formal built-in operation name or `'unknown'`. */
export function normalizeCpuOperationType(value: unknown): CpuOperation['type'] | 'unknown' {
  return typeof value === 'string' && Object.hasOwn(BUILTIN_CPU_OPERATION_TYPE_MAP, value)
    ? (value as CpuOperation['type'])
    : 'unknown';
}

const lineReader = new LocalLineReader();

async function readCheckpointStatesFromFile(
  filePath: string,
  names: readonly string[],
  signal?: AbortSignal,
): Promise<{ readonly wire: ReplayCheckpointWire; readonly states: ReadonlyMap<string, unknown> } | undefined> {
  return readCheckpointStatesFromPath(filePath, new Set(names), REPLAY_ABI_VERSION, signal);
}

/** Lightweight, privacy-safe per-operation execution telemetry captured inside the CPU worker. */
export interface CpuOperationMetrics {
  readonly type: CpuOperation['type'] | 'unknown';
  readonly wallMs: number;
  readonly cpuUserUs: number;
  readonly cpuSystemUs: number;
  readonly inputBytes: number;
  readonly heapUsedBeforeBytes: number;
  readonly heapUsedAfterBytes: number;
  readonly heapDeltaBytes: number;
  readonly outcome: 'ok' | 'cancelled' | 'error';
}

function readWorkerThreadCpuUsage(previous?: NodeJS.CpuUsage): NodeJS.CpuUsage {
  const proc = process as NodeJS.Process & {
    readonly threadCpuUsage?: (previousValue?: NodeJS.CpuUsage) => NodeJS.CpuUsage;
  };
  if (typeof proc.threadCpuUsage === 'function') {
    return proc.threadCpuUsage(previous);
  }
  return process.cpuUsage(previous);
}

function estimateOperationBytes(operation: CpuOperation): number {
  switch (operation.type) {
    case 'image.decode':
      return operation.bytes.byteLength;
    case 'image.compress':
    case 'image.crop':
    case 'image.normalizeAvatar':
    case 'image.dimensions':
    case 'image.toPng':
      return 'bytes' in operation && operation.bytes instanceof ArrayBuffer
        ? operation.bytes.byteLength
        : 'data' in operation && operation.data instanceof ArrayBuffer
          ? operation.data.byteLength
          : 0;
    case 'workspace.pathFilterPacked':
      return Buffer.byteLength(operation.pathsText, 'utf8');
    case 'workspace.pathFilter': {
      let bytes = 0;
      for (const path of operation.paths) bytes += Buffer.byteLength(path, 'utf8');
      return bytes;
    }
    case 'file.lineRange':
    case 'file.tailRange':
      return operation.options.fileSize ?? 0;
    default:
      return 0;
  }
}

async function runCpuOperation(operation: CpuOperation, signal?: AbortSignal): Promise<unknown> {
  signal?.throwIfAborted();
  switch (operation.type) {
    case 'workspace.pathFilter': return workspacePathFilter(operation.root, operation.paths, signal);
    case 'workspace.pathFilterPacked': return workspacePathFilterPacked(operation.root, operation.pathsText, signal);
    case 'workspace.path': return workspacePathEntry(operation.root, operation.path, signal);
    case 'workspace.paths': return workspacePathInventory(operation.root, operation.limit, signal);
    case 'workspace.trigram.maintain':
    case 'workspace.trigram.begin':
    case 'workspace.trigram.update':
    case 'workspace.trigram.finish':
    case 'workspace.trigram.query': return executeWorkspaceTrigram(operation, signal);
    case 'image.decode': return decodeImageVerdict(new Uint8Array(operation.bytes), operation.mimeType, signal);
    case 'image.compress': {
      const { executeImageCompress } = await import('#/agent/media/image-compress');
      signal?.throwIfAborted();
      return executeImageCompress(operation, signal);
    }
    case 'image.crop': {
      const { executeImageCrop } = await import('#/agent/media/image-compress');
      signal?.throwIfAborted();
      return executeImageCrop(operation, signal);
    }
    case 'image.normalizeAvatar': {
      const { executeAvatarNormalize } = await import('#/agent/media/image-compress');
      signal?.throwIfAborted();
      return executeAvatarNormalize(operation, signal);
    }
    case 'image.dimensions': {
      const { executeImageDimensions } = await import('#/agent/media/image-compress');
      signal?.throwIfAborted();
      return executeImageDimensions(operation, signal);
    }
    case 'image.toPng': {
      const { executeImageToPng } = await import('#/agent/media/image-compress');
      signal?.throwIfAborted();
      return executeImageToPng(operation, signal);
    }
    case 'wire.context': return projectWireInput(operation.input, operation.scope, operation.key, operation.omitTranscript === true, signal);
    case 'wire.parseJournalSlice': return executeWireParseJournalSlice(operation, signal);
    case 'wire.parseJournalStream': return executeWireParseJournalStream(operation, signal);
    case 'wire.goalScan': return executeWireGoalScan(operation, signal);
    case 'checkpoint.read': return readCheckpointStatesFromFile(operation.path, operation.names, signal);
    case 'checkpoint.slim':
      return slimColdReplayCheckpoint(
        operation.agentDir,
        new Set(operation.lightweightStateNames),
        operation.expectedAbi,
        signal,
      );
    case 'storage.checkSqliteSuccessor':
      return checkSqliteSuccessorReady(operation.homeDir, operation.successorRelativePath, signal);
    case 'wire.threadTurnRecord': {
      const chunks: string[] = [];
      for await (const chunk of decodeWireInput(operation.input, signal)) {
        signal?.throwIfAborted();
        chunks.push(chunk);
      }
      signal?.throwIfAborted();
      return parseThreadTurnRecord(chunks.join(''));
    }
    case 'file.tailRange': return lineReader.readTailPage(operation.path, { ...operation.options, signal });
    case 'file.lineRange': {
      const lines: string[] = [];
      for await (const line of lineReader.readLineRange(operation.path, { ...operation.options, signal })) {
        signal?.throwIfAborted();
        lines.push(line);
      }
      return lines;
    }
    default: throw new TypeError('Unknown CPU operation');
  }
}

export async function executeCpuOperation(
  operation: CpuOperation,
  signal?: AbortSignal,
  onMetrics?: (metrics: CpuOperationMetrics) => void,
): Promise<unknown> {
  if (onMetrics === undefined) return runCpuOperation(operation, signal);
  const startedAt = performance.now();
  const cpuBefore = readWorkerThreadCpuUsage();
  const heapUsedBeforeBytes = getHeapStatistics().used_heap_size;
  const inputBytes = estimateOperationBytes(operation);
  let outcome: CpuOperationMetrics['outcome'] = 'ok';
  try {
    const result = await runCpuOperation(operation, signal);
    if (signal?.aborted) outcome = 'cancelled';
    return result;
  } catch (error) {
    outcome = signal?.aborted ? 'cancelled' : 'error';
    throw error;
  } finally {
    const cpuDiff = readWorkerThreadCpuUsage(cpuBefore);
    const heapUsedAfterBytes = getHeapStatistics().used_heap_size;
    onMetrics({
      type: normalizeCpuOperationType(operation.type),
      wallMs: Math.max(0, performance.now() - startedAt),
      cpuUserUs: cpuDiff.user,
      cpuSystemUs: cpuDiff.system,
      inputBytes,
      heapUsedBeforeBytes,
      heapUsedAfterBytes,
      heapDeltaBytes: heapUsedAfterBytes - heapUsedBeforeBytes,
      outcome,
    });
  }
}
