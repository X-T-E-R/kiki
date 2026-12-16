import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createServer, type Server } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createKlient } from '@kiki/klient/http';
import {
  IConfigService, ISessionManager, ISessionContext, ensureMainAgent, IThreadCommunicationService, IThreadMailboxStore, IAgentContextMemoryService,
  IAgentLoopService, IAgentPromptService, ISendMessageToThreadTool, IListThreadsTool, IReadThreadTool, IWaitThreadsTool,
  IThreadCreateTool, ISessionMetadata, IAgentPermissionModeService, ISessionIndex, IRemoteSpaceToolBridgeService, CREATED_BY_SESSION_ID_KEY, CREATED_BY_AGENT_ID_KEY,
  SEND_PEER_THREAD_MESSAGE as importedPeerSend,
  type AgentTool, type ThreadRef, type ReadThreadResult, type SendThreadMessageResult, type WaitThreadsResult,
} from '@kiki/agent-core-v2';
import type { BridgeLink, BridgePolicy, BridgeReceipt } from '@kiki/protocol';
import { THREAD_COMMUNICATION_SECTION } from '@kiki/agent-core-v2/app/threadCommunication/configSection';
import { AdmissionError } from '../src/services/connections/admission';
import { SpaceThreadBridge } from '../src/services/threadBridge/bridge';
import * as privateFiles from '../src/services/auth/privateFiles';
import { agentTranscriptToBlocks } from '../../session-core/src/session/transcript';
import { startServer, type RunningServer } from '../src/start';
import { TEST_HOST_IDENTITY } from './helpers/hostIdentity';

const roots: string[] = []; const servers: RunningServer[] = []; const providers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0).toReversed()) await server.close();
  for (const provider of providers.splice(0)) await new Promise<void>((resolve) => { provider.closeAllConnections(); provider.close(() => resolve()); });
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
});
const endpoint = (server: RunningServer) => `http://127.0.0.1:${server.port}`;
const owner = (server: RunningServer) => createKlient({ endpoint: endpoint(server), token: server.localOwnerToken });
async function call(server: RunningServer, path: string, body?: unknown, token = server.localOwnerToken) {
  const response = await fetch(endpoint(server) + path, { method: body === undefined ? 'GET' : 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, envelope: await response.json() as { code: number; msg: string; data: unknown } };
}
async function execute<T>(tool: AgentTool, input: unknown, signal = new AbortController().signal): Promise<T> {
  const execution = await tool.resolveExecution(input);
  if (!('execute' in execution)) throw new Error('tool was rejected');
  const result = await execution.execute({ signal, turnId: 0, toolCallId: 'bridge-fixture' });
  if (typeof result.output !== 'string') throw new Error('expected text tool output');
  return JSON.parse(result.output) as T;
}
async function fixture() {
  const root = await mkdtemp(resolve('../..', '.tmp/thread-bridge-')); roots.push(root);
  const aHome = join(root, 'a'); const bHome = join(root, 'b'); const workspace = join(root, 'workspace');
  await Promise.all([mkdir(aHome), mkdir(bHome), mkdir(workspace)]);
  let modelRequests = 0;
  const provider = createServer((request, response) => {
    modelRequests++; request.resume(); response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(`data: ${JSON.stringify({ id: 'fixture-response', choices: [{ index: 0, delta: { content: `Verified bridge reply.${' bounded reply content'.repeat(5000)}` }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\ndata: [DONE]\n\n`);
  }); providers.push(provider); await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));
  const address = provider.address(); if (address === null || typeof address === 'string') throw new Error('provider not listening');
  const config = `default_model = "stub"\n[thread_communication]\nenabled = true\n[providers.stub]\ntype = "openai"\nbase_url = "http://127.0.0.1:${address.port}/v1"\napi_key = "fixture"\n[models.stub]\nprovider = "stub"\nmodel = "stub"\nmax_context_size = 100000\n`;
  await Promise.all([writeFile(join(aHome, 'config.toml'), config), writeFile(join(bHome, 'config.toml'), config)]);
  await writeFile(join(bHome, 'home.toml'), `schema = 1\nid = "h-bridge-fixture"\nname = "Target fixture"\nbase = ${JSON.stringify(aHome.replaceAll('\\', '/'))}\n[inherit]\nconfig = false\ncredentials = "isolated"\n`);
  await writeFile(join(aHome, 'homes.json'), JSON.stringify([{ id: 'h-bridge-fixture', name: 'Target fixture', path: bHome }]));
  const boot = async (home: string, port = 0) => { const server = await startServer({ homeDir: home, port, logLevel: 'silent', hostIdentity: TEST_HOST_IDENTITY }); servers.push(server); return server; };
  const a = await boot(aHome); const b = await boot(bHome);
  const create = async (server: RunningServer): Promise<ThreadRef> => {
    const client = owner(server);
    try {
      const data = await client.global.sessions.create({ sessionId: 'same-session', workDir: workspace, mainAgentBinding: { model: 'stub', profile: 'agent' } });
      const session = server.core.accessor.get(ISessionManager).get(data.id)!;
      const context = session.accessor.get(ISessionContext);
      await server.core.accessor.get(ISessionManager).close(data.id);
      return { hostId: server.admission.identity.hostId, workspaceId: context.workspaceId, sessionId: data.id };
    } finally { await client.close(); }
  };
  const source = await create(a); const target = await create(b);
  const sourceSession = await a.core.accessor.get(ISessionManager).resume(source.sessionId); if (sourceSession === undefined) throw new Error('source missing');
  const main = await ensureMainAgent(sourceSession);
  return { root, aHome, bHome, a, b, source, target, main, boot, modelRequests: () => modelRequests };
}
async function linkFor(f: Awaited<ReturnType<typeof fixture>>, location: 'local' | 'network', wake = true, pendingLimit = 20, overrides?: Partial<BridgePolicy>): Promise<BridgeLink> {
  const aClient = owner(f.a); const bClient = owner(f.b);
  try {
    await bClient.rest!.connections.setInbound(true);
    const policy: BridgePolicy = { source: f.a.admission.identity, target: f.b.admission.identity,
      sourceScope: { workspaceId: f.source.workspaceId, sessionId: f.source.sessionId }, targetScope: { workspaceId: f.target.workspaceId, sessionId: f.target.sessionId },
      operations: wake ? ['read', 'send', 'wait', 'wake'] : ['read', 'send', 'wait'], expiresAt: Date.now() + 3600000,
      pendingLimit, messagesPerMinute: 100, location, label: 'Fixture bridge', ...overrides };
    if (location === 'local') { const { source: _source, target: _target, location: _location, ...local } = policy; return await aClient.rest!.threadBridges.provisionLocal({ ...local, spaceId: 'h-bridge-fixture' }); }
    const descriptor = await aClient.rest!.threadBridges.registerTarget({ label: policy.label, endpoint: endpoint(f.b), target: policy.target });
    const approved = await bClient.rest!.threadBridges.approve(policy);
    return await aClient.rest!.threadBridges.install({ connectionId: descriptor.id, ...approved });
  } finally { await aClient.close(); await bClient.close(); }
}
const toolRef = (ref: ThreadRef, link: BridgeLink) => ({ host_id: ref.hostId, workspace_id: ref.workspaceId, session_id: ref.sessionId, bridge_id: link.grant.id, connection_id: link.connectionId });

