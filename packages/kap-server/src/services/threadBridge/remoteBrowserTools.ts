import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { lstat, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join, resolve } from 'node:path';
import {
  BrowserError,
  IBootstrapService,
  IBrowserConnectionStore,
  IBrowserControlService,
  IFlagService,
  IOptionalCapabilityPolicy,
  type Scope,
} from '@kiki/agent-core-v2';
import type { ServiceIdentifier } from '@kiki/agent-core-v2/_base/di/instantiation';
import {
  browserOperationAllowed,
  browserSourceOfConnection,
  type BrowserConnectionRecord,
} from '@kiki/agent-core-v2/app/browser/browserConfig';
import { browserResponse } from '@kiki/agent-core-v2/app/browser/browserControlService';
import { EGO_LITE_CONNECTION_ID } from '@kiki/agent-core-v2/app/browser/ego/resolveCli';
import { NATIVE_BROWSER_FLAG_ID } from '@kiki/agent-core-v2/app/browser/flag';
import type { ContentPart } from '@kiki/agent-core-v2/kosong/contract/message';
import type {
  BridgeToolsCall,
  BridgeToolsCallResult,
  RemoteExportedTool,
} from '@kiki/protocol';
import { AdmissionError } from '../connections/admission';
import type { RemoteAttachmentCollector } from './remoteToolsHost';

const REMOTE_EGO_DISCOVERY_TIMEOUT_MS = 900;
const MAX_REMOTE_SHOT_FILES = 32;
const MAX_REMOTE_SHOT_BYTES = 11 * 1024 * 1024;
const SHOT_READ_CHUNK_BYTES = 64 * 1024;

const EGO_RUN_PARAMETERS: Record<string, unknown> = {
  type: 'object',
  properties: {
    script: { type: 'string', minLength: 1 },
    timeoutMs: { type: 'integer', minimum: 1000, maximum: 600000 },
  },
  required: ['script'],
  additionalProperties: false,
};

function optionalService<T>(core: Scope, id: ServiceIdentifier<T>): T | undefined {
  try {
    return core.accessor.get(id);
  } catch {
    return undefined;
  }
}

function isBrowserFeatureEnabled(core: Scope): boolean {
  const flags = optionalService(core, IFlagService);
  if (flags === undefined) return true;
  if (flags.enabled(NATIVE_BROWSER_FLAG_ID)) return true;
  if (flags.explain?.(NATIVE_BROWSER_FLAG_ID)?.source !== 'default') return false;
  return optionalService(core, IOptionalCapabilityPolicy)?.anyMayUse('browser') === true;
}

function sanitizeBrowserId(id: string): string {
  const cleaned = id
    .toLowerCase()
    .replaceAll(/[^a-z0-9_]+/g, '_')
    .replaceAll(/_+/g, '_')
    .replaceAll(/^_+|_+$/g, '');
  return cleaned.length > 0 ? cleaned : 'browser';
}

interface EgoToolDescriptor {
  readonly connectionId: string;
  readonly remoteName: string;
  readonly toolName: string;
}

const MAX_EGO_TOOL_NAME_LEN = 128;
const EGO_TOOL_PREFIX = 'ego_run_';
const EGO_REMOTE_PREFIX = 'browser__ego_run__';

