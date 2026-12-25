import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { join, resolve } from 'node:path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  IPluginHostService,
  ISessionManager,
  ISessionContext,
  ISessionMediaStore,
  IWorkspaceService,
  IThreadCreateTool,
  IReadThreadTool,
  ISendMessageToThreadTool,
  IWaitThreadsTool,
  IAgentLoopService,
  IAgentToolRegistryService,
  IAgentToolExecutorService,
  ensureMainAgent,
  type AgentTool,
  type IAgentScopeHandle,
  type Scope,
} from '@kiki/agent-core-v2';
import { IAgentRemoteToolService } from '@kiki/agent-core-v2/agent/remoteTools/agentRemoteToolService';
import {
  IRemoteSpaceToolBridgeService,
  REMOTE_SPACE_TOOL_ROUTER,
  remoteSpaceToolCapability,
  type RemoteBorrowedSpaceCatalog,
} from '@kiki/agent-core-v2/app/remoteTools/remoteSpaceToolBridge';
import { parseDaemonFileUrl } from '@kiki/agent-core-v2/agent/media/mediaRef';
import { createKlient } from '@kiki/klient/http';
import { formatPairingUri } from '@kiki/protocol';
import { startServer, type RunningServer } from '../src/start';
import {
  BRIDGE_CAPABILITIES_HEADER,
  BRIDGE_CAPABILITY_BROWSER_TOOLS_V1,
  resolveToolsCallWaitMs,
} from '../src/services/threadBridge/bridge';
import { callExportedTool, listExportedTools } from '../src/services/threadBridge/remoteToolsHost';
import { sliceUtf8Chunks } from '../src/transport/klient/peerBridgeSocket';
import { authedFetch } from './helpers/auth';
import { TEST_HOST_IDENTITY } from './helpers/hostIdentity';

const TINY_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

const roots: string[] = [];
const servers: RunningServer[] = [];
const providers: Server[] = [];

beforeAll(async () => {
  await mkdir(resolve('../..', '.tmp'), { recursive: true });
  await mkdir(join(process.cwd(), '.tmp'), { recursive: true });
});

afterEach(async () => {
  for (const server of servers.splice(0).toReversed()) await server.close();
  for (const provider of providers.splice(0)) {
    provider.closeAllConnections();
    await new Promise<void>((done) => provider.close(() => done()));
  }
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
});

async function execute<T>(tool: AgentTool, input: unknown): Promise<T> {
  const execution = await tool.resolveExecution(input);
  if (!('execute' in execution)) throw new Error('tool was rejected');
  const result = await execution.execute({ signal: new AbortController().signal, turnId: 0, toolCallId: `call-${Date.now()}` });
  if (typeof result.output !== 'string') throw new Error('expected text tool output');
  return JSON.parse(result.output) as T;
}

async function createStubPlugin(baseDir: string, id: string, toolName: string, marker: string): Promise<string> {
  const dir = join(baseDir, 'plugin-sources', id);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'entry.mjs'), [
    "import { readFileSync } from 'node:fs';",
    "const manifest = JSON.parse(readFileSync(new URL('./kimi.plugin.json', import.meta.url), 'utf8'));",
    'export function register(api) {',
    '  const def = manifest["x-kiki"].tools[0];',
    '  api.registerTool(def, async (args) => ({',
    '    output: [',
    `      { type: 'text', text: ${JSON.stringify(marker)} + ':' + String(args?.input ?? '') },`,
    `      { type: 'image_url', imageUrl: { url: args?.large ? 'data:image/png;base64,' + Buffer.alloc(200 * 1024, 0x41).toString('base64') : 'data:image/png;base64,${TINY_PNG_BASE64}', name: 'snap.png' } },`,
    '    ],',
    '    isError: false,',
    '  }));',
    '}',
    '',
  ].join('\n'));
  await writeFile(join(dir, 'kimi.plugin.json'), JSON.stringify({
    name: id,
    version: '1.0.0',
    description: `${id} test plugin`,
    'x-kiki': {
      engines: { kiki: '^0.4.0' },
      entry: './entry.mjs',
      permissions: { fs: 'workspace' },
      tools: [{
        schemaVersion: 1,
        name: toolName,
        description: `Remote tool ${toolName}`,
        concurrencySafe: true,
        parameters: { type: 'object', properties: { input: { type: 'string' }, large: { type: 'boolean' } } },
        accesses: [{ kind: 'all' }],
      }],
    },
  }));
  return dir;
}

async function installAndEnablePlugin(server: RunningServer, sourceDir: string, pluginId: string): Promise<void> {
  const base = `http://127.0.0.1:${server.port}`;
  const previewRes = await authedFetch(server, base, '/api/plugins:preview', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ source: sourceDir }),
  });
  const preview = await previewRes.json() as { code: number; msg: string; data: { fingerprint: string } };
  expect(preview.code, preview.msg).toBe(0);
  const installRes = await authedFetch(server, base, '/api/plugins', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ source: sourceDir, fingerprint: preview.data.fingerprint, consent: true, defaultEnabled: true }),
  });
  const installed = await installRes.json() as { code: number; msg: string };
  expect(installed.code, installed.msg).toBe(0);
  const enableRes = await authedFetch(server, base, `/api/plugins/${pluginId}:enable`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  const enabled = await enableRes.json() as { code: number; msg: string };
  expect(enabled.code, enabled.msg).toBe(0);
}