it('creates workspace-pinned threads over HTTP and shares the send rate budget', async () => {
  const f = await fixture();
  const workspace = { workspaceId: f.target.workspaceId };
  const operations: BridgePolicy['operations'] = ['read', 'send', 'wait', 'wake', 'create'];
  const link = await linkFor(f, 'network', true, 20, { targetScope: workspace, operations, messagesPerMinute: 3 });
  const sessionOnly = await linkFor(f, 'network', true, 20, { operations });
  const readOnly = await linkFor(f, 'network', true, 20, { targetScope: workspace, operations: ['read'] });
  const create = async (grant: BridgeLink, body: Record<string, unknown>) => {
    const secret = await f.a.remoteConnections.secrets.read<{ credential: string }>({ connectionId: grant.grant.id, purpose: 'bridge' });
    return call(f.b, '/api/thread-bridge/create', { bridgeId: grant.grant.id, revision: grant.grant.revision, source: f.source, idempotencyKey: 'boundary', ...body }, secret.credential);
  };
  for (const [grant, body, msg] of [
    [readOnly, {}, 'bridge_operation_denied'], [sessionOnly, {}, 'bridge_target_scope'],
    [link, { workspaceId: 'other' }, 'bridge_target_scope'], [link, { permissionMode: 'yolo' }, 'bridge_permission_ceiling'],
  ] as const) expect(await create(grant, body)).toMatchObject({ status: 403, envelope: { msg } });
  expect(await create(link, { cwd: '/other' })).toMatchObject({ status: 400, envelope: { msg: 'invalid_bridge_request' } });
  expect(await create(link, { fromSubagent: 'child' })).toMatchObject({ status: 400, envelope: { msg: 'invalid_bridge_request' } });
  const tool = f.main.accessor.get(IThreadCreateTool);
  await expect(execute(tool, { bridge_id: link.grant.id, idempotency_key: 'initial', profile: 'explore' })).rejects.toThrow('not a main-agent profile');

  const input = { bridge_id: link.grant.id, workspace_id: f.target.workspaceId, idempotency_key: 'initial', prompt: 'Initial bridge prompt.\nSecond line.' };
  type Created = { id: string; title: string; profile: string; prompt_started: boolean; thread: ReturnType<typeof toolRef> };
  const [created, replay] = await Promise.all([execute<Created>(tool, input), execute<Created>(tool, input)]);
  expect(replay).toEqual(created);
  expect(created).toMatchObject({ title: 'Initial bridge prompt.', profile: 'agent', prompt_started: true,
    thread: toolRef({ ...f.target, sessionId: created.id }, link) });
  await expect(execute(tool, { ...input, title: 'Changed' })).rejects.toThrow('bridge_idempotency_conflict');
  const listed = await execute<{ threads: Array<{ ref: { sessionId: string } }> }>(f.main.accessor.get(IListThreadsTool), {});
  expect(listed.threads.some((entry) => entry.ref.sessionId === f.target.sessionId)).toBe(true);
  const createdSession = f.b.core.accessor.get(ISessionManager).get(created.id)!;
  const createdMain = await ensureMainAgent(createdSession);
  expect(createdSession.accessor.get(ISessionContext)).toMatchObject({ cwd: join(f.root, 'workspace'), workspaceId: f.target.workspaceId });
  expect(createdMain.accessor.get(IAgentPermissionModeService).modeCeiling).toBe('auto');
  expect((await createdSession.accessor.get(ISessionMetadata).read()).custom).toMatchObject({
    [CREATED_BY_SESSION_ID_KEY]: `${f.source.hostId}:${f.source.sessionId}`, [CREATED_BY_AGENT_ID_KEY]: 'bridged_peer',
  });
  await createdMain.accessor.get(IAgentLoopService).settled();
  expect(f.modelRequests()).toBe(1);
  const read = await execute<ReadThreadResult>(f.main.accessor.get(IReadThreadTool), { thread: created.thread });
  expect(JSON.stringify(read.view)).toContain('Initial bridge prompt.');
  const empty = await execute<Created>(tool, { bridge_id: link.grant.id, idempotency_key: 'empty', title: 'Empty bridge thread', permission_mode: 'manual' });
  expect(empty).toMatchObject({ title: 'Empty bridge thread', prompt_started: false });
  await f.b.core.accessor.get(ISessionManager).close(empty.id);
  const restored = await f.b.core.accessor.get(ISessionManager).resume(empty.id);
  const restoredMain = await ensureMainAgent(restored!);
  expect(restoredMain.accessor.get(IAgentPermissionModeService).modeCeiling).toBe('auto');
  expect(restoredMain.accessor.get(IAgentPermissionModeService).mode).toBe('manual');
  expect(restoredMain.accessor.get(IAgentPermissionModeService).externalOverride).toBe('manual');
  const saved = JSON.parse(await readFile(join(f.bHome, 'server', 'thread-bridges.json'), 'utf8')) as { inboundCreates: Array<{ result: { ref: ThreadRef } }> };
  expect(saved.inboundCreates.map((entry) => entry.result.ref.sessionId)).toEqual([created.id, empty.id]);
  const wait = f.main.accessor.get(IWaitThreadsTool);
  const baseline = await execute<WaitThreadsResult>(wait, { threads: [{ thread: empty.thread }], timeout_ms: 0 });
  const send = { thread: empty.thread, content: 'Start from the returned reference.', idempotency_key: 'followup' };
  await vi.waitFor(async () => expect(await execute(f.main.accessor.get(ISendMessageToThreadTool), send)).toMatchObject({ delivery: 'delivered' }), { timeout: 15000, interval: 100 });
  const activity = await execute<WaitThreadsResult>(wait, { threads: [{ thread: empty.thread, cursor: baseline.threads[0]!.cursor }], timeout_ms: 10000 });
  expect(activity.threads[0]!.activities.some((entry) => entry.kind === 'terminal')).toBe(true);
  await expect(execute(tool, { bridge_id: link.grant.id, idempotency_key: 'over-limit' })).rejects.toThrow('bridge_rate_limit');
  expect(await execute(tool, input)).toEqual(created);
  expect(await f.b.core.accessor.get(ISessionIndex).get(created.id)).toMatchObject(workspace);
  const sentWithoutBridgeId = await execute<SendThreadMessageResult>(f.main.accessor.get(ISendMessageToThreadTool), {
    thread: { host_id: f.target.hostId, workspace_id: f.target.workspaceId, session_id: f.target.sessionId },
    content: 'Disambiguated send across overlapping grants.',
    idempotency_key: 'disambiguated-send',
  });
  expect(['pending', 'delivered']).toContain(sentWithoutBridgeId.delivery);
}, 60000);

it('reuses the reserved session and prompt after a lost create acknowledgement and server reload', async () => {
  const f = await fixture();
  const link = await linkFor(f, 'network', true, 20, { targetScope: { workspaceId: f.target.workspaceId }, operations: ['read', 'send', 'wait', 'create'] });
  const manager = f.b.core.accessor.get(ISessionManager);
  const create = manager.create.bind(manager);
  let createdId: string | undefined;
  const creating = vi.spyOn(manager, 'create').mockImplementationOnce(async (input) => {
    const handle = await create(input);
    createdId = handle.id;
    const main = await ensureMainAgent(handle);
    const prompts = main.accessor.get(IAgentPromptService);
    const enqueue = prompts.enqueue.bind(prompts);
    vi.spyOn(prompts, 'enqueue').mockImplementationOnce(async (prompt) => {
      await enqueue(prompt);
      throw new Error('lost create acknowledgement');
    });
    return handle;
  });
  const threads = f.a.core.accessor.get(IThreadCommunicationService);
  const input = { caller: f.source, bridgeId: link.grant.id, idempotencyKey: 'lost-create-ack', prompt: 'Exactly one initial task.' };
  try {
    await expect(threads.createThread(input)).rejects.toThrow('lost create acknowledgement');
    expect(manager.get(createdId!)).toBeDefined();
    await expect(threads.createThread({ ...input, title: 'Changed payload' })).rejects.toThrow('bridge_idempotency_conflict');
    const recovered = await threads.createThread(input);
    expect(recovered.ref.sessionId).toBe(createdId);
    expect(creating).toHaveBeenCalledTimes(1);
    const main = await ensureMainAgent(manager.get(createdId!)!);
    await main.accessor.get(IAgentLoopService).settled();
    expect(f.modelRequests()).toBe(1);
    await f.b.close(); servers.splice(servers.indexOf(f.b), 1);
    await f.boot(f.bHome, f.b.port);
    expect(await threads.createThread(input)).toEqual(recovered);
    expect(f.modelRequests()).toBe(1);
  } finally { creating.mockRestore(); }
}, 60000);

it('hides a private bridged target from ThreadList while preserving explicit ThreadRead', async () => {
  const f = await fixture();
  const link = await linkFor(f, 'network');
  const manager = f.b.core.accessor.get(ISessionManager);
  const target = await manager.resume(f.target.sessionId);
  if (target === undefined) throw new Error('target session did not resume');
  await target.accessor.get(ISessionMetadata).update({ private: true });
  await manager.close(f.target.sessionId);
  expect(await f.b.core.accessor.get(ISessionIndex).get(f.target.sessionId)).toMatchObject({ private: true });
  const threads = f.a.core.accessor.get(IThreadCommunicationService);
  await expect(threads.listThreads({ caller: f.source, bridgeId: link.grant.id })).resolves.toEqual({ threads: [] });
}, 60_000);

