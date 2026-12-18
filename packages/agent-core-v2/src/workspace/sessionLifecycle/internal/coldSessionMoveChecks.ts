import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import {
  isWorkDirKeyForRoot,
  workspaceIdFromSessionDir,
  workspaceRootKey,
} from '#/_base/utils/workdir-slug';
import type { IWorkspaceService, Workspace } from '#/app/workspace/workspace';
import { readSessionIndexEntries } from '#/app/workspace/workspaceAlias';
import { unwrapErrorCause } from '#/errors';
import type { HostFileStat, IHostFileSystem } from '#/os/interface/hostFileSystem';
import {
  logicalByteSize,
  readLogicalBytes,
  readOnlyLogicalBytes,
  readOnlyLogicalByteSize,
} from '#/persistence/coldSegmentLog';
import type { IAtomicDocumentStore } from '#/persistence/interface/atomicDocumentStore';
import { StorageError, type IFileSystemStorageService } from '#/persistence/interface/storage';
import { subagentWorkspaceRoots } from '#/session/agentLifecycle/subagentMetadata';
import type { AgentMeta, SessionMeta } from '#/session/sessionMetadata/sessionMetadata';
import { isNewerWireVersion } from '#/wire/migration/migration';
import { AGENT_WIRE_RECORD_KEY, isWireMetadataRecord, isWireRecord } from '#/wire/record';

import type { ColdSessionMoveBlocker, MoveColdSessionRequest } from '../coldSessionMove';

export interface WireMoveInspection {
  readonly wireSize: number;
  readonly protocolVersion?: string;
  readonly newerProtocolVersion?: string;
  readonly runtimeBinding?: { readonly workspaceId: string; readonly runtimeId: string };
  readonly pendingInteractionIds: readonly string[];
  readonly queuedPromptIds: readonly string[];
  readonly unsettledWorkReasons: readonly string[];
  readonly unreadableWire: boolean;
}

export interface PromptIngressPendingCheck {
  readonly queuedPromptIds: readonly string[];
  readonly activeLocks: readonly string[];
}

const RELEVANT_WIRE_TYPES = new Set([
  'metadata',
  'runtime.set_binding',
  'interaction.request',
  'interaction.resolved',
  'permission.approval.requested',
  'permission.approval.resolved',
  'prompt.enqueued',
  'prompt.submitted',
  'prompt.launch_committed',
  'prompt.completed',
  'prompt.aborted',
  'prompt.outcome_committed',
  'prompt.steered',
  'context.undo',
  'task.started',
  'task.terminated',
  'subagent.spawned',
  'subagent.started',
  'subagent.suspended',
  'subagent.completed',
  'subagent.failed',
  'prompt.model_switch_queued',
  'prompt.model_switch_status',
]);

const TERMINAL_INGRESS_ADMISSIONS = new Set(['admitted', 'failed', 'cancelled']);

