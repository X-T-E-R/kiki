import { isFileId } from '#/app/file/fileService';
import { isHostPinnedRefId, parseHostPinnedUrl } from '#/agent/media/hostPinnedMedia';
import { parseDaemonFileUrl, parseMediaBlobRef } from '#/agent/media/mediaRef';
import type { AgentMeta } from '#/session/sessionMetadata/sessionMetadata';
import type { WireRecord } from '#/wire/record';

const KIMI_FILE_URL_PATTERN = /kimi-file:\/\/(f_[A-Za-z0-9][A-Za-z0-9_-]*)/gu;
const AGENT_BLOBREF_PATTERN = /blobref:([A-Za-z0-9][A-Za-z0-9_-]{0,255})[/:]([0-9a-f]{64})/gu;
const MIME_BLOBREF_PATTERN = /blobref:[A-Za-z0-9.+_*-]+\/[A-Za-z0-9.+_*-]+;([0-9a-f]{64})/gu;
const HOSTREF_PATTERN = /hostref:(hp_[0-9a-f]{32})/gu;
const MEDIA_ORIGINAL_PATH_PATTERN = /(?:^|[/\\])media-originals[/\\]([A-Za-z0-9._-]+)/gu;
const AGENT_TOOL_RESULT_PATH_PATTERN = /(?:^|[/\\])agents[/\\]([A-Za-z0-9][A-Za-z0-9_-]{0,255})[/\\]tool-results[/\\]([^/\\"'<>?\r\n\t]+)/gu;
const SESSION_MEDIA_PATH_PATTERN = /(?:^|[/\\])media[/\\](?:meta[/\\])?(f_[A-Za-z0-9][A-Za-z0-9_-]*)(?:\.[A-Za-z0-9._-]+)?/gu;
const ATTACHMENTS_TOKEN_PATTERN = /(?:^|[/\\])attachments[/\\]([^/\\"'<>?\r\n\t]+?)(?=(?:\s+[—–-]\s|["'<>?\r\n\t]|$))/gu;
const AGENT_ATTACHMENTS_TOKEN_PATTERN = /(?:^|[/\\])agents[/\\]([A-Za-z0-9][A-Za-z0-9_-]{0,255})[/\\]attachments[/\\]([^/\\"'<>?\r\n\t]+?)(?=(?:\s+[—–-]\s|["'<>?\r\n\t]|$))/gu;

/** File and directory filter applied during a targeted fork so unreferenced resources are not copied. */
export interface ForkCopyFilter {
  shouldEnterDir(rel: string): boolean;
  shouldCopyFile(rel: string): boolean;
}

/** Inputs required to derive the resource copy filter for a targeted fork. */
export interface TargetedForkCopyFilterInput {
  readonly recordsByAgent: ReadonlyMap<string, readonly WireRecord[]>;
  readonly retainedAgentIds: ReadonlySet<string>;
  readonly sourceSessionDir: string;
  readonly sourceAgents?: Readonly<Record<string, AgentMeta>>;
  readonly sourceMediaFileIds?: ReadonlySet<string>;
}

/** Extracts the file ID prefix from a `media/<entry>` or `media/meta/<entry>` filename. */
export function mediaFileIdFromEntry(name: string, isMetadata = false): string | undefined {
  if (name.includes('.tmp.')) return undefined;
  if (isMetadata) {
    if (!name.endsWith('.json')) return undefined;
    const candidate = name.slice(0, -'.json'.length);
    return isFileId(candidate) ? candidate : undefined;
  }
  const dot = name.indexOf('.');
  const candidate = dot === -1 ? name : name.slice(0, dot);
  return isFileId(candidate) ? candidate : undefined;
}

/** Builds a copy filter that retains only session media, attachments, originals, blobs, and outcomes referenced by the targeted fork prefix. */
export function collectTargetedForkCopyFilter(input: TargetedForkCopyFilterInput): ForkCopyFilter {
  const referencedFileIds = new Set<string>();
  const referencedAttachments = new Set<string>();
  const referencedAgentAttachments = new Map<string, Set<string>>();
  const referencedMediaOriginals = new Set<string>();
  const referencedHostPinnedIds = new Set<string>();
  const referencedBlobsByAgent = new Map<string, Set<string>>();
  const referencedToolResultsByAgent = new Map<string, Set<string>>();
  const referencedOutcomeFiles = new Set<string>();

  const normSourceDir = normalizeDriveLetter(normalizeSlashes(input.sourceSessionDir)).replace(/\/+$/u, '');
  const sourceAttachmentsPrefix = normSourceDir.length > 0 ? `${normSourceDir}/attachments/` : undefined;
  const sourceOriginalsPrefix = normSourceDir.length > 0 ? `${normSourceDir}/media-originals/` : undefined;
  const sourceAgentsPrefix = normSourceDir.length > 0 ? `${normSourceDir}/agents/` : undefined;

  const addAgentBlob = (agentId: string, hash: string): void => {
    let set = referencedBlobsByAgent.get(agentId);
    if (set === undefined) {
      set = new Set();
      referencedBlobsByAgent.set(agentId, set);
    }
    set.add(hash);
  };

  const addAgentAttachment = (agentId: string, rel: string): void => {
    const cleaned = normalizeRelPath(rel);
    if (cleaned.length === 0) return;
    let set = referencedAgentAttachments.get(agentId);
    if (set === undefined) {
      set = new Set();
      referencedAgentAttachments.set(agentId, set);
    }
    set.add(cleaned);
  };

  const addAgentToolResult = (agentId: string, name: string): void => {
    const cleaned = name.trim();
    if (cleaned.length === 0) return;
    let set = referencedToolResultsByAgent.get(agentId);
    if (set === undefined) {
      set = new Set();
      referencedToolResultsByAgent.set(agentId, set);
    }
    set.add(cleaned);
  };

  const inspectString = (ownerAgentId: string, value: string): void => {
    if (value.length === 0) return;

    if (isFileId(value)) {
      referencedFileIds.add(value);
      return;
    }

    const daemonRef = parseDaemonFileUrl(value);
    if (daemonRef !== undefined) {
      if (isFileId(daemonRef.fileId)) referencedFileIds.add(daemonRef.fileId);
      const blob = parseMediaBlobRef(daemonRef.fileId);
      if (blob?.kind === 'agent') addAgentBlob(blob.agentId, blob.hash);
      else if (blob?.kind === 'mime') addAgentBlob(ownerAgentId, blob.hash);
      return;
    }

    const blob = parseMediaBlobRef(value);
    if (blob !== undefined) {
      if (blob.kind === 'agent') addAgentBlob(blob.agentId, blob.hash);
      else addAgentBlob(ownerAgentId, blob.hash);
      return;
    }

    const hostRef = parseHostPinnedUrl(value);
    if (hostRef !== undefined) {
      referencedHostPinnedIds.add(hostRef.refId);
      return;
    }

    if (value.includes('kimi-file://')) {
      for (const match of value.matchAll(KIMI_FILE_URL_PATTERN)) {
        referencedFileIds.add(match[1]!);
      }
    }

    if (value.includes('blobref:')) {
      for (const match of value.matchAll(AGENT_BLOBREF_PATTERN)) {
        addAgentBlob(match[1]!, match[2]!);
      }
      for (const match of value.matchAll(MIME_BLOBREF_PATTERN)) {
        addAgentBlob(ownerAgentId, match[1]!);
      }
    }

    if (value.includes('hostref:')) {
      for (const match of value.matchAll(HOSTREF_PATTERN)) {
        referencedHostPinnedIds.add(match[1]!);
      }
    }

    const decoded = value.startsWith('file://') ? decodeFileUriPath(value) : value;
    const normalized = normalizeDriveLetter(normalizeSlashes(decoded));

    if (sourceAttachmentsPrefix !== undefined && normalized.startsWith(sourceAttachmentsPrefix)) {
      const rel = normalizeRelPath(normalized.slice(sourceAttachmentsPrefix.length));
      if (rel.length > 0) referencedAttachments.add(rel);
    } else if (normalized.includes('/attachments/') || normalized.startsWith('attachments/')) {
      if (sourceAgentsPrefix !== undefined && normalized.startsWith(sourceAgentsPrefix)) {
        const rest = normalized.slice(sourceAgentsPrefix.length);
        const sep = rest.indexOf('/attachments/');
        if (sep > 0) {
          addAgentAttachment(rest.slice(0, sep), rest.slice(sep + '/attachments/'.length));
        }
      }
      for (const match of normalized.matchAll(AGENT_ATTACHMENTS_TOKEN_PATTERN)) {
        addAgentAttachment(match[1]!, match[2]!);
      }
      if (!normalized.includes('/agents/')) {
        for (const match of normalized.matchAll(ATTACHMENTS_TOKEN_PATTERN)) {
          const rel = normalizeRelPath(match[1]!);
          if (rel.length > 0) referencedAttachments.add(rel);
        }
      }
    }

    if (sourceOriginalsPrefix !== undefined && normalized.startsWith(sourceOriginalsPrefix)) {
      const name = normalizeRelPath(normalized.slice(sourceOriginalsPrefix.length));
      if (name.length > 0) referencedMediaOriginals.add(name);
    } else if (normalized.includes('media-originals')) {
      for (const match of normalized.matchAll(MEDIA_ORIGINAL_PATH_PATTERN)) {
        referencedMediaOriginals.add(match[1]!);
      }
    }

    if (normalized.includes('/tool-results/')) {
      for (const match of normalized.matchAll(AGENT_TOOL_RESULT_PATH_PATTERN)) {
        addAgentToolResult(match[1]!, match[2]!);
      }
    }

    if (normalized.includes('/media/') || normalized.startsWith('media/')) {
      for (const match of normalized.matchAll(SESSION_MEDIA_PATH_PATTERN)) {
        referencedFileIds.add(match[1]!);
      }
    }
  };

  const walkValue = (ownerAgentId: string, root: unknown): void => {
    const stack: unknown[] = [root];
    while (stack.length > 0) {
      const current = stack.pop();
      if (typeof current === 'string') {
        inspectString(ownerAgentId, current);
      } else if (Array.isArray(current)) {
        for (let index = current.length - 1; index >= 0; index -= 1) {
          stack.push(current[index]);
        }
      } else if (current !== null && typeof current === 'object') {
        for (const value of Object.values(current as Record<string, unknown>)) {
          if (value !== undefined && value !== null) stack.push(value);
        }
      }
    }
  };

  for (const [agentId, records] of input.recordsByAgent) {
    if (!input.retainedAgentIds.has(agentId)) continue;
    for (const record of records) {
      if (record.type.startsWith('prompt.')) continue;
      walkValue(agentId, record);
    }
  }

  if (input.sourceAgents !== undefined) {
    for (const agentId of input.retainedAgentIds) {
      const ref = (input.sourceAgents[agentId] as (AgentMeta & { readonly outcomeRef?: string }) | undefined)?.outcomeRef;
      if (typeof ref === 'string' && ref.length > 0) {
        referencedOutcomeFiles.add(normalizeSlashes(ref));
      }
    }
  }

  const knownFileIds = new Set<string>(referencedFileIds);
  if (input.sourceMediaFileIds !== undefined) {
    for (const fileId of input.sourceMediaFileIds) knownFileIds.add(fileId);
  }
  const sortedKnownFileIds = [...knownFileIds].toSorted((a, b) => b.length - a.length);

  const attachmentFileIdOwner = (leafName: string): string | undefined => {
    for (const fileId of sortedKnownFileIds) {
      if (leafName === fileId || leafName.startsWith(`${fileId}-`) || leafName.startsWith(`${fileId}.`)) {
        return fileId;
      }
    }
    return undefined;
  };

  const matchesAttachment = (relPath: string, explicitPaths: ReadonlySet<string> | undefined): boolean => {
    const normalized = normalizeRelPath(relPath);
    if (explicitPaths?.has(normalized) === true) return true;
    const leaf = normalized.includes('/') ? normalized.slice(normalized.lastIndexOf('/') + 1) : normalized;
    if (explicitPaths?.has(leaf) === true) return true;
    const owner = attachmentFileIdOwner(leaf);
    return owner !== undefined && referencedFileIds.has(owner);
  };

  return {
    shouldEnterDir(rel: string): boolean {
      const normalized = normalizeSlashes(rel);
      const agentMatch = /^agents\/([^/]+)(?:\/(.*))?$/u.exec(normalized);
      if (agentMatch !== null) {
        const agentId = agentMatch[1]!;
        if (!input.retainedAgentIds.has(agentId)) return false;
        const sub = agentMatch[2];
        if (sub === 'tasks' || sub === 'cron') return false;
      }
      return true;
    },

    shouldCopyFile(rel: string): boolean {
      const normalized = normalizeSlashes(rel);

      if (normalized.startsWith('media/meta/')) {
        const name = normalized.slice('media/meta/'.length);
        if (name.includes('/')) return false;
        const fileId = mediaFileIdFromEntry(name, true);
        return fileId !== undefined && referencedFileIds.has(fileId);
      }

      if (normalized.startsWith('media/')) {
        const name = normalized.slice('media/'.length);
        if (name.includes('/')) return false;
        const fileId = mediaFileIdFromEntry(name, false);
        return fileId !== undefined && referencedFileIds.has(fileId);
      }

      if (normalized.startsWith('attachments/')) {
        return matchesAttachment(normalized.slice('attachments/'.length), referencedAttachments);
      }

      if (normalized.startsWith('media-originals/')) {
        const name = normalized.slice('media-originals/'.length);
        return !name.includes('/') && referencedMediaOriginals.has(name);
      }

      if (normalized.startsWith('host-pinned/')) {
        const name = normalized.slice('host-pinned/'.length);
        if (name.includes('/') || !name.endsWith('.json')) return false;
        const refId = name.slice(0, -'.json'.length);
        return isHostPinnedRefId(refId) && referencedHostPinnedIds.has(refId);
      }

      if (normalized.startsWith('agent-outcomes/')) {
        return referencedOutcomeFiles.has(normalized);
      }

      const agentMatch = /^agents\/([^/]+)\/(.+)$/u.exec(normalized);
      if (agentMatch !== null) {
        const agentId = agentMatch[1]!;
        if (!input.retainedAgentIds.has(agentId)) return false;
        const sub = agentMatch[2]!;
        if (sub.startsWith('tasks/') || sub.startsWith('cron/')) return false;
        if (sub.startsWith('blobs/')) {
          const hash = sub.slice('blobs/'.length);
          return !hash.includes('/') && referencedBlobsByAgent.get(agentId)?.has(hash) === true;
        }
        if (sub.startsWith('attachments/')) {
          return matchesAttachment(sub.slice('attachments/'.length), referencedAgentAttachments.get(agentId));
        }
        if (sub.startsWith('tool-results/')) {
          const name = sub.slice('tool-results/'.length);
          return !name.includes('/') && referencedToolResultsByAgent.get(agentId)?.has(name) === true;
        }
      }

      return true;
    },
  };
}

function normalizeSlashes(value: string): string {
  return value.replaceAll('\\', '/');
}

function normalizeDriveLetter(value: string): string {
  return /^[A-Z]:\//u.test(value) ? `${value[0]!.toLowerCase()}${value.slice(1)}` : value;
}

function normalizeRelPath(value: string): string {
  return normalizeSlashes(value).replaceAll(/^\/+|\/+$/gu, '').trim();
}

function decodeFileUriPath(uri: string): string {
  let raw = uri.slice('file://'.length);
  if (/^\/[A-Za-z]:\//u.test(raw)) raw = raw.slice(1);
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}
