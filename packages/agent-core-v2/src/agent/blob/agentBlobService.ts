import type { ContentPart } from '#/kosong/contract/message';
import type { HostPinnedRefRecord } from '#/agent/media/hostPinnedMedia';
import { isSharedPointerCage } from '#/_base/node/resourceDefaults';

import { createDecorator } from '#/_base/di/instantiation';

export const BLOBREF_PROTOCOL = 'blobref:';
export const MISSING_MEDIA_PLACEHOLDER = '[media missing]';
export const MAX_SINGLE_CACHEABLE_BLOB_BYTES = 2 * 1024 * 1024;
export const SHARED_CAGE_AGENT_BLOB_CACHE_BYTES = 64 * 1024 * 1024;
export const DEFAULT_AGENT_BLOB_CACHE_BYTES = 128 * 1024 * 1024;

export function defaultAgentBlobCacheMaxBytes(sharedCage: boolean = isSharedPointerCage()): number {
  return sharedCage ? SHARED_CAGE_AGENT_BLOB_CACHE_BYTES : DEFAULT_AGENT_BLOB_CACHE_BYTES;
}

export interface IAgentBlobCache {
  readonly _serviceBrand: undefined;
  readonly generation: number;
  readonly sizeBytes: number;
  readonly maxSizeBytes: number;

  get(key: string): Buffer | undefined;
  set(key: string, value: Buffer): void;
  delete(key: string): boolean;
  deleteByPrefix(prefix: string): number;
  clear(): void;
}

export const IAgentBlobCache = createDecorator<IAgentBlobCache>(
  'agentBlobCache',
);

export class CheckpointBlobMissingError extends Error {
  constructor(readonly ref: string) {
    super(`Replay checkpoint blob '${ref}' is missing`);
    this.name = 'CheckpointBlobMissingError';
  }
}

export interface AgentBlobOffloadOptions {
  readonly signal?: AbortSignal;
}

export interface AgentHostPinnedInput {
  readonly path: string;
  readonly mimeType: string;
  readonly allowedRoots: readonly string[];
  readonly signal?: AbortSignal;
}

export interface IAgentBlobService {
  readonly _serviceBrand: undefined;

  offloadParts(parts: readonly ContentPart[], options?: AgentBlobOffloadOptions): Promise<readonly ContentPart[]>;
  offloadBytes?(mimeType: string, data: Uint8Array, options?: AgentBlobOffloadOptions): Promise<string>;
  offloadStream?(mimeType: string, source: AsyncIterable<Uint8Array>, options?: AgentBlobOffloadOptions): Promise<string>;
  offloadFile?(mimeType: string, sourcePath: string, options?: AgentBlobOffloadOptions): Promise<string>;
  registerHostPinnedRef?(input: AgentHostPinnedInput): Promise<HostPinnedRefRecord>;
  loadParts(parts: readonly ContentPart[]): Promise<readonly ContentPart[]>;
  loadPartsStrict?(parts: readonly ContentPart[]): Promise<readonly ContentPart[]>;
  isBlobRef(url: string): boolean;
}

export const IAgentBlobService = createDecorator<IAgentBlobService>(
  'agentBlobService',
);