export function isNotFoundFsError(error: unknown): boolean {
  const code = (unwrapErrorCause(error) as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

export function isSafePathSegment(segment: string): boolean {
  if (segment.length === 0 || segment === '.' || segment === '..') return false;
  if (segment.includes('\0') || segment.includes('/') || segment.includes('\\')) return false;
  if (basename(segment) !== segment) return false;
  if (sep === '\\' && /[:. ]$/.test(segment)) return false;
  return true;
}

export function relativeSubpathWithinRoot(rootPath: string, candidatePath: string): string | undefined {
  const normRoot = resolve(rootPath);
  const normCandidate = resolve(candidatePath);
  const compareRoot = process.platform === 'win32' ? normRoot.toLowerCase() : normRoot;
  const compareCandidate = process.platform === 'win32' ? normCandidate.toLowerCase() : normCandidate;
  const relCompare = relative(compareRoot, compareCandidate);
  if (relCompare === '') return '';
  if (relCompare.startsWith('..') || isAbsolute(relCompare)) return undefined;
  const rootParts = normRoot.split(/[\\/]+/).filter((part) => part.length > 0);
  const candidateParts = normCandidate.split(/[\\/]+/).filter((part) => part.length > 0);
  if (candidateParts.length < rootParts.length) return undefined;
  for (let i = 0; i < rootParts.length; i += 1) {
    const left = process.platform === 'win32' ? rootParts[i]!.toLowerCase() : rootParts[i]!;
    const right = process.platform === 'win32' ? candidateParts[i]!.toLowerCase() : candidateParts[i]!;
    if (left !== right) return undefined;
  }
  return candidateParts.slice(rootParts.length).join(sep);
}

export function isContainedInDirectory(baseDir: string, candidateDir: string): boolean {
  const rel = relativeSubpathWithinRoot(baseDir, candidateDir);
  return rel !== undefined && rel.length > 0;
}

export async function resolveCanonicalPath(hostFs: IHostFileSystem, targetPath: string): Promise<string> {
  const normalized = resolve(targetPath);
  const tail: string[] = [];
  let cursor = normalized;
  for (;;) {
    try {
      const real = await hostFs.realpath(cursor);
      return tail.length === 0 ? real : join(real, ...tail.toReversed());
    } catch (error) {
      if (!isNotFoundFsError(error)) return normalized;
      const parent = dirname(cursor);
      if (parent === cursor) return normalized;
      tail.push(basename(cursor));
      cursor = parent;
    }
  }
}

export async function isSessionPathWithinSessionsRoot(
  hostFs: IHostFileSystem,
  sessionsRoot: string,
  candidateDir: string,
): Promise<boolean> {
  const realRoot = await resolveCanonicalPath(hostFs, sessionsRoot);
  const realCandidate = await resolveCanonicalPath(hostFs, candidateDir);
  return isContainedInDirectory(realRoot, realCandidate);
}

export function rewriteMovedSessionMeta(
  raw: Record<string, unknown>,
  sourceSessionDir: string,
  targetSessionDir: string,
  targetCwd: string,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...raw, cwd: targetCwd };
  if (Object.hasOwn(raw, 'workDir')) {
    next['workDir'] = targetCwd;
  }
  const rawCustom = raw['custom'];
  if (rawCustom !== null && typeof rawCustom === 'object' && !Array.isArray(rawCustom)) {
    const customRecord = rawCustom as Record<string, unknown>;
    if (Object.hasOwn(customRecord, 'cwd')) {
      next['custom'] = { ...customRecord, cwd: targetCwd };
    }
  }
  const rawAgents = raw['agents'];
  if (rawAgents !== null && typeof rawAgents === 'object' && !Array.isArray(rawAgents)) {
    const resolvedSource = resolve(sourceSessionDir);
    const agents = rawAgents as Record<string, AgentMeta>;
    let changed = false;
    const nextAgents: Record<string, AgentMeta> = {};
    for (const [agentId, agentMeta] of Object.entries(agents)) {
      if (agentMeta === null || typeof agentMeta !== 'object') {
        nextAgents[agentId] = agentMeta;
        continue;
      }
      if (typeof agentMeta.homedir !== 'string' || agentMeta.homedir.length === 0) {
        nextAgents[agentId] = agentMeta;
        continue;
      }
      const rel = relativeSubpathWithinRoot(resolvedSource, agentMeta.homedir);
      if (rel !== undefined) {
        nextAgents[agentId] = {
          ...agentMeta,
          homedir: rel === '' ? targetSessionDir : join(targetSessionDir, rel),
        };
        changed = true;
      } else {
        nextAgents[agentId] = agentMeta;
      }
    }
    if (changed) next['agents'] = nextAgents;
  }
  return next;
}

export function inspectAgentsForExternalRoots(
  rawMeta: SessionMeta,
  sourceSessionDir: string,
): { readonly blockedAgents: readonly string[]; readonly invalid: boolean } {
  const agents = rawMeta.agents;
  if (agents === undefined) return { blockedAgents: [], invalid: false };
  const resolvedSource = resolve(sourceSessionDir);
  const blockedAgents: string[] = [];
  let invalid = false;
  for (const [agentId, agentMeta] of Object.entries(agents)) {
    try {
      if (subagentWorkspaceRoots(agentMeta, agentId) !== undefined) {
        blockedAgents.push(agentId);
        continue;
      }
    } catch {
      invalid = true;
      blockedAgents.push(agentId);
      continue;
    }
    if (typeof agentMeta.homedir === 'string' && agentMeta.homedir.length > 0) {
      if (relativeSubpathWithinRoot(resolvedSource, agentMeta.homedir) === undefined) {
        blockedAgents.push(agentId);
      }
    }
  }
  return { blockedAgents, invalid };
}

const ORPHAN_READY_SUFFIX = /^\d+\.[0-9a-f]+\.ready$/;
const REQUEST_ORPHAN_READY_PATTERN = /\.json\.tmp\.\d+\.[0-9a-f]+\.ready$/;

export async function listOrphanedReadyTempFiles(
  storage: IFileSystemStorageService,
  scope: string,
  key: string,
): Promise<readonly string[]> {
  if (typeof storage.list !== 'function') return [];
  const prefix = `${key}.tmp.`;
  const entries = await storage.list(scope, prefix);
  return entries.filter((entry) => ORPHAN_READY_SUFFIX.test(entry.slice(prefix.length)));
}

export async function hasOrphanedReadyTempFile(
  storage: IFileSystemStorageService,
  scope: string,
  key: string,
): Promise<boolean> {
  return (await listOrphanedReadyTempFiles(storage, scope, key)).length > 0;
}

async function readRegisteredWorkspacesReadOnly(
  storage: IFileSystemStorageService,
  docs: IAtomicDocumentStore,
): Promise<{ readonly workspaces: readonly Workspace[]; readonly unrecovered: boolean }> {
  const size = typeof storage.size === 'function' ? await storage.size('', 'workspaces.json') : undefined;
  if (size === undefined) {
    const unrecovered = await hasOrphanedReadyTempFile(storage, '', 'workspaces.json');
    return { workspaces: [], unrecovered };
  }
  let raw: unknown;
  try {
    raw = await docs.get<unknown>('', 'workspaces.json', { recoverMissing: false });
  } catch {
    return { workspaces: [], unrecovered: true };
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { workspaces: [], unrecovered: true };
  }
  const map = (raw as { workspaces?: unknown }).workspaces;
  if (map === null || typeof map !== 'object' || Array.isArray(map)) {
    return { workspaces: [], unrecovered: true };
  }
  const list: Workspace[] = [];
  for (const [id, entry] of Object.entries(map as Record<string, unknown>)) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    if (typeof record['root'] !== 'string' || typeof record['name'] !== 'string') continue;
    list.push({
      id,
      root: record['root'],
      name: record['name'],
      createdAt: typeof record['createdAt'] === 'number' ? record['createdAt'] : 0,
      lastOpenedAt: typeof record['lastOpenedAt'] === 'number' ? record['lastOpenedAt'] : 0,
      pinned: record['pinned'] === true,
    });
  }
  return { workspaces: list, unrecovered: false };
}