describe.each(['tls', 'peer_socket'] as const)('paired cross-space create (%s)', (transport) => {
  it('creates with and without a prompt and immediately reads, sends and waits using its reference', async () => {
    const f = await fixture();
    const aClient = owner(f.a); const bClient = owner(f.b);
    try {
      const issued = await bClient.rest!.connections.createPairCode({ bridgeOperations: ['read', 'send', 'wait', 'wake', 'create'] });
      const record = await aClient.rest!.connections.pair({ endpoint: issued.suggestedEndpoints[0]!, code: issued.code, fingerprint: issued.tlsFingerprint, backgroundSummary: false });
      expect(record.pinnedFingerprint).toBe(issued.tlsFingerprint);
      let source = f.a; let destination = f.b; let caller = f.source;
      let link = (await aClient.rest!.threadBridges.status()).outbound.find((entry) => entry.connectionId === record.id)!;
      if (transport === 'peer_socket') {
        source = f.b; destination = f.a; caller = f.target;
        await aClient.rest!.connections.setInbound(true);
        const approved = await aClient.rest!.threadBridges.approve({ source: f.b.admission.identity, target: f.a.admission.identity,
          sourceScope: { workspaceId: f.target.workspaceId }, targetScope: { workspaceId: f.source.workspaceId },
          operations: ['read', 'send', 'wait', 'wake', 'create'], expiresAt: Date.now() + 3600000,
          pendingLimit: 20, messagesPerMinute: 60, location: 'network', label: 'Explicit reverse create' });
        const secret = await f.a.remoteConnections.secrets.read<{ grant: string }>({ connectionId: record.credentialRef, purpose: 'gui' });
        const installed = await call(f.b, '/api/thread-bridges/peer/outbound', approved, secret.grant);
        expect(installed.status).toBe(200);
        link = installed.envelope.data as BridgeLink;
        expect(source.remoteConnections.get(link.connectionId).transport?.kind).toBe('peer_socket');
      }
      const threads = source.core.accessor.get(IThreadCommunicationService);
      await vi.waitFor(async () => expect((await threads.listThreads({ caller, bridgeId: link.grant.id })).threads).not.toHaveLength(0), { timeout: 15000, interval: 100 });
      const input = { caller, bridgeId: link.grant.id, idempotencyKey: 'paired-initial', prompt: `Start here.\n${'文'.repeat(99980)}` };
      const created = await threads.createThread(input);
      expect(created).toMatchObject({ title: 'Start here.', promptStarted: true, ref: { hostId: destination.admission.identity.hostId, bridgeId: link.grant.id, connectionId: link.connectionId } });
      expect(await threads.createThread(input)).toEqual(created);
      await expect(threads.createThread({ ...input, prompt: 'Changed' })).rejects.toThrow('bridge_idempotency_conflict');
      await expect(threads.createThread({ ...input, idempotencyKey: 'yolo', permissionMode: 'yolo' })).rejects.toThrow('bridge_permission_ceiling');
      const createdSession = destination.core.accessor.get(ISessionManager).get(created.ref.sessionId)!;
      const main = await ensureMainAgent(createdSession);
      await main.accessor.get(IAgentLoopService).settled();
      expect(main.accessor.get(IAgentPermissionModeService).mode).toBe('auto');
      expect(main.accessor.get(IAgentPermissionModeService).modeCeiling).toBe('auto');
      expect(JSON.stringify((await threads.readThread({ caller, thread: created.ref })).view)).toContain('Start here.');
      const empty = await threads.createThread({ caller, connectionId: link.connectionId, idempotencyKey: 'paired-empty', title: 'No initial prompt' });
      expect(empty.promptStarted).toBe(false);
      const baseline = await threads.waitThreads({ caller, threads: [{ thread: empty.ref }], timeoutMs: 0 });
      const peerSend = threads as IThreadCommunicationService & import('@kiki/agent-core-v2').IThreadPeerSendCapability;
      const sendInput = { source: caller, target: empty.ref, content: 'Follow up on the created thread.', idempotencyKey: 'paired-followup' };
      await vi.waitFor(async () => expect(await peerSend[importedPeerSend](sendInput)).toMatchObject({ delivery: 'delivered' }), { timeout: 15000, interval: 100 });
      const waited = await threads.waitThreads({ caller, threads: [{ thread: empty.ref, cursor: baseline.threads[0]!.cursor }], timeoutMs: 10000 });
      expect(waited.threads[0]!.activities.some((entry) => entry.kind === 'terminal')).toBe(true);
    } finally { await aClient.close(); await bClient.close(); }
  }, 90000);
});

