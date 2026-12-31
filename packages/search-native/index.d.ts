/// <reference types="node" />

export type NativeGrepOutputMode = 'content' | 'files_with_matches' | 'count_matches';

export interface NativeGrepOptions {
  readonly root: string;
  readonly pattern: string;
  readonly literal?: boolean;
  readonly caseInsensitive?: boolean;
  readonly multiline?: boolean;
  readonly outputMode?: NativeGrepOutputMode;
  readonly lineNumbers?: boolean;
  readonly afterContext?: number;
  readonly beforeContext?: number;
  readonly context?: number;
  readonly glob?: string;
  readonly fileType?: string;
  readonly includeIgnored?: boolean;
  readonly excludeGlobs?: readonly string[];
  readonly vcsDirs?: readonly string[];
  readonly candidates?: readonly string[];
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
  readonly maxHeapBytes?: number;
  readonly threads?: number;
}

export interface NativeGrepFileMatch {
  readonly path: string;
  readonly mtimeSecs: number;
}

export interface NativeGrepCountMatch {
  readonly path: string;
  readonly count: number;
}

export interface NativeGrepContentRecord {
  readonly kind: 'match' | 'context' | 'separator';
  readonly path?: string;
  readonly lineNumber?: number;
  readonly text?: string;
}

export interface NativeGrepResult {
  readonly aborted: boolean;
  readonly timedOut: boolean;
  readonly bufferTruncated: boolean;
  readonly heapLimitExceeded?: boolean;
  readonly error?: string;
  readonly stderr?: string;
  readonly files?: readonly NativeGrepFileMatch[];
  readonly counts?: readonly NativeGrepCountMatch[];
  readonly matches?: readonly NativeGrepContentRecord[];
}

export interface NativeGlobOptions {
  readonly root: string;
  readonly pattern: string;
  readonly includeIgnored?: boolean;
  readonly caseInsensitive?: boolean;
  readonly vcsDirs?: readonly string[];
  readonly timeoutMs?: number;
  readonly threads?: number;
  readonly requireGit?: boolean;
}

export interface NativeGlobResult {
  readonly aborted: boolean;
  readonly timedOut: boolean;
  readonly error?: string;
  readonly traversalWarning?: string;
  readonly paths: readonly string[];
}

export function isNativeSearchAvailable(): boolean;
export function getNativeSearchLoadError(): Error | null;
export function grepNative(options: NativeGrepOptions, signal?: AbortSignal): Promise<NativeGrepResult>;
export function globNative(options: NativeGlobOptions, signal?: AbortSignal): Promise<NativeGlobResult>;