export async function inspectAgentWireForMove(
  storage: IFileSystemStorageService,
  agentScope: string,
  options?: { readonly readOnly?: boolean },
): Promise<WireMoveInspection> {
  const readOnly = options?.readOnly === true;
  if (readOnly) {
    const [wireSize, manifestSize, generationSize] = await Promise.all([
      storage.size(agentScope, AGENT_WIRE_RECORD_KEY),
      storage.size(agentScope, `${AGENT_WIRE_RECORD_KEY}.cold-manifest.json`),
      storage.size(agentScope, `${AGENT_WIRE_RECORD_KEY}.generation`),
    ]);
    const [wireReady, manifestReady, genReady] = await Promise.all([
      wireSize === undefined ? hasOrphanedReadyTempFile(storage, agentScope, AGENT_WIRE_RECORD_KEY) : false,
      manifestSize === undefined
        ? hasOrphanedReadyTempFile(storage, agentScope, `${AGENT_WIRE_RECORD_KEY}.cold-manifest.json`)
        : false,
      generationSize === undefined
        ? hasOrphanedReadyTempFile(storage, agentScope, `${AGENT_WIRE_RECORD_KEY}.generation`)
        : false,
    ]);
    if (wireReady || manifestReady || genReady) {
      return {
        wireSize: wireSize ?? 1,
        pendingInteractionIds: [],
        queuedPromptIds: [],
        unsettledWorkReasons: [],
        unreadableWire: true,
      };
    }
  }
  const measureSize = () =>
    readOnly
      ? readOnlyLogicalByteSize(storage, agentScope, AGENT_WIRE_RECORD_KEY)
      : logicalByteSize(storage, agentScope, AGENT_WIRE_RECORD_KEY);
  let size: number | undefined;
  try {
    size = await measureSize();
  } catch (error) {
    if (error instanceof StorageError) {
      return {
        wireSize: 1,
        pendingInteractionIds: [],
        queuedPromptIds: [],
        unsettledWorkReasons: [],
        unreadableWire: true,
      };
    }
    throw error;
  }
  if (size === undefined || size === 0) {
    return {
      wireSize: 0,
      pendingInteractionIds: [],
      queuedPromptIds: [],
      unsettledWorkReasons: [],
      unreadableWire: false,
    };
  }
  const openInteractions = new Set<string>();
  const openApprovals = new Set<string>();
  const queuedPrompts = new Set<string>();
  const openTasks = new Set<string>();
  const openSubagents = new Set<string>();
  const openModelSwitches = new Set<string>();
  let firstRecordSeen = false;
  let protocolVersion: string | undefined;
  let newerProtocolVersion: string | undefined;
  let runtimeBinding: { readonly workspaceId: string; readonly runtimeId: string } | undefined;
  let unreadableWire = false;

  const processLine = (line: string): void => {
    if (line.length === 0) return;
    const trimmedEnd = line.endsWith('\r') ? line.length - 1 : line.length;
    if (trimmedEnd === 0) return;
    if (firstRecordSeen && line.codePointAt(0) === 123 && line.codePointAt(trimmedEnd - 1) === 125) {
      const fastType = /^\{\s*"type"\s*:\s*"([^"]+)"/.exec(line.slice(0, Math.min(128, trimmedEnd)))?.[1];
      if (fastType !== undefined && !RELEVANT_WIRE_TYPES.has(fastType)) return;
    }
    const trimmed = line.trim();
    if (trimmed.length === 0) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      unreadableWire = true;
      return;
    }
    if (!isWireRecord(parsed)) {
      unreadableWire = true;
      return;
    }
    if (!firstRecordSeen) {
      firstRecordSeen = true;
      const version = isWireMetadataRecord(parsed)
        ? parsed.protocol_version
        : parsed.type === 'metadata' && typeof (parsed as Record<string, unknown>)['protocol_version'] === 'string'
          ? (parsed as Record<string, unknown>)['protocol_version'] as string
          : undefined;
      if (version !== undefined) {
        protocolVersion = version;
        if (isNewerWireVersion(version)) {
          newerProtocolVersion = version;
        }
      }
    }
    const record = parsed as Record<string, unknown>;
    const type = parsed.type;
    if (type === 'runtime.set_binding') {
      const workspaceId = record['workspaceId'];
      const runtimeId = record['runtimeId'];
      if (typeof workspaceId === 'string' && typeof runtimeId === 'string') {
        runtimeBinding = { workspaceId, runtimeId };
      } else {
        unreadableWire = true;
      }
    } else if (type === 'interaction.request') {
      const id = record['id'];
      if (typeof id === 'string' && id.length > 0) openInteractions.add(id);
    } else if (type === 'interaction.resolved') {
      const id = record['id'];
      if (typeof id === 'string' && id.length > 0) openInteractions.delete(id);
    } else if (type === 'permission.approval.requested') {
      const id = typeof record['toolCallId'] === 'string' ? record['toolCallId'] : record['id'];
      if (typeof id === 'string' && id.length > 0) openApprovals.add(id);
    } else if (type === 'permission.approval.resolved') {
      const id = typeof record['toolCallId'] === 'string' ? record['toolCallId'] : record['id'];
      if (typeof id === 'string' && id.length > 0) openApprovals.delete(id);
    } else if (type === 'prompt.enqueued' || type === 'prompt.submitted') {
      const id = typeof record['promptId'] === 'string' ? record['promptId'] : record['id'];
      if (typeof id === 'string' && id.length > 0) queuedPrompts.add(id);
    } else if (type === 'context.undo') {
      const replacement = record['replacementPrompt'];
      if (replacement !== null && typeof replacement === 'object') {
        const id = (replacement as Record<string, unknown>)['promptId'];
        if (typeof id === 'string' && id.length > 0) queuedPrompts.add(id);
      }
    } else if (type === 'prompt.launch_committed' || type === 'prompt.completed' || type === 'prompt.aborted') {
      const id = typeof record['promptId'] === 'string' ? record['promptId'] : record['id'];
      if (typeof id === 'string' && id.length > 0) queuedPrompts.delete(id);
    } else if (type === 'prompt.outcome_committed') {
      const terminal = record['terminal'];
      const terminalId = terminal !== null && typeof terminal === 'object'
        ? (terminal as Record<string, unknown>)['promptId']
        : undefined;
      const id = typeof record['promptId'] === 'string'
        ? record['promptId']
        : typeof record['id'] === 'string'
          ? record['id']
          : terminalId;
      if (typeof id === 'string' && id.length > 0) queuedPrompts.delete(id);
    } else if (type === 'prompt.steered') {
      const promptIds = record['promptIds'];
      if (Array.isArray(promptIds)) {
        for (const item of promptIds) {
          if (typeof item === 'string') queuedPrompts.delete(item);
        }
      }
    } else if (type === 'task.started') {
      const info = record['info'];
      const taskId = info !== null && typeof info === 'object' ? (info as Record<string, unknown>)['taskId'] : record['taskId'];
      if (typeof taskId === 'string' && taskId.length > 0) openTasks.add(taskId);
    } else if (type === 'task.terminated') {
      const info = record['info'];
      const taskId = info !== null && typeof info === 'object' ? (info as Record<string, unknown>)['taskId'] : record['taskId'];
      if (typeof taskId === 'string' && taskId.length > 0) openTasks.delete(taskId);
    } else if (type === 'subagent.spawned' || type === 'subagent.started' || type === 'subagent.suspended') {
      const key = typeof record['taskId'] === 'string' ? record['taskId'] : record['subagentId'];
      if (typeof key === 'string' && key.length > 0) openSubagents.add(key);
    } else if (type === 'subagent.completed' || type === 'subagent.failed') {
      if (typeof record['taskId'] === 'string') openSubagents.delete(record['taskId']);
      if (typeof record['subagentId'] === 'string') openSubagents.delete(record['subagentId']);
    } else if (type === 'prompt.model_switch_queued') {
      const entry = record['entry'];
      const input = entry !== null && typeof entry === 'object' ? (entry as Record<string, unknown>)['input'] : undefined;
      const opId = input !== null && typeof input === 'object' ? (input as Record<string, unknown>)['operationId'] : undefined;
      const id = typeof opId === 'string' ? opId : typeof record['operationId'] === 'string' ? record['operationId'] : record['id'];
      if (typeof id === 'string' && id.length > 0) openModelSwitches.add(id);
    } else if (type === 'prompt.model_switch_status') {
      const receipt = record['receipt'];
      const receiptState = receipt !== null && typeof receipt === 'object' ? (receipt as Record<string, unknown>)['state'] : undefined;
      const status = typeof record['status'] === 'string' ? record['status'] : receiptState;
      const id = typeof record['operationId'] === 'string' ? record['operationId'] : record['id'];
      if (typeof id === 'string' && (status === 'completed' || status === 'cancelled' || status === 'failed')) {
        openModelSwitches.delete(id);
      }
    }
  };

  const decoder = new TextDecoder();
  let pending = '';
  let bytesRead = 0;
  try {
    const stream = readOnly
      ? readOnlyLogicalBytes(storage, agentScope, AGENT_WIRE_RECORD_KEY, { start: 0, end: size - 1 })
      : readLogicalBytes(storage, agentScope, AGENT_WIRE_RECORD_KEY, { start: 0, end: size - 1 });
    for await (const chunk of stream) {
      bytesRead += chunk.byteLength;
      pending += decoder.decode(chunk, { stream: true });
      let start = 0;
      let newline: number;
      while ((newline = pending.indexOf('\n', start)) !== -1) {
        processLine(pending.slice(start, newline));
        start = newline + 1;
      }
      pending = start === 0 ? pending : pending.slice(start);
    }
    processLine(pending + decoder.decode());

    const afterSize = await measureSize();
    if (bytesRead !== size || afterSize !== size) {
      unreadableWire = true;
    }
  } catch (error) {
    if (error instanceof StorageError) {
      unreadableWire = true;
    } else {
      throw error;
    }
  }

  const unsettledWorkReasons: string[] = [];
  if (openTasks.size > 0) unsettledWorkReasons.push(`open_tasks:${openTasks.size}`);
  if (openSubagents.size > 0) unsettledWorkReasons.push(`open_subagents:${openSubagents.size}`);
  if (openModelSwitches.size > 0) unsettledWorkReasons.push(`open_model_switches:${openModelSwitches.size}`);

  return {
    wireSize: size,
    protocolVersion,
    newerProtocolVersion,
    runtimeBinding,
    pendingInteractionIds: [...openInteractions, ...openApprovals],
    queuedPromptIds: [...queuedPrompts],
    unsettledWorkReasons,
    unreadableWire,
  };
}