describe.each(['local', 'network'] as const)('directed space thread bridge (%s, real KAP)', (location) => {
  it('runs real thread tools through persistent outbox, independent target auth, cold mailbox/prompt and bounded reply reads', async () => {
    const f = await fixture(); const link = await linkFor(f, location);
    expect(f.a.admission.status().enabled).toBe(false);
    expect(f.source.sessionId).toBe(f.target.sessionId); expect(f.source.hostId).not.toBe(f.target.hostId);
    const list = await execute<{ threads: { ref: ThreadRef }[] }>(f.main.accessor.get(IListThreadsTool), { bridge_id: link.grant.id });
    expect(list.threads.map((entry) => entry.ref.sessionId)).toEqual([f.target.sessionId]);
    const baseline = await execute<WaitThreadsResult>(f.main.accessor.get(IWaitThreadsTool), { threads: [{ thread: toolRef(f.target, link) }], timeout_ms: 0 });
    const input = { thread: toolRef(f.target, link), content: 'Answer this explicit message.', idempotency_key: 'message-key' };
    let receipt = await execute<SendThreadMessageResult>(f.main.accessor.get(ISendMessageToThreadTool), input);
    expect(['pending', 'delivered']).toContain(receipt.delivery); expect(receipt.targetSeq).toBeGreaterThan(0);
    await vi.waitFor(async () => { receipt = await execute<SendThreadMessageResult>(f.main.accessor.get(ISendMessageToThreadTool), input); expect(receipt.delivery).toBe('delivered'); }, { timeout: 15000, interval: 100 });
    const session = f.b.core.accessor.get(ISessionManager).get(f.target.sessionId); expect(session).toBeDefined();
    const main = await ensureMainAgent(session!); await main.accessor.get(IAgentLoopService).settled();
    const liveList = await execute<{ threads: { state: string }[] }>(f.main.accessor.get(IListThreadsTool), { bridge_id: link.grant.id });
    expect(liveList.threads[0]?.state).toBe('idle');
    const duplicate = await execute<SendThreadMessageResult>(f.main.accessor.get(ISendMessageToThreadTool), input);
    expect(duplicate.messageId).toBe(receipt.messageId); expect(duplicate.deduplicated).toBe(true);
    await expect(execute(f.main.accessor.get(ISendMessageToThreadTool), { ...input, content: 'Different body.' })).rejects.toThrow('bridge_idempotency_conflict');
    const activity = await execute<WaitThreadsResult>(f.main.accessor.get(IWaitThreadsTool), { threads: [{ thread: input.thread, cursor: baseline.threads[0]!.cursor }], timeout_ms: 0 });
    expect(activity.threads[0]!.activities.some((entry) => entry.kind === 'terminal')).toBe(true);
    const read = await execute<ReadThreadResult>(f.main.accessor.get(IReadThreadTool), { thread: input.thread });
    const transcript = read.view!.transcript!;
    const refs = transcript.items.flatMap((item) => item.kind === 'turn'
      ? [...(item.contentRefs ?? []), ...item.steps.flatMap((step) => step.frames.flatMap((frame) => frame.contentRefs ?? []))] : []);
    const contents = await Promise.all(refs.map((ref) => execute<ReadThreadResult>(f.main.accessor.get(IReadThreadTool), { thread: input.thread, content_ref: ref })));
    expect(JSON.stringify([transcript, ...contents.map((result) => result.view?.segment)])).toContain('Verified bridge reply.');
    const blocks = agentTranscriptToBlocks(transcript);
    const verified = blocks.filter((block) => block.kind === 'user' && block.bridgedPeer !== undefined);
    expect(verified).toHaveLength(1); expect(verified[0]).toMatchObject({ bridgedPeer: { source: f.source, sourceHomeId: f.a.admission.identity.homeId, location, bridgeId: link.grant.id } });
    expect(main.accessor.get(IAgentContextMemoryService).get().filter((message) => message.origin?.kind === 'bridged_peer')).toHaveLength(1);
    const aClient = owner(f.a); try { const receipts = await aClient.rest!.threadBridges.receipts(); expect(receipts.items[0]).toMatchObject({ messageId: receipt.messageId, targetSeq: receipt.targetSeq, delivery: 'delivered' }); } finally { await aClient.close(); }
    const disk = await readFile(join(f.aHome, 'server', 'thread-bridges.json'), 'utf8'); expect(disk).toContain(receipt.messageId); expect(disk).not.toContain('Answer this explicit message.'); expect(disk).not.toContain('credential');
    await expect(execute(main.accessor.get(ISendMessageToThreadTool), { thread: { host_id: f.source.hostId, workspace_id: f.source.workspaceId, session_id: f.source.sessionId }, content: 'Unapproved reverse', idempotency_key: 'reverse' })).rejects.toThrow('bridge_not_authorized');
    for (const token of [f.b.localOwnerToken, f.b.authTokenService.getToken()]) expect((await call(f.b, '/api/thread-bridge/list', { bridgeId: link.grant.id, revision: 1, source: f.source }, token)).status).toBeGreaterThanOrEqual(400);
    const secret = await f.a.remoteConnections.secrets.read<{ credential: string }>({ connectionId: link.grant.id, purpose: 'bridge' });
    expect(refs.length).toBeGreaterThan(0);
    const stale = await call(f.b, '/api/thread-bridge/read', { bridgeId: link.grant.id, revision: 1, source: f.source, target: f.target, contentRef: { ...refs[0]!, revision: 'stale-fixture' } }, secret.credential);
    expect(stale).toMatchObject({ status: 409, envelope: { code: 40922, msg: 'Content changed; reload its preview before continuing.' } });
    expect((await call(f.b, '/api/thread-bridge/list', { bridgeId: link.grant.id, revision: 1, source: { ...f.source, workspaceId: 'forged' } }, secret.credential)).status).toBe(403);
    expect((await call(f.b, '/api/thread-bridge/read', { bridgeId: link.grant.id, revision: 1, source: f.source, target: { ...f.target, hostId: f.source.hostId } }, secret.credential)).status).toBe(403);
  }, 60000);
  it('keeps send-only cold pending, survives restart, and rejects pending after revocation without starting a turn', async () => {
    const f = await fixture(); const link = await linkFor(f, location, false, 1);
    const input = { thread: toolRef(f.target, link), content: 'No wake authority.', idempotency_key: 'cold-key' };
    const receipt = await execute<SendThreadMessageResult>(f.main.accessor.get(ISendMessageToThreadTool), input);
    expect(receipt.delivery).toBe('pending'); expect(f.b.core.accessor.get(ISessionManager).get(f.target.sessionId)).toBeUndefined();
    await expect(execute(f.main.accessor.get(ISendMessageToThreadTool), { ...input, idempotency_key: 'queue-overflow' })).rejects.toThrow('bridge_queue_full');
    const cancel = new AbortController(); const cancellation = new Error('fixture wait cancelled');
    const waiting = execute(f.main.accessor.get(IWaitThreadsTool), { threads: [{ thread: input.thread }], timeout_ms: 60000 }, cancel.signal);
    const timer = setTimeout(() => cancel.abort(cancellation), 100);
    try { await expect(waiting).rejects.toThrow(cancellation.message); } finally { clearTimeout(timer); }
    expect(f.a.remoteConnections.activeCount()).toBe(0);
    await f.b.close(); servers.splice(servers.indexOf(f.b), 1); const restarted = await f.boot(f.bHome, location === 'network' ? f.b.port : 0);
    expect(restarted.admission.identity).toEqual(f.b.admission.identity);
    if (location === 'local') expect(restarted.port).not.toBe(f.b.port);
    const list = await execute<{ threads: { ref: ThreadRef }[] }>(f.main.accessor.get(IListThreadsTool), { bridge_id: link.grant.id });
    expect(list.threads[0]?.ref.sessionId).toBe(f.target.sessionId);
    const bClient = owner(restarted); try { await bClient.rest!.threadBridges.revoke('inbound', link.grant.id); } finally { await bClient.close(); }
    const page = await restarted.core.accessor.get(IThreadMailboxStore).readMessages({ group: `session:${f.target.sessionId}`, limit: 10 });
    expect(page.items[0]?.delivery).toBe('undeliverable'); expect(restarted.core.accessor.get(ISessionManager).get(f.target.sessionId)).toBeUndefined();
    expect(restarted.core.accessor.get(IThreadCommunicationService).hostId).toBe(f.target.hostId);
    expect(f.modelRequests()).toBe(0);
  }, 60000);
  it('finishes revocation on the latest grant revision while an older recheck is in flight', async () => {
    const f = await fixture(); const link = await linkFor(f, location, false, 1);
    const receipt = await execute<SendThreadMessageResult>(f.main.accessor.get(ISendMessageToThreadTool), {
      thread: toolRef(f.target, link), content: 'Stay cold across revocation.', idempotency_key: 'revoke-in-flight',
    });
    expect(receipt.delivery).toBe('pending');
    let validationEntered!: () => void; let releaseValidation!: () => void; let revocationPersisted!: () => void;
    const entered = new Promise<void>((resolve) => { validationEntered = resolve; });
    const validationGate = new Promise<void>((resolve) => { releaseValidation = resolve; });
    const persisted = new Promise<void>((resolve) => { revocationPersisted = resolve; });
    let targetStatus: SpaceThreadBridge['status'] | undefined; let hold = true;
    const beforeDelivery = SpaceThreadBridge.prototype.beforeDelivery;
    const validation = vi.spyOn(SpaceThreadBridge.prototype, 'beforeDelivery').mockImplementation(async function (this: SpaceThreadBridge, message) {
      const result = await beforeDelivery.call(this, message);
      if (hold && message.producer.kind === 'bridged_peer' && message.producer.bridgeId === link.grant.id) {
        hold = false; targetStatus = this.status.bind(this);
        expect(result).toBe('pending'); validationEntered(); await validationGate;
      }
      return result;
    });
    const writePrivateFile = privateFiles.writePrivateFile;
    const writing = vi.spyOn(privateFiles, 'writePrivateFile').mockImplementation(async (path, data) => {
      await writePrivateFile(path, data);
      if (path === join(f.bHome, 'server', 'thread-bridges.json') && targetStatus?.().inbound.some((grant) => grant.id === link.grant.id && grant.revoked)) revocationPersisted();
    });
    const client = owner(f.b); let revoking: Promise<void> | undefined;
    try {
      await entered;
      let completed = false;
      revoking = client.rest!.threadBridges.revoke('inbound', link.grant.id).then(() => { completed = true; });
      await persisted;
      expect(targetStatus!().inbound.find((grant) => grant.id === link.grant.id)).toMatchObject({ revoked: true, enabled: false, revision: link.grant.revision + 1 });
      expect(completed).toBe(false);
      releaseValidation(); await revoking;
      const page = await f.b.core.accessor.get(IThreadMailboxStore).readMessages({ group: `session:${f.target.sessionId}`, limit: 10 });
      expect(page.items[0]).toMatchObject({ delivery: 'undeliverable', message: { messageId: receipt.messageId } });
      expect(f.b.core.accessor.get(ISessionManager).get(f.target.sessionId)).toBeUndefined();
      expect(f.modelRequests()).toBe(0);
    } finally {
      releaseValidation();
      try { await revoking; }
      finally { validation.mockRestore(); writing.mockRestore(); await client.close(); }
    }
  }, 60000);
  it('recovers source outbox and an enqueued target prompt after a lost mailbox ACK without a second model turn', async () => {
    const f = await fixture(); const link = await linkFor(f, location, true, 1);
    const mailbox = f.b.core.accessor.get(IThreadMailboxStore);
    const ack = vi.spyOn(mailbox, 'acknowledgeDelivery').mockRejectedValue(new Error('fixture lost mailbox ACK'));
    const input = { thread: toolRef(f.target, link), content: 'Deliver once despite lost ACK.', idempotency_key: 'ack-key' };
    let accepted: Awaited<ReturnType<IThreadMailboxStore['readMessages']>>['items'][number];
    try {
      const pending = await execute<SendThreadMessageResult>(f.main.accessor.get(ISendMessageToThreadTool), input);
      expect(pending.delivery).toBe('pending');
      await vi.waitFor(() => expect(f.b.core.accessor.get(ISessionManager).get(f.target.sessionId)).toBeDefined(), { timeout: 15000 });
      const targetMain = await ensureMainAgent(f.b.core.accessor.get(ISessionManager).get(f.target.sessionId)!);
      await targetMain.accessor.get(IAgentLoopService).settled(); expect(f.modelRequests()).toBe(1);
      await vi.waitFor(() => expect(ack).toHaveBeenCalled());
      accepted = (await mailbox.readMessages({ group: `session:${f.target.sessionId}`, limit: 10 })).items[0]!;
      expect(accepted.delivery).toBe('pending');
      await f.b.close(); servers.splice(servers.indexOf(f.b), 1);
    } finally { ack.mockRestore(); }
    await f.a.close(); servers.splice(servers.indexOf(f.a), 1);
    const b = await f.boot(f.bHome, location === 'network' ? f.b.port : 0); const a = await f.boot(f.aHome);
    const client = owner(a);
    try {
      await vi.waitFor(async () => { const page = await client.rest!.threadBridges.receipts(); expect(page.items[0]).toMatchObject({ delivery: 'delivered', messageId: accepted.message.messageId }); }, { timeout: 15000, interval: 100 });
      const source = await a.core.accessor.get(ISessionManager).resume(f.source.sessionId); const main = await ensureMainAgent(source!);
      const duplicate = await execute<SendThreadMessageResult>(main.accessor.get(ISendMessageToThreadTool), input);
      expect(duplicate).toMatchObject({ deduplicated: true, delivery: 'delivered', messageId: accepted.message.messageId });
      const session = await b.core.accessor.get(ISessionManager).resume(f.target.sessionId); const restored = await ensureMainAgent(session!);
      expect(restored.accessor.get(IAgentContextMemoryService).get().filter((message) => message.origin?.kind === 'bridged_peer')).toHaveLength(1);
      expect(f.modelRequests()).toBe(1);
      const next = await execute<SendThreadMessageResult>(main.accessor.get(ISendMessageToThreadTool), { ...input, content: 'Next independent message.', idempotency_key: 'next-key' });
      expect(['pending', 'delivered']).toContain(next.delivery);
      let nextReceipt: BridgeReceipt | undefined;
      await vi.waitFor(async () => {
        const page = await client.rest!.threadBridges.receipts();
        nextReceipt = page.items.find((entry) => entry.id === next.messageId || entry.messageId === next.messageId);
        expect(nextReceipt).toMatchObject({ delivery: 'delivered' });
      }, { timeout: 15000, interval: 100 });
      expect(nextReceipt!.messageId).not.toBe(accepted.message.messageId);
      expect(nextReceipt!.targetSeq).toBeGreaterThan(accepted.message.targetSeq);
      await restored.accessor.get(IAgentLoopService).settled(); expect(f.modelRequests()).toBe(2);
      expect((await client.rest!.threadBridges.receipts()).items).toHaveLength(2);
    } finally { await client.close(); }
  }, 60000);

  it('returns pending without 5s receiver stall on slow cold resume and forwards subsequent messages without 1s head-of-line delay', async () => {
    const f = await fixture();
    const link = await linkFor(f, location, true, 10);
    const manager = f.b.core.accessor.get(ISessionManager);
    const origResume = manager.resume.bind(manager);
    let releaseResume!: () => void;
    const resumeGate = new Promise<void>((resolve) => { releaseResume = resolve; });
    const resumeSpy = vi.spyOn(manager, 'resume').mockImplementation(async (id, ...rest) => {
      if (id === f.target.sessionId) await resumeGate;
      return origResume(id, ...rest);
    });
    try {
      const startedFirst = performance.now();
      const first = await execute<SendThreadMessageResult>(f.main.accessor.get(ISendMessageToThreadTool), {
        thread: toolRef(f.target, link),
        content: 'First slow-target message.',
        idempotency_key: 'slow-first',
      });
      const firstElapsedMs = performance.now() - startedFirst;
      expect(first.delivery).toBe('pending');
      expect(first.targetSeq).toBe(1);
      expect(firstElapsedMs).toBeLessThan(2000);

      const startedSecond = performance.now();
      const second = await execute<SendThreadMessageResult>(f.main.accessor.get(ISendMessageToThreadTool), {
        thread: toolRef(f.target, link),
        content: 'Second message while first accepted.',
        idempotency_key: 'slow-second',
      });
      const secondElapsedMs = performance.now() - startedSecond;
      expect(second.delivery).toBe('pending');
      expect(second.targetSeq).toBe(2);
      expect(secondElapsedMs).toBeLessThan(2000);

      releaseResume();
      await vi.waitFor(async () => {
        const aClient = owner(f.a);
        try {
          const receipts = await aClient.rest!.threadBridges.receipts();
          expect(receipts.items.filter((entry) => entry.delivery === 'delivered')).toHaveLength(2);
        } finally { await aClient.close(); }
      }, { timeout: 15000, interval: 100 });
    } finally {
      releaseResume();
      resumeSpy.mockRestore();
    }
  }, 60000);

  it('does not retain or dispatch an uncommitted outbox entry after a failed disk write on send', async () => {
    const f = await fixture();
    const link = await linkFor(f, location, true, 10);
    const outboxPath = join(f.aHome, 'server', 'thread-bridges.json');
    const origWrite = privateFiles.writePrivateFile;
    let failOnce = true;
    const writeSpy = vi.spyOn(privateFiles, 'writePrivateFile').mockImplementation(async (filePath, data) => {
      if (failOnce && filePath === outboxPath) {
        failOnce = false;
        throw new Error('simulated_outbox_write_failure');
      }
      return origWrite(filePath, data);
    });
    const input = {
      thread: toolRef(f.target, link),
      content: 'Commit before dispatch.',
      idempotency_key: 'commit-before-dispatch',
    };
    try {
      await expect(execute<SendThreadMessageResult>(f.main.accessor.get(ISendMessageToThreadTool), input)).rejects.toThrow('simulated_outbox_write_failure');
      const retry = await execute<SendThreadMessageResult>(f.main.accessor.get(ISendMessageToThreadTool), input);
      expect(retry.deduplicated).toBe(false);
      expect(retry.targetSeq).toBeGreaterThan(0);
      const saved = JSON.parse(await readFile(outboxPath, 'utf8')) as { outbox: Array<{ receipt: BridgeReceipt }> };
      expect(saved.outbox.some((entry) => entry.receipt.id === retry.messageId || entry.receipt.messageId === retry.messageId)).toBe(true);
    } finally {
      writeSpy.mockRestore();
    }
  }, 60000);

  it('dispatches a new send immediately when enqueued during a failing confirmation poll', async () => {
    const f = await fixture();
    const link = await linkFor(f, location, true, 10);
    const manager = f.b.core.accessor.get(ISessionManager);
    const origResume = manager.resume.bind(manager);
    let releaseResume!: () => void;
    const resumeGate = new Promise<void>((resolve) => { releaseResume = resolve; });
    const resumeSpy = vi.spyOn(manager, 'resume').mockImplementation(async (id, ...rest) => {
      if (id === f.target.sessionId) await resumeGate;
      return origResume(id, ...rest);
    });
    const origInboundSend = SpaceThreadBridge.prototype.inboundSend;
    let failFirstConfirmation = true;
    let firstSentSeen = false;
    let signalConfirmStarted!: () => void;
    const confirmStarted = new Promise<void>((resolve) => { signalConfirmStarted = resolve; });
    let releaseConfirmFailure!: () => void;
    const confirmFailureGate = new Promise<void>((resolve) => { releaseConfirmFailure = resolve; });
    const inboundSpy = vi.spyOn(SpaceThreadBridge.prototype, 'inboundSend').mockImplementation(async function (this: SpaceThreadBridge, grant, input, signal) {
      if (input.idempotencyKey === 'confirm-fail-first') {
        if (!firstSentSeen) {
          firstSentSeen = true;
        } else if (failFirstConfirmation) {
          failFirstConfirmation = false;
          signalConfirmStarted();
          await confirmFailureGate;
          throw new AdmissionError(503, 'simulated_transient_confirmation_failure');
        }
      }
      return origInboundSend.call(this, grant, input, signal);
    });
    try {
      const first = await execute<SendThreadMessageResult>(f.main.accessor.get(ISendMessageToThreadTool), {
        thread: toolRef(f.target, link),
        content: 'First accepted message.',
        idempotency_key: 'confirm-fail-first',
      });
      expect(first.delivery).toBe('pending');
      expect(first.targetSeq).toBe(1);

      await confirmStarted;
      const startedSecond = performance.now();
      const secondPromise = execute<SendThreadMessageResult>(f.main.accessor.get(ISendMessageToThreadTool), {
        thread: toolRef(f.target, link),
        content: 'Enqueued during failing confirmation.',
        idempotency_key: 'enqueued-during-confirm-fail',
      });
      const outboxPath = join(f.aHome, 'server', 'thread-bridges.json');
      await vi.waitFor(async () => {
        const saved = JSON.parse(await readFile(outboxPath, 'utf8')) as { outbox: Array<{ request?: { idempotencyKey?: string } }> };
        expect(saved.outbox.some((entry) => entry.request?.idempotencyKey === 'enqueued-during-confirm-fail')).toBe(true);
      }, { timeout: 5000, interval: 25 });

      releaseConfirmFailure();
      const second = await secondPromise;
      const elapsedMs = performance.now() - startedSecond;
      expect(second.delivery).toBe('pending');
      expect(second.targetSeq).toBe(2);
      expect(elapsedMs).toBeLessThan(2000);

      releaseResume();
      await vi.waitFor(async () => {
        const aClient = owner(f.a);
        try {
          const receipts = await aClient.rest!.threadBridges.receipts();
          expect(receipts.items.filter((entry) => entry.delivery === 'delivered')).toHaveLength(2);
        } finally { await aClient.close(); }
      }, { timeout: 15000, interval: 100 });
    } finally {
      releaseConfirmFailure();
      releaseResume();
      inboundSpy.mockRestore();
      resumeSpy.mockRestore();
    }
  }, 60000);
});

