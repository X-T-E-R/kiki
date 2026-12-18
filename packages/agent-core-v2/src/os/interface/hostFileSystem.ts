import { createDecorator, type ServiceIdentifier } from '#/_base/di/instantiation';
import type { TextDecodeErrors } from '@kiki/kaos/exec-env';

export interface HostFileStat {
  readonly isFile: boolean;
  readonly isDirectory: boolean;
  readonly isSymbolicLink?: boolean;
  readonly size: number;
  readonly mtimeMs?: number;
  readonly dev?: number;
  readonly ino?: number;
  readonly mode?: number;
  readonly uid?: number;
}

export interface HostDirEntry {
  readonly name: string;
  readonly isFile: boolean;
  readonly isDirectory: boolean;
  readonly isSymbolicLink?: boolean;
}

export interface IHostFileSystem {
  readonly _serviceBrand: undefined;

  readText(
    path: string,
    options?: { encoding?: BufferEncoding; errors?: TextDecodeErrors; preserveBOM?: boolean },
  ): Promise<string>;
  writeText(path: string, data: string): Promise<void>;
  /** Replace a file atomically: write and fsync a sibling temporary file, then rename it over the target. */
  replaceText?(path: string, data: string): Promise<void>;
  appendText(path: string, data: string): Promise<void>;
  readBytes(path: string, n?: number, offset?: number): Promise<Uint8Array>;
  writeBytes(path: string, data: Uint8Array): Promise<void>;
  /** Copy a file directly without buffering its full contents in memory when supported by the host filesystem. */
  copyFile?(src: string, dest: string): Promise<void>;
  readLines(
    path: string,
    options?: { encoding?: BufferEncoding; errors?: TextDecodeErrors; signal?: AbortSignal },
  ): AsyncGenerator<string>;
  /** Read a one-based line window, retaining LF/CRLF terminators and omitting a trailing empty line. SSH UTF-8 decoding covers the selected window, not skipped or unread bytes. */
  readLineRange?(
    path: string,
    options: {
      startLine: number;
      maxLines: number;
      fileSize?: number;
      encoding?: BufferEncoding;
      errors?: TextDecodeErrors;
      signal?: AbortSignal;
    },
  ): AsyncGenerator<string>;
  /** Locate the last tailLines UTF-8 lines, with a one-based startLine (1 for an empty file) and no extra line after a final LF. The lazy iterator rejects if the source size or mtime changes after locating. */
  readTailRange?(
    path: string,
    options: { tailLines: number; fileSize?: number; encoding?: 'utf-8' | 'utf8'; errors?: TextDecodeErrors; signal?: AbortSignal },
  ): Promise<{ startLine: number; totalLines: number; lines: AsyncGenerator<string> }>;
  createExclusive(path: string, data: Uint8Array): Promise<boolean>;
  stat(path: string): Promise<HostFileStat>;
  lstat(path: string): Promise<HostFileStat>;
  readdir(path: string): Promise<readonly HostDirEntry[]>;
  mkdir(path: string, options?: { readonly recursive?: boolean }): Promise<void>;
  remove(path: string): Promise<void>;
  realpath(path: string): Promise<string>;
  isWritable?(path: string): Promise<boolean>;
}

export const IHostFileSystem: ServiceIdentifier<IHostFileSystem> =
  createDecorator<IHostFileSystem>('hostFileSystem');