export async function isTailOnlyRuntimeSetBinding(
  storage: IFileSystemStorageService,
  agentScope: string,
  startOffset: number,
  endOffset: number,
  targetWorkspaceId: string,
): Promise<boolean> {
  if (startOffset < 0 || endOffset <= startOffset) return false;
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of readLogicalBytes(storage, agentScope, AGENT_WIRE_RECORD_KEY, {
    start: startOffset,
    end: endOffset - 1,
  })) {
    chunks.push(chunk);
    total += chunk.byteLength;
  }
  if (total !== endOffset - startOffset) return false;
  const text = Buffer.concat(chunks, total).toString('utf8');
  if (!text.endsWith('\n')) return false;
  const body = text.slice(0, -1);
  if (body.includes('\n')) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return false;
  }
  if (!isWireRecord(parsed) || parsed.type !== 'runtime.set_binding') return false;
  const record = parsed as Record<string, unknown>;
  return record['workspaceId'] === targetWorkspaceId && record['runtimeId'] === 'local';
}

export async function scanPromptIngressPendingWork(
  storage: IFileSystemStorageService,
  docs: IAtomicDocumentStore,
  sourceScope: string,
  options?: { readonly readOnly?: boolean },
): Promise<PromptIngressPendingCheck> {
  const readOnly = options?.readOnly === true;
  const readOptions = readOnly ? { recoverMissing: false } : undefined;
  const ingressScope = `${sourceScope}/prompt-ingress`;
  const requestsScope = `${ingressScope}/requests`;
  const queuedPromptIds: string[] = [];
  const activeLocks: string[] = [];

  const entries = await storage.list(requestsScope);
  for (const key of entries) {
    if (readOnly && REQUEST_ORPHAN_READY_PATTERN.test(key)) {
      queuedPromptIds.push(`ingress:unrecovered:${key}`);
      continue;
    }
    if (!key.endsWith('.json')) continue;
    let raw: unknown;
    try {
      raw = await docs.get<unknown>(requestsScope, key, readOptions);
    } catch {
      queuedPromptIds.push(`ingress:${key}`);
      continue;
    }
    if (raw === undefined) continue;
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      queuedPromptIds.push(`ingress:${key}`);
      continue;
    }
    const record = raw as Record<string, unknown>;
    const admission = record['admission'];
    if (typeof admission !== 'string' || !TERMINAL_INGRESS_ADMISSIONS.has(admission)) {
      const body = record['body'];
      const promptId =
        body !== null && typeof body === 'object' && typeof (body as Record<string, unknown>)['prompt_id'] === 'string'
          ? (body as Record<string, unknown>)['prompt_id'] as string
          : typeof record['key'] === 'string'
            ? record['key']
            : key;
      queuedPromptIds.push(`ingress:${promptId}`);
    }
  }

  if (typeof storage.isLockActive === 'function') {
    const lockEntries = await storage.list(ingressScope);
    for (const file of lockEntries) {
      if (!file.endsWith('.lock')) continue;
      if (await storage.isLockActive(ingressScope, file)) {
        activeLocks.push(file);
      }
    }
  }

  return { queuedPromptIds, activeLocks };
}