function assignEgoToolNames(connections: readonly BrowserConnectionRecord[]): readonly EgoToolDescriptor[] {
  const sorted = [...connections].toSorted((a, b) => a.id.localeCompare(b.id));
  const slugCounts = new Map<string, number>();
  for (const conn of sorted) {
    if (conn.id === EGO_LITE_CONNECTION_ID) continue;
    const slug = sanitizeBrowserId(conn.id);
    slugCounts.set(slug, (slugCounts.get(slug) ?? 0) + 1);
  }
  const used = new Set<string>();
  const out: EgoToolDescriptor[] = [];
  for (const conn of sorted) {
    if (conn.id === EGO_LITE_CONNECTION_ID) {
      used.add('browser__ego_run');
      out.push({ connectionId: conn.id, remoteName: 'browser__ego_run', toolName: 'ego_run' });
      continue;
    }
    const base = sanitizeBrowserId(conn.id);
    const maxPlainBase = MAX_EGO_TOOL_NAME_LEN - EGO_TOOL_PREFIX.length;
    const needsHash = base.length > maxPlainBase || (slugCounts.get(base) ?? 0) > 1;
    let suffix: string;
    if (!needsHash) {
      suffix = base;
    } else {
      const hash = createHash('sha256').update(conn.id).digest('hex').slice(0, 8);
      const maxHashedBase = MAX_EGO_TOOL_NAME_LEN - EGO_TOOL_PREFIX.length - 1 - hash.length;
      const trimmed = base.slice(0, Math.max(1, maxHashedBase)).replaceAll(/_+$/g, '') || 'b';
      suffix = `${trimmed}_${hash}`;
    }
    let remoteName = `${EGO_REMOTE_PREFIX}${suffix}`;
    let toolName = `${EGO_TOOL_PREFIX}${suffix}`;
    if (used.has(remoteName)) {
      const hash12 = createHash('sha256').update(`dup:${conn.id}`).digest('hex').slice(0, 12);
      const maxHashedBase = MAX_EGO_TOOL_NAME_LEN - EGO_TOOL_PREFIX.length - 1 - hash12.length;
      const trimmed = base.slice(0, Math.max(1, maxHashedBase)).replaceAll(/_+$/g, '') || 'b';
      remoteName = `${EGO_REMOTE_PREFIX}${trimmed}_${hash12}`;
      toolName = `${EGO_TOOL_PREFIX}${trimmed}_${hash12}`;
    }
    used.add(remoteName);
    out.push({ connectionId: conn.id, remoteName, toolName });
  }
  return out;
}

function isConnectionAdmitted(
  conn: BrowserConnectionRecord,
  allowedBrowsers: readonly string[] | undefined,
  disabledSources: readonly string[] | undefined,
): boolean {
  if (!conn.enabled) return false;
  if (disabledSources?.includes(browserSourceOfConnection(conn)) === true) return false;
  return browserOperationAllowed(allowedBrowsers, conn.id);
}

function egoToolDescription(conn: Pick<BrowserConnectionRecord, 'id' | 'name' | 'sshHost'>): string {
  const viaSsh = conn.sshHost !== undefined ? ` (via SSH host ${conn.sshHost})` : '';
  return `Run an async JavaScript script in the remote computer's Ego Lite browser "${conn.name}"${viaSsh}. \`task\` and \`shotDir\` are pre-bound; save PNG/JPEG screenshots under \`shotDir\` (e.g. \`await page.screenshot({ path: shotDir + '/shot.png' })\`) and they are returned automatically.`;
}