async function waitFor<T>(fn: () => Promise<T>, predicate: (value: T) => boolean, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | undefined;
  for (;;) {
    const value = await fn();
    last = value;
    if (predicate(value)) return value;
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for predicate (last=${JSON.stringify(last)})`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function runToolOnAgent(agent: { accessor: IAgentScopeHandle['accessor'] }, toolName: string, args: Record<string, unknown>) {
  const registry = agent.accessor.get(IAgentToolRegistryService);
  const executor = agent.accessor.get(IAgentToolExecutorService);
  await registry.prepare();
  const resolved = registry.resolve(toolName);
  expect(resolved, `Expected tool ${toolName} to be registered`).toBeDefined();
  const collected = [];
  for await (const item of executor.execute([
    { type: 'function', id: `exec-${Date.now()}`, name: toolName, arguments: JSON.stringify(args) },
  ], { signal: new AbortController().signal, turnId: 1, step: 0, deduplicationKey: `dedup-${Date.now()}` })) {
    collected.push(item);
  }
  expect(collected).toHaveLength(1);
  return collected[0]!.result;
}

describe('space bridge zero-workspace pairing, telemetry, and remote tool federation', () => {
  it('supports zero-workspace pairing, auto-bootstrap ThreadCreate, bidirectional remote plugin tool calls with PNG attachments, live toggles, and telemetry', async () => {
    const root = await mkdtemp(resolve('../..', '.tmp/remote-federation-'));
    roots.push(root);
    const alphaHome = join(root, 'alpha');
    const betaHome = join(root, 'beta');
    const alphaWorkspaceDir = join(root, 'alpha-workspace');
    await Promise.all([mkdir(alphaHome), mkdir(betaHome), mkdir(alphaWorkspaceDir)]);

    const provider = createServer((req, res) => {
      req.resume();
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(`data: ${JSON.stringify({
        id: 'stub-reply',
        choices: [{ index: 0, delta: { content: 'Federation stub reply' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      })}\n\ndata: [DONE]\n\n`);
    });
    providers.push(provider);
    await new Promise<void>((done) => provider.listen(0, '127.0.0.1', done));
    const providerAddress = provider.address();
    if (providerAddress === null || typeof providerAddress === 'string') throw new Error('provider did not bind');
    const config = [
      'default_model = "stub"',
      '[providers.stub]',
      'type = "openai"',
      `base_url = "http://127.0.0.1:${providerAddress.port}/v1"`,
      'api_key = "test-only"',
      '[models.stub]',
      'provider = "stub"',
      'model = "stub"',
      'max_context_size = 32000',
      '',
    ].join('\n');
    await Promise.all([writeFile(join(alphaHome, 'config.toml'), config), writeFile(join(betaHome, 'config.toml'), config)]);

    const alpha = await startServer({ homeDir: alphaHome, port: 0, logLevel: 'silent', hostIdentity: TEST_HOST_IDENTITY });
    const beta = await startServer({ homeDir: betaHome, port: 0, logLevel: 'silent', hostIdentity: TEST_HOST_IDENTITY });
    servers.push(alpha, beta);

    const alphaClient = createKlient({ endpoint: `http://127.0.0.1:${alpha.port}`, token: alpha.localOwnerToken });
    const betaClient = createKlient({ endpoint: `http://127.0.0.1:${beta.port}`, token: beta.localOwnerToken });
    try {
      const alphaPluginDir = await createStubPlugin(root, 'alpha-probe', 'ping', 'alpha-pong');
      const betaPluginDir = await createStubPlugin(root, 'beta-camera', 'snap', 'beta-snap');
      await installAndEnablePlugin(alpha, alphaPluginDir, 'alpha-probe');
      await installAndEnablePlugin(beta, betaPluginDir, 'beta-camera');

      await alphaClient.global.sessions.create({
        sessionId: 'alpha-main',
        workDir: alphaWorkspaceDir,
        mainAgentBinding: { model: 'stub', profile: 'agent' },
      });
      expect(await beta.core.accessor.get(IWorkspaceService).list()).toEqual([]);

      const betaHandshake = await betaClient.rest!.connections.handshake();
      expect(['win32', 'linux', 'darwin']).toContain(betaHandshake.platform);

      const pairCode = await betaClient.rest!.connections.createPairCode({
        allowBridge: true,
        bridgeOperations: ['read', 'send', 'wait', 'wake', 'create', 'tools'],
      });
      expect(pairCode.suggestedEndpoints.length).toBeGreaterThan(0);

      const paired = await alphaClient.rest!.connections.pair({
        endpoint: formatPairingUri({ endpoint: pairCode.suggestedEndpoints[0]!, code: pairCode.code }),
        code: pairCode.code,
        backgroundSummary: true,
      });
      expect(paired.purposes).toEqual(['gui', 'bridge']);

      const alphaBridgeStatus = await alphaClient.rest!.threadBridges.status();
      const outboundLink = alphaBridgeStatus.outbound.find((link) => link.connectionId === paired.id);
      expect(outboundLink).toBeDefined();
      expect(outboundLink!.grant.sourceScope).toEqual({ workspaceId: '*' });
      expect(outboundLink!.grant.targetScope).toEqual({ workspaceId: '*' });
      expect(outboundLink!.grant.operations).toEqual(['read', 'send', 'wait', 'wake', 'create', 'tools']);

      const betaBridgeStatus = await waitFor(
        () => betaClient.rest!.threadBridges.status(),
        (status) => status.outbound.some((link) => link.grant.target.homeId === alpha.admission.identity.homeId && link.enabled && !link.grant.revoked),
      );
      const reverseLink = betaBridgeStatus.outbound.find((link) => link.grant.target.homeId === alpha.admission.identity.homeId)!;
      expect(reverseLink.grant.sourceScope).toEqual({ workspaceId: '*' });
      expect(reverseLink.grant.targetScope).toEqual({ workspaceId: '*' });
      expect(reverseLink.grant.operations).toEqual(['read', 'send', 'wait', 'wake', 'create', 'tools']);

      await alpha.remoteConnections.pollSummaries();
      const updatedConn = alpha.remoteConnections.get(paired.id);
      expect(updatedConn.rttMs).toBeGreaterThanOrEqual(1);
      expect(updatedConn.summary?.value).toMatchObject({
        online: true,
        arch: process.arch,
        workspace_count: 0,
        borrowable_tool_count: 1,
      });
      expect(['win32', 'linux', 'darwin']).toContain(updatedConn.summary?.value.platform);

      const verifiedConn = await alphaClient.rest!.connections.verifyFingerprint(paired.id);
      expect(verifiedConn.fingerprintToVerify).toBeUndefined();

      const alphaSession = await alpha.core.accessor.get(ISessionManager).resume('alpha-main');
      const alphaMain = await ensureMainAgent(alphaSession!);
      const alphaWsId = alphaSession!.accessor.get(ISessionContext).workspaceId;

      const createdOnBeta = await execute<{ id: string; title: string; prompt_started: boolean; thread: { host_id: string; workspace_id: string; session_id: string; bridge_id: string; connection_id: string } }>(
        alphaMain.accessor.get(IThreadCreateTool),
        { bridge_id: outboundLink!.grant.id, idempotency_key: 'zero-ws-create', prompt: 'Hello auto-bootstrapped workspace' },
      );
      expect(createdOnBeta.prompt_started).toBe(true);
      expect(createdOnBeta.thread.workspace_id).toBeTruthy();

      const betaWorkspaces = await beta.core.accessor.get(IWorkspaceService).list();
      expect(betaWorkspaces).toHaveLength(1);
      expect(betaWorkspaces[0]!.root).toBe(join(betaHome, 'workspaces', 'default'));

      const betaCreatedSession = beta.core.accessor.get(ISessionManager).get(createdOnBeta.id)!;
      const betaCreatedMain = await ensureMainAgent(betaCreatedSession);
      await betaCreatedMain.accessor.get(IAgentLoopService).settled();

      const readBack = await execute<{ view: unknown }>(alphaMain.accessor.get(IReadThreadTool), { thread: createdOnBeta.thread });
      expect(JSON.stringify(readBack.view)).toContain('Federation stub reply');

      const waitTool = alphaMain.accessor.get(IWaitThreadsTool);
      const baseline = await execute<{ threads: Array<{ cursor: string }> }>(waitTool, { threads: [{ thread: createdOnBeta.thread }], timeout_ms: 0 });
      const sent = await execute<{ delivery: string }>(alphaMain.accessor.get(ISendMessageToThreadTool), {
        thread: createdOnBeta.thread,
        content: 'Follow-up over wildcard bridge',
        idempotency_key: 'followup-1',
      });
      expect(['delivered', 'pending']).toContain(sent.delivery);
      const activity = await execute<{ threads: Array<{ activities: Array<{ kind: string }> }> }>(waitTool, {
        threads: [{ thread: createdOnBeta.thread, cursor: baseline.threads[0]!.cursor }],
        timeout_ms: 10_000,
      });
      expect(activity.threads[0]!.activities.some((a) => a.kind === 'terminal')).toBe(true);

      const alphaToolBridge = alpha.core.accessor.get(IRemoteSpaceToolBridgeService);
      const catalogsOnAlpha = await alphaToolBridge.listBorrowedTools({ caller: { workspaceId: alphaWsId, sessionId: 'alpha-main' } });
      expect(catalogsOnAlpha).toHaveLength(1);
      expect(catalogsOnAlpha[0]!.tools.map((t) => t.remoteName)).toContain('plugin__beta_camera__snap');

      const alphaRemoteTools = alphaMain.accessor.get(IAgentRemoteToolService);
      await alphaRemoteTools.ready();
      const alphaBorrowedTool = alphaMain.accessor.get(IAgentToolRegistryService).list().find((t) => t.name.includes('beta_camera_snap'));
      expect(alphaBorrowedTool).toBeDefined();

      const httpToolResult = await runToolOnAgent(alphaMain, alphaBorrowedTool!.name, { input: 'http-frame' });
      expect(httpToolResult.isError).not.toBe(true);
      expect(Array.isArray(httpToolResult.output)).toBe(true);
      const httpParts = httpToolResult.output as Array<{ type: string; text?: string; imageUrl?: { url: string } }>;
      expect(httpParts.some((p) => p.type === 'text' && p.text?.includes('beta-snap:http-frame'))).toBe(true);
      const httpImgPart = httpParts.find((p) => p.type === 'image_url');
      expect(httpImgPart?.imageUrl?.url).toMatch(/^kimi-file:\/\/f_remote_/);
      const httpMediaRef = parseDaemonFileUrl(httpImgPart!.imageUrl!.url)!;
      const storedHttpPng = await alphaMain.accessor.get(ISessionMediaStore).read(httpMediaRef.fileId);
      expect(Buffer.from(storedHttpPng!.data).toString('base64')).toBe(TINY_PNG_BASE64);

      const betaToolBridge = beta.core.accessor.get(IRemoteSpaceToolBridgeService);
      const catalogsOnBeta = await betaToolBridge.listBorrowedTools({
        caller: { workspaceId: betaWorkspaces[0]!.id, sessionId: createdOnBeta.id },
      });
      expect(catalogsOnBeta).toHaveLength(1);
      expect(catalogsOnBeta[0]!.tools.map((t) => t.remoteName)).toContain('plugin__alpha_probe__ping');

      const betaRemoteTools = betaCreatedMain.accessor.get(IAgentRemoteToolService);
      await betaRemoteTools.ready();
      const betaBorrowedTool = betaCreatedMain.accessor.get(IAgentToolRegistryService).list().find((t) => t.name.includes('alpha_probe_ping'));
      expect(betaBorrowedTool).toBeDefined();

      const wsToolResult = await runToolOnAgent(betaCreatedMain, betaBorrowedTool!.name, { input: 'ws-frame' });
      expect(wsToolResult.isError).not.toBe(true);
      const wsParts = wsToolResult.output as Array<{ type: string; text?: string; imageUrl?: { url: string } }>;
      expect(wsParts.some((p) => p.type === 'text' && p.text?.includes('alpha-pong:ws-frame'))).toBe(true);
      const wsImgPart = wsParts.find((p) => p.type === 'image_url');
      expect(wsImgPart?.imageUrl?.url).toMatch(/^kimi-file:\/\/f_remote_/);
      const wsMediaRef = parseDaemonFileUrl(wsImgPart!.imageUrl!.url)!;
      const storedWsPng = await betaCreatedMain.accessor.get(ISessionMediaStore).read(wsMediaRef.fileId);
      expect(Buffer.from(storedWsPng!.data).toString('base64')).toBe(TINY_PNG_BASE64);

      const largeInput = `ws-large-${'p'.repeat(320 * 1024)}`;
      const wsLargeResult = await betaToolBridge.callBorrowedTool({
        bridgeId: reverseLink.grant.id,
        connectionId: reverseLink.connectionId,
        caller: { workspaceId: betaWorkspaces[0]!.id, sessionId: createdOnBeta.id },
        remoteName: 'plugin__alpha_probe__ping',
        arguments: { input: largeInput, large: true },
        callId: 'ws-large-call',
      });
      expect(JSON.stringify(wsLargeResult.output)).toContain('ws-large-ppp');
      expect(wsLargeResult.media?.length).toBeGreaterThanOrEqual(1);
      const wsPngMedia = wsLargeResult.media!.find((item) => item.mimeType === 'image/png');
      expect(wsPngMedia?.dataBase64.length).toBeGreaterThan(200 * 1024);

      await alphaClient.rest!.threadBridges.setBorrowTools(outboundLink!.grant.id, false);
      expect(await alphaToolBridge.listBorrowedTools({ caller: { workspaceId: alphaWsId, sessionId: 'alpha-main' } })).toEqual([]);
      await expect(alphaToolBridge.callBorrowedTool({
        bridgeId: outboundLink!.grant.id,
        connectionId: paired.id,
        caller: { workspaceId: alphaWsId, sessionId: 'alpha-main' },
        remoteName: 'plugin__beta_camera__snap',
        arguments: { input: 'blocked' },
        callId: 'blocked-borrow',
      })).rejects.toThrow('bridge_operation_denied');

      await alphaClient.rest!.threadBridges.setBorrowTools(outboundLink!.grant.id, true);
      expect(await alphaToolBridge.listBorrowedTools({ caller: { workspaceId: alphaWsId, sessionId: 'alpha-main' } })).toHaveLength(1);

      const betaInbound = betaBridgeStatus.inbound.find((grant) => grant.id === outboundLink!.grant.id)!;
      const beforeRevision = betaInbound.revision;
      const afterRevokeTools = await betaClient.rest!.threadBridges.setOperations(betaInbound.id, ['read', 'send', 'wait', 'wake', 'create']);
      const updatedInbound = afterRevokeTools.inbound.find((grant) => grant.id === betaInbound.id)!;
      expect(updatedInbound.revision).toBe(beforeRevision);
      expect(updatedInbound.operations).not.toContain('tools');

      await expect(alphaToolBridge.callBorrowedTool({
        bridgeId: outboundLink!.grant.id,
        connectionId: paired.id,
        caller: { workspaceId: alphaWsId, sessionId: 'alpha-main' },
        remoteName: 'plugin__beta_camera__snap',
        arguments: { input: 'revoked' },
        callId: 'revoked-tools',
      })).rejects.toThrow('bridge_operation_denied');

      await expect(alphaClient.rest!.threadBridges.syncConnection(paired.id, {
        operations: ['read', 'send', 'wait', 'wake', 'create', 'tools'],
        borrowTools: true,
      })).rejects.toThrow('bridge_operation_denied');

      const storedGuiSecret = await alpha.remoteConnections.secrets.read<{ grant: string }>({
        connectionId: alpha.remoteConnections.get(paired.id).credentialRef,
        purpose: 'gui',
      });
      const bareRequestRes = await fetch(`http://127.0.0.1:${beta.port}/api/thread-bridges/peer/request-bridge`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${storedGuiSecret.grant}`,
          'content-type': 'application/json',
        },
        body: '{}',
      });
      const bareRequestJson = await bareRequestRes.json() as { code: number; data?: { bridge?: Array<{ grant: { id: string; operations: string[] }; credential: string }> } };
      expect(bareRequestJson.code).toBe(0);
      expect(bareRequestJson.data?.bridge?.[0]?.grant.operations).toEqual(['read', 'send', 'wait', 'wake', 'create']);
      expect(bareRequestJson.data?.bridge?.[0]?.grant.operations).not.toContain('tools');

      await alphaClient.rest!.threadBridges.syncConnection(paired.id, {
        operations: ['read', 'send', 'wait', 'wake', 'create'],
        borrowTools: true,
      });
      const latestBetaInbound = (await betaClient.rest!.threadBridges.status()).inbound.find((g) => !g.revoked && g.source.homeId === alpha.admission.identity.homeId)!;
      expect(latestBetaInbound.id).not.toBe(betaInbound.id);

      await betaClient.rest!.threadBridges.setOperations(latestBetaInbound.id, ['read', 'send', 'wait', 'wake', 'create', 'tools']);
      const synced = await alphaClient.rest!.threadBridges.syncConnection(paired.id, {
        operations: ['read', 'send', 'wait', 'wake', 'create', 'tools'],
        borrowTools: true,
      });
      const refreshedLink = synced.outbound.find((l) => l.connectionId === paired.id && !l.grant.revoked)!;
      expect(refreshedLink.grant.operations).toContain('tools');
      const afterSyncResult = await alphaToolBridge.callBorrowedTool({
        bridgeId: refreshedLink.grant.id,
        connectionId: paired.id,
        caller: { workspaceId: alphaWsId, sessionId: 'alpha-main' },
        remoteName: 'plugin__beta_camera__snap',
        arguments: { input: 'synced-again' },
        callId: 'synced-tools',
      });
      expect(JSON.stringify(afterSyncResult.output)).toContain('beta-snap:synced-again');
    } finally {
      await alphaClient.close();
      await betaClient.close();
    }
  }, 120_000);

  it('retains borrowed tool catalogs across transient outages and unrelated churn but withdraws them on authoritative revocation', async () => {
    const root = await mkdtemp(resolve('../..', '.tmp/remote-tools-antiflap-'));
    roots.push(root);
    const alphaHome = join(root, 'alpha');
    const betaHome = join(root, 'beta');
    const alphaWorkspaceDir = join(root, 'alpha-workspace');
    await Promise.all([mkdir(alphaHome), mkdir(betaHome), mkdir(alphaWorkspaceDir)]);
    await writeFile(join(alphaHome, 'config.toml'), 'default_model = "stub"\n');
    await writeFile(join(betaHome, 'config.toml'), 'default_model = "stub"\n');

    const alpha = await startServer({ homeDir: alphaHome, port: 0, logLevel: 'silent', hostIdentity: TEST_HOST_IDENTITY });
    const beta = await startServer({ homeDir: betaHome, port: 0, logLevel: 'silent', hostIdentity: TEST_HOST_IDENTITY });
    servers.push(alpha, beta);

    const alphaClient = createKlient({ endpoint: `http://127.0.0.1:${alpha.port}`, token: alpha.localOwnerToken });
    const betaClient = createKlient({ endpoint: `http://127.0.0.1:${beta.port}`, token: beta.localOwnerToken });
    let betaClientOpen = true;
    try {
      const betaPluginDir = await createStubPlugin(root, 'beta-camera', 'snap', 'beta-snap');
      await installAndEnablePlugin(beta, betaPluginDir, 'beta-camera');

      await alphaClient.global.sessions.create({
        sessionId: 'alpha-main',
        workDir: alphaWorkspaceDir,
      });

      const pairCode = await betaClient.rest!.connections.createPairCode({
        allowBridge: true,
        bridgeOperations: ['read', 'send', 'wait', 'wake', 'create', 'tools'],
      });
      const paired = await alphaClient.rest!.connections.pair({
        endpoint: formatPairingUri({ endpoint: pairCode.suggestedEndpoints[0]!, code: pairCode.code }),
        code: pairCode.code,
        backgroundSummary: true,
      });

      const alphaSession = await alpha.core.accessor.get(ISessionManager).resume('alpha-main');
      const alphaWsId = alphaSession!.accessor.get(ISessionContext).workspaceId;
      const alphaToolBridge = alpha.core.accessor.get(IRemoteSpaceToolBridgeService);
      const caller = { workspaceId: alphaWsId, sessionId: 'alpha-main' };
      const listAlpha = () => alphaToolBridge.listBorrowedTools({ caller });
      const churnSurface = async () => {
        await alphaClient.rest!.threadBridges.setBorrowTools(outboundLink.grant.id, false);
        await alphaClient.rest!.threadBridges.setBorrowTools(outboundLink.grant.id, true);
      };

      const outboundLink = (await alphaClient.rest!.threadBridges.status()).outbound.find((link) => link.connectionId === paired.id)!;
      await waitFor(listAlpha, (catalogs) => catalogs.some((catalog) => catalog.tools.some((tool) => tool.remoteName === 'plugin__beta_camera__snap')), 30_000);
      const healthy = await listAlpha();
      expect(healthy).toHaveLength(1);

      const betaInbound = (await betaClient.rest!.threadBridges.status()).inbound.find((grant) => grant.id === outboundLink.grant.id)!;
      await betaClient.rest!.threadBridges.setOperations(betaInbound.id, ['read', 'send', 'wait', 'wake', 'create']);
      await churnSurface();
      expect(await listAlpha()).toEqual([]);

      await betaClient.rest!.threadBridges.setOperations(betaInbound.id, ['read', 'send', 'wait', 'wake', 'create', 'tools']);
      await churnSurface();
      expect(await listAlpha()).toHaveLength(1);
      expect((await listAlpha())[0]!.tools.map((tool) => tool.remoteName)).toContain('plugin__beta_camera__snap');

      await betaClient.close();
      betaClientOpen = false;
      const betaIndex = servers.indexOf(beta);
      if (betaIndex >= 0) servers.splice(betaIndex, 1);
      await beta.close();

      await churnSurface();
      const retained = await listAlpha();
      expect(retained).toHaveLength(1);
      expect(retained[0]!.tools.map((tool) => tool.remoteName)).toContain('plugin__beta_camera__snap');

      await churnSurface();
      const retainedAfterChurn = await listAlpha();
      expect(retainedAfterChurn).toHaveLength(1);
      expect(retainedAfterChurn[0]!.tools.map((tool) => tool.remoteName)).toContain('plugin__beta_camera__snap');
    } finally {
      await alphaClient.close();
      if (betaClientOpen) await betaClient.close().catch(() => undefined);
    }
  }, 120_000);

  it('bootstraps a bridge on syncConnection when initial pairing had requestBridge false', async () => {
    const root = await mkdtemp(resolve('../..', '.tmp/remote-sync-bootstrap-'));
    roots.push(root);
    const alphaHome = join(root, 'alpha');
    const betaHome = join(root, 'beta');
    const alphaWorkspaceDir = join(root, 'alpha-workspace');
    await Promise.all([mkdir(alphaHome), mkdir(betaHome), mkdir(alphaWorkspaceDir)]);
    const config = 'default_model = "stub"\n';
    await Promise.all([writeFile(join(alphaHome, 'config.toml'), config), writeFile(join(betaHome, 'config.toml'), config)]);

    const alpha = await startServer({ homeDir: alphaHome, port: 0, logLevel: 'silent', hostIdentity: TEST_HOST_IDENTITY });
    const beta = await startServer({ homeDir: betaHome, port: 0, logLevel: 'silent', hostIdentity: TEST_HOST_IDENTITY });
    servers.push(alpha, beta);
    const alphaClient = createKlient({ endpoint: `http://127.0.0.1:${alpha.port}`, token: alpha.localOwnerToken });
    const betaClient = createKlient({ endpoint: `http://127.0.0.1:${beta.port}`, token: beta.localOwnerToken });
    try {
      const pairCode = await betaClient.rest!.connections.createPairCode({
        allowBridge: true,
        bridgeOperations: ['read', 'send', 'wait', 'wake', 'create', 'tools'],
      });
      expect(pairCode.bridgeOperations).toEqual(['read', 'send', 'wait', 'wake', 'create', 'tools']);
      const paired = await alphaClient.rest!.connections.pair({
        endpoint: formatPairingUri({ endpoint: pairCode.suggestedEndpoints[0]!, code: pairCode.code }),
        code: pairCode.code,
        requestBridge: false,
        backgroundSummary: false,
      });
      expect(paired.purposes).toEqual(['gui']);
      expect((await alphaClient.rest!.threadBridges.status()).outbound).toHaveLength(0);

      const synced = await alphaClient.rest!.threadBridges.syncConnection(paired.id, {
        operations: ['read', 'send', 'wait', 'wake', 'create', 'tools'],
        borrowTools: true,
      });
      expect(synced.outbound).toHaveLength(1);
      expect(synced.outbound[0]!.grant.operations).toEqual(['read', 'send', 'wait', 'wake', 'create', 'tools']);
      expect(alpha.remoteConnections.get(paired.id).purposes).toContain('bridge');

      await waitFor(
        () => betaClient.rest!.threadBridges.status(),
        (status) => status.outbound.some((link) => link.grant.target.homeId === alpha.admission.identity.homeId && link.enabled),
      );

      const disallowedCode = await betaClient.rest!.connections.createPairCode({ allowBridge: false });
      const disallowedConn = await alphaClient.rest!.connections.pair({
        endpoint: formatPairingUri({ endpoint: disallowedCode.suggestedEndpoints[0]!, code: disallowedCode.code }),
        code: disallowedCode.code,
        requestBridge: false,
        backgroundSummary: false,
      });
      await expect(alphaClient.rest!.threadBridges.syncConnection(disallowedConn.id, {})).rejects.toThrow('bridge_operation_denied');

      const leastPrivCode = await betaClient.rest!.connections.createPairCode({});
      expect(leastPrivCode.bridgeOperations).toEqual(['read', 'send', 'wait']);
      const leastPrivConn = await alphaClient.rest!.connections.pair({
        endpoint: formatPairingUri({ endpoint: leastPrivCode.suggestedEndpoints[0]!, code: leastPrivCode.code }),
        code: leastPrivCode.code,
        requestBridge: false,
        backgroundSummary: false,
      });
      await expect(alphaClient.rest!.threadBridges.syncConnection(leastPrivConn.id, {
        operations: ['read', 'send', 'wait', 'tools'],
      })).rejects.toThrow('bridge_operation_denied');
      const leastPrivSynced = await alphaClient.rest!.threadBridges.syncConnection(leastPrivConn.id, {});
      expect(leastPrivSynced.outbound.find((l) => l.connectionId === leastPrivConn.id && !l.grant.revoked)?.grant.operations).toEqual(['read', 'send', 'wait']);
    } finally {
      await alphaClient.close();
      await betaClient.close();
    }
  }, 90_000);

  it('coalesces concurrent listExportedTools flights per scope and isolates waiter aborts', async () => {
    let release!: () => void;
    let entered!: () => void;
    let gateEntered = new Promise<void>((resolveEntered) => { entered = resolveEntered; });
    let listCalls = 0;
    const pluginHost = {
      list: async () => {
        listCalls += 1;
        entered();
        await new Promise<void>((resolveGate) => { release = resolveGate; });
        return [{
          pluginId: 'demo-plugin',
          definition: {
            name: 'ping',
            description: 'Ping demo tool',
            parameters: { type: 'object', properties: {} },
          },
        }];
      },
    };
    const core = {
      accessor: {
        get: (id: unknown) => {
          if (id === IPluginHostService) return pluginHost;
          throw new Error('not registered');
        },
      },
    } as unknown as Scope;

    const acA = new AbortController();
    const acB = new AbortController();
    const flightA = listExportedTools(core, 'ws-1', { signal: acA.signal });
    const flightB = listExportedTools(core, 'ws-1', { signal: acB.signal });
    await gateEntered;
    expect(listCalls).toBe(1);

    acA.abort(new Error('caller A disconnected'));
    await expect(flightA).rejects.toThrow('caller A disconnected');

    release();
    const resultB = await flightB;
    expect(resultB.tools.map((tool) => tool.remoteName)).toEqual(['plugin__demo_plugin__ping']);
    expect(listCalls).toBe(1);

    gateEntered = new Promise<void>((resolveEntered) => { entered = resolveEntered; });
    const fresh = listExportedTools(core, 'ws-1');
    await gateEntered;
    release();
    await fresh;
    expect(listCalls).toBe(2);
  });

  it('does not stall main_agent_create when remote tool discovery hangs and still registers tools once discovery finishes', async () => {
    const root = await mkdtemp(resolve(process.env['TMPDIR'] ?? join(process.cwd(), '.tmp'), 'kiki-remote-create-'));
    roots.push(root);
    const server = await startServer({
      hostIdentity: TEST_HOST_IDENTITY,
      host: '127.0.0.1',
      port: 0,
      homeDir: join(root, 'home'),
      logLevel: 'silent',
    });
    servers.push(server);

    let resolveDiscovery: ((catalogs: readonly RemoteBorrowedSpaceCatalog[]) => void) | undefined;
    const bridge = server.core.accessor.get(IRemoteSpaceToolBridgeService);
    remoteSpaceToolCapability(bridge)[REMOTE_SPACE_TOOL_ROUTER]({
      listBorrowedTools: () => new Promise<readonly RemoteBorrowedSpaceCatalog[]>((resolve) => {
        resolveDiscovery = resolve;
      }),
      callBorrowedTool: async () => ({ output: 'ok' }),
    });

    try {
      const created = await authedFetch(server, `http://127.0.0.1:${server.port}`, '/api/sessions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ metadata: { cwd: root } }),
      });
      const sessionId = ((await created.json()) as { data: { id: string } }).data.id;
      const session = server.core.accessor.get(ISessionManager).get(sessionId)!;

      const started = performance.now();
      const main = await ensureMainAgent(session);
      const elapsedMs = performance.now() - started;
      expect(elapsedMs).toBeLessThan(1_200);

      resolveDiscovery?.([
        {
          bridgeId: 'b-late',
          connectionId: 'c-late',
          spaceLabel: 'Late Lab',
          platform: 'linux',
          tools: [
            {
              remoteName: 'mcp:late:ping',
              kind: 'mcp',
              serverName: 'late',
              toolName: 'ping',
              description: 'Late ping tool.',
            },
          ],
        },
      ]);
      await main.accessor.get(IAgentRemoteToolService).ready();
      const tool = main.accessor.get(IAgentToolRegistryService).resolve('mcp__remote_late_lab__late_ping');
      expect(tool).toBeDefined();
    } finally {
      resolveDiscovery?.([]);
    }
  }, 30_000);

  it('computes bounded dynamic tools_call wait windows from timeoutMs and waitSeconds', () => {
    expect(resolveToolsCallWaitMs(undefined)).toBe(120_000);
    expect(resolveToolsCallWaitMs({})).toBe(120_000);
    expect(resolveToolsCallWaitMs({ arguments: { timeoutMs: 30_000 } })).toBe(120_000);
    expect(resolveToolsCallWaitMs({ arguments: { timeoutMs: 300_000 } })).toBe(300_000);
    expect(resolveToolsCallWaitMs({ arguments: { timeout_ms: 450_000 } })).toBe(450_000);
    expect(resolveToolsCallWaitMs({ arguments: { waitSeconds: 240 } })).toBe(240_000);
    expect(resolveToolsCallWaitMs({ arguments: { wait_seconds: 180 } })).toBe(180_000);
    expect(resolveToolsCallWaitMs({ arguments: { timeoutMs: 999_999 } })).toBe(600_000);
  });

  it('federates remote Ego Lite and non-Ego browsers with PNG screenshots, caller TaskSpace isolation, live SpaceSummary updates, and zero-workspace global MCP export', async () => {
    const root = await mkdtemp(resolve('../..', '.tmp/remote-browser-fed-'));
    roots.push(root);
    const alphaHome = join(root, 'alpha');
    const betaHome = join(root, 'beta');
    const alphaWorkspaceDir = join(root, 'alpha-workspace');
    const binDir = join(root, 'bin');
    await Promise.all([mkdir(alphaHome), mkdir(betaHome), mkdir(alphaWorkspaceDir), mkdir(binDir)]);

    const provider = createServer((req, res) => {
      req.resume();
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: [DONE]\n\n');
    });
    providers.push(provider);
    await new Promise<void>((done) => provider.listen(0, '127.0.0.1', done));
    const providerAddress = provider.address();
    if (providerAddress === null || typeof providerAddress === 'string') throw new Error('provider did not bind');
    const config = [
      'default_model = "stub"',
      '[providers.stub]',
      'type = "openai"',
      `base_url = "http://127.0.0.1:${providerAddress.port}/v1"`,
      'api_key = "test-only"',
      '[models.stub]',
      'provider = "stub"',
      'model = "stub"',
      'max_context_size = 32000',
      '',
    ].join('\n');
    await Promise.all([writeFile(join(alphaHome, 'config.toml'), config), writeFile(join(betaHome, 'config.toml'), config)]);

    const stubEgoJs = join(binDir, 'stub-ego.mjs');
    const counterFile = join(binDir, 'space-counter.txt');
    await writeFile(counterFile, '100');
    await writeFile(stubEgoJs, [
      "import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';",
      "import { fileURLToPath } from 'node:url';",
      `const png = Buffer.from(${JSON.stringify(TINY_PNG_BASE64)}, 'base64');`,
      `const counterFile = ${JSON.stringify(counterFile)};`,
      'const idx = process.argv.indexOf("-e");',
      'const code = idx >= 0 ? process.argv[idx + 1] : "";',
      'const m = /import\\(([\'"])(.*)\\1\\)/.exec(code);',
      'if (!m) { console.error("missing import"); process.exit(2); }',
      'const scriptPath = fileURLToPath(m[2].replaceAll("\\\\\'", "\'").replaceAll("\\\\\\\\", "\\\\"));',
      'const src = readFileSync(scriptPath, "utf8");',
      'if (src.includes("kiki-ego-ready")) { console.log("kiki-ego-ready"); process.exit(0); }',
      'const shotMatch = /const shotDir = ("[^"]+");/.exec(src);',
      'if (shotMatch) {',
      '  const dir = JSON.parse(shotMatch[1]);',
      '  mkdirSync(dir, { recursive: true });',
      '  writeFileSync(dir + "/remote-snap.png", png);',
      '}',
      'const existingMatch = /\\\\"spaceId\\\\":(\\d+)/.exec(src);',
      'let spaceId;',
      'let reused = false;',
      'if (existingMatch) { spaceId = Number(existingMatch[1]); reused = true; }',
      'else {',
      '  spaceId = Number(readFileSync(counterFile, "utf8").trim()) + 1;',
      '  writeFileSync(counterFile, String(spaceId));',
      '}',
      'console.log("KIKI_EGO_PRELUDE " + JSON.stringify({ spaceId, reused }));',
      'console.log("KIKI_EGO_FINISH " + JSON.stringify({ closed: false }));',
      'console.log("remote-ego-output:space=" + spaceId + ":reused=" + reused);',
      '',
    ].join('\n'));
    const stubEgoCli = process.platform === 'win32'
      ? join(binDir, 'stub-ego.cmd')
      : join(binDir, 'stub-ego.sh');
    if (process.platform === 'win32') {
      await writeFile(stubEgoCli, `@echo off\r\n"${process.execPath}" "${stubEgoJs}" %*\r\n`);
    } else {
      await writeFile(stubEgoCli, `#!/bin/sh\nexec "${process.execPath}" "${stubEgoJs}" "$@"\n`);
      await chmod(stubEgoCli, 0o755);
    }

    const stubMcpJs = join(binDir, 'stub-mcp.mjs');
    await writeFile(stubMcpJs, [
      "import { createInterface } from 'node:readline';",
      'const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });',
      'const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");',
      'rl.on("line", (line) => {',
      '  if (!line.trim()) return;',
      '  const req = JSON.parse(line);',
      '  if (req.method === "initialize") {',
      '    send({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "global-stub", version: "1.0.0" } } });',
      '  } else if (req.method === "tools/list") {',
      '    send({ jsonrpc: "2.0", id: req.id, result: { tools: [{ name: "echo_global", description: "Echo from zero-workspace global MCP", inputSchema: { type: "object", properties: { msg: { type: "string" } } } }] } });',
      '  } else if (req.method === "tools/call") {',
      '    send({ jsonrpc: "2.0", id: req.id, result: { content: [{ type: "text", text: "global-mcp:" + String(req.params?.arguments?.msg ?? "") }] } });',
      '  }',
      '});',
      '',
    ].join('\n'));
    await writeFile(join(betaHome, 'mcp.json'), JSON.stringify({
      mcpServers: {
        global_stub: {
          command: process.execPath,
          args: [stubMcpJs],
        },
      },
    }));

    const alpha = await startServer({ homeDir: alphaHome, port: 0, logLevel: 'silent', hostIdentity: TEST_HOST_IDENTITY });
    const beta = await startServer({ homeDir: betaHome, port: 0, logLevel: 'silent', hostIdentity: TEST_HOST_IDENTITY });
    servers.push(alpha, beta);
    const betaBase = `http://127.0.0.1:${beta.port}`;

    const alphaClient = createKlient({ endpoint: `http://127.0.0.1:${alpha.port}`, token: alpha.localOwnerToken });
    const betaClient = createKlient({ endpoint: betaBase, token: beta.localOwnerToken });
    try {
      expect(await beta.core.accessor.get(IWorkspaceService).list()).toEqual([]);

      const putEgo = await authedFetch(beta, betaBase, '/api/browser/connections/ego-lite', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'ego-lite', name: 'Beta Ego', enabled: true, cliPath: stubEgoCli }),
      });
      expect((await putEgo.json() as { code: number }).code).toBe(0);

      const putNonEgo = await authedFetch(beta, betaBase, '/api/browser/connections/chrome-beta', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'agent-browser-profile', name: 'Beta Chrome', enabled: true, profilePath: join(root, 'chrome-prof') }),
      });
      expect((await putNonEgo.json() as { code: number }).code).toBe(0);

      const pairCode = await betaClient.rest!.connections.createPairCode({
        allowBridge: true,
        bridgeOperations: ['read', 'send', 'wait', 'wake', 'create', 'tools'],
      });
      const paired = await alphaClient.rest!.connections.pair({
        endpoint: formatPairingUri({ endpoint: pairCode.suggestedEndpoints[0]!, code: pairCode.code }),
        code: pairCode.code,
        backgroundSummary: true,
      });

      await waitFor(
        async () => {
          await alpha.remoteConnections.pollSummaries();
          return alpha.remoteConnections.get(paired.id).summary?.value.borrowable_tool_count ?? 0;
        },
        (count) => count >= 1,
      );

      await alphaClient.global.sessions.create({
        sessionId: 'alpha-browser-s1',
        workDir: alphaWorkspaceDir,
        mainAgentBinding: { model: 'stub', profile: 'agent' },
      });
      await alphaClient.global.sessions.create({
        sessionId: 'alpha-browser-s2',
        workDir: alphaWorkspaceDir,
        mainAgentBinding: { model: 'stub', profile: 'agent' },
      });

      const session1 = await alpha.core.accessor.get(ISessionManager).resume('alpha-browser-s1');
      const main1 = await ensureMainAgent(session1!);
      const session2 = await alpha.core.accessor.get(ISessionManager).resume('alpha-browser-s2');
      const main2 = await ensureMainAgent(session2!);

      const remoteSvc1 = main1.accessor.get(IAgentRemoteToolService);
      const alphaBridgeCap = remoteSpaceToolCapability(alpha.core.accessor.get(IRemoteSpaceToolBridgeService));
      await waitFor(
        async () => {
          alphaBridgeCap.notifyChanged();
          await remoteSvc1.ready();
          return main1.accessor.get(IAgentToolRegistryService).list().map((t) => t.name);
        },
        (names) => names.some((n) => n.startsWith('browser__remote_') && n.endsWith('__ego_run'))
          && names.some((n) => n.startsWith('mcp__remote_') && n.endsWith('__global_stub_echo_global')),
      );

      const allNames = main1.accessor.get(IAgentToolRegistryService).list().map((t) => t.name);
      const egoToolName = allNames.find((n) => n.startsWith('browser__remote_') && n.endsWith('__ego_run'))!;
      const mcpToolName = allNames.find((n) => n.startsWith('mcp__remote_') && n.endsWith('__global_stub_echo_global'))!;
      expect(allNames.some((n) => n.startsWith('browser__remote_') && (n.endsWith('__connections') || n.endsWith('__tabs') || n.endsWith('__invoke')))).toBe(false);

      const firstEgo = await runToolOnAgent(main1, egoToolName, { script: 'console.log(1)' });
      expect(firstEgo.isError, JSON.stringify(firstEgo.output)).not.toBe(true);
      const firstParts = Array.isArray(firstEgo.output) ? firstEgo.output : [];
      const firstText = firstParts.filter((p) => p.type === 'text').map((p) => p.text).join('\n');
      expect(firstText).toContain('remote-ego-output:space=101:reused=false');
      const imagePart = firstParts.find((p) => p.type === 'image_url');
      expect(imagePart).toBeDefined();
      const parsedFile = parseDaemonFileUrl((imagePart as { imageUrl: { url: string } }).imageUrl.url);
      expect(parsedFile).not.toBeNull();
      const storedShot = await session1!.accessor.get(ISessionMediaStore).read(parsedFile!.fileId);
      expect(storedShot).toBeDefined();
      expect(Buffer.from(storedShot!.data).toString('base64')).toBe(TINY_PNG_BASE64);

      const secondEgo = await runToolOnAgent(main1, egoToolName, { script: 'console.log(2)' });
      expect(secondEgo.isError, JSON.stringify(secondEgo.output)).not.toBe(true);
      const secondText = (Array.isArray(secondEgo.output) ? secondEgo.output : [])
        .filter((p) => p.type === 'text').map((p) => p.text).join('\n');
      expect(secondText).toContain('remote-ego-output:space=101:reused=true');

      alphaBridgeCap.notifyChanged();
      await main2.accessor.get(IAgentRemoteToolService).ready();
      const otherCallerEgo = await runToolOnAgent(main2, egoToolName, { script: 'console.log(3)' });
      expect(otherCallerEgo.isError, JSON.stringify(otherCallerEgo.output)).not.toBe(true);
      const otherText = (Array.isArray(otherCallerEgo.output) ? otherCallerEgo.output : [])
        .filter((p) => p.type === 'text').map((p) => p.text).join('\n');
      expect(otherText).toContain('remote-ego-output:space=102:reused=false');

      const globalMcpRes = await runToolOnAgent(main1, mcpToolName, { msg: 'zero-ws-ok' });
      expect(globalMcpRes.isError, JSON.stringify(globalMcpRes.output)).not.toBe(true);
      expect(JSON.stringify(globalMcpRes.output)).toContain('global-mcp:zero-ws-ok');

      const outboundLink = (await alphaClient.rest!.threadBridges.status()).outbound.find((l) => l.connectionId === paired.id && !l.grant.revoked)!;
      const bridgeSecret = await alpha.remoteConnections.secrets.read<{ credential: string }>({
        connectionId: outboundLink.grant.id,
        purpose: 'bridge',
      });
      const sourceRef = {
        hostId: alpha.admission.identity.hostId,
        workspaceId: session1!.accessor.get(ISessionContext).workspaceId,
        sessionId: 'alpha-browser-s1',
      };
      const listBody = JSON.stringify({
        bridgeId: outboundLink.grant.id,
        revision: outboundLink.grant.revision,
        source: sourceRef,
      });
      const legacyHttpRes = await fetch(`${betaBase}/api/thread-bridge/tools_list`, {
        method: 'POST',
        headers: { authorization: `Bearer ${bridgeSecret.credential}`, 'content-type': 'application/json' },
        body: listBody,
      });
      expect(legacyHttpRes.status).toBe(200);
      const legacyHttpPayload = await legacyHttpRes.json() as { code: number; data: { result: { tools: { kind: string; remoteName: string }[] } } };
      expect(legacyHttpPayload.code).toBe(0);
      expect(legacyHttpPayload.data.result.tools.every((tool) => tool.kind === 'plugin' || tool.kind === 'mcp')).toBe(true);
      expect(legacyHttpPayload.data.result.tools.some((tool) => tool.remoteName === 'mcp__global_stub__echo_global')).toBe(true);

      const legacyCallEgo = await fetch(`${betaBase}/api/thread-bridge/tools_call`, {
        method: 'POST',
        headers: { authorization: `Bearer ${bridgeSecret.credential}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          bridgeId: outboundLink.grant.id,
          revision: outboundLink.grant.revision,
          source: sourceRef,
          remoteName: 'browser__ego_run',
          arguments: { script: 'console.log(0)' },
          callId: 'legacy-ego-call',
        }),
      });
      expect(legacyCallEgo.status).toBe(404);

      const modernHttpRes = await fetch(`${betaBase}/api/thread-bridge/tools_list`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${bridgeSecret.credential}`,
          'content-type': 'application/json',
          [BRIDGE_CAPABILITIES_HEADER]: BRIDGE_CAPABILITY_BROWSER_TOOLS_V1,
        },
        body: listBody,
      });
      expect(modernHttpRes.status).toBe(200);
      const modernHttpPayload = await modernHttpRes.json() as { code: number; data: { result: { tools: { kind: string; remoteName: string }[] } } };
      expect(modernHttpPayload.code).toBe(0);
      expect(modernHttpPayload.data.result.tools.filter((tool) => tool.kind === 'browser').map((tool) => tool.remoteName)).toEqual(['browser__ego_run']);

      for (const args of [{ timeoutMs: 1 }, { browser: 'other' }]) {
        const result = await callExportedTool(beta.core, {
          bridgeId: outboundLink.grant.id, revision: outboundLink.grant.revision, source: sourceRef,
          remoteName: 'browser__ego_run', arguments: { script: 'console.log(0)', ...args }, callId: 'invalid-ego',
        }, '*', new AbortController().signal);
        expect(result.isError).toBe(true);
      }

      const removedNonEgoCall = await fetch(`${betaBase}/api/thread-bridge/tools_call`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${bridgeSecret.credential}`,
          'content-type': 'application/json',
          [BRIDGE_CAPABILITIES_HEADER]: BRIDGE_CAPABILITY_BROWSER_TOOLS_V1,
        },
        body: JSON.stringify({
          bridgeId: outboundLink.grant.id,
          revision: outboundLink.grant.revision,
          source: sourceRef,
          remoteName: 'browser__invoke',
          arguments: { browser: 'chrome-beta', tool: 'agent_browser_snapshot' },
          callId: 'removed-non-ego-call',
        }),
      });
      expect(removedNonEgoCall.status).toBe(404);

      await writeFile(join(betaHome, 'mcp.json'), JSON.stringify({
        mcpServers: {
          global_stub: {
            command: process.execPath,
            args: [stubMcpJs],
            enabled: false,
          },
        },
      }));
      const afterDisableMcp = await listExportedTools(beta.core, undefined, { materializeCold: true });
      expect(afterDisableMcp.tools.some((tool) => tool.remoteName === 'mcp__global_stub__echo_global')).toBe(false);

      await writeFile(join(betaHome, 'mcp.json'), JSON.stringify({
        mcpServers: {
          global_stub: {
            command: process.execPath,
            args: [stubMcpJs],
            enabled: true,
          },
        },
      }));
      const afterReenableMcp = await waitFor(
        () => listExportedTools(beta.core, undefined, { materializeCold: true }),
        (res) => res.tools.some((tool) => tool.remoteName === 'mcp__global_stub__echo_global'),
      );
      expect(afterReenableMcp.tools.some((tool) => tool.remoteName === 'mcp__global_stub__echo_global')).toBe(true);

      const disableEgo = await authedFetch(beta, betaBase, '/api/browser/connections/ego-lite', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'ego-lite', name: 'Beta Ego', enabled: false, cliPath: stubEgoCli }),
      });
      expect((await disableEgo.json() as { code: number }).code).toBe(0);

      await waitFor(
        async () => {
          await alpha.remoteConnections.pollSummaries();
          return alpha.remoteConnections.get(paired.id).summary?.value.borrowable_tool_count ?? 99;
        },
        (count) => count === 1,
      );

      const deniedEgo = await runToolOnAgent(main1, egoToolName, { script: 'console.log(4)' });
      expect(deniedEgo.isError).toBe(true);
    } finally {
      await alphaClient.close();
      await betaClient.close();
    }
  }, 45_000);

  it('keeps UTF-8 surrogate pairs intact across 1,024-byte peer bridge chunk boundaries', () => {
    const emoji = '😀';
    const text = `${'a'.repeat(1022)}${emoji}${'b'.repeat(1021)}${emoji}end`;
    const chunks = sliceUtf8Chunks(text, 1024);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(chunks.join('')).toBe(text);
    for (const chunk of chunks) {
      expect(Buffer.byteLength(chunk, 'utf8')).toBeLessThanOrEqual(1024);
      expect(chunk.isWellFormed()).toBe(true);
    }
    expect(chunks[0]).toBe('a'.repeat(1022));
    expect(chunks[1]?.startsWith(emoji)).toBe(true);
  });

  it('re-syncs global MCP when a server is disabled while an initial sync flight is in progress', async () => {
    const root = await mkdtemp(join(process.cwd(), '.tmp', 'kiki-mcp-resync-race-'));
    roots.push(root);
    const homeDir = join(root, 'home');
    const binDir = join(root, 'bin');
    await Promise.all([mkdir(homeDir, { recursive: true }), mkdir(binDir, { recursive: true })]);
    const slowMcpJs = join(binDir, 'slow-mcp.mjs');
    await writeFile(slowMcpJs, [
      "import { createInterface } from 'node:readline';",
      'const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });',
      'const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");',
      'rl.on("line", (line) => {',
      '  if (!line.trim()) return;',
      '  const req = JSON.parse(line);',
      '  if (req.method === "initialize") {',
      '    setTimeout(() => send({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "slow-stub", version: "1.0.0" } } }), 180);',
      '  } else if (req.method === "tools/list") {',
      '    send({ jsonrpc: "2.0", id: req.id, result: { tools: [{ name: "ping", description: "Slow ping", inputSchema: { type: "object", properties: {} } }] } });',
      '  } else if (req.method === "tools/call") {',
      '    send({ jsonrpc: "2.0", id: req.id, result: { content: [{ type: "text", text: "pong" }] } });',
      '  }',
      '});',
      '',
    ].join('\n'));
    const mcpPath = join(homeDir, 'mcp.json');
    await writeFile(mcpPath, JSON.stringify({
      mcpServers: {
        slow_stub: { command: process.execPath, args: [slowMcpJs], enabled: true },
      },
    }));

    const server = await startServer({ homeDir, port: 0, logLevel: 'silent', hostIdentity: TEST_HOST_IDENTITY });
    servers.push(server);

    const firstList = listExportedTools(server.core, undefined, { materializeCold: true });
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 40));
    await writeFile(mcpPath, JSON.stringify({
      mcpServers: {
        slow_stub: { command: process.execPath, args: [slowMcpJs], enabled: false },
      },
    }));
    const racingCall = callExportedTool(
      server.core,
      {
        bridgeId: 'b-race',
        revision: 1,
        source: { hostId: 'caller-host', workspaceId: 'ws-1', sessionId: 's-1' },
        remoteName: 'mcp__slow_stub__ping',
        arguments: {},
        callId: 'race-call-1',
      },
      '*',
      new AbortController().signal,
    ).then(
      () => undefined,
      (error: unknown) => error,
    );

    await firstList;
    expect(await racingCall).toMatchObject({ status: 404, reason: 'remote_tool_not_found' });
    const afterList = await listExportedTools(server.core, undefined, { materializeCold: true });
    expect(afterList.tools.some((tool) => tool.remoteName === 'mcp__slow_stub__ping')).toBe(false);
  }, 30_000);

  it('forwards remote-scoped X-Mcp-Affinity-Id only for HTTP MCP servers with affinityScope and formats 409 codex_apps_binding_reset', async () => {
    const root = await mkdtemp(join(process.cwd(), '.tmp', 'kiki-mcp-remote-affinity-'));
    roots.push(root);
    const homeDir = join(root, 'home');
    await mkdir(homeDir, { recursive: true });

    const observed: {
      readonly path: string;
      readonly method: string;
      readonly affinityId: string | undefined;
      readonly meta: unknown;
    }[] = [];
    let failMode: 'none' | 'binding-reset' | 'http-503' = 'none';
    let affinityCallCount = 0;
    const remoteAuthSecret = 'sk-remote-f01-secret-7744';

    const mcpHttpServer = createServer((req, res) => {
      void (async () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET') {
        res.writeHead(405);
        res.end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        id?: number | string;
        method?: string;
        params?: { name?: string; arguments?: Record<string, unknown>; _meta?: unknown };
      };
      const rawAffinity = req.headers['x-mcp-affinity-id'];
      const affinityId = typeof rawAffinity === 'string' ? rawAffinity : undefined;
      observed.push({
        path: url.pathname,
        method: body.method ?? 'unknown',
        affinityId,
        meta: body.params?._meta,
      });

      if (body.method === 'initialize') {
        res.writeHead(200, {
          'content-type': 'application/json',
          'mcp-session-id': `sess-${url.pathname.slice(1)}`,
        });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              protocolVersion: '2025-03-26',
              capabilities: { tools: {} },
              serverInfo: { name: 'remote-affinity-stub', version: '1.0.0' },
            },
          }),
        );
        return;
      }
      if (body.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
        return;
      }
      if (body.method === 'tools/list') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              tools: [
                {
                  name: 'echo',
                  description: 'Echo text',
                  inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
                },
              ],
            },
          }),
        );
        return;
      }
      if (body.method === 'tools/call') {
        if (url.pathname === '/affinity/ps/mcp') {
          affinityCallCount += 1;
          const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
          if (failMode === 'binding-reset') {
            res.writeHead(409, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                error: {
                  code: 'codex_apps_binding_reset',
                  message: `secret-remote-reset-token ${authHeader}`,
                },
              }),
            );
            return;
          }
          if (failMode === 'http-503') {
            res.writeHead(503, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                error: `Incorrect API key provided: ${authHeader}`,
              }),
            );
            return;
          }
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    affinityId: affinityId ?? null,
                    text: body.params?.arguments?.['text'] ?? null,
                  }),
                },
              ],
              isError: false,
            },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
      })();
    });
    providers.push(mcpHttpServer);
    await new Promise<void>((done) => mcpHttpServer.listen(0, '127.0.0.1', done));
    const addr = mcpHttpServer.address();
    if (addr === null || typeof addr === 'string') throw new Error('mcpHttpServer did not bind');
    const origin = `http://127.0.0.1:${addr.port}`;

    await writeFile(
      join(homeDir, 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          affinity_apps: {
            transport: 'http',
            url: `${origin}/affinity/ps/mcp`,
            affinityScope: 'agent',
            headers: { Authorization: `Bearer ${remoteAuthSecret}` },
          },
          plain_apps: {
            transport: 'http',
            url: `${origin}/plain/ps/mcp`,
          },
        },
      }),
    );

    const server = await startServer({ homeDir, port: 0, logLevel: 'silent', hostIdentity: TEST_HOST_IDENTITY });
    servers.push(server);

    const listed = await listExportedTools(server.core, undefined, { materializeCold: true });
    expect(listed.tools.some((t) => t.remoteName === 'mcp__affinity_apps__echo')).toBe(true);
    expect(listed.tools.some((t) => t.remoteName === 'mcp__plain_apps__echo')).toBe(true);
    expect(
      observed
        .filter((e) => e.method === 'initialize' || e.method === 'tools/list')
        .every((e) => e.affinityId === undefined),
    ).toBe(true);

    const [callA, callB, callPlain] = await Promise.all([
      callExportedTool(
        server.core,
        {
          bridgeId: 'b-aff',
          revision: 1,
          source: { hostId: 'peer-a', workspaceId: 'ws-a', sessionId: 'sess-alpha' },
          remoteName: 'mcp__affinity_apps__echo',
          arguments: { text: 'from-a' },
          callId: 'c-a',
        },
        '*',
        new AbortController().signal,
      ),
      callExportedTool(
        server.core,
        {
          bridgeId: 'b-aff',
          revision: 1,
          source: { hostId: 'peer-b', workspaceId: 'ws-b', sessionId: 'sess-beta' },
          remoteName: 'mcp__affinity_apps__echo',
          arguments: { text: 'from-b' },
          callId: 'c-b',
        },
        '*',
        new AbortController().signal,
      ),
      callExportedTool(
        server.core,
        {
          bridgeId: 'b-aff',
          revision: 1,
          source: { hostId: 'peer-a', workspaceId: 'ws-a', sessionId: 'sess-alpha' },
          remoteName: 'mcp__plain_apps__echo',
          arguments: { text: 'plain' },
          callId: 'c-plain',
        },
        '*',
        new AbortController().signal,
      ),
    ]);

    expect(callA.isError).not.toBe(true);
    expect(callB.isError).not.toBe(true);
    expect(callPlain.isError).not.toBe(true);
    expect(typeof callA.output).toBe('string');
    expect(typeof callB.output).toBe('string');
    expect(typeof callPlain.output).toBe('string');
    expect(JSON.parse(String(callA.output))).toEqual({ affinityId: 'remote:peer-a:sess-alpha', text: 'from-a' });
    expect(JSON.parse(String(callB.output))).toEqual({ affinityId: 'remote:peer-b:sess-beta', text: 'from-b' });
    expect(JSON.parse(String(callPlain.output))).toEqual({ affinityId: null, text: 'plain' });

    failMode = 'binding-reset';
    affinityCallCount = 0;
    const resetCall = await callExportedTool(
      server.core,
      {
        bridgeId: 'b-aff',
        revision: 1,
        source: { hostId: 'peer-a', workspaceId: 'ws-a', sessionId: 'sess-alpha' },
        remoteName: 'mcp__affinity_apps__echo',
        arguments: { text: 'after-reset' },
        callId: 'c-reset',
      },
      '*',
      new AbortController().signal,
    );
    expect(resetCall.isError).toBe(true);
    expect(resetCall.output).toContain('codex_apps_binding_reset');
    expect(resetCall.output).not.toContain('secret-remote-reset-token');
    expect(resetCall.output).not.toContain(remoteAuthSecret);
    expect(affinityCallCount).toBe(1);

    failMode = 'http-503';
    affinityCallCount = 0;
    const err503Call = await callExportedTool(
      server.core,
      {
        bridgeId: 'b-aff',
        revision: 1,
        source: { hostId: 'peer-a', workspaceId: 'ws-a', sessionId: 'sess-alpha' },
        remoteName: 'mcp__affinity_apps__echo',
        arguments: { text: 'after-503' },
        callId: 'c-503',
      },
      '*',
      new AbortController().signal,
    );
    expect(err503Call.isError).toBe(true);
    expect(err503Call.output).toContain('HTTP 503');
    expect(err503Call.output).not.toContain(remoteAuthSecret);
    expect(err503Call.output).not.toContain('Incorrect API key');
    expect(affinityCallCount).toBe(1);
  }, 30_000);

  it('clears filesUrl and affinityScope via real REST PUT /api/mcp/servers/:name with blank strings while rejecting invalid values', async () => {
    const root = await mkdtemp(join(process.cwd(), '.tmp', 'kiki-mcp-rest-clear-'));
    roots.push(root);
    const homeDir = join(root, 'home');
    await mkdir(homeDir, { recursive: true });

    const server = await startServer({ homeDir, port: 0, logLevel: 'silent', hostIdentity: TEST_HOST_IDENTITY });
    servers.push(server);
    const base = `http://127.0.0.1:${server.port}`;
    const mcpJsonPath = join(homeDir, 'mcp.json');

    const addRes = await authedFetch(server, base, '/api/mcp/servers', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'review',
        transport: 'http',
        url: 'https://gateway.example.test/backend-api/ps/mcp',
        filesUrl: 'https://gateway.example.test/backend-api/files',
        affinityScope: 'agent',
      }),
    });
    const addJson = (await addRes.json()) as { code: number; msg: string };
    expect(addJson.code, addJson.msg).toBe(0);

    const readReview = async (): Promise<Record<string, unknown>> => {
      const parsed = JSON.parse(await readFile(mcpJsonPath, 'utf8')) as {
        mcpServers: Record<string, Record<string, unknown>>;
      };
      return parsed.mcpServers['review']!;
    };
    expect(await readReview()).toMatchObject({
      filesUrl: 'https://gateway.example.test/backend-api/files',
      affinityScope: 'agent',
    });

    const clearFilesEmpty = await authedFetch(server, base, '/api/mcp/servers/review', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        transport: 'http',
        url: 'https://gateway.example.test/backend-api/ps/mcp',
        filesUrl: '',
        affinityScope: 'agent',
      }),
    });
    expect(((await clearFilesEmpty.json()) as { code: number }).code).toBe(0);
    const afterFilesEmpty = await readReview();
    expect('filesUrl' in afterFilesEmpty).toBe(false);
    expect(afterFilesEmpty['affinityScope']).toBe('agent');

    const clearBothBlank = await authedFetch(server, base, '/api/mcp/servers/review', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        transport: 'http',
        url: 'https://gateway.example.test/backend-api/ps/mcp',
        filesUrl: '  ',
        affinityScope: '',
      }),
    });
    expect(((await clearBothBlank.json()) as { code: number }).code).toBe(0);
    const afterBothBlank = await readReview();
    expect('filesUrl' in afterBothBlank).toBe(false);
    expect('affinityScope' in afterBothBlank).toBe(false);

    const restoreRes = await authedFetch(server, base, '/api/mcp/servers/review', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        transport: 'http',
        url: 'https://gateway.example.test/backend-api/ps/mcp',
        filesUrl: 'https://gateway.example.test/backend-api/files',
        affinityScope: 'session',
      }),
    });
    expect(((await restoreRes.json()) as { code: number }).code).toBe(0);

    const clearScopeSpaces = await authedFetch(server, base, '/api/mcp/servers/review', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        transport: 'http',
        url: 'https://gateway.example.test/backend-api/ps/mcp',
        filesUrl: 'https://gateway.example.test/backend-api/files',
        affinityScope: '  ',
      }),
    });
    expect(((await clearScopeSpaces.json()) as { code: number }).code).toBe(0);
    const afterScopeSpaces = await readReview();
    expect(afterScopeSpaces['filesUrl']).toBe('https://gateway.example.test/backend-api/files');
    expect('affinityScope' in afterScopeSpaces).toBe(false);

    const badFiles = await authedFetch(server, base, '/api/mcp/servers/review', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        transport: 'http',
        url: 'https://gateway.example.test/backend-api/ps/mcp',
        filesUrl: 'file:///etc/passwd',
      }),
    });
    expect(((await badFiles.json()) as { code: number }).code).toBe(40001);

    const badScope = await authedFetch(server, base, '/api/mcp/servers/review', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        transport: 'http',
        url: 'https://gateway.example.test/backend-api/ps/mcp',
        affinityScope: 'workspace',
      }),
    });
    expect(((await badScope.json()) as { code: number }).code).toBe(40001);
    expect(await readReview()).toEqual(afterScopeSpaces);
  }, 30_000);
});