export async function resolveSourceWorkspaceRoot(
  workspaces: IWorkspaceService,
  storage: IFileSystemStorageService,
  sourceWorkspaceId: string,
  effectiveSourceCwd: string | undefined,
  options?: { readonly readOnly?: boolean; readonly docs?: IAtomicDocumentStore },
): Promise<string | undefined> {
  let registered: Workspace | undefined;
  if (options?.readOnly === true && options.docs !== undefined) {
    const catalog = await readRegisteredWorkspacesReadOnly(storage, options.docs);
    registered = catalog.workspaces.find((ws) => ws.id === sourceWorkspaceId);
  } else {
    registered = await workspaces.findRegisteredById(sourceWorkspaceId);
  }
  if (registered !== undefined) return registered.root;
  const entries = await readSessionIndexEntries(storage);
  let matchedWorkDirFallback: string | undefined;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i]!;
    if (workspaceIdFromSessionDir(entry.sessionDir) !== sourceWorkspaceId) continue;
    if (entry.sourceRoot !== undefined && isAbsolute(entry.sourceRoot)) {
      return entry.sourceRoot;
    }
    if (matchedWorkDirFallback === undefined && isWorkDirKeyForRoot(sourceWorkspaceId, entry.workDir)) {
      matchedWorkDirFallback = entry.workDir;
    }
  }
  if (matchedWorkDirFallback !== undefined) return matchedWorkDirFallback;
  if (effectiveSourceCwd !== undefined && isWorkDirKeyForRoot(sourceWorkspaceId, effectiveSourceCwd)) {
    return effectiveSourceCwd;
  }
  return undefined;
}

