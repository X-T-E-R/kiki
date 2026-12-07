/**
 * Shared workspace-relative session filesystem read primitives (`fs:read`) used
 * across preview tabs, timeline media hooks, and media download actions.
 */

import type { KikiClient } from '#/lib/client';
import type { HostFileReadResult } from '#/state/hostFileEditor';
import { isLosslessUtf8Bytes, normalizeHostFilePath } from '#/state/previewResource';

export const SESSION_FS_READ_TEXT_BYTES = 512_000;
export const SESSION_FS_READ_MAX_BYTES = 10_485_760;

export interface SessionWorkspaceReadScope {
  readonly sessionId?: string;
  readonly workspaceRoot?: string;
  readonly localKikiComputer?: boolean;
  /** True only when routed through a remote broker (`connectionSource === 'remote'`), where `/api/fs:content` is forbidden. */
  readonly remoteBrokered?: boolean;
}

/**
 * Strictly convert a path to a workspace-relative POSIX path without `..`
 * segments, suitable for `POST /sessions/{id}/fs:read`. Returns `undefined`
 * when `cwd` is absent or the target lives outside the session's working
 * directory.
 */
export function toWorkspaceRelativePath(path: string, cwd: string | undefined): string | undefined {
  if (cwd === undefined || cwd.trim() === '') return undefined;
  const normCwd = normalizeHostFilePath(cwd);
  const normPath = normalizeHostFilePath(path, cwd);
  const caseInsensitive = /^[A-Za-z]:\//u.test(normCwd) || normCwd.startsWith('//');
  const trimmedCwd = normCwd.replace(/\/+$/u, '');
  const cmpCwd = caseInsensitive ? trimmedCwd.toLowerCase() : trimmedCwd;
  const cmpPath = caseInsensitive ? normPath.toLowerCase() : normPath;
  if (cmpPath === cmpCwd) return '.';
  const prefix = cmpCwd === '' ? '/' : `${cmpCwd}/`;
  if (!cmpPath.startsWith(prefix)) return undefined;
  const rel = normPath.slice(prefix.length);
  if (rel === '' || rel.startsWith('/')) return undefined;
  const segments = rel.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return undefined;
  }
  return rel;
}

export function isRemoteUnavailableError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const record = error as { readonly msg?: unknown; readonly message?: unknown };
  const message =
    typeof record.msg === 'string'
      ? record.msg
      : typeof record.message === 'string'
        ? record.message
        : '';
  return (
    message === 'local_owner_required' ||
    message.includes('local_owner_required') ||
    message.includes('Operation is not available to a remote space')
  );
}

export function makeRemoteUnreadableError(): Error & { readonly msg: string } {
  return Object.assign(new Error('local_owner_required'), { msg: 'local_owner_required' });
}

function makeFsTooLargeError(): Error & { readonly code: number; readonly msg: string } {
  return Object.assign(new Error('file too large'), { code: 41302, msg: 'fs.too_large' });
}

export function isSessionFsPathEscapeError(error: unknown): boolean {
  if (isRemoteUnavailableError(error)) return true;
  if (typeof error !== 'object' || error === null) return false;
  const record = error as { readonly code?: unknown; readonly msg?: unknown; readonly message?: unknown };
  if (record.code === 41304) return true;
  const message =
    typeof record.msg === 'string'
      ? record.msg
      : typeof record.message === 'string'
        ? record.message
        : '';
  return message.includes('escapes') || message.includes('fs.path_escapes');
}

function decodeBase64ToBytes(encoded: string): Uint8Array {
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.codePointAt(i) ?? 0;
  }
  return bytes;
}

export async function readWorkspaceTextViaSession(
  client: KikiClient,
  sessionId: string,
  path: string,
  workspaceRoot: string | undefined,
  options?: { readonly ifNoneMatch?: string; readonly length?: number; readonly signal?: AbortSignal },
): Promise<HostFileReadResult> {
  const relPath = toWorkspaceRelativePath(path, workspaceRoot);
  if (relPath === undefined) throw makeRemoteUnreadableError();
  const res = await client.fsRead(
    sessionId,
    {
      path: relPath,
      encoding: 'base64',
      length: options?.length ?? SESSION_FS_READ_TEXT_BYTES,
    },
    { signal: options?.signal },
  );
  if (options?.ifNoneMatch !== undefined && res.etag === options.ifNoneMatch) {
    return {
      text: '',
      truncated: res.truncated,
      lossless: !res.is_binary,
      etag: res.etag,
      notModified: true,
    };
  }
  if (res.encoding === 'utf-8') {
    return {
      text: res.content,
      truncated: res.truncated,
      lossless: !res.is_binary && !res.content.includes('\uFFFD'),
      etag: res.etag,
    };
  }
  const bytes = decodeBase64ToBytes(res.content);
  try {
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: res.truncated });
    return {
      text: decoded,
      truncated: res.truncated,
      lossless: isLosslessUtf8Bytes(bytes),
      etag: res.etag,
    };
  } catch {
    return {
      text: new TextDecoder('utf-8').decode(bytes, { stream: res.truncated }),
      truncated: res.truncated,
      lossless: false,
      etag: res.etag,
    };
  }
}

export interface SessionFsReadClient {
  readonly fsRead: KikiClient['fsRead'];
}

export interface PreviewFileBytesClient {
  readonly readHostFileBytes?: KikiClient['readHostFileBytes'];
  readonly fsRead?: KikiClient['fsRead'];
}

