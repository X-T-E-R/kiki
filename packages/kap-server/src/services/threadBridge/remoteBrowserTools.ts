import { createHash, randomUUID } from 'node:crypto';
import { lstat, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join, resolve } from 'node:path';
import {
  BrowserError,
  IBootstrapService,
  IBrowserConnectionStore,
  IBrowserControlService,
  IFlagService,
  IOptionalCapabilityPolicy,
  isBrowserOperation,
  type Scope,
} from '@kiki/agent-core-v2';
import type { ServiceIdentifier } from '@kiki/agent-core-v2/_base/di/instantiation';
import { mcpResultToExecutableOutput } from '@kiki/agent-core-v2/agent/mcp/output';
import { validateBrowserValues } from '@kiki/agent-core-v2/agent/tools/browser/browserTools';
import {
  browserOperationAllowed,
  browserSourceOfConnection,
  type BrowserConnectionRecord,
} from '@kiki/agent-core-v2/app/browser/browserConfig';
import { browserResponse } from '@kiki/agent-core-v2/app/browser/browserControlService';
import { EGO_LITE_CONNECTION_ID } from '@kiki/agent-core-v2/app/browser/ego/resolveCli';
import { NATIVE_BROWSER_FLAG_ID } from '@kiki/agent-core-v2/app/browser/flag';
import type { ContentPart } from '@kiki/agent-core-v2/kosong/contract/message';
import type { ExecutableToolOutput } from '@kiki/agent-core-v2/tool/toolContract';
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
const FORBIDDEN_REMOTE_BROWSER_TOOL_RE = /(?:^|_)(?:set_input_files|upload|download|save|pdf|trace|storage_state)(?:$|_)/i;
const FORBIDDEN_REMOTE_BROWSER_ARG_KEYS = new Set([
  'path',
  'filepath',
  'file',
  'files',
  'inputfiles',
  'downloadpath',
  'outputpath',
  'savepath',
  'destination',
  'dest',
  'targetpath',
  'dir',
  'directory',
]);

function hasForbiddenHostFileArg(value: unknown, depth = 0): boolean {
  if (depth > 8 || value === null || typeof value !== 'object') return false;
  if (Array.isArray(value)) {
    return value.some((item) => hasForbiddenHostFileArg(item, depth + 1));
  }
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_REMOTE_BROWSER_ARG_KEYS.has(key.toLowerCase())) return true;
    if (hasForbiddenHostFileArg(nested, depth + 1)) return true;
  }
  return false;
}

const EGO_RUN_PARAMETERS: Record<string, unknown> = {
  type: 'object',
  properties: {
    script: { type: 'string', minLength: 1 },
    timeoutMs: { type: 'integer', minimum: 1000, maximum: 600000 },
  },
  required: ['script'],
  additionalProperties: false,
};

const BROWSER_CONNECTIONS_PARAMETERS: Record<string, unknown> = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: ['list', 'status', 'check', 'connect', 'disconnect', 'catalog'] },
    browser: { type: 'string', minLength: 1, maxLength: 128 },
  },
  required: ['action'],
  additionalProperties: false,
};

const BROWSER_TABS_PARAMETERS: Record<string, unknown> = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: ['list', 'open', 'select', 'close'] },
    browser: { type: 'string', minLength: 1, maxLength: 128 },
    target: { type: 'string', minLength: 1 },
    url: { type: 'string' },
    label: { type: 'string' },
  },
  required: ['action'],
  additionalProperties: false,
};