export async function resolveRegisteredTargetWorkspace(
  workspaces: IWorkspaceService,
  hostFs: IHostFileSystem,
  request: MoveColdSessionRequest,
  blockers: ColdSessionMoveBlocker[],
  options?: { readonly readOnly?: boolean; readonly storage?: IFileSystemStorageService; readonly docs?: IAtomicDocumentStore },
): Promise<Workspace | undefined> {
  const { targetWorkspaceId, targetCwd } = request;
  if (targetWorkspaceId === undefined && targetCwd === undefined) {
    blockers.push({
      code: 'target_path_invalid',
      message: 'Specify a registered target workspace ID or target workspace directory.',
    });
    return undefined;
  }
  if (targetWorkspaceId !== undefined && !isSafePathSegment(targetWorkspaceId)) {
    if (targetWorkspaceId.startsWith('ssh:')) {
      blockers.push({
        code: 'session_non_local',
        message: 'Cold session move supports local workspaces only; remote or SSH workspaces are not eligible.',
        details: { targetWorkspaceId },
      });
    } else {
      blockers.push({
        code: 'target_path_invalid',
        message: 'Target workspace ID contains invalid path characters.',
        details: { targetWorkspaceId },
      });
    }
    return undefined;
  }
  if (targetCwd !== undefined && (!isAbsolute(targetCwd) || targetCwd.includes('\0'))) {
    blockers.push({
      code: 'target_path_invalid',
      message: 'Target workspace path must be a valid absolute local directory path.',
      details: { targetCwd },
    });
    return undefined;
  }

  let readOnlyCatalog: readonly Workspace[] | undefined;
  if (options?.readOnly === true && options.storage !== undefined && options.docs !== undefined) {
    const loaded = await readRegisteredWorkspacesReadOnly(options.storage, options.docs);
    if (loaded.unrecovered) {
      blockers.push({
        code: 'session_unsettled_work',
        message: 'Workspace catalog has an unrecovered temporary file and cannot be verified read-only.',
      });
      return undefined;
    }
    readOnlyCatalog = loaded.workspaces;
  }

  let byId: Workspace | undefined;
  if (targetWorkspaceId !== undefined) {
    byId = readOnlyCatalog !== undefined
      ? readOnlyCatalog.find((ws) => ws.id === targetWorkspaceId)
      : await workspaces.findRegisteredById(targetWorkspaceId);
    if (byId === undefined) {
      blockers.push({
        code: 'target_workspace_not_found',
        message: `Target workspace "${targetWorkspaceId}" is not registered.`,
        details: { targetWorkspaceId },
      });
      return undefined;
    }
  }

  let byCwd: Workspace | undefined;
  if (targetCwd !== undefined) {
    const targetRootKey = workspaceRootKey(targetCwd);
    if (readOnlyCatalog !== undefined) {
      byCwd = readOnlyCatalog.find((ws) => workspaceRootKey(ws.root) === targetRootKey);
      if (byCwd === undefined) {
        const realInput = await resolveCanonicalPath(hostFs, targetCwd);
        const realKey = workspaceRootKey(realInput);
        for (const candidate of readOnlyCatalog) {
          if (workspaceRootKey(candidate.root) === realKey) {
            byCwd = candidate;
            break;
          }
          const candidateReal = await resolveCanonicalPath(hostFs, candidate.root);
          if (workspaceRootKey(candidateReal) === realKey) {
            byCwd = candidate;
            break;
          }
        }
      }
    } else {
      byCwd = await workspaces.findRegisteredByRoot(targetCwd);
      if (byCwd === undefined && typeof workspaces.listRegistered === 'function') {
        const realInput = await resolveCanonicalPath(hostFs, targetCwd);
        const realKey = workspaceRootKey(realInput);
        const listed = await workspaces.listRegistered();
        for (const candidate of listed) {
          if (workspaceRootKey(candidate.root) === realKey) {
            byCwd = candidate;
            break;
          }
          const candidateReal = await resolveCanonicalPath(hostFs, candidate.root);
          if (workspaceRootKey(candidateReal) === realKey) {
            byCwd = candidate;
            break;
          }
        }
      }
    }
    if (byCwd === undefined) {
      blockers.push({
        code: 'target_workspace_not_found',
        message: `Target directory "${targetCwd}" is not a registered local workspace.`,
        details: { targetCwd },
      });
      return undefined;
    }
  }

  if (byId !== undefined && byCwd !== undefined && byId.id !== byCwd.id) {
    blockers.push({
      code: 'target_path_invalid',
      message: 'target_workspace_id and target_cwd refer to different registered workspaces.',
      details: { targetWorkspaceId: byId.id, targetCwdWorkspaceId: byCwd.id },
    });
    return undefined;
  }

  const resolved = byId ?? byCwd;
  if (resolved === undefined) return undefined;
  if (resolved.id.startsWith('ssh:') || !isSafePathSegment(resolved.id)) {
    blockers.push({
      code: resolved.id.startsWith('ssh:') ? 'session_non_local' : 'target_path_invalid',
      message: resolved.id.startsWith('ssh:')
        ? 'Cold session move supports local workspaces only; SSH workspaces are not eligible.'
        : 'Resolved target workspace ID is not a valid local workspace bucket.',
      details: { targetWorkspaceId: resolved.id },
    });
    return undefined;
  }
  return resolved;
}