function hasSessionFsRead(client: PreviewFileBytesClient): client is PreviewFileBytesClient & SessionFsReadClient {
  return typeof client.fsRead === 'function';
}

export async function readWorkspaceBytesViaSession(
  client: SessionFsReadClient,
  sessionId: string,
  path: string,
  workspaceRoot: string | undefined,
  options?: { readonly ifNoneMatch?: string; readonly probeOnly?: boolean; readonly signal?: AbortSignal },
): Promise<{
  readonly bytes: Uint8Array;
  readonly mime: string;
  readonly etag: string;
  readonly notModified?: boolean;
}> {
  const relPath = toWorkspaceRelativePath(path, workspaceRoot);
  if (relPath === undefined) throw makeRemoteUnreadableError();
  // Conditional or metadata-only checks read 1 byte instead of downloading up to 10 MiB base64.
  if (options?.ifNoneMatch !== undefined || options?.probeOnly === true) {
    const probe = await client.fsRead(
      sessionId,
      {
        path: relPath,
        encoding: 'base64',
        length: 1,
      },
      { signal: options?.signal },
    );
    if (options?.ifNoneMatch !== undefined && probe.etag === options.ifNoneMatch) {
      return {
        bytes: new Uint8Array(),
        mime: probe.mime,
        etag: probe.etag,
        notModified: true,
      };
    }
    if (options?.probeOnly === true) {
      return {
        bytes: new Uint8Array(),
        mime: probe.mime,
        etag: probe.etag,
        notModified: false,
      };
    }
  }
  const res = await client.fsRead(
    sessionId,
    {
      path: relPath,
      encoding: 'base64',
      length: SESSION_FS_READ_MAX_BYTES,
    },
    { signal: options?.signal },
  );
  if (res.truncated) throw makeFsTooLargeError();
  if (options?.ifNoneMatch !== undefined && res.etag === options.ifNoneMatch) {
    return {
      bytes: new Uint8Array(),
      mime: res.mime,
      etag: res.etag,
      notModified: true,
    };
  }
  const bytes =
    res.encoding === 'base64'
      ? decodeBase64ToBytes(res.content)
      : new TextEncoder().encode(res.content);
  return {
    bytes,
    mime: res.mime,
    etag: res.etag,
  };
}

export async function readPreviewFileText(
  client: KikiClient,
  path: string,
  scope: SessionWorkspaceReadScope,
  options?: { readonly ifNoneMatch?: string; readonly maxBytes?: number; readonly signal?: AbortSignal },
): Promise<HostFileReadResult> {
  const canUseSessionFs =
    scope.sessionId !== undefined && typeof (client as { fsRead?: unknown }).fsRead === 'function';
  const readViaHost = () =>
    options === undefined
      ? client.previewHostFile(path)
      : client.previewHostFile(path, options.maxBytes, {
          ifNoneMatch: options.ifNoneMatch,
          signal: options.signal,
        });
  if (scope.localKikiComputer === false && canUseSessionFs) {
    try {
      return await readWorkspaceTextViaSession(client, scope.sessionId!, path, scope.workspaceRoot, {
        ifNoneMatch: options?.ifNoneMatch,
        length: options?.maxBytes ?? SESSION_FS_READ_TEXT_BYTES,
        signal: options?.signal,
      });
    } catch (error) {
      // Paired app-shell / LAN / Tailscale HTTP clients (`remoteBrokered !== true`)
      // can read admitted paths outside `cwd` via `/api/fs:content` (P1-9).
      if (scope.remoteBrokered !== true && isSessionFsPathEscapeError(error) && typeof client.previewHostFile === 'function') {
        return readViaHost();
      }
      throw error;
    }
  }
  try {
    return await readViaHost();
  } catch (error) {
    if (canUseSessionFs && isRemoteUnavailableError(error)) {
      return readWorkspaceTextViaSession(client, scope.sessionId!, path, scope.workspaceRoot, {
        ifNoneMatch: options?.ifNoneMatch,
        length: options?.maxBytes ?? SESSION_FS_READ_TEXT_BYTES,
        signal: options?.signal,
      });
    }
    throw error;
  }
}

export async function readPreviewFileBytes(
  client: PreviewFileBytesClient,
  path: string,
  scope: SessionWorkspaceReadScope,
  options?: { readonly ifNoneMatch?: string; readonly probeOnly?: boolean; readonly signal?: AbortSignal },
): Promise<{
  readonly bytes: Uint8Array;
  readonly mime: string;
  readonly etag?: string;
  readonly notModified?: boolean;
}> {
  const canUseSessionFs = scope.sessionId !== undefined && hasSessionFsRead(client);
  if (scope.localKikiComputer === false && canUseSessionFs) {
    try {
      return await readWorkspaceBytesViaSession(client, scope.sessionId!, path, scope.workspaceRoot, options);
    } catch (error) {
      if (scope.remoteBrokered !== true && isSessionFsPathEscapeError(error) && typeof client.readHostFileBytes === 'function') {
        return client.readHostFileBytes(path, options);
      }
      throw error;
    }
  }
  try {
    if (typeof client.readHostFileBytes !== 'function') throw makeRemoteUnreadableError();
    return await client.readHostFileBytes(path, options);
  } catch (error) {
    if (canUseSessionFs && isRemoteUnavailableError(error)) {
      return readWorkspaceBytesViaSession(client, scope.sessionId!, path, scope.workspaceRoot, options);
    }
    throw error;
  }
}