const BROWSER_INVOKE_PARAMETERS: Record<string, unknown> = {
  type: 'object',
  properties: {
    browser: { type: 'string', minLength: 1, maxLength: 128 },
    tool: { type: 'string', minLength: 1 },
    args: { type: 'object', additionalProperties: true },
    tab: { type: 'string', minLength: 1 },
    frame: { type: 'string', minLength: 1 },
  },
  required: ['browser', 'tool'],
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

function assignEgoToolNames(connections: readonly BrowserConnectionRecord[]): readonly EgoToolDescriptor[] {
  const used = new Set<string>();
  const sorted = [...connections].toSorted((a, b) => a.id.localeCompare(b.id));
  const out: EgoToolDescriptor[] = [];
  for (const conn of sorted) {
    if (conn.id === EGO_LITE_CONNECTION_ID) {
      used.add('browser__ego_run');
      out.push({ connectionId: conn.id, remoteName: 'browser__ego_run', toolName: 'ego_run' });
      continue;
    }
    const base = sanitizeBrowserId(conn.id);
    let remoteName = `browser__ego_run__${base}`;
    let toolName = `ego_run_${base}`;
    if (used.has(remoteName)) {
      const hash = createHash('sha256').update(conn.id).digest('hex').slice(0, 6);
      remoteName = `browser__ego_run__${base}_${hash}`;
      toolName = `ego_run_${base}_${hash}`;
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
  const out: RemoteExportedTool[] = [];
  const push = (tool: RemoteExportedTool): void => {
    if (out.length >= options.maxTools || options.seenNames.has(tool.remoteName)) return;
    options.seenNames.add(tool.remoteName);
    out.push(tool);
  };

  const egoDisabled = listed.disabledSources?.includes('ego-lite') === true;
  if (!egoDisabled) {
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
  }

  const nonEgoAllowed = listed.connections.filter(
    (conn) => conn.type !== 'ego-lite' && isConnectionAdmitted(conn, listed.allowedBrowsers, listed.disabledSources),
  );
  if (nonEgoAllowed.length > 0) {
    const summary = nonEgoAllowed.map((conn) => `${conn.id} (${conn.type})`).join(', ');
    push({
      remoteName: 'browser__connections',
      kind: 'browser',
      toolName: 'connections',
      description: `List, check, connect, disconnect, or inspect catalogs for remote browser connections: ${summary}.`,
      parameters: BROWSER_CONNECTIONS_PARAMETERS,
    });
    push({
      remoteName: 'browser__tabs',
      kind: 'browser',
      toolName: 'tabs',
      description: `List, open, select, or close tabs on a connected remote browser connection (${summary}).`,
      parameters: BROWSER_TABS_PARAMETERS,
    });
    push({
      remoteName: 'browser__invoke',
      kind: 'browser',
      toolName: 'invoke',
      description: `Invoke a browser operation tool on a connected remote browser connection (${summary}).`,
      parameters: BROWSER_INVOKE_PARAMETERS,
    });
  }

  return out;
}

function isRemoteBrowserName(remoteName: string): boolean {
  return (
    remoteName === 'browser__ego_run' ||
    remoteName.startsWith('browser__ego_run__') ||
    remoteName === 'browser__connections' ||
    remoteName === 'browser__tabs' ||
    remoteName === 'browser__invoke'
  );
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

async function resolveAllowedNonEgoId(
  listed: Awaited<ReturnType<IBrowserConnectionStore['list']>>,
  requested: string | undefined,
): Promise<string> {
  const allowed = listed.connections.filter(
    (conn) => conn.type !== 'ego-lite' && isConnectionAdmitted(conn, listed.allowedBrowsers, listed.disabledSources),
  );
  const targetId = requested ?? listed.defaultBrowser ?? (allowed.length === 1 ? allowed[0]!.id : undefined);
  if (targetId === undefined) {
    throw new BrowserError('browser.not_found', `Specify a remote browser connection id. Available: ${allowed.map((c) => c.id).join(', ')}`);
  }
  const conn = listed.connections.find((item) => item.id === targetId);
  if (conn === undefined) {
    throw new BrowserError('browser.not_found', `Unknown browser connection "${targetId}"`);
  }
  if (!isConnectionAdmitted(conn, listed.allowedBrowsers, listed.disabledSources)) {
    throw new AdmissionError(403, 'bridge_operation_denied');
  }
  return targetId;
}

export async function callRemoteBrowserTool(
  core: Scope,
  input: BridgeToolsCall,
  signal: AbortSignal,
  collector: RemoteAttachmentCollector,
  shapeOutput: (output: ExecutableToolOutput, collector: RemoteAttachmentCollector) => BridgeToolsCallResult,
): Promise<BridgeToolsCallResult | undefined> {
  if (!isRemoteBrowserName(input.remoteName)) return undefined;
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
  const caller = remoteCallerIdentity(core, input);

  if (input.remoteName === 'browser__ego_run' || input.remoteName.startsWith('browser__ego_run__')) {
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
        if (typeof shot !== 'string' || shot.length === 0) continue;
        if (!isWithinDirectory(shot, shotsRoot)) continue;
        const shotParent = dirname(shot);
        if (isWithinDirectory(shotParent, shotsRoot)) {
          shotDirsToClean.add(shotParent);
        }
        let st;
        try {
          st = await lstat(shot);
        } catch {
          continue;
        }
        if (!st.isFile() || st.isSymbolicLink()) continue;
        if (st.size <= 0 || st.size > MAX_REMOTE_SHOT_BYTES || totalShotBytes + st.size > MAX_REMOTE_SHOT_BYTES) {
          continue;
        }
        const bytes = await readFile(shot);
        signal.throwIfAborted();
        if (bytes.byteLength <= 0 || bytes.byteLength > MAX_REMOTE_SHOT_BYTES || totalShotBytes + bytes.byteLength > MAX_REMOTE_SHOT_BYTES) {
          continue;
        }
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

  try {
    if (input.remoteName === 'browser__connections') {
      const action = input.arguments['action'];
      const requested = typeof input.arguments['browser'] === 'string' ? input.arguments['browser'] : undefined;
      if (action === 'list') {
        const full = await browserControl.list();
        const visible = full.connections.filter((conn) => isConnectionAdmitted(conn, full.allowedBrowsers, full.disabledSources));
        return { output: JSON.stringify({ connections: visible, defaultBrowser: full.defaultBrowser }, null, 2) };
      }
      const targetId = await resolveAllowedNonEgoId(listed, requested);
      if (action === 'status') return { output: JSON.stringify(await browserControl.status(targetId), null, 2) };
      if (action === 'check') return { output: JSON.stringify(await browserControl.check(targetId, signal), null, 2) };
      if (action === 'connect') return { output: JSON.stringify(await browserControl.connect(targetId, signal), null, 2) };
      if (action === 'disconnect') return { output: JSON.stringify(await browserControl.disconnect(targetId, signal), null, 2) };
      if (action === 'catalog') {
        const tools = (await browserControl.catalog(targetId, signal)).filter((tool) => isBrowserOperation(tool.name) && !FORBIDDEN_REMOTE_BROWSER_TOOL_RE.test(tool.name));
        return { output: JSON.stringify({ browser: targetId, operations: tools.map((tool) => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema })) }, null, 2) };
      }
      return { isError: true, output: `Unsupported browser__connections action: ${String(action)}` };
    }

    if (input.remoteName === 'browser__tabs') {
      const action = input.arguments['action'];
      const requested = typeof input.arguments['browser'] === 'string' ? input.arguments['browser'] : undefined;
      const targetId = await resolveAllowedNonEgoId(listed, requested);
      const requestContext = remoteRequestContext(caller, input.callId);
      if (action === 'list') {
        const tabs = await browserControl.tabs(targetId, signal, requestContext);
        return { output: JSON.stringify({ browser: targetId, tabs }, null, 2) };
      }
      if (action === 'open') {
        const args: Record<string, unknown> = {};
        if (typeof input.arguments['url'] === 'string') args['url'] = input.arguments['url'];
        if (typeof input.arguments['label'] === 'string') args['label'] = input.arguments['label'];
        validateBrowserValues(args);
        const invoked = await browserControl.invoke({
          browser: targetId,
          tool: 'agent_browser_tab_new',
          args,
          caller: { sessionId: caller.sessionId, agentId: caller.agentId },
          requestContext,
        }, signal);
        const execResult = await mcpResultToExecutableOutput(invoked.result, 'browser__tabs', { signal, attachmentStore: collector.store });
        const shaped = shapeOutput(execResult.output, collector);
        return execResult.isError === true ? { ...shaped, isError: true } : shaped;
      }
      if (action === 'select' || action === 'close') {
        const target = input.arguments['target'];
        if (typeof target !== 'string' || target.length === 0) {
          return { isError: true, output: 'target is required for select/close' };
        }
        const liveTabs = await browserControl.tabs(targetId, signal, requestContext);
        if (!liveTabs.some((entry) => entry.tabId === target || entry.targetId === target)) {
          return { isError: true, output: `Tab "${target}" does not belong to browser "${targetId}"` };
        }
        const invoked = await browserControl.invoke({
          browser: targetId,
          tool: action === 'select' ? 'agent_browser_tab_switch' : 'agent_browser_tab_close',
          args: { tab: target },
          caller: { sessionId: caller.sessionId, agentId: caller.agentId },
          requestContext,
        }, signal);
        const execResult = await mcpResultToExecutableOutput(invoked.result, 'browser__tabs', { signal, attachmentStore: collector.store });
        const shaped = shapeOutput(execResult.output, collector);
        return execResult.isError === true ? { ...shaped, isError: true } : shaped;
      }
      return { isError: true, output: `Unsupported browser__tabs action: ${String(action)}` };
    }

    const requested = typeof input.arguments['browser'] === 'string' ? input.arguments['browser'] : undefined;
    const tool = input.arguments['tool'];
    if (typeof tool !== 'string' || !isBrowserOperation(tool)) {
      return { isError: true, output: `Tool "${String(tool)}" is not an allowed browser operation` };
    }
    if (FORBIDDEN_REMOTE_BROWSER_TOOL_RE.test(tool)) {
      return { isError: true, output: `Remote browser operation "${tool}" is not allowed over Space Bridge because it accesses remote host files` };
    }
    const targetId = await resolveAllowedNonEgoId(listed, requested);
    const rawArgs = input.arguments['args'];
    const args = rawArgs !== null && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
      ? rawArgs as Record<string, unknown>
      : {};
    if (hasForbiddenHostFileArg(args)) {
      return { isError: true, output: `Remote browser operation "${tool}" rejected host-file path arguments over Space Bridge` };
    }
    const liveCatalog = await browserControl.catalog(targetId, signal);
    if (!liveCatalog.some((entry) => entry.name === tool)) {
      return { isError: true, output: `Tool "${tool}" is not available in browser "${targetId}" catalog` };
    }
    if (tool.startsWith('agent_browser_')) {
      validateBrowserValues(args);
    }
    const requestContext = remoteRequestContext(caller, input.callId);
    const requestedTab = typeof input.arguments['tab'] === 'string' ? input.arguments['tab'] : undefined;
    if (requestedTab !== undefined) {
      const liveTabs = await browserControl.tabs(targetId, signal, requestContext);
      if (!liveTabs.some((entry) => entry.tabId === requestedTab || entry.targetId === requestedTab)) {
        return { isError: true, output: `Tab "${requestedTab}" does not belong to browser "${targetId}"` };
      }
    }
    const invoked = await browserControl.invoke({
      browser: targetId,
      tool,
      args,
      tab: requestedTab,
      frame: typeof input.arguments['frame'] === 'string' ? input.arguments['frame'] : undefined,
      caller: { sessionId: caller.sessionId, agentId: caller.agentId },
      requestContext,
    }, signal);
    const execResult = await mcpResultToExecutableOutput(invoked.result, `browser__${tool}`, { signal, attachmentStore: collector.store });
    const shaped = shapeOutput(execResult.output, collector);
    return execResult.isError === true ? { ...shaped, isError: true } : shaped;
  } catch (error) {
    return mapBrowserError(error);
  }
}