async function validateExistingWritableDirectory(
  hostFs: IHostFileSystem,
  dirPath: string,
  targetWorkspaceId: string,
  blockers: ColdSessionMoveBlocker[],
): Promise<string | undefined> {
  if (!isAbsolute(dirPath) || dirPath.includes('\0')) {
    blockers.push({
      code: 'target_workspace_invalid',
      message: `Target directory "${dirPath}" is not a valid absolute local path.`,
      details: { targetWorkspaceId, targetCwd: dirPath },
    });
    return undefined;
  }
  let stat: HostFileStat;
  try {
    stat = await hostFs.stat(dirPath);
  } catch {
    blockers.push({
      code: 'target_workspace_invalid',
      message: `Target directory "${dirPath}" does not exist or cannot be accessed.`,
      details: { targetWorkspaceId, targetCwd: dirPath },
    });
    return undefined;
  }
  let realPath = dirPath;
  try {
    realPath = await hostFs.realpath(dirPath);
    if (!stat.isDirectory) stat = await hostFs.stat(realPath);
  } catch {
    blockers.push({
      code: 'target_workspace_invalid',
      message: `Target directory "${dirPath}" cannot be resolved.`,
      details: { targetWorkspaceId, targetCwd: dirPath },
    });
    return undefined;
  }
  if (!stat.isDirectory) {
    blockers.push({
      code: 'target_workspace_invalid',
      message: `Target path "${dirPath}" is not a directory.`,
      details: { targetWorkspaceId, targetCwd: dirPath },
    });
    return undefined;
  }
  try {
    await hostFs.readdir(realPath);
  } catch {
    blockers.push({
      code: 'target_workspace_invalid',
      message: `Target directory "${dirPath}" is not readable.`,
      details: { targetWorkspaceId, targetCwd: dirPath },
    });
    return undefined;
  }
  if (hostFs.isWritable !== undefined && !(await hostFs.isWritable(realPath))) {
    blockers.push({
      code: 'target_workspace_invalid',
      message: `Target directory "${dirPath}" is not writable.`,
      details: { targetWorkspaceId, targetCwd: dirPath },
    });
    return undefined;
  }
  return realPath;
}

export async function validateTargetWorkspaceDirectory(
  hostFs: IHostFileSystem,
  workspace: Workspace,
  blockers: ColdSessionMoveBlocker[],
): Promise<{ readonly root: string; readonly realRoot: string } | undefined> {
  const realRoot = await validateExistingWritableDirectory(hostFs, workspace.root, workspace.id, blockers);
  if (realRoot === undefined) return undefined;
  return { root: workspace.root, realRoot };
}