it('supports trusted bidirectional bridge-only yolo ceiling and notify_on_terminal wake callbacks', async () => {
  const f = await fixture();
  const aClient = owner(f.a);
  const bClient = owner(f.b);
  try {
    const pairCode = await bClient.rest!.connections.createPairCode({ trustTier: 'trusted_personal' });
    expect(pairCode.loopbackEndpoint).toBeDefined();
    expect(pairCode.bridgeOperations).toEqual(['read', 'send', 'wait', 'wake', 'create']);
    const paired = await aClient.rest!.connections.pair({
      endpoint: pairCode.loopbackEndpoint!,
      code: pairCode.code,
      label: 'trusted-peer',
      includeGui: false,
      backgroundSummary: false,
    });
    expect(paired.purposes).toEqual(['bridge']);
    expect(paired.trustTier).toBe('trusted_personal');
    expect(paired.localTrusted).toBeUndefined();

    await vi.waitFor(async () => {
      const aBridges = await aClient.rest!.threadBridges.status();
      const bBridges = await bClient.rest!.threadBridges.status();
      expect(aBridges.outbound.some((entry) => entry.connectionId === paired.id && entry.grant.permissionCeiling === 'yolo')).toBe(true);
      expect(aBridges.inbound.some((entry) => entry.permissionCeiling === 'yolo' && entry.operations.includes('create'))).toBe(true);
      expect(bBridges.inbound.some((entry) => entry.permissionCeiling === 'yolo' && entry.operations.includes('create'))).toBe(true);
      expect(bBridges.outbound.some((entry) => entry.grant.permissionCeiling === 'yolo' && entry.grant.operations.includes('create'))).toBe(true);
    }, { timeout: 15000, interval: 100 });

    const callerPermission = f.main.accessor.get(IAgentPermissionModeService);
    callerPermission.setModeCeiling('yolo');
    callerPermission.setMode('yolo');

    const createTool = f.main.accessor.get(IThreadCreateTool);
    const created = await execute<{
      id: string;
      prompt_started: boolean;
      notify_on_terminal?: boolean;
      thread: { host_id: string; workspace_id: string; session_id: string; bridge_id?: string; connection_id?: string };
    }>(createTool, {
      connection_id: paired.id,
      workspace_id: f.target.workspaceId,
      permission_mode: 'yolo',
      prompt: 'Execute trusted yolo task.',
      notify_on_terminal: true,
      idempotency_key: 'trusted-yolo-create-1',
    });
    expect(created.prompt_started).toBe(true);
    expect(created.notify_on_terminal).toBe(true);

    const createdSession = f.b.core.accessor.get(ISessionManager).get(created.id)!;
    const createdMain = await ensureMainAgent(createdSession);
    expect(createdMain.accessor.get(IAgentPermissionModeService).modeCeiling).toBe('yolo');
    expect(createdMain.accessor.get(IAgentPermissionModeService).mode).toBe('yolo');

    await f.b.core.accessor.get(IConfigService).set('defaultPermissionMode', 'yolo');
    const inheritedYolo = await execute<{ id: string }>(createTool, {
      connection_id: paired.id,
      workspace_id: f.target.workspaceId,
      title: 'Inherited Mac yolo default',
      idempotency_key: 'trusted-omitted-default-yolo-1',
    });
    const inheritedSession = f.b.core.accessor.get(ISessionManager).get(inheritedYolo.id)!;
    const inheritedMain = await ensureMainAgent(inheritedSession);
    expect(inheritedMain.accessor.get(IAgentPermissionModeService).modeCeiling).toBe('yolo');
    expect(inheritedMain.accessor.get(IAgentPermissionModeService).mode).toBe('yolo');

    const aMailbox = f.a.core.accessor.get(IThreadMailboxStore);
    await vi.waitFor(async () => {
      const inbox = await aMailbox.readMessages({ group: `session:${f.source.sessionId}`, limit: 20 });
      expect(
        inbox.items.some(
          (entry) =>
            entry.message.content.includes('<notification ') &&
            entry.message.content.includes('type="thread.terminal"') &&
            entry.message.content.includes(`session=${created.id}`) &&
            entry.message.content.includes('terminal') &&
            entry.message.content.includes('Verified bridge reply.'),
        ),
      ).toBe(true);
    }, { timeout: 15000, interval: 100 });

    const sendTool = f.main.accessor.get(ISendMessageToThreadTool);
    await execute<SendThreadMessageResult>(sendTool, {
      thread: created.thread,
      content: 'Follow-up watched work.',
      notify_on_terminal: true,
      idempotency_key: 'trusted-watch-send-1',
    });
    await vi.waitFor(async () => {
      const inbox = await aMailbox.readMessages({ group: `session:${f.source.sessionId}`, limit: 20 });
      const matching = inbox.items.filter(
        (entry) => entry.message.content.includes(`session=${created.id}`) && entry.message.content.includes('terminal'),
      );
      expect(matching.length).toBeGreaterThanOrEqual(2);
    }, { timeout: 15000, interval: 100 });

    const bBridgesStatus = await bClient.rest!.threadBridges.status();
    const reverseLink = bBridgesStatus.outbound.find((entry) => entry.grant.permissionCeiling === 'yolo')!;
    const bThreads = f.b.core.accessor.get(IThreadCommunicationService);
    const bList = await bThreads.listThreads({
      caller: { workspaceId: f.target.workspaceId, sessionId: created.id },
      bridgeId: reverseLink.grant.id,
    });
    const reverseRef = bList.threads.find(
      (entry) =>
        entry.ref.hostId === f.a.admission.identity.hostId &&
        entry.ref.sessionId === f.source.sessionId &&
        entry.ref.bridgeId === reverseLink.grant.id,
    );
    expect(reverseRef).toBeDefined();
    const bPeerSend = bThreads as unknown as {
      [importedPeerSend](input: {
        source: ThreadRef;
        target: ThreadRef;
        content: string;
        idempotencyKey: string;
      }): Promise<SendThreadMessageResult>;
    };
    const reverseSent = await bPeerSend[importedPeerSend]({
      source: { hostId: f.b.admission.identity.hostId, workspaceId: f.target.workspaceId, sessionId: created.id },
      target: reverseRef!.ref,
      content: 'Reverse peer_socket reply from trusted remote.',
      idempotencyKey: 'reverse-peer-socket-1',
    });
    expect(['delivered', 'pending']).toContain(reverseSent.delivery);
    await vi.waitFor(async () => {
      const inbox = await aMailbox.readMessages({ group: `session:${f.source.sessionId}`, limit: 30 });
      expect(inbox.items.some((entry) => entry.message.content.includes('Reverse peer_socket reply from trusted remote.'))).toBe(true);
    }, { timeout: 15000, interval: 100 });

    const noWaitLink = await linkFor(f, 'network', true, 10, {
      targetScope: { workspaceId: f.target.workspaceId },
      operations: ['read', 'send', 'create'],
      permissionCeiling: 'yolo',
    });
    await expect(
      execute(createTool, {
        bridge_id: noWaitLink.grant.id,
        workspace_id: f.target.workspaceId,
        permission_mode: 'yolo',
        prompt: 'Should fail without wait op',
        notify_on_terminal: true,
        idempotency_key: 'no-wait-create',
      }),
    ).rejects.toThrow('bridge_operation_denied');
    await expect(
      execute(sendTool, {
        thread: toolRef(f.target, noWaitLink),
        content: 'Should fail without wait op',
        notify_on_terminal: true,
        idempotency_key: 'no-wait-send',
      }),
    ).rejects.toThrow('bridge_operation_denied');

    const readTool = f.main.accessor.get(IReadThreadTool);
    const readWithoutWorkspace = await execute<{
      thread: { hostId: string; workspaceId: string; sessionId: string; connectionId?: string };
    }>(readTool, {
      thread: {
        connection_id: paired.id,
        session_id: f.target.sessionId,
      },
      limit: 5,
    });
    expect(readWithoutWorkspace.thread).toMatchObject({
      hostId: f.b.admission.identity.hostId,
      workspaceId: f.target.workspaceId,
      sessionId: f.target.sessionId,
      connectionId: paired.id,
    });
    const discoveredBare = await execute<{
      thread: { hostId: string; workspaceId: string; sessionId: string; connectionId?: string };
    }>(readTool, {
      thread: {
        session_id: created.id,
      },
      limit: 5,
    });
    expect(discoveredBare.thread).toMatchObject({
      hostId: f.b.admission.identity.hostId,
      workspaceId: f.target.workspaceId,
      sessionId: created.id,
      connectionId: expect.any(String),
    });

    const inboundStatus = await bClient.rest!.connections.inbound();
    const peerGrant = inboundStatus.grants.find((entry) => entry.trustTier === 'trusted_personal')!;
    await f.b.admission.setTrust(peerGrant.id, 'restricted_peer', ['read', 'send', 'execute']);
    await expect(
      execute(createTool, {
        connection_id: paired.id,
        workspace_id: f.target.workspaceId,
        permission_mode: 'yolo',
        prompt: 'Must fail for restricted_peer even with execute mesh capability',
        idempotency_key: 'post-downgrade-restricted-execute-yolo',
      }),
    ).rejects.toThrow('bridge_permission_ceiling');
  } finally {
    await aClient.close();
    await bClient.close();
  }
}, 90000);