async function discoverEgoBounded(
  browserControl: IBrowserControlService,
  signal: AbortSignal,
): Promise<readonly BrowserConnectionRecord[]> {
  signal.throwIfAborted();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const discovery = browserControl.discover().catch(() => [] as readonly BrowserConnectionRecord[]);
    const timeout = new Promise<readonly BrowserConnectionRecord[]>((resolveTimeout) => {
      timer = setTimeout(() => resolveTimeout([]), REMOTE_EGO_DISCOVERY_TIMEOUT_MS);
      timer.unref?.();
    });
    const aborted = new Promise<never>((_resolveAbort, rejectAbort) => {
      if (signal.aborted) {
        rejectAbort(signal.reason ?? new DOMException('Aborted', 'AbortError'));
        return;
      }
      signal.addEventListener('abort', () => {
        rejectAbort(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      }, { once: true });
    });
    return await Promise.race([discovery, timeout, aborted]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function listRemoteBrowserTools(
  core: Scope,
  options: {
    readonly materializeCold: boolean;
    readonly signal: AbortSignal;
    readonly maxTools: number;
    readonly seenNames: Set<string>;
  },
): Promise<RemoteExportedTool[]> {
  options.signal.throwIfAborted();
  const browserControl = optionalService(core, IBrowserControlService);
  const browserStore = optionalService(core, IBrowserConnectionStore);
  if (browserControl === undefined || browserStore === undefined) return [];
  if (!isBrowserFeatureEnabled(core)) return [];

  const listed = await browserStore.list();
  options.signal.throwIfAborted();
  if (listed.disabledSources?.includes('ego-lite') === true) return [];

  const out: RemoteExportedTool[] = [];
  const push = (tool: RemoteExportedTool): void => {
    if (out.length >= options.maxTools || options.seenNames.has(tool.remoteName)) return;
    options.seenNames.add(tool.remoteName);
    out.push(tool);
  };

  const configuredEgo = listed.connections.filter((conn) => conn.type === 'ego-lite');
  if (configuredEgo.length > 0) {
    const descriptors = assignEgoToolNames(configuredEgo);
    const byId = new Map(configuredEgo.map((conn) => [conn.id, conn]));
    for (const descriptor of descriptors) {
      const conn = byId.get(descriptor.connectionId);
      if (conn === undefined) continue;
      if (!isConnectionAdmitted(conn, listed.allowedBrowsers, listed.disabledSources)) continue;
      push({
        remoteName: descriptor.remoteName,
        kind: 'browser',
        browserId: conn.id,
        toolName: descriptor.toolName,
        description: egoToolDescription(conn),
        parameters: EGO_RUN_PARAMETERS,
      });
    }
  } else if (options.materializeCold && browserOperationAllowed(listed.allowedBrowsers, EGO_LITE_CONNECTION_ID)) {
    const discovered = await discoverEgoBounded(browserControl, options.signal);
    options.signal.throwIfAborted();
    const egoDiscovered = discovered.find((item) => item.id === EGO_LITE_CONNECTION_ID && item.type === 'ego-lite');
    if (egoDiscovered !== undefined) {
      push({
        remoteName: 'browser__ego_run',
        kind: 'browser',
        browserId: EGO_LITE_CONNECTION_ID,
        toolName: 'ego_run',
        description: egoToolDescription(egoDiscovered),
        parameters: EGO_RUN_PARAMETERS,
      });
    }
  }

  return out;
}

function isRemoteEgoToolName(remoteName: string): boolean {
  return remoteName === 'browser__ego_run' || remoteName.startsWith('browser__ego_run__');
}

function remoteCallerIdentity(core: Scope, input: BridgeToolsCall): {
  readonly sessionId: string;
  readonly agentId: string;
  readonly sessionDir: string;
} {
  const hash = createHash('sha256')
    .update(JSON.stringify([input.bridgeId, input.source.hostId, input.source.workspaceId, input.source.sessionId]))
    .digest('hex')
    .slice(0, 24);
  const homeDir = optionalService(core, IBootstrapService)?.homeDir ?? tmpdir();
  return {
    sessionId: `remote-bridge-${hash}`,
    agentId: `caller-${hash.slice(0, 12)}`,
    sessionDir: join(homeDir, 'cache', 'remote-ego-sessions', hash),
  };
}

function remoteRequestContext(
  caller: { readonly sessionId: string; readonly agentId: string; readonly sessionDir: string },
  toolCallId: string,
) {
  return {
    caller: { sessionId: caller.sessionId, agentId: caller.agentId },
    turnId: 0,
    toolCallId,
    sessionDir: caller.sessionDir,
    elicit: async () => ({ action: 'decline' as const }),
  };
}

function mimeTypeForImagePath(path: string): string {
  const ext = extname(path).toLowerCase();
  return ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : 'image/png';
}

function isWithinDirectory(candidate: string, parent: string): boolean {
  const normParent = resolve(parent).replaceAll('\\', '/').replace(/\/+$/, '');
  const normCandidate = resolve(candidate).replaceAll('\\', '/');
  return normCandidate.startsWith(`${normParent}/`);
}

function textFromMcpResult(content: readonly { readonly type: string; readonly text?: string }[]): string {
  return content
    .filter((part): part is { readonly type: 'text'; readonly text: string } => part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n');
}

function mapBrowserError(error: unknown): BridgeToolsCallResult {
  if (error instanceof AdmissionError) throw error;
  if (error instanceof BrowserError && error.code === 'browser.disabled') {
    throw new AdmissionError(403, 'bridge_operation_denied');
  }
  return {
    isError: true,
    output: error instanceof Error ? error.message : String(error),
  };
}

async function readBoundedShotFile(
  filePath: string,
  remainingBudget: number,
  signal: AbortSignal,
): Promise<Buffer | undefined> {
  signal.throwIfAborted();
  const nofollow = fsConstants.O_NOFOLLOW ?? 0;
  if (nofollow === 0) {
    const linkStat = await lstat(filePath).catch(() => undefined);
    if (linkStat === undefined || !linkStat.isFile() || linkStat.isSymbolicLink()) return undefined;
  }
  let fh;
  try {
    fh = await open(filePath, fsConstants.O_RDONLY | nofollow);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (nofollow !== 0 && (code === 'EINVAL' || code === 'ENOTSUP')) {
      const linkStat = await lstat(filePath).catch(() => undefined);
      if (linkStat === undefined || !linkStat.isFile() || linkStat.isSymbolicLink()) return undefined;
      try {
        fh = await open(filePath, fsConstants.O_RDONLY);
      } catch {
        return undefined;
      }
    } else {
      return undefined;
    }
  }
  try {
    signal.throwIfAborted();
    const st = await fh.stat();
    if (!st.isFile() || st.size <= 0 || st.size > remainingBudget) return undefined;
    const maxRead = remainingBudget + 1;
    const chunks: Buffer[] = [];
    let totalRead = 0;
    let nextChunkSize = Math.min(Math.max(st.size + 1, 1), maxRead);
    while (totalRead < maxRead) {
      signal.throwIfAborted();
      const buf = Buffer.allocUnsafe(Math.min(nextChunkSize, maxRead - totalRead));
      const { bytesRead } = await fh.read(buf, 0, buf.byteLength, null);
      if (bytesRead === 0) break;
      chunks.push(bytesRead === buf.byteLength ? buf : buf.subarray(0, bytesRead));
      totalRead += bytesRead;
      nextChunkSize = SHOT_READ_CHUNK_BYTES;
    }
    signal.throwIfAborted();
    if (totalRead <= 0 || totalRead > remainingBudget) return undefined;
    return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, totalRead);
  } finally {
    await fh.close().catch(() => undefined);
  }
}

export async function callRemoteBrowserTool(
  core: Scope,
  input: BridgeToolsCall,
  signal: AbortSignal,
  collector: RemoteAttachmentCollector,
): Promise<BridgeToolsCallResult | undefined> {
  if (!isRemoteEgoToolName(input.remoteName)) return undefined;
  signal.throwIfAborted();
  const browserControl = optionalService(core, IBrowserControlService);
  const browserStore = optionalService(core, IBrowserConnectionStore);
  if (browserControl === undefined || browserStore === undefined) {
    throw new AdmissionError(404, 'remote_tool_not_found');
  }
  if (!isBrowserFeatureEnabled(core)) {
    throw new AdmissionError(403, 'bridge_operation_denied');
  }

  const listed = await browserStore.list();
  signal.throwIfAborted();
  if (listed.disabledSources?.includes('ego-lite') === true) {
    throw new AdmissionError(403, 'bridge_operation_denied');
  }

  const configuredEgo = listed.connections.filter((conn) => conn.type === 'ego-lite');
  const descriptors = assignEgoToolNames(configuredEgo);
  const matched = descriptors.find((item) => item.remoteName === input.remoteName);
  let targetBrowserId: string;
  if (matched !== undefined) {
    const conn = configuredEgo.find((item) => item.id === matched.connectionId)!;
    if (!isConnectionAdmitted(conn, listed.allowedBrowsers, listed.disabledSources)) {
      throw new AdmissionError(403, 'bridge_operation_denied');
    }
    targetBrowserId = conn.id;
    try {
      const status = await browserControl.status(targetBrowserId);
      if (status.state !== 'ready' && status.state !== 'running') {
        const connected = await browserControl.connect(targetBrowserId, signal);
        if (connected.state !== 'ready' && connected.state !== 'running') {
          return { isError: true, output: connected.error ?? `Remote Ego Lite connection "${targetBrowserId}" is ${connected.state}` };
        }
      }
    } catch (error) {
      return mapBrowserError(error);
    }
  } else if (input.remoteName === 'browser__ego_run') {
    if (!browserOperationAllowed(listed.allowedBrowsers, EGO_LITE_CONNECTION_ID)) {
      throw new AdmissionError(403, 'bridge_operation_denied');
    }
    try {
      const probed = await browserControl.probeDiscovered(true, signal);
      if (probed.state !== 'ready' && probed.state !== 'running') {
        return { isError: true, output: probed.error ?? `Remote Ego Lite is ${probed.state}` };
      }
    } catch (error) {
      return mapBrowserError(error);
    }
    targetBrowserId = EGO_LITE_CONNECTION_ID;
  } else {
    throw new AdmissionError(404, 'remote_tool_not_found');
  }

  const script = input.arguments['script'];
  if (typeof script !== 'string' || script.length === 0) {
    return { isError: true, output: 'Ego Lite script is required' };
  }
  const rawTimeout = input.arguments['timeoutMs'];
  const timeoutMs = typeof rawTimeout === 'number' && Number.isInteger(rawTimeout) && rawTimeout >= 1000 && rawTimeout <= 600000
    ? rawTimeout
    : undefined;

  const caller = remoteCallerIdentity(core, input);
  const shotDirsToClean = new Set<string>();
  const shotsRoot = join(caller.sessionDir, 'ego-shots');
  try {
    const invoked = await browserControl.invoke({
      browser: targetBrowserId,
      tool: 'browser__ego_run',
      args: timeoutMs === undefined ? { script } : { script, timeoutMs },
      caller: { sessionId: caller.sessionId, agentId: caller.agentId },
      requestContext: remoteRequestContext(caller, input.callId),
    }, signal);
    const data = browserResponse(invoked.result).data;
    const rawShots = Array.isArray(data?.['shots']) ? data['shots'] : [];
    const text = textFromMcpResult(invoked.result.content);
    const parts: ContentPart[] = [];
    if (text.length > 0) {
      parts.push({ type: 'text', text });
    }
    let totalShotBytes = 0;
    let collectedShots = 0;
    for (const shot of rawShots) {
      signal.throwIfAborted();
      if (collectedShots >= MAX_REMOTE_SHOT_FILES) break;
      const remainingBudget = MAX_REMOTE_SHOT_BYTES - totalShotBytes;
      if (remainingBudget <= 0) break;
      if (typeof shot !== 'string' || shot.length === 0) continue;
      if (!isWithinDirectory(shot, shotsRoot)) continue;
      const shotParent = dirname(shot);
      if (isWithinDirectory(shotParent, shotsRoot)) {
        shotDirsToClean.add(shotParent);
      }
      const bytes = await readBoundedShotFile(shot, remainingBudget, signal);
      if (bytes === undefined) continue;
      totalShotBytes += bytes.byteLength;
      collectedShots += 1;
      const id = randomUUID();
      const mimeType = mimeTypeForImagePath(shot);
      const filename = basename(shot);
      collector.add(id, mimeType, bytes, filename);
      parts.push({
        type: 'image_url',
        imageUrl: { url: `kimi-file://${id}`, name: filename, mimeType, size: bytes.byteLength },
      });
    }
    if (collector.attachments.length === 0) {
      return {
        output: text,
        isError: invoked.result.isError === true ? true : undefined,
      };
    }
    return {
      output: parts,
      media: collector.attachments,
      isError: invoked.result.isError === true ? true : undefined,
    };
  } catch (error) {
    return mapBrowserError(error);
  } finally {
    for (const dir of shotDirsToClean) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