export async function resolveAndValidateRebasedTargetCwd(
  hostFs: IHostFileSystem,
  sourceWorkspaceRoot: string | undefined,
  sourceCwd: string | undefined,
  targetWorkspace: Workspace,
  validatedTarget: { readonly root: string; readonly realRoot: string } | undefined,
  blockers: ColdSessionMoveBlocker[],
): Promise<string | undefined> {
  if (sourceCwd === undefined) {
    return validatedTarget?.root;
  }
  if (!isAbsolute(sourceCwd) || sourceCwd.includes('\0')) {
    blockers.push({
      code: 'target_path_invalid',
      message: `Session working directory "${sourceCwd}" is not a valid absolute local path.`,
      details: { sourceCwd },
    });
    return undefined;
  }
  if (sourceWorkspaceRoot === undefined) {
    blockers.push({
      code: 'target_path_invalid',
      message: 'Cannot verify source workspace root for session working directory rebasing.',
      details: { sourceCwd },
    });
    return undefined;
  }
  const canonicalSourceRoot = await resolveCanonicalPath(hostFs, sourceWorkspaceRoot);
  const canonicalSourceCwd = await resolveCanonicalPath(hostFs, sourceCwd);
  const relSubpath = relativeSubpathWithinRoot(canonicalSourceRoot, canonicalSourceCwd);
  if (relSubpath === undefined) {
    blockers.push({
      code: 'target_path_invalid',
      message: `Session working directory "${sourceCwd}" lies outside source workspace root "${sourceWorkspaceRoot}".`,
      details: { sourceCwd, sourceWorkspaceRoot },
    });
    return undefined;
  }
  if (validatedTarget === undefined) return undefined;
  if (relSubpath === '') return validatedTarget.root;

  const rebasedCwd = join(validatedTarget.root, relSubpath);
  const rebasedReal = await validateExistingWritableDirectory(hostFs, rebasedCwd, targetWorkspace.id, blockers);
  if (rebasedReal === undefined) return undefined;
  if (relativeSubpathWithinRoot(validatedTarget.realRoot, rebasedReal) === undefined) {
    blockers.push({
      code: 'target_path_invalid',
      message: `Rebased target working directory "${rebasedCwd}" escapes target workspace root "${validatedTarget.root}".`,
      details: { targetWorkspaceId: targetWorkspace.id, targetCwd: rebasedCwd },
    });
    return undefined;
  }
  return rebasedCwd;
}

async function nearestExistingAncestor(
  hostFs: IHostFileSystem,
  targetPath: string,
): Promise<{ readonly path: string; readonly stat: HostFileStat } | undefined> {
  let cursor = resolve(targetPath);
  for (;;) {
    try {
      const info = await hostFs.stat(cursor);
      return { path: cursor, stat: info };
    } catch (error) {
      if (!isNotFoundFsError(error)) throw error;
      const parent = dirname(cursor);
      if (parent === cursor) return undefined;
      cursor = parent;
    }
  }
}

export async function validateSessionStorageMovePreconditions(
  hostFs: IHostFileSystem,
  sourceDir: string,
  targetDir: string,
  blockers: ColdSessionMoveBlocker[],
): Promise<void> {
  const sourceParent = dirname(sourceDir);
  const targetParent = dirname(targetDir);

  let sourceStat: HostFileStat | undefined;
  try {
    sourceStat = await hostFs.stat(sourceDir);
  } catch (error) {
    if (!isNotFoundFsError(error)) {
      blockers.push({
        code: 'target_workspace_invalid',
        message: 'Source session storage directory cannot be inspected.',
        details: { path: sourceDir },
      });
      return;
    }
  }

  let targetParentAncestor: { readonly path: string; readonly stat: HostFileStat } | undefined;
  try {
    targetParentAncestor = await nearestExistingAncestor(hostFs, targetParent);
  } catch {
    blockers.push({
      code: 'target_workspace_invalid',
      message: 'Target session storage directory cannot be inspected.',
      details: { path: targetParent },
    });
    return;
  }

  if (targetParentAncestor === undefined || !targetParentAncestor.stat.isDirectory) {
    blockers.push({
      code: 'target_path_invalid',
      message: 'Target session storage parent path is not a directory.',
      details: { path: targetParentAncestor?.path ?? targetParent },
    });
    return;
  }

  if (hostFs.isWritable !== undefined) {
    const [sourceParentWritable, targetParentWritable] = await Promise.all([
      hostFs.isWritable(sourceParent),
      hostFs.isWritable(targetParentAncestor.path),
    ]);
    if (!sourceParentWritable) {
      blockers.push({
        code: 'target_workspace_invalid',
        message: 'Source session storage directory is not writable.',
        details: { path: sourceParent },
      });
    }
    if (!targetParentWritable) {
      blockers.push({
        code: 'target_workspace_invalid',
        message: 'Target session storage directory is not writable.',
        details: { path: targetParentAncestor.path },
      });
    }
  }

  if (
    sourceStat?.dev !== undefined &&
    targetParentAncestor.stat.dev !== undefined &&
    sourceStat.dev !== targetParentAncestor.stat.dev
  ) {
    blockers.push({
      code: 'target_workspace_invalid',
      message: 'Source and target session storage directories reside on different filesystems and cannot be atomically renamed.',
      details: {
        reason: 'cross_device_move',
        sourceDev: sourceStat.dev,
        targetDev: targetParentAncestor.stat.dev,
      },
    });
  }
}