describe('on-demand bridge auto-bootstrap for paired GUI connections', () => {
  it('auto-bootstraps single-flight on first ThreadRead/ThreadList/ThreadCreate/ThreadSend/ThreadWait without bypassing borrowed-tool opt-in', async () => {
    const f = await fixture();
    const aClient = owner(f.a);
    const bClient = owner(f.b);
    try {
      const pairCode = await bClient.rest!.connections.createPairCode({
        trustTier: 'trusted_personal',
        bridgeOperations: ['read', 'send', 'wait', 'wake', 'create'],
      });
      const paired = await aClient.rest!.connections.pair({
        endpoint: pairCode.loopbackEndpoint!,
        code: pairCode.code,
        label: 'gui-only-trusted',
        includeGui: true,
        requestBridge: false,
        backgroundSummary: false,
      });
      expect(paired.purposes).toEqual(['gui']);
      expect((await aClient.rest!.threadBridges.status()).outbound).toEqual([]);

      const syncSpy = vi.spyOn(SpaceThreadBridge.prototype, 'syncConnection');
      const readTool = f.main.accessor.get(IReadThreadTool);
      const listTool = f.main.accessor.get(IListThreadsTool);
      const sendTool = f.main.accessor.get(ISendMessageToThreadTool);
      const waitTool = f.main.accessor.get(IWaitThreadsTool);
      const createTool = f.main.accessor.get(IThreadCreateTool);

      const [readRes, listRes] = await Promise.all([
        execute<ReadThreadResult>(readTool, {
          thread: { connection_id: paired.id, session_id: f.target.sessionId },
          limit: 5,
        }),
        execute<{ threads: Array<{ ref: { sessionId: string } }> }>(listTool, {
          connection_id: paired.id,
        }),
      ]);
      expect(readRes.thread.sessionId).toBe(f.target.sessionId);
      expect(listRes.threads.some((entry) => entry.ref.sessionId === f.target.sessionId)).toBe(true);
      expect(syncSpy).toHaveBeenCalledTimes(1);
      const outboundAfter = (await aClient.rest!.threadBridges.status()).outbound.filter((entry) => entry.connectionId === paired.id);
      expect(outboundAfter).toHaveLength(1);
      expect(outboundAfter[0]!.grant.operations).not.toContain('tools');
      syncSpy.mockRestore();

      const sent = await execute<SendThreadMessageResult>(sendTool, {
        thread: { connection_id: paired.id, host_id: f.target.hostId, workspace_id: f.target.workspaceId, session_id: f.target.sessionId },
        content: 'Auto-bootstrapped send check.',
        idempotency_key: 'auto-bootstrap-send-1',
      });
      expect(['pending', 'delivered']).toContain(sent.delivery);

      const waited = await execute<WaitThreadsResult>(waitTool, {
        threads: [{ thread: { connection_id: paired.id, host_id: f.target.hostId, workspace_id: f.target.workspaceId, session_id: f.target.sessionId } }],
        timeout_ms: 0,
      });
      expect(waited.threads).toHaveLength(1);

      await aClient.rest!.connections.remove(paired.id);
      const hostCode = await bClient.rest!.connections.createPairCode({
        trustTier: 'trusted_personal',
        bridgeOperations: ['read', 'send', 'wait', 'wake', 'create'],
      });
      const hostPaired = await aClient.rest!.connections.pair({
        endpoint: hostCode.loopbackEndpoint!,
        code: hostCode.code,
        label: 'gui-only-host-lookup',
        includeGui: true,
        requestBridge: false,
        backgroundSummary: false,
      });
      expect((await aClient.rest!.threadBridges.status()).outbound.filter((entry) => entry.connectionId === hostPaired.id)).toEqual([]);

      const created = await execute<{ id: string; prompt_started: boolean }>(createTool, {
        connection_id: hostPaired.id,
        workspace_id: f.target.workspaceId,
        prompt: 'Auto-bootstrap create with watch.',
        notify_on_terminal: true,
        idempotency_key: 'auto-bootstrap-create-watch',
      });
      expect(created.id).toBeTruthy();
      expect(created.prompt_started).toBe(true);

      await aClient.rest!.connections.remove(hostPaired.id);
      const hostOnlyCode = await bClient.rest!.connections.createPairCode({
        trustTier: 'trusted_personal',
        bridgeOperations: ['read', 'send', 'wait'],
      });
      await aClient.rest!.connections.pair({
        endpoint: hostOnlyCode.loopbackEndpoint!,
        code: hostOnlyCode.code,
        label: 'gui-only-by-host-id',
        includeGui: true,
        requestBridge: false,
        backgroundSummary: false,
      });
      const readByHostOnly = await execute<ReadThreadResult>(readTool, {
        thread: { host_id: f.target.hostId, workspace_id: f.target.workspaceId, session_id: f.target.sessionId },
        limit: 5,
      });
      expect(readByHostOnly.thread.sessionId).toBe(f.target.sessionId);
    } finally {
      await aClient.close();
      await bClient.close();
    }
  }, 90000);

  it('respects explicit local disable, local revoke, and disabled connection without bypassing them', async () => {
    const f = await fixture();
    const aClient = owner(f.a);
    const bClient = owner(f.b);
    try {
      const pairCode = await bClient.rest!.connections.createPairCode({
        trustTier: 'trusted_personal',
        bridgeOperations: ['read', 'send', 'wait'],
      });
      const paired = await aClient.rest!.connections.pair({
        endpoint: pairCode.loopbackEndpoint!,
        code: pairCode.code,
        label: 'local-policy-check',
        includeGui: true,
        requestBridge: false,
        backgroundSummary: false,
      });
      const readTool = f.main.accessor.get(IReadThreadTool);
      const syncSpy = vi.spyOn(SpaceThreadBridge.prototype, 'syncConnection');

      await f.a.remoteConnections.enable(paired.id, false);
      await expect(
        execute(readTool, { thread: { connection_id: paired.id, session_id: f.target.sessionId }, limit: 5 }),
      ).rejects.toThrow('connection_disabled');
      expect(syncSpy).not.toHaveBeenCalled();

      await f.a.remoteConnections.enable(paired.id, true);
      const first = await execute<ReadThreadResult>(readTool, {
        thread: { connection_id: paired.id, session_id: f.target.sessionId },
        limit: 5,
      });
      expect(first.thread.sessionId).toBe(f.target.sessionId);
      expect(syncSpy).toHaveBeenCalledTimes(1);

      const bridgeId = (await aClient.rest!.threadBridges.status()).outbound.find((entry) => entry.connectionId === paired.id)!.grant.id;
      await aClient.rest!.threadBridges.setEnabled('outbound', bridgeId, false);
      await expect(
        execute(readTool, { thread: { connection_id: paired.id, session_id: f.target.sessionId }, limit: 5 }),
      ).rejects.toThrow('bridge_operation_denied');
      expect(syncSpy).toHaveBeenCalledTimes(1);

      await aClient.rest!.threadBridges.setEnabled('outbound', bridgeId, true);
      await aClient.rest!.threadBridges.revoke('outbound', bridgeId);
      await expect(
        execute(readTool, { thread: { connection_id: paired.id, session_id: f.target.sessionId }, limit: 5 }),
      ).rejects.toThrow('bridge_not_authorized');
      expect(syncSpy).toHaveBeenCalledTimes(1);
      syncSpy.mockRestore();
    } finally {
      await aClient.close();
      await bClient.close();
    }
  }, 90000);

  it('respects remote refusal with negative-cache cooldown and clears cooldown on connection change', async () => {
    const f = await fixture();
    const aClient = owner(f.a);
    const bClient = owner(f.b);
    try {
      const pairCode = await bClient.rest!.connections.createPairCode({
        trustTier: 'restricted_peer',
        allowBridge: false,
      });
      const paired = await aClient.rest!.connections.pair({
        endpoint: pairCode.loopbackEndpoint!,
        code: pairCode.code,
        label: 'remote-denied-peer',
        includeGui: true,
        requestBridge: false,
        backgroundSummary: false,
      });
      const readTool = f.main.accessor.get(IReadThreadTool);
      const syncSpy = vi.spyOn(SpaceThreadBridge.prototype, 'syncConnection');

      await expect(
        execute(readTool, { thread: { connection_id: paired.id, session_id: f.target.sessionId }, limit: 5 }),
      ).rejects.toThrow('bridge_operation_denied');
      expect(syncSpy).toHaveBeenCalledTimes(1);

      await expect(
        execute(readTool, { thread: { connection_id: paired.id, session_id: f.target.sessionId }, limit: 5 }),
      ).rejects.toThrow('bridge_operation_denied');
      expect(syncSpy).toHaveBeenCalledTimes(1);

      await f.a.remoteConnections.enable(paired.id, false);
      await f.a.remoteConnections.enable(paired.id, true);
      await expect(
        execute(readTool, { thread: { connection_id: paired.id, session_id: f.target.sessionId }, limit: 5 }),
      ).rejects.toThrow('bridge_operation_denied');
      expect(syncSpy).toHaveBeenCalledTimes(2);

      const allowedCode = await bClient.rest!.connections.createPairCode({
        trustTier: 'trusted_personal',
        bridgeOperations: ['read', 'send', 'wait'],
      });
      const rePaired = await aClient.rest!.connections.pair({
        endpoint: allowedCode.loopbackEndpoint!,
        code: allowedCode.code,
        label: 'remote-allowed-after-re-pair',
        includeGui: true,
        requestBridge: false,
        backgroundSummary: false,
      });
      const recovered = await execute<ReadThreadResult>(readTool, {
        thread: { connection_id: rePaired.id, session_id: f.target.sessionId },
        limit: 5,
      });
      expect(recovered.thread.sessionId).toBe(f.target.sessionId);
      expect(syncSpy).toHaveBeenCalledTimes(3);

      const inboundBridgeId = (await bClient.rest!.threadBridges.status()).inbound.find((entry) => !entry.revoked)!.id;
      await bClient.rest!.threadBridges.revoke('inbound', inboundBridgeId);
      await expect(
        execute(readTool, { thread: { connection_id: rePaired.id, session_id: f.target.sessionId }, limit: 5 }),
      ).rejects.toThrow(/bridge_revoked|bridge_operation_denied|bridge_not_authorized/);
      expect(syncSpy).toHaveBeenCalledTimes(3);
      syncSpy.mockRestore();
    } finally {
      await aClient.close();
      await bClient.close();
    }
  }, 90000);

  it('auto-bootstrap keeps source inbound admission disabled and does not issue reverse peer bridges', async () => {
    const f = await fixture();
    const aClient = owner(f.a);
    const bClient = owner(f.b);
    try {
      await f.a.admission.setEnabled(false);
      expect(f.a.admission.status().enabled).toBe(false);
      const pairCode = await bClient.rest!.connections.createPairCode({
        trustTier: 'trusted_personal',
        bridgeOperations: ['read', 'send', 'wait'],
      });
      const paired = await aClient.rest!.connections.pair({
        endpoint: pairCode.loopbackEndpoint!,
        code: pairCode.code,
        label: 'f1-one-way-auto',
        includeGui: true,
        requestBridge: false,
        backgroundSummary: false,
      });
      expect(paired.purposes).toEqual(['gui']);

      const readTool = f.main.accessor.get(IReadThreadTool);
      const readRes = await execute<ReadThreadResult>(readTool, {
        thread: { connection_id: paired.id, session_id: f.target.sessionId },
        limit: 5,
      });
      expect(readRes.thread.sessionId).toBe(f.target.sessionId);

      await new Promise((done) => setTimeout(done, 400));
      expect(f.a.admission.status().enabled).toBe(false);
      expect(f.a.admission.status().grants).toEqual([]);
      expect(f.a.remoteConnections.get(paired.id).purposes).toEqual(['gui']);
      expect((await aClient.rest!.threadBridges.status()).inbound).toEqual([]);
      expect((await bClient.rest!.threadBridges.status()).outbound).toEqual([]);
    } finally {
      await aClient.close();
      await bClient.close();
    }
  }, 90000);

  it('respects explicit remote thread_communication disabled while auto-bootstrapping unconfigured default remote', async () => {
    const f = await fixture();
    const aClient = owner(f.a);
    const defaultHome = join(f.root, 'b-default');
    const disabledHome = join(f.root, 'b-disabled');
    const workspace = join(f.root, 'workspace');
    await Promise.all([mkdir(defaultHome), mkdir(disabledHome)]);
    await Promise.all([
      writeFile(join(defaultHome, 'config.toml'), 'search_backend = "minidb"\n[search]\nenabled = false\n'),
      writeFile(join(disabledHome, 'config.toml'), 'search_backend = "minidb"\n[search]\nenabled = false\n[thread_communication]\nenabled = false\n'),
    ]);
    const bDefault = await f.boot(defaultHome);
    const bDisabled = await f.boot(disabledHome);
    const defaultClient = owner(bDefault);
    const disabledClient = owner(bDisabled);
    try {
      const defaultCreated = await defaultClient.global.sessions.create({ sessionId: 'f2-default-session', workDir: workspace });
      await bDefault.core.accessor.get(ISessionManager).close(defaultCreated.id);
      const disabledCreated = await disabledClient.global.sessions.create({ sessionId: 'f2-disabled-session', workDir: workspace });
      await bDisabled.core.accessor.get(ISessionManager).close(disabledCreated.id);

      const defaultCode = await defaultClient.rest!.connections.createPairCode({
        trustTier: 'trusted_personal',
        bridgeOperations: ['read', 'send', 'wait'],
      });
      const defaultPaired = await aClient.rest!.connections.pair({
        endpoint: defaultCode.loopbackEndpoint!,
        code: defaultCode.code,
        label: 'f2-default-remote',
        includeGui: true,
        requestBridge: false,
        backgroundSummary: false,
      });

      const disabledCode = await disabledClient.rest!.connections.createPairCode({
        trustTier: 'trusted_personal',
        bridgeOperations: ['read', 'send', 'wait'],
      });
      const disabledPaired = await aClient.rest!.connections.pair({
        endpoint: disabledCode.loopbackEndpoint!,
        code: disabledCode.code,
        label: 'f2-disabled-remote',
        includeGui: true,
        requestBridge: false,
        backgroundSummary: false,
      });

      expect(bDefault.core.accessor.get(IConfigService).origins(THREAD_COMMUNICATION_SECTION)?.['enabled'] ?? 'default').toBe('default');
      expect(bDisabled.core.accessor.get(IConfigService).get<{ enabled?: boolean }>(THREAD_COMMUNICATION_SECTION)?.enabled).toBe(false);

      const readTool = f.main.accessor.get(IReadThreadTool);
      const defaultRead = await execute<ReadThreadResult>(readTool, {
        thread: { connection_id: defaultPaired.id, session_id: defaultCreated.id },
        limit: 5,
      });
      expect(defaultRead.thread.sessionId).toBe(defaultCreated.id);

      await expect(
        execute(readTool, {
          thread: { connection_id: disabledPaired.id, session_id: disabledCreated.id },
          limit: 5,
        }),
      ).rejects.toThrow('bridge_operation_denied');
      expect(bDisabled.core.accessor.get(IConfigService).get<{ enabled?: boolean }>(THREAD_COMMUNICATION_SECTION)?.enabled).toBe(false);
      expect((await disabledClient.rest!.threadBridges.status()).inbound).toEqual([]);
    } finally {
      await aClient.close();
      await defaultClient.close();
      await disabledClient.close();
    }
  }, 90000);

  it('auto-bootstrap pins borrowTools=false even when remote pair code allows tools', async () => {
    const f = await fixture();
    const aClient = owner(f.a);
    const bClient = owner(f.b);
    try {
      const pairCode = await bClient.rest!.connections.createPairCode({
        trustTier: 'trusted_personal',
        bridgeOperations: ['read', 'send', 'wait', 'wake', 'create', 'tools'],
      });
      const paired = await aClient.rest!.connections.pair({
        endpoint: pairCode.loopbackEndpoint!,
        code: pairCode.code,
        label: 'f3-tools-allowed-peer',
        includeGui: true,
        requestBridge: false,
        backgroundSummary: false,
      });
      const readTool = f.main.accessor.get(IReadThreadTool);
      const readRes = await execute<ReadThreadResult>(readTool, {
        thread: { connection_id: paired.id, session_id: f.target.sessionId },
        limit: 5,
      });
      expect(readRes.thread.sessionId).toBe(f.target.sessionId);

      const outbound = (await aClient.rest!.threadBridges.status()).outbound.filter((entry) => entry.connectionId === paired.id);
      expect(outbound).toHaveLength(1);
      expect(outbound[0]!.borrowTools).toBe(false);

      const toolBridge = f.a.core.accessor.get(IRemoteSpaceToolBridgeService);
      expect(await toolBridge.listBorrowedTools({ caller: { workspaceId: f.source.workspaceId, sessionId: f.source.sessionId } })).toEqual([]);
      await expect(
        toolBridge.callBorrowedTool({
          caller: { workspaceId: f.source.workspaceId, sessionId: f.source.sessionId },
          bridgeId: outbound[0]!.grant.id,
          connectionId: paired.id,
          remoteName: 'noop_tool',
          arguments: {},
          callId: 'f3-deny-call',
        }),
      ).rejects.toThrow('bridge_operation_denied');
    } finally {
      await aClient.close();
      await bClient.close();
    }
  }, 90000);

  it('mixed ThreadWait returns local activity instead of AbortError during remote auto-bootstrap and still rejects on caller abort', async () => {
    const f = await fixture();
    const aClient = owner(f.a);
    const bClient = owner(f.b);
    try {
      const workspace = join(f.root, 'workspace');
      const localPeerCreated = await aClient.global.sessions.create({ sessionId: 'f5-local-peer', workDir: workspace, mainAgentBinding: { model: 'stub', profile: 'agent' } });
      const localPeerSession = f.a.core.accessor.get(ISessionManager).get(localPeerCreated.id)!;
      const localPeerWorkspaceId = localPeerSession.accessor.get(ISessionContext).workspaceId;
      await f.a.core.accessor.get(ISessionManager).close(localPeerCreated.id);

      const pairCode = await bClient.rest!.connections.createPairCode({
        trustTier: 'trusted_personal',
        bridgeOperations: ['read', 'send', 'wait'],
      });
      const paired = await aClient.rest!.connections.pair({
        endpoint: pairCode.loopbackEndpoint!,
        code: pairCode.code,
        label: 'f5-slow-bootstrap',
        includeGui: true,
        requestBridge: false,
        backgroundSummary: false,
      });

      const sendTool = f.main.accessor.get(ISendMessageToThreadTool);
      const waitTool = f.main.accessor.get(IWaitThreadsTool);
      await execute<SendThreadMessageResult>(sendTool, {
        thread: { host_id: f.a.admission.identity.hostId, workspace_id: localPeerWorkspaceId, session_id: localPeerCreated.id },
        content: 'Local activity ready before remote bootstrap finishes.',
        idempotency_key: 'f5-local-win',
      });

      const originalSync = SpaceThreadBridge.prototype.syncConnection;
      let releaseSlowSync!: () => void;
      const slowSyncGate = new Promise<void>((done) => { releaseSlowSync = done; });
      const syncSpy = vi.spyOn(SpaceThreadBridge.prototype, 'syncConnection').mockImplementation(async function (this: SpaceThreadBridge, connectionId, input) {
        await slowSyncGate;
        return originalSync.call(this, connectionId, input);
      });
      try {
        const waited = await execute<WaitThreadsResult>(waitTool, {
          threads: [
            { thread: { host_id: f.a.admission.identity.hostId, workspace_id: localPeerWorkspaceId, session_id: localPeerCreated.id } },
            { thread: { connection_id: paired.id, host_id: f.target.hostId, workspace_id: f.target.workspaceId, session_id: f.target.sessionId } },
          ],
          timeout_ms: 5000,
        });
        expect(waited.timedOut).toBe(false);
        const localEntry = waited.threads.find((entry) => entry.thread.sessionId === localPeerCreated.id);
        expect(localEntry?.activities.length).toBeGreaterThan(0);

        const callerAbort = new AbortController();
        const remoteOnlyWait = execute<WaitThreadsResult>(
          waitTool,
          {
            threads: [{ thread: { connection_id: paired.id, host_id: f.target.hostId, workspace_id: f.target.workspaceId, session_id: f.target.sessionId } }],
            timeout_ms: 5000,
          },
          callerAbort.signal,
        );
        await new Promise((done) => setTimeout(done, 40));
        callerAbort.abort(new Error('caller_cancelled_wait'));
        await expect(remoteOnlyWait).rejects.toThrow();
      } finally {
        releaseSlowSync();
        syncSpy.mockRestore();
      }
    } finally {
      await aClient.close();
      await bClient.close();
    }
  }, 90000);
});
