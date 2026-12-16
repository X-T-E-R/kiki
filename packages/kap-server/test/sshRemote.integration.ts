import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PEER_BRIDGE_CAPABILITY_GUI_FORWARD_V1, type ConnectionIdentity, type SshRemoteProfile, type SshRemotePlan, type RemoteConnection } from '@kiki/protocol';
import { createKlient, createConnectionKlient } from '@kiki/klient/http';
import { IConfigService, ISessionManager, ISessionContext, ensureMainAgent, IListThreadsTool, IReadThreadTool, ISendMessageToThreadTool, IThreadMailboxStore, IRemoteSpaceToolBridgeService, type ThreadRef } from '@kiki/agent-core-v2';
import { THREAD_COMMUNICATION_SECTION } from '@kiki/agent-core-v2/app/threadCommunication/configSection';
import { startServer, type RunningServer } from '../src/start';
import { TEST_HOST_IDENTITY } from './helpers/hostIdentity';
import { AdmissionError, ConnectionAdmission } from '../src/services/connections/admission';
import { RemoteConnectionManager } from '../src/services/connections/manager';
import { SshRemoteConnector, type SshRemoteRecord } from '../src/services/sshRemote/connector';
import { SystemSshProcess, remoteServeCommand, sshArguments, type SshTunnelProcess } from '../src/services/sshRemote/process';
import { PeerBridgeConnection, PeerBridgeRegistry } from '../src/transport/klient/peerBridgeSocket';

const paths: string[] = []; const connectors: SshRemoteConnector[] = []; const servers: Server[] = []; const kapServers: RunningServer[] = [];
afterEach(async () => {
  for (const server of kapServers.splice(0).toReversed()) await server.close();
  for (const connector of connectors.splice(0)) await connector.close();
  for (const server of servers.splice(0)) { server.closeAllConnections(); await new Promise<void>((done) => server.close(() => done())); }
  for (const path of paths.splice(0)) await rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});
const identity = (): ConnectionIdentity => ({ homeId: randomUUID(), hostId: randomUUID(), protocol: 1 });
const profile = (): SshRemoteProfile => ({ id: 'fixture', label: 'Fixture', target: { kind: 'alias', alias: 'fixture-alias' }, releaseChannel: 'stable', remoteHome: '/fixture home', remoteExecutable: 'kiki', remoteShell: 'posix' });
async function fixture(options: { running?: boolean; noReady?: boolean; failQuery?: boolean; idleGraceMs?: number } = {}) {
  const path = await mkdtemp(join(tmpdir(), 'kiki-ssh-fixture-')); paths.push(path);
  const target = identity(); const token = 'a'.repeat(43); const serverId = randomUUID(); const requests: { path: string; token?: string }[] = [];
  const server = createServer((req, res) => {
    requests.push({ path: req.url!, token: req.headers.authorization });
    if (req.headers.authorization !== `Bearer ${token}`) { res.writeHead(401).end(); return; }
    const data = req.url === '/api/meta'
      ? { server_home_id: target.homeId, server_id: serverId, server_version: 'fixture-version', dangerous_bypass_auth: false }
      : { identity: target, serverId, inboundEnabled: false };
    res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ code: 0, data }));
  });
  servers.push(server); server.listen(0, '127.0.0.1'); await once(server, 'listening'); const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('Fixture did not bind');
  const log = join(path, 'events.jsonl'); await writeFile(log, '');
  const configPath = join(path, 'config.json');
  const config = { running: options.running ?? true, noReady: options.noReady, failQuery: options.failQuery, log,
    bootstrap: { url: `http://127.0.0.1:${address.port}`, token, serverId, identity: target, serverVersion: 'fixture-version', dangerousBypassAuth: false, buildChannel: 'stable' } };
  await writeFile(configPath, JSON.stringify(config));
  const process = new SystemSshProcess({ executable: globalThis.process.execPath, prefix: [resolve(import.meta.dirname, 'fixtures/system-ssh.mjs'), configPath], timeoutMs: 1200 });
  const connector = new SshRemoteConnector({ process, serverVersion: 'fixture-version', idleGraceMs: options.idleGraceMs }); connectors.push(connector);
  const record: SshRemoteRecord = { id: randomUUID(), target, transport: { kind: 'ssh', profile: profile() } };
  const events = async () => (await readFile(log, 'utf8')).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as { kind: string; pid?: number; port?: number; args?: string[] });
  return { connector, record, config, configPath, events, requests, token };
}
async function run(executable: string, args: string[], cwd: string): Promise<string> {
  const child = spawn(executable, args, { cwd, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = ''; let errors = ''; child.stdout.on('data', (data) => { output += String(data); }); child.stderr.on('data', (data) => { errors += String(data); });
  const [code] = await once(child, 'close'); if (code !== 0) throw new Error(`Shell fixture failed: ${errors}`); return output;
}
async function alive(endpoint: string): Promise<boolean> { try { await fetch(endpoint, { signal: AbortSignal.timeout(300) }); return true; } catch { return false; } }
async function eventuallyClosed(endpoint: string): Promise<void> {
  for (let i = 0; i < 30; i++) { if (!(await alive(endpoint))) return; await new Promise((done) => setTimeout(done, 20)); }
  throw new Error('Owned tunnel did not close');
}

describe('system OpenSSH source lifecycle (isolated executable, real loopback HTTP)', () => {
  it('ports the Rust public-key/strict-host-key options and does not parse aliases', () => {
    const args = sshArguments(profile());
    for (const value of ['BatchMode=yes', 'PreferredAuthentications=publickey', 'PasswordAuthentication=no', 'KbdInteractiveAuthentication=no', 'StrictHostKeyChecking=yes', 'ForwardAgent=no', 'ForwardX11=no', 'PermitLocalCommand=no', 'ServerAliveInterval=15', 'ServerAliveCountMax=3', 'ControlMaster=no']) expect(args).toContain(value);
    expect(args.at(-1)).toBe('fixture-alias');
    for (const alias of ['-oProxyCommand=evil', 'a b', 'a\ncommand']) expect(() => sshArguments({ ...profile(), target: { kind: 'alias', alias } })).toThrow();
    const host = sshArguments({ ...profile(), target: { kind: 'host', hostname: 'example.test', username: 'example', port: 2222 }, identityFile: '/fixture key path' });
    expect(host).toContain('/fixture key path'); expect(host.slice(-5)).toEqual(['-p', '2222', '-l', 'example', 'example.test']);
    expect(sshArguments({ ...profile(), target: { kind: 'host', hostname: '::1' } }).at(-1)).toBe('::1');
    expect(args).toContain('ControlPath=none');
  });
  it('executes POSIX and PowerShell quoted argv without interpreting home content', async () => {
    const path = await mkdtemp(join(tmpdir(), 'kiki-ssh-argv-')); paths.push(path);
    await writeFile(join(path, 'serve'), "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n");
    const home = "/fixture spaces/雪' ;$(echo injected); `echo injected`";
    const value = { ...profile(), remoteExecutable: process.execPath.replaceAll('\\', '/'), remoteHome: home };
    const command = remoteServeCommand(value, false);
    const posix = JSON.parse(await run('sh', ['-c', command], path));
    expect(posix).toEqual(['--home', home, '--query', '--json']);
    if (process.platform === 'win32') {
      const encoded = remoteServeCommand({ ...value, remoteShell: 'powershell' }, true).split(' ').at(-1)!;
      const powershell = JSON.parse(await run('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], path));
      expect(powershell).toEqual(['--home', home, '--ensure', '--json', '--idle-exit', '0ms']);
    }
  });
  it('attaches an existing home without ensure and keeps bootstrap secrets out of public plans', async () => {
    const f = await fixture(); const plan = await f.connector.plan(profile());
    expect(plan.state).toBe('attach'); expect(plan.effects).toEqual({ startsServer: false, serverLifetime: 'existing', opensInbound: false, installsSoftware: false });
    const ready = await f.connector.execute(plan.id, { ensure: false }); expect(ready.state).toBe('ready');
    expect(JSON.stringify([plan, ready, f.connector.status(f.record.id)])).not.toContain(f.token);
    expect((await f.events()).filter((e) => e.kind === 'ensure')).toHaveLength(0);
    const result = await f.connector.withOwner(plan.id, async (owner) => { expect(owner.localOwnerToken).toBe(f.token); expect(owner.target).toEqual(f.record.target); return { provisioned: true }; });
    expect(result).toEqual({ provisioned: true });
    await expect(f.connector.withOwner(plan.id, async () => undefined)).rejects.toThrow('ssh_plan_not_ready');
    await writeFile(f.configPath, JSON.stringify({ ...f.config, running: false }));
    await expect(f.connector.execute(plan.id, { ensure: true })).rejects.toThrow('ssh_remote_not_running');
    expect((await f.events()).filter((e) => e.kind === 'ensure')).toHaveLength(0);
  });
  it('requires explicit ensure, races through one ensure and never opens inbound', async () => {
    const f = await fixture({ running: false }); const plan = await f.connector.plan(profile());
    expect(plan.state).toBe('ensure_required'); expect(plan.effects.opensInbound).toBe(false);
    await expect(f.connector.execute(plan.id, { ensure: false })).rejects.toThrow('ssh_ensure_confirmation_required');
    await Promise.all([f.connector.execute(plan.id, { ensure: true }), f.connector.execute(plan.id, { ensure: true })]);
    expect((await f.events()).filter((e) => e.kind === 'ensure')).toHaveLength(1);
    await writeFile(f.configPath, JSON.stringify({ ...f.config, running: false }));
    await expect(f.connector.execute(plan.id, { ensure: true })).rejects.toThrow('ssh_remote_not_running');
    expect((await f.events()).filter((e) => e.kind === 'ensure')).toHaveLength(1);
    expect(f.requests).toEqual([]);
  });
  it('holds two tunnels independently and releases GUI without interrupting bridge or another target', async () => {
    const a = await fixture({ idleGraceMs: 0 }); const b = await fixture({ idleGraceMs: 0 }); const gui = new AbortController(); const bridge = new AbortController(); const other = new AbortController();
    await writeFile(a.configPath, JSON.stringify({ ...a.config, aliases: { 'fixture-b': b.configPath } }));
    b.record.transport.profile.target = { kind: 'alias', alias: 'fixture-b' };
    const [first, second] = await Promise.all([a.connector.acquire(a.record, gui.signal, 'gui'), a.connector.acquire(b.record, other.signal, 'gui')]);
    const peer = await a.connector.acquire(a.record, bridge.signal, 'bridge');
    expect(peer.endpoint).toBe(first.endpoint); expect(second.endpoint).not.toBe(first.endpoint);
    expect(a.connector.status(a.record.id)).toMatchObject({ state: 'ready', guiLeases: 1, bridgeLeases: 1 });
    await a.connector.acquire(a.record, gui.signal, 'gui'); expect(a.connector.status(a.record.id).guiLeases).toBe(1);
    gui.abort(); expect(a.connector.status(a.record.id)).toMatchObject({ guiLeases: 0, bridgeLeases: 1 }); expect(await alive(first.endpoint)).toBe(true);
    bridge.abort(); await eventuallyClosed(first.endpoint); expect(await alive(second.endpoint)).toBe(true);
    other.abort(); await eventuallyClosed(second.endpoint);
    expect(a.connector.status(b.record.id).state).toBe('offline');
  });
  it('sends zero credentials for bootstrap identity drift or missing own-process port proof', async () => {
    const drift = await fixture(); const signal = new AbortController();
    await expect(drift.connector.acquire({ ...drift.record, target: identity() }, signal.signal, 'gui')).rejects.toThrow('identity_changed');
    expect(drift.requests).toEqual([]); expect((await drift.events()).some((e) => e.kind === 'tunnel')).toBe(false);
    const unconfirmed = await fixture({ noReady: true });
    await expect(unconfirmed.connector.acquire(unconfirmed.record, signal.signal, 'gui')).rejects.toThrow('ssh_forward_not_confirmed');
    expect(unconfirmed.requests).toEqual([]);
    const tunnel = (await unconfirmed.events()).find((e) => e.kind === 'tunnel'); await eventuallyClosed(`http://127.0.0.1:${tunnel!.port}`);
  });
  it('cancels a connecting target without affecting a live target and redacts SSH stderr failures', async () => {
    const a = await fixture(); const cancelled = await fixture({ noReady: true }); const live = new AbortController(); const pending = new AbortController();
    const ready = await a.connector.acquire(a.record, live.signal, 'gui');
    const operation = cancelled.connector.acquire(cancelled.record, pending.signal, 'bridge');
    pending.abort(); await expect(operation).rejects.toThrow(); expect(await alive(ready.endpoint)).toBe(true);
    const failed = await fixture({ failQuery: true });
    const error = await failed.connector.plan(profile()).catch((error: unknown) => error);
    expect(String(error)).toContain('ssh_command_failed'); expect(String(error)).not.toContain('fixture-private-secret-not-for-log'); expect(failed.requests).toEqual([]);
    await writeFile(failed.configPath, JSON.stringify({ ...failed.config, failureText: 'Host key verification failed. fixture-private-secret-not-for-log' }));
    const rejectedKey = await failed.connector.plan(profile()).catch((error: unknown) => error);
    expect(String(rejectedKey)).toContain('ssh_host_key_rejected'); expect(String(rejectedKey)).not.toContain('fixture-private-secret-not-for-log');
  });
  it('allows a different version and channel before forwarding and isolates purpose-specific stop', async () => {
    const f = await fixture();
    await writeFile(f.configPath, JSON.stringify({ ...f.config, bootstrap: { ...f.config.bootstrap, serverVersion: 'other-version' } }));
    await expect(f.connector.plan(profile())).resolves.toMatchObject({ state: 'attach' }); expect(f.requests).toEqual([]);
    await writeFile(f.configPath, JSON.stringify({ ...f.config, bootstrap: { ...f.config.bootstrap, buildChannel: 'beta' } }));
    await expect(f.connector.plan(profile())).resolves.toMatchObject({ state: 'attach' }); expect(f.requests).toEqual([]);
    await writeFile(f.configPath, JSON.stringify(f.config));
    const gui = new AbortController(); const bridge = new AbortController();
    const target = await f.connector.acquire(f.record, gui.signal, 'gui');
    await f.connector.acquire(f.record, bridge.signal, 'bridge');
    await expect(f.connector.acquire(f.record, bridge.signal, 'gui')).rejects.toThrow('ssh_lease_purpose_mismatch');
    f.connector.stop(f.record.id, 'gui'); expect(f.connector.status(f.record.id)).toMatchObject({ guiLeases: 0, bridgeLeases: 1 });
    expect(await alive(target.endpoint)).toBe(true);
    f.connector.stop(f.record.id, 'bridge'); await eventuallyClosed(target.endpoint);
  });
  it('starts a registered SSH target that is down without a separate confirmation', async () => {
    const f = await fixture({ running: false });
    const signal = new AbortController();
    const resolved = await f.connector.acquire(f.record, signal.signal, 'gui');
    expect(resolved.endpoint).toMatch(/^http:\/\/127\.0\.0\.1:/);
    expect((await f.events()).filter((event) => event.kind === 'ensure')).toHaveLength(1);
    const plan = await f.connector.plan(profile());
    expect(plan.state).toBe('attach');
    signal.abort();
  });
});

const endpoint = (server: RunningServer) => `http://127.0.0.1:${server.port}`;
async function ownerCall<T>(server: RunningServer, path: string, body?: unknown): Promise<T> {
  const response = await fetch(endpoint(server) + path, { method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: `Bearer ${server.localOwnerToken}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const value = await response.json() as { code: number; msg: string; data: T };
  if (!response.ok || value.code !== 0) throw new Error(value.msg);
  return value.data;
}
async function realKapSshFixture() {
  const root = await mkdtemp(join(tmpdir(), 'kiki-kap-ssh-')); paths.push(root);
  const sourceHome = join(root, 'source'); const targetHome = join(root, 'target'); const workspace = join(root, 'workspace');
  await writeFile(join(root, 'events.jsonl'), '');
  for (const home of [sourceHome, targetHome]) { await mkdir(home); await writeFile(join(home, 'config.toml'), 'search_backend = "minidb"\n[search]\nenabled = false\n'); }
  const boot = async (home: string, connector?: SshRemoteConnector) => {
    const server = await startServer({ homeDir: home, port: 0, logLevel: 'silent', hostIdentity: TEST_HOST_IDENTITY,
      serverVersion: 'fixture-version', sshRemoteConnector: connector }); kapServers.push(server); return server;
  };
  const target = await boot(targetHome);
  const configPath = join(root, 'ssh.json');
  const config = { log: join(root, 'events.jsonl'), running: true, bootstrap: {
    url: endpoint(target), token: target.localOwnerToken, serverId: target.serverId, identity: target.admission.identity,
    serverVersion: 'fixture-version', dangerousBypassAuth: false, buildChannel: 'stable',
  } };
  await writeFile(configPath, JSON.stringify(config));
  const makeConnector = () => new SshRemoteConnector({ process: new SystemSshProcess({ executable: process.execPath,
    prefix: [resolve(import.meta.dirname, 'fixtures/system-ssh.mjs'), configPath], timeoutMs: 3000 }), serverVersion: 'fixture-version' });
  const connector = makeConnector(); const source = await boot(sourceHome, connector);
  const events = async () => (await readFile(config.log, 'utf8')).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as { kind: string });
  const plan = () => ownerCall<SshRemotePlan>(source, '/api/remote-connections/ssh/plan', profile());
  const ready = async () => { const p = await plan(); return ownerCall<SshRemotePlan>(source, `/api/remote-connections/ssh/plans/${p.id}/execute`, { ensure: false }); };
  return { root, sourceHome, targetHome, workspace, source, target, connector, events, plan, ready, boot, makeConnector };
}

describe('SSH connector consumed by real source KAP/broker/thread bridge', () => {
  it('keeps detection separate from explicit admission, saves one canonical record and brokers with peer-only GUI credentials', async () => {
    const f = await realKapSshFixture();
    const attach = await f.plan(); expect(attach.state).toBe('attach'); expect(f.target.admission.status().enabled).toBe(false);
    const ready = await ownerCall<SshRemotePlan>(f.source, `/api/remote-connections/ssh/plans/${attach.id}/execute`, { ensure: false });
    expect(JSON.stringify(ready)).not.toContain(f.target.localOwnerToken);
    expect(f.target.admission.status().enabled).toBe(false);
    await expect(ownerCall(f.source, '/api/remote-connections/ssh/register', { purpose: 'gui', planId: ready.id, label: 'Target', enableInbound: false, backgroundSummary: true })).rejects.toThrow('inbound_disabled');
    expect(f.target.admission.status().enabled).toBe(false); expect(f.source.remoteConnections.list()).toEqual([]);
    const confirmed = await f.ready();
    const record = await ownerCall<RemoteConnection>(f.source, '/api/remote-connections/ssh/register', { purpose: 'gui', planId: confirmed.id, label: 'Target', enableInbound: true, backgroundSummary: true });
    expect(record.transport).toEqual({ kind: 'ssh', profile: profile() }); expect(record.purposes).toEqual(['gui', 'bridge']);
    const bridgeStatus = await ownerCall<{ outbound: Array<{ connectionId?: string; borrowTools?: boolean; grant: { operations: string[] } }> }>(f.source, '/api/thread-bridges');
    const registeredBridge = bridgeStatus.outbound.find((entry) => entry.connectionId === record.id);
    expect(registeredBridge?.grant.operations).toEqual(['read', 'send', 'wait', 'wake', 'create']);
    expect(registeredBridge?.borrowTools).toBe(false);
    expect(await f.source.core.accessor.get(IRemoteSpaceToolBridgeService).listBorrowedTools({ caller: { workspaceId: 'wd_ssh_default', sessionId: 'sess_ssh_default' } })).toEqual([]);
    expect(f.source.admission.status().enabled).toBe(false); expect(f.target.admission.status().enabled).toBe(true);
    const saved = await readFile(join(f.sourceHome, 'server', 'outbound-connections.json'), 'utf8');
    expect(saved).not.toContain(f.target.localOwnerToken); expect(saved).not.toContain(f.target.authTokenService.getToken());
    const credential = await f.source.remoteConnections.secrets.read<{ ownerToken: string; grant: string }>({ connectionId: record.id, purpose: 'gui' });
    expect(credential.ownerToken).toBeTruthy(); expect(credential.ownerToken).not.toBe(f.target.localOwnerToken); expect(credential.ownerToken).not.toBe(f.target.authTokenService.getToken());
    await f.source.remoteConnections.pollSummaries();
    const client = createConnectionKlient({ endpoint: endpoint(f.source), token: f.source.localOwnerToken, connectionId: record.id });
    try {
      expect((await client.rest!.meta()).server_home_id).toBe(f.target.admission.identity.homeId);
      expect((await client.rest!.meta()).server_home_id).toBe(f.target.admission.identity.homeId);
      expect(f.connector.status(record.id).guiLeases).toBe(1);
      const before = (await f.events()).filter((e) => e.kind === 'tunnel').length;
      await f.source.remoteConnections.pollSummaries(); await client.rest!.meta();
      expect((await f.events()).filter((e) => e.kind === 'tunnel')).toHaveLength(before);
      const bridgeHold = f.source.remoteConnections.lease(record.id, undefined, 'bridge');
      const transport = await f.source.remoteConnections.acquireTransport(record.id, bridgeHold.signal, 'bridge');
      f.source.remoteConnections.stop(record.id, 'gui');
      expect(f.connector.status(record.id)).toMatchObject({ guiLeases: 0, bridgeLeases: 1 }); expect(await alive(transport.endpoint)).toBe(true);
      await f.source.remoteConnections.enable(record.id, false); expect(bridgeHold.signal.aborted).toBe(true); await eventuallyClosed(transport.endpoint);
      bridgeHold.release(); expect((await ownerCall<{ enabled: boolean }>(f.target, '/api/remote-connections/inbound')).enabled).toBe(true);
      const grants = f.target.admission.status().grants.length;
      await f.source.remoteConnections.enable(record.id, true);
      await f.source.close(); kapServers.splice(kapServers.indexOf(f.source), 1);
      const restored = await f.boot(f.sourceHome, f.makeConnector());
      expect(restored.admission.identity).toEqual(f.source.admission.identity);
      expect(restored.remoteConnections.get(record.id).transport).toEqual(record.transport);
      const restoredClient = createConnectionKlient({ endpoint: endpoint(restored), token: restored.localOwnerToken, connectionId: record.id });
      try { expect((await restoredClient.rest!.meta()).server_home_id).toBe(f.target.admission.identity.homeId); } finally { await restoredClient.close(); }
      expect(f.target.admission.status().grants).toHaveLength(grants);
      expect((await f.events()).filter((e) => e.kind === 'ensure')).toHaveLength(0);
    } finally { await client.close(); }
  }, 60000);
  it('supports requestBridge: false opt-out on /ssh/register and auto-bootstraps thread bridge on first ThreadRead', async () => {
    const f = await realKapSshFixture();
    const aClient = createKlient({ endpoint: endpoint(f.source), token: f.source.localOwnerToken });
    const bClient = createKlient({ endpoint: endpoint(f.target), token: f.target.localOwnerToken });
    try {
      const confirmed = await f.ready();
      const record = await ownerCall<RemoteConnection>(f.source, '/api/remote-connections/ssh/register', {
        purpose: 'gui',
        planId: confirmed.id,
        label: 'Target GUI Only',
        enableInbound: true,
        backgroundSummary: false,
        requestBridge: false,
      });
      expect(record.purposes).toEqual(['gui']);
      expect((await aClient.rest!.threadBridges.status()).outbound).toEqual([]);
      const credential = await f.source.remoteConnections.secrets.read<{ ownerToken: string; grant: string }>({ connectionId: record.id, purpose: 'gui' });
      expect(credential.ownerToken).toBe(f.target.authTokenService.getToken());

      const sourceCreated = await aClient.global.sessions.create({ sessionId: 'ssh-auto-src', workDir: f.root });
      const targetCreated = await bClient.global.sessions.create({ sessionId: 'ssh-auto-dst', workDir: f.root });
      const sourceSession = f.source.core.accessor.get(ISessionManager).get(sourceCreated.id)!;
      const sourceMain = await ensureMainAgent(sourceSession);
      const targetSession = f.target.core.accessor.get(ISessionManager).get(targetCreated.id)!;
      const targetContext = targetSession.accessor.get(ISessionContext);
      await f.target.core.accessor.get(ISessionManager).close(targetCreated.id);

      const readExecution = await sourceMain.accessor.get(IReadThreadTool).resolveExecution({
        thread: { host_id: f.target.admission.identity.hostId, workspace_id: targetContext.workspaceId, session_id: targetCreated.id, connection_id: record.id },
        limit: 5,
      });
      if (!('execute' in readExecution)) throw new Error('ThreadRead rejected');
      const readOutput = await readExecution.execute({ signal: new AbortController().signal, turnId: 0, toolCallId: 'ssh-auto-read' });
      expect(JSON.parse(readOutput.output as string).thread.sessionId).toBe(targetCreated.id);
      expect((await aClient.rest!.threadBridges.status()).outbound.some((entry) => entry.connectionId === record.id && entry.enabled)).toBe(true);
    } finally {
      await aClient.close();
      await bClient.close();
    }
  }, 60000);
  it('enforces atomic enableInbound=false on peer-grant and requires explicit borrowTools=true on /ssh/register to grant tools op', async () => {
    const f = await realKapSshFixture();
    expect(f.target.admission.status().enabled).toBe(false);
    const peerGrantResponse = await fetch(endpoint(f.target) + '/api/remote-connections/inbound/peer-grant', {
      method: 'POST',
      headers: { authorization: `Bearer ${f.target.localOwnerToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        source: f.source.admission.identity,
        label: 'Atomic Disabled Check',
        requestBridge: true,
        bridgeOperations: ['read', 'send', 'wait'],
        enableInbound: false,
      }),
    });
    const peerGrantBody = await peerGrantResponse.json() as { code: number; msg: string };
    expect(peerGrantResponse.status).toBe(403);
    expect(peerGrantBody.msg).toBe('inbound_disabled');
    expect(f.target.admission.status().enabled).toBe(false);
    expect(f.target.admission.status().grants).toEqual([]);

    const confirmed = await f.ready();
    const record = await ownerCall<RemoteConnection>(f.source, '/api/remote-connections/ssh/register', {
      purpose: 'gui',
      planId: confirmed.id,
      label: 'Target Borrow Tools Opt-In',
      enableInbound: true,
      backgroundSummary: false,
      borrowTools: true,
    });
    const bridgeStatus = await ownerCall<{ outbound: Array<{ connectionId?: string; borrowTools?: boolean; grant: { operations: string[] } }> }>(f.source, '/api/thread-bridges');
    const link = bridgeStatus.outbound.find((entry) => entry.connectionId === record.id);
    expect(link?.grant.operations).toEqual(['read', 'send', 'wait', 'wake', 'create', 'tools']);
    expect(link?.borrowTools).toBe(true);
  }, 60000);
  it('uses /provision when /ssh/register has enableInbound=false and default requestBridge for older-peer compatibility', async () => {
    const f = await realKapSshFixture();
    const approvePeerSpy = vi.spyOn(f.target.admission, 'approvePeer');
    try {
      expect(f.target.admission.status().enabled).toBe(false);
      const disabledPlan = await f.ready();
      await expect(ownerCall(f.source, '/api/remote-connections/ssh/register', {
        purpose: 'gui',
        planId: disabledPlan.id,
        label: 'Older Peer Disabled',
        enableInbound: false,
        backgroundSummary: false,
      })).rejects.toThrow('inbound_disabled');
      expect(f.target.admission.status().enabled).toBe(false);
      expect(approvePeerSpy).not.toHaveBeenCalled();

      await f.target.admission.setEnabled(true);
      const enabledPlan = await f.ready();
      const record = await ownerCall<RemoteConnection>(f.source, '/api/remote-connections/ssh/register', {
        purpose: 'gui',
        planId: enabledPlan.id,
        label: 'Older Peer Enabled',
        enableInbound: false,
        backgroundSummary: false,
      });
      expect(record.purposes).toEqual(['gui']);
      expect(approvePeerSpy).not.toHaveBeenCalled();
    } finally {
      approvePeerSpy.mockRestore();
    }
  }, 60000);
  it('preserves explicit thread_communication=false on both source and target during GUI SSH registration', async () => {
    const f = await realKapSshFixture();
    await f.source.core.accessor.get(IConfigService).set(THREAD_COMMUNICATION_SECTION, { enabled: false });
    await f.target.core.accessor.get(IConfigService).set(THREAD_COMMUNICATION_SECTION, { enabled: false });
    expect(f.source.core.accessor.get(IConfigService).get<{ enabled?: boolean }>(THREAD_COMMUNICATION_SECTION)?.enabled).toBe(false);
    expect(f.target.core.accessor.get(IConfigService).get<{ enabled?: boolean }>(THREAD_COMMUNICATION_SECTION)?.enabled).toBe(false);

    const planBothOff = await f.ready();
    const recordBothOff = await ownerCall<RemoteConnection>(f.source, '/api/remote-connections/ssh/register', {
      purpose: 'gui',
      planId: planBothOff.id,
      label: 'Both Threads Off',
      enableInbound: true,
      backgroundSummary: false,
    });
    expect(recordBothOff.purposes).toEqual(['gui']);
    expect(f.source.core.accessor.get(IConfigService).get<{ enabled?: boolean }>(THREAD_COMMUNICATION_SECTION)?.enabled).toBe(false);
    expect(f.target.core.accessor.get(IConfigService).get<{ enabled?: boolean }>(THREAD_COMMUNICATION_SECTION)?.enabled).toBe(false);
    expect((await ownerCall<{ outbound: unknown[] }>(f.source, '/api/thread-bridges')).outbound).toEqual([]);
    expect((await ownerCall<{ inbound: unknown[] }>(f.target, '/api/thread-bridges')).inbound).toEqual([]);

    await f.target.core.accessor.get(IConfigService).set(THREAD_COMMUNICATION_SECTION, { enabled: true });
    const planSourceOff = await f.ready();
    const recordSourceOff = await ownerCall<RemoteConnection>(f.source, '/api/remote-connections/ssh/register', {
      purpose: 'gui',
      planId: planSourceOff.id,
      label: 'Source Threads Off',
      enableInbound: true,
      backgroundSummary: false,
    });
    expect(recordSourceOff.purposes).toEqual(['gui', 'bridge']);
    expect(f.source.core.accessor.get(IConfigService).get<{ enabled?: boolean }>(THREAD_COMMUNICATION_SECTION)?.enabled).toBe(false);
  }, 60000);
  it('uses the same SSH lease in actual headless ThreadList/ThreadSend, independent bridge auth and target mailbox', async () => {
    const f = await realKapSshFixture();
    const aClient = createKlient({ endpoint: endpoint(f.source), token: f.source.localOwnerToken });
    const bClient = createKlient({ endpoint: endpoint(f.target), token: f.target.localOwnerToken });
    const create = async (server: RunningServer, client: ReturnType<typeof createKlient>, id: string): Promise<ThreadRef> => {
      const created = await client.global.sessions.create({ sessionId: id, workDir: f.root });
      const session = server.core.accessor.get(ISessionManager).get(created.id)!;
      const context = session.accessor.get(ISessionContext);
      await server.core.accessor.get(ISessionManager).close(created.id);
      return { hostId: server.admission.identity.hostId, workspaceId: context.workspaceId, sessionId: created.id };
    };
    try {
      await bClient.rest!.config.patch({ thread_communication: { enabled: true } });
      await aClient.rest!.config.patch({ thread_communication: { enabled: true } });
      const sourceRef = await create(f.source, aClient, 'same-thread'); const targetRef = await create(f.target, bClient, 'same-thread');
      const p = await f.ready();
      const descriptor = await ownerCall<RemoteConnection>(f.source, '/api/remote-connections/ssh/register', { purpose: 'bridge', planId: p.id, label: 'Bridge target' });
      expect(descriptor.purposes).toEqual(['bridge']); expect(f.target.admission.status().enabled).toBe(false);
      await bClient.rest!.connections.setInbound(true);
      const approved = await bClient.rest!.threadBridges.approve({ source: f.source.admission.identity, target: f.target.admission.identity,
        sourceScope: { workspaceId: sourceRef.workspaceId, sessionId: sourceRef.sessionId }, targetScope: { workspaceId: targetRef.workspaceId, sessionId: targetRef.sessionId },
        operations: ['read', 'send', 'wait'], expiresAt: Date.now() + 3600000, pendingLimit: 20, messagesPerMinute: 100, location: 'network', label: 'SSH bridge' });
      const link = await aClient.rest!.threadBridges.install({ connectionId: descriptor.id, ...approved });
      const resumed = await f.source.core.accessor.get(ISessionManager).resume(sourceRef.sessionId); const main = await ensureMainAgent(resumed!);
      const list = await main.accessor.get(IListThreadsTool).resolveExecution({ bridge_id: link.grant.id });
      if (!('execute' in list)) throw new Error('ThreadList rejected');
      const result = await list.execute({ signal: new AbortController().signal, turnId: 0, toolCallId: 'ssh-list' });
      expect(result.output).toEqual(expect.any(String));
      if (typeof result.output !== 'string') throw new Error('Expected ThreadList JSON output');
      expect(JSON.parse(result.output).threads.map((entry: { ref: ThreadRef }) => entry.ref)).toEqual([{ ...targetRef, bridgeId: link.grant.id, connectionId: descriptor.id }]);
      const thread = { host_id: targetRef.hostId, workspace_id: targetRef.workspaceId, session_id: targetRef.sessionId, bridge_id: link.grant.id, connection_id: descriptor.id };
      const send = await main.accessor.get(ISendMessageToThreadTool).resolveExecution({ thread, content: 'Explicit SSH bridge message', idempotency_key: 'ssh-message-key' });
      if (!('execute' in send)) throw new Error('ThreadSend rejected');
      const receipt = await send.execute({ signal: new AbortController().signal, turnId: 0, toolCallId: 'ssh-send' });
      expect(receipt.output).toEqual(expect.any(String));
      if (typeof receipt.output !== 'string') throw new Error('Expected ThreadSend JSON output');
      expect(JSON.parse(receipt.output).delivery).toBe('pending');
      const mailbox = await f.target.core.accessor.get(IThreadMailboxStore).readMessages({ group: `session:${targetRef.sessionId}`, limit: 10 });
      expect(mailbox.items).toHaveLength(1); expect(mailbox.items[0]!.message.producer).toMatchObject({ kind: 'bridged_peer', source: sourceRef, location: 'network' });
      expect(f.target.core.accessor.get(ISessionManager).get(targetRef.sessionId)).toBeUndefined();
      await expect(f.source.remoteConnections.secrets.read({ connectionId: descriptor.id, purpose: 'gui' })).rejects.toThrow();
      const bridgeSecret = await f.source.remoteConnections.secrets.read<{ credential: string }>({ connectionId: link.grant.id, purpose: 'bridge' });
      expect(bridgeSecret.credential).not.toBe(f.target.localOwnerToken); expect(bridgeSecret.credential).not.toBe(f.target.authTokenService.getToken());
      expect(f.source.admission.status().enabled).toBe(false);
      expect((await f.events()).filter((e) => e.kind === 'ensure')).toHaveLength(0);
    } finally { await aClient.close(); await bClient.close(); }
  }, 60000);
});

describe('SSH backgroundSummary tunnel retention and idle grace regressions', () => {
  async function mockSshManagerFixture(options: { backgroundSummary: boolean; idleGraceMs?: number }) {
    const root = await mkdtemp(join(tmpdir(), 'kiki-ssh-retention-'));
    paths.push(root);
    const sourceHome = join(root, 'source');
    const targetHome = join(root, 'target');
    await mkdir(sourceHome, { recursive: true });
    await mkdir(targetHome, { recursive: true });
    const sourceIdentity = identity();
    const targetIdentity = identity();
    const serverId = randomUUID();
    const localOwnerToken = 'b'.repeat(43);
    const admission = new ConnectionAdmission(targetHome, targetIdentity);
    await admission.setEnabled(true);
    const approval = await admission.approvePeer(sourceIdentity, 'Source');

    let handshakeHits = 0;
    let summaryHits = 0;
    let metaHits = 0;
    let stallNextSummary = false;
    const stalledSummaryResponses: Array<() => void> = [];

    const targetServer = createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/api/meta') {
        metaHits += 1;
        res.end(JSON.stringify({
          code: 0,
          data: {
            server_home_id: targetIdentity.homeId,
            server_id: serverId,
            server_version: 'fixture-version',
            dangerous_bypass_auth: false,
          },
        }));
        return;
      }
      if (req.url === '/api/remote-connections/handshake') {
        handshakeHits += 1;
        const nonce = typeof req.headers['x-kiki-handshake-nonce'] === 'string' ? req.headers['x-kiki-handshake-nonce'] : undefined;
        const proofHeader = typeof req.headers['x-kiki-handshake-proof'] === 'string' ? req.headers['x-kiki-handshake-proof'] : undefined;
        const grantId = typeof req.headers['x-kiki-handshake-grant'] === 'string' ? req.headers['x-kiki-handshake-grant'] : undefined;
        if (nonce !== undefined && proofHeader !== undefined) {
          const inspected = admission.inspectHandshakeProof({ nonce, proof: proofHeader, grantId });
          if (inspected !== undefined) {
            res.setHeader('x-kiki-handshake-status', inspected.status);
            res.setHeader('x-kiki-handshake-proof', inspected.proof);
          }
        }
        res.end(JSON.stringify({
          code: 0,
          data: { identity: targetIdentity, serverId, inboundEnabled: true },
        }));
        return;
      }
      if (req.url === '/api/space-summary') {
        summaryHits += 1;
        if (stallNextSummary) {
          stallNextSummary = false;
          stalledSummaryResponses.push(() => {
            if (!res.writableEnded) res.end();
          });
          return;
        }
        res.end(JSON.stringify({
          code: 0,
          data: { online: true, busy_sessions: 0, needs_you_sessions: 0, revision: `rev-${summaryHits}`, as_of: Date.now() },
        }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ code: 404, msg: 'not_found' }));
    });
    servers.push(targetServer);
    targetServer.listen(0, '127.0.0.1');
    await once(targetServer, 'listening');
    const address = targetServer.address();
    if (address === null || typeof address === 'string') throw new Error('Target did not bind');
    const targetEndpoint = `http://127.0.0.1:${address.port}`;

    let queryCalls = 0;
    let tunnelCalls = 0;
    let tunnelCloseCalls = 0;
    const tunnels: Array<{ endpoint: string; controller: AbortController; closed: boolean }> = [];

    const mockProcess = {
      query: vi.fn(async () => {
        queryCalls += 1;
        return {
          url: targetEndpoint,
          token: localOwnerToken,
          serverId,
          identity: targetIdentity,
          serverVersion: 'fixture-version',
          dangerousBypassAuth: false as const,
          buildChannel: 'stable',
        };
      }),
      tunnel: vi.fn(async (): Promise<SshTunnelProcess> => {
        tunnelCalls += 1;
        const controller = new AbortController();
        const entry = { endpoint: targetEndpoint, controller, closed: false };
        tunnels.push(entry);
        return {
          endpoint: targetEndpoint,
          signal: controller.signal,
          close: async () => {
            if (!entry.closed) {
              entry.closed = true;
              tunnelCloseCalls += 1;
            }
            controller.abort(new Error('tunnel_closed'));
          },
        };
      }),
      close: vi.fn(async () => {
        for (const entry of tunnels) {
          if (!entry.closed) {
            entry.closed = true;
            tunnelCloseCalls += 1;
          }
          entry.controller.abort(new Error('process_closed'));
        }
      }),
    };

    const connector = new SshRemoteConnector({
      process: mockProcess as unknown as SystemSshProcess,
      serverVersion: 'fixture-version',
      idleGraceMs: options.idleGraceMs,
    });
    connectors.push(connector);
    const manager = new RemoteConnectionManager(sourceHome, sourceIdentity, connector);
    await manager.ready();

    const addConnection = async (backgroundSummary = options.backgroundSummary) => {
      const id = randomUUID();
      const sshProfile = profile();
      return manager.storePeer(
        {
          id,
          credentialRef: id,
          label: 'Mock SSH Target',
          endpoint: `ssh://${encodeURIComponent(sshProfile.id)}`,
          transport: { kind: 'ssh', profile: sshProfile },
          target: targetIdentity,
          enabled: true,
          purposes: ['gui'],
          backgroundSummary,
          state: 'online',
          activeLeases: 0,
        },
        {
          ownerToken: approval.peerToken,
          grant: approval.peerToken,
          grantId: approval.grantId,
          revision: approval.revision,
        },
      );
    };

    return {
      admission,
      connector,
      manager,
      mockProcess,
      tunnels,
      addConnection,
      setStallNextSummary: (value: boolean) => { stallNextSummary = value; },
      releaseStalledSummaries: () => { for (const finish of stalledSummaryResponses.splice(0)) finish(); },
      counts: () => ({
        queryCalls,
        tunnelCalls,
        tunnelCloseCalls,
        handshakeHits,
        summaryHits,
        metaHits,
      }),
    };
  }

  it('reuses one SSH tunnel across backgroundSummary polls, isolates per-poll timeouts, and tears down cleanly on drop, disable, remove, and close', async () => {
    const f = await mockSshManagerFixture({ backgroundSummary: true });
    const record = await f.addConnection(true);
    const baseNow = Date.now();
    let offset = 0;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => baseNow + offset);
    const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
    let timeoutSpy: ReturnType<typeof vi.spyOn> | undefined;
    try {
      for (let round = 0; round < 4; round += 1) {
        offset = round * 6_000;
        await f.manager.pollSummaries();
      }
      expect(f.counts().queryCalls).toBe(1);
      expect(f.counts().tunnelCalls).toBe(1);
      expect(f.counts().tunnelCloseCalls).toBe(0);
      expect(f.counts().summaryHits).toBe(4);
      expect(f.counts().handshakeHits).toBe(2);
      expect(f.connector.status(record.id)).toMatchObject({ state: 'ready', guiLeases: 1, bridgeLeases: 0 });
      expect(f.manager.get(record.id).state).toBe('online');

      f.setStallNextSummary(true);
      timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => nativeTimeout(ms === 10_000 ? 80 : ms));
      offset += 6_000;
      await f.manager.pollSummaries();
      timeoutSpy.mockRestore();
      timeoutSpy = undefined;
      f.releaseStalledSummaries();

      expect(f.counts().queryCalls).toBe(1);
      expect(f.counts().tunnelCalls).toBe(1);
      expect(f.counts().tunnelCloseCalls).toBe(0);
      expect(f.connector.status(record.id)).toMatchObject({ state: 'ready', guiLeases: 1 });

      offset += 20_000;
      await f.manager.pollSummaries();
      expect(f.counts().queryCalls).toBe(1);
      expect(f.counts().tunnelCalls).toBe(1);
      expect(f.manager.get(record.id).state).toBe('online');

      f.tunnels[0]!.controller.abort(new Error('unexpected_ssh_exit'));
      expect(f.counts().tunnelCloseCalls).toBe(1);
      expect(f.connector.status(record.id).state).toBe('offline');
      expect(f.manager.list()[0]?.activeLeases).toBe(0);

      offset += 6_000;
      await f.manager.pollSummaries();
      expect(f.counts().queryCalls).toBe(2);
      expect(f.counts().tunnelCalls).toBe(2);
      expect(f.connector.status(record.id)).toMatchObject({ state: 'ready', guiLeases: 1 });
      expect(f.manager.get(record.id).state).toBe('online');

      await f.manager.enable(record.id, false);
      expect(f.counts().tunnelCloseCalls).toBe(2);
      expect(f.connector.status(record.id).state).toBe('offline');
      expect(f.manager.list()[0]?.activeLeases).toBe(0);

      await f.manager.enable(record.id, true);
      offset += 6_000;
      await f.manager.pollSummaries();
      expect(f.counts().tunnelCalls).toBe(3);
      expect(f.connector.status(record.id)).toMatchObject({ state: 'ready', guiLeases: 1 });

      await f.manager.remove(record.id);
      expect(f.counts().tunnelCloseCalls).toBe(3);
      expect(f.connector.status(record.id).state).toBe('offline');

      const closingRecord = await f.addConnection(true);
      offset += 6_000;
      await f.manager.pollSummaries();
      expect(f.counts().tunnelCalls).toBe(4);
      expect(f.connector.status(closingRecord.id)).toMatchObject({ state: 'ready', guiLeases: 1 });

      await f.manager.close();
      expect(f.counts().tunnelCloseCalls).toBe(4);
      expect(f.connector.status(closingRecord.id).state).toBe('offline');
    } finally {
      timeoutSpy?.mockRestore();
      nowSpy.mockRestore();
      f.releaseStalledSummaries();
      await f.manager.close();
      await f.admission.close();
    }
  });

  it('reuses a warm SSH tunnel across short-lived non-backgroundSummary forwards within idleGraceMs and closes after expiry or explicit stop', async () => {
    const f = await mockSshManagerFixture({ backgroundSummary: false, idleGraceMs: 150 });
    const record = await f.addConnection(false);
    try {
      const lease1 = f.manager.lease(record.id);
      try {
        const res1 = await f.manager.forward(record.id, { operation: 'meta' }, lease1.signal);
        expect(res1.status).toBe(200);
        await res1.json();
      } finally {
        lease1.release();
      }

      expect(f.counts().queryCalls).toBe(1);
      expect(f.counts().tunnelCalls).toBe(1);
      expect(f.counts().tunnelCloseCalls).toBe(0);
      expect(f.connector.status(record.id)).toMatchObject({ state: 'ready', guiLeases: 0, bridgeLeases: 0 });

      await new Promise((resolve) => setTimeout(resolve, 40));
      const lease2 = f.manager.lease(record.id);
      try {
        const res2 = await f.manager.forward(record.id, { operation: 'meta' }, lease2.signal);
        expect(res2.status).toBe(200);
        await res2.json();
      } finally {
        lease2.release();
      }

      expect(f.counts().queryCalls).toBe(1);
      expect(f.counts().tunnelCalls).toBe(1);
      expect(f.counts().tunnelCloseCalls).toBe(0);

      await vi.waitFor(() => {
        expect(f.counts().tunnelCloseCalls).toBe(1);
        expect(f.connector.status(record.id).state).toBe('offline');
      }, { timeout: 1_500 });

      const lease3 = f.manager.lease(record.id);
      try {
        const res3 = await f.manager.forward(record.id, { operation: 'meta' }, lease3.signal);
        expect(res3.status).toBe(200);
        await res3.json();
      } finally {
        lease3.release();
      }
      expect(f.counts().tunnelCalls).toBe(2);
      expect(f.connector.status(record.id).state).toBe('ready');

      f.connector.stop(record.id);
      expect(f.counts().tunnelCloseCalls).toBe(2);
      expect(f.connector.status(record.id).state).toBe('offline');
    } finally {
      await f.manager.close();
      await f.admission.close();
    }
  });

  it('SSH-01: preserves slow pending SSH open past 10s summary deadline across short-first, background-first, and offline cold start while still stopping on disable/remove/close', async () => {
    const cases: Array<{ readonly label: string; readonly initialState: 'online' | 'offline'; readonly shortFirst: boolean }> = [
      { label: 'online-background-first', initialState: 'online', shortFirst: false },
      { label: 'online-short-first', initialState: 'online', shortFirst: true },
      { label: 'offline-cold-start', initialState: 'offline', shortFirst: false },
    ];
    for (const scenario of cases) {
      const root = await mkdtemp(join(tmpdir(), `kiki-ssh01-${scenario.label}-`));
      paths.push(root);
      const sourceHome = join(root, 'source');
      const targetHome = join(root, 'target');
      await mkdir(sourceHome, { recursive: true });
      await mkdir(targetHome, { recursive: true });
      const sourceIdentity = identity();
      const targetIdentity = identity();
      const serverId = randomUUID();
      const localOwnerToken = 'c'.repeat(43);
      const admission = new ConnectionAdmission(targetHome, targetIdentity);
      await admission.setEnabled(true);
      const approval = await admission.approvePeer(sourceIdentity, 'Source');

      let summaryHits = 0;
      const targetServer = createServer((req, res) => {
        res.setHeader('content-type', 'application/json');
        if (req.url === '/api/meta') {
          res.end(JSON.stringify({ code: 0, data: { server_home_id: targetIdentity.homeId, server_id: serverId, server_version: 'fixture-version', dangerous_bypass_auth: false } }));
          return;
        }
        if (req.url === '/api/remote-connections/handshake') {
          const nonce = typeof req.headers['x-kiki-handshake-nonce'] === 'string' ? req.headers['x-kiki-handshake-nonce'] : undefined;
          const proofHeader = typeof req.headers['x-kiki-handshake-proof'] === 'string' ? req.headers['x-kiki-handshake-proof'] : undefined;
          const grantId = typeof req.headers['x-kiki-handshake-grant'] === 'string' ? req.headers['x-kiki-handshake-grant'] : undefined;
          if (nonce !== undefined && proofHeader !== undefined) {
            const inspected = admission.inspectHandshakeProof({ nonce, proof: proofHeader, grantId });
            if (inspected !== undefined) {
              res.setHeader('x-kiki-handshake-status', inspected.status);
              res.setHeader('x-kiki-handshake-proof', inspected.proof);
            }
          }
          res.end(JSON.stringify({ code: 0, data: { identity: targetIdentity, serverId, inboundEnabled: true } }));
          return;
        }
        if (req.url === '/api/space-summary') {
          summaryHits += 1;
          res.end(JSON.stringify({ code: 0, data: { online: true, busy_sessions: 0, needs_you_sessions: 0, revision: `rev-${summaryHits}`, as_of: Date.now() } }));
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ code: 404, msg: 'not_found' }));
      });
      servers.push(targetServer);
      targetServer.listen(0, '127.0.0.1');
      await once(targetServer, 'listening');
      const addr = targetServer.address();
      if (addr === null || typeof addr === 'string') throw new Error('Target did not bind');
      const targetEndpoint = `http://127.0.0.1:${addr.port}`;

      let queryCalls = 0;
      let queryCancelled = 0;
      let tunnelCalls = 0;
      const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
      const mockProcess = {
        query: vi.fn(async (_p: SshRemoteProfile, _ensure: boolean, signal: AbortSignal) => {
          queryCalls += 1;
          await new Promise<void>((resolveDelay, rejectDelay) => {
            const timer = setTimeout(resolveDelay, 190);
            const onAbort = () => {
              clearTimeout(timer);
              queryCancelled += 1;
              rejectDelay(new AdmissionError(499, 'ssh_operation_cancelled'));
            };
            signal.addEventListener('abort', onAbort, { once: true });
            if (signal.aborted) onAbort();
          });
          return {
            url: targetEndpoint,
            token: localOwnerToken,
            serverId,
            identity: targetIdentity,
            serverVersion: 'fixture-version',
            dangerousBypassAuth: false as const,
            buildChannel: 'stable',
          };
        }),
        tunnel: vi.fn(async (): Promise<SshTunnelProcess> => {
          tunnelCalls += 1;
          const controller = new AbortController();
          return {
            endpoint: targetEndpoint,
            signal: controller.signal,
            close: async () => { controller.abort(new Error('closed')); },
          };
        }),
        close: vi.fn(async () => {}),
      };

      const connector = new SshRemoteConnector({ process: mockProcess as unknown as SystemSshProcess, serverVersion: 'fixture-version' });
      connectors.push(connector);
      const manager = new RemoteConnectionManager(sourceHome, sourceIdentity, connector);
      await manager.ready();
      const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => nativeTimeout(ms === 10_000 ? 75 : ms));
      const baseNow = Date.now();
      let nowOffset = 0;
      const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => baseNow + nowOffset);
      try {
        const sshProfile = profile();
        const id = randomUUID();
        const record = await manager.storePeer(
          {
            id,
            credentialRef: id,
            label: scenario.label,
            endpoint: `ssh://${encodeURIComponent(sshProfile.id)}`,
            transport: { kind: 'ssh', profile: sshProfile },
            target: targetIdentity,
            enabled: true,
            purposes: ['gui'],
            backgroundSummary: true,
            state: scenario.initialState,
            activeLeases: 0,
          },
          { ownerToken: approval.peerToken, grant: approval.peerToken, grantId: approval.grantId, revision: approval.revision },
        );

        const shortLease = manager.lease(record.id);
        let shortPromise: Promise<Response>;
        let pollPromise: Promise<void>;
        if (scenario.shortFirst) {
          shortPromise = manager.forward(record.id, { operation: 'spaceSummary' }, shortLease.signal);
          await new Promise((r) => setTimeout(r, 15));
          pollPromise = manager.pollSummaries();
        } else {
          pollPromise = manager.pollSummaries();
          await new Promise((r) => setTimeout(r, 15));
          shortPromise = manager.forward(record.id, { operation: 'spaceSummary' }, shortLease.signal);
        }

        await expect(shortPromise).rejects.toThrow();
        shortLease.release();
        await pollPromise;

        timeoutSpy.mockRestore();
        await vi.waitFor(() => {
          expect(connector.status(record.id)).toMatchObject({ state: 'ready', guiLeases: 1 });
        }, { timeout: 2_000 });
        expect(queryCalls, scenario.label).toBe(1);
        expect(queryCancelled, scenario.label).toBe(0);
        expect(tunnelCalls, scenario.label).toBe(1);

        nowOffset += 10_000;
        await manager.pollSummaries();
        expect(queryCalls, scenario.label).toBe(1);
        expect(tunnelCalls, scenario.label).toBe(1);
        expect(manager.get(record.id).state).toBe('online');

        await manager.enable(record.id, false);
        expect(connector.status(record.id).state).toBe('offline');
      } finally {
        timeoutSpy.mockRestore();
        nowSpy.mockRestore();
        await manager.close();
        await admission.close();
      }
    }
  });

  it('SSH-02: evicts dead forwarded SSH slot by endpoint without 30s grace lockup when remote daemon rotates ports while preserving healthy tunnels on slow summary timeouts', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kiki-ssh02-'));
    paths.push(root);
    const sourceHome = join(root, 'source');
    const targetHome = join(root, 'target');
    await mkdir(sourceHome, { recursive: true });
    await mkdir(targetHome, { recursive: true });
    const sourceIdentity = identity();
    const targetIdentity = identity();
    const serverId = randomUUID();
    const localOwnerToken = 'd'.repeat(43);
    const admission = new ConnectionAdmission(targetHome, targetIdentity);
    await admission.setEnabled(true);
    const approval = await admission.approvePeer(sourceIdentity, 'Source');

    let dropOldPort = false;
    let oldPortHits = 0;
    let newPortHits = 0;
    const makeBackend = (isNew: boolean) => {
      const srv = createServer((req, res) => {
        if (!isNew && dropOldPort) {
          req.socket.destroy();
          return;
        }
        if (isNew) newPortHits += 1;
        else oldPortHits += 1;
        res.setHeader('content-type', 'application/json');
        if (req.url === '/api/meta') {
          res.end(JSON.stringify({ code: 0, data: { server_home_id: targetIdentity.homeId, server_id: serverId, server_version: 'fixture-version', dangerous_bypass_auth: false } }));
          return;
        }
        if (req.url === '/api/remote-connections/handshake') {
          const nonce = typeof req.headers['x-kiki-handshake-nonce'] === 'string' ? req.headers['x-kiki-handshake-nonce'] : undefined;
          const proofHeader = typeof req.headers['x-kiki-handshake-proof'] === 'string' ? req.headers['x-kiki-handshake-proof'] : undefined;
          const grantId = typeof req.headers['x-kiki-handshake-grant'] === 'string' ? req.headers['x-kiki-handshake-grant'] : undefined;
          if (nonce !== undefined && proofHeader !== undefined) {
            const inspected = admission.inspectHandshakeProof({ nonce, proof: proofHeader, grantId });
            if (inspected !== undefined) {
              res.setHeader('x-kiki-handshake-status', inspected.status);
              res.setHeader('x-kiki-handshake-proof', inspected.proof);
            }
          }
          res.end(JSON.stringify({ code: 0, data: { identity: targetIdentity, serverId, inboundEnabled: true } }));
          return;
        }
        res.statusCode = 404;
        res.end();
      });
      servers.push(srv);
      return srv;
    };
    const oldServer = makeBackend(false);
    const newServer = makeBackend(true);
    oldServer.listen(0, '127.0.0.1');
    newServer.listen(0, '127.0.0.1');
    await Promise.all([once(oldServer, 'listening'), once(newServer, 'listening')]);
    const oldEndpoint = `http://127.0.0.1:${(oldServer.address() as { port: number }).port}`;
    const newEndpoint = `http://127.0.0.1:${(newServer.address() as { port: number }).port}`;

    let queryCalls = 0;
    let tunnelCloseCalls = 0;
    let activeTargetEndpoint = oldEndpoint;
    const mockProcess = {
      query: vi.fn(async () => {
        queryCalls += 1;
        return {
          url: activeTargetEndpoint,
          token: localOwnerToken,
          serverId,
          identity: targetIdentity,
          serverVersion: 'fixture-version',
          dangerousBypassAuth: false as const,
          buildChannel: 'stable',
        };
      }),
      tunnel: vi.fn(async (_p: SshRemoteProfile, remotePort: number): Promise<SshTunnelProcess> => {
        const ep = `http://127.0.0.1:${remotePort}`;
        const controller = new AbortController();
        let closed = false;
        return {
          endpoint: ep,
          signal: controller.signal,
          close: async () => {
            if (!closed) {
              closed = true;
              tunnelCloseCalls += 1;
            }
            controller.abort(new Error('closed'));
          },
        };
      }),
      close: vi.fn(async () => {}),
    };

    const connector = new SshRemoteConnector({ process: mockProcess as unknown as SystemSshProcess, serverVersion: 'fixture-version', idleGraceMs: 2_000 });
    connectors.push(connector);
    const manager = new RemoteConnectionManager(sourceHome, sourceIdentity, connector);
    await manager.ready();
    try {
      const sshProfile = profile();
      const id = randomUUID();
      const record = await manager.storePeer(
        {
          id,
          credentialRef: id,
          label: 'Port Rotate SSH',
          endpoint: `ssh://${encodeURIComponent(sshProfile.id)}`,
          transport: { kind: 'ssh', profile: sshProfile },
          target: targetIdentity,
          enabled: true,
          purposes: ['gui'],
          backgroundSummary: false,
          state: 'online',
          activeLeases: 0,
        },
        { ownerToken: approval.peerToken, grant: approval.peerToken, grantId: approval.grantId, revision: approval.revision },
      );

      const lease1 = manager.lease(record.id);
      try {
        const res1 = await manager.forward(record.id, { operation: 'meta' }, lease1.signal);
        expect(res1.status).toBe(200);
        await res1.json();
      } finally {
        lease1.release();
      }
      expect(queryCalls).toBe(1);
      expect(oldPortHits).toBeGreaterThan(0);

      dropOldPort = true;
      activeTargetEndpoint = newEndpoint;

      const lease2 = manager.lease(record.id);
      try {
        const res2 = await manager.forward(record.id, { operation: 'meta' }, lease2.signal);
        expect(res2.status).toBe(200);
        await res2.json();
      } finally {
        lease2.release();
      }
      expect(queryCalls).toBe(2);
      expect(tunnelCloseCalls).toBe(1);
      expect(newPortHits).toBeGreaterThan(0);
      expect(connector.status(record.id).state).toBe('ready');

      expect(connector.invalidateTunnel(record.id, oldEndpoint)).toBe(false);
      expect(connector.status(record.id).state).toBe('ready');
      expect(tunnelCloseCalls).toBe(1);
    } finally {
      await manager.close();
      await admission.close();
    }
  });

  it('SSH-03: delivers reverse gui_forward responses to 5 coalesced waiters with zero post-response SSH redials and 0 SSH queries during reverse-preferred window', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kiki-ssh03-'));
    paths.push(root);
    const sourceHome = join(root, 'source');
    const targetHome = join(root, 'target');
    await mkdir(sourceHome, { recursive: true });
    await mkdir(targetHome, { recursive: true });
    const sourceIdentity = identity();
    const targetIdentity = identity();
    const serverId = randomUUID();
    const localOwnerToken = 'e'.repeat(43);
    const admission = new ConnectionAdmission(targetHome, targetIdentity);
    await admission.setEnabled(true);
    const approval = await admission.approvePeer(sourceIdentity, 'Source');

    let failDirectMeta = false;
    const targetServer = createServer((req, res) => {
      if (req.url === '/api/meta' && failDirectMeta) {
        req.socket.destroy();
        return;
      }
      res.setHeader('content-type', 'application/json');
      if (req.url === '/api/meta') {
        res.end(JSON.stringify({ code: 0, data: { server_home_id: targetIdentity.homeId, server_id: serverId, server_version: 'fixture-version', dangerous_bypass_auth: false } }));
        return;
      }
      if (req.url === '/api/remote-connections/handshake') {
        const nonce = typeof req.headers['x-kiki-handshake-nonce'] === 'string' ? req.headers['x-kiki-handshake-nonce'] : undefined;
        const proofHeader = typeof req.headers['x-kiki-handshake-proof'] === 'string' ? req.headers['x-kiki-handshake-proof'] : undefined;
        const grantId = typeof req.headers['x-kiki-handshake-grant'] === 'string' ? req.headers['x-kiki-handshake-grant'] : undefined;
        if (nonce !== undefined && proofHeader !== undefined) {
          const inspected = admission.inspectHandshakeProof({ nonce, proof: proofHeader, grantId });
          if (inspected !== undefined) {
            res.setHeader('x-kiki-handshake-status', inspected.status);
            res.setHeader('x-kiki-handshake-proof', inspected.proof);
          }
        }
        res.end(JSON.stringify({ code: 0, data: { identity: targetIdentity, serverId, inboundEnabled: true } }));
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    servers.push(targetServer);
    targetServer.listen(0, '127.0.0.1');
    await once(targetServer, 'listening');
    const targetEndpoint = `http://127.0.0.1:${(targetServer.address() as { port: number }).port}`;

    let queryCalls = 0;
    const mockProcess = {
      query: vi.fn(async () => {
        queryCalls += 1;
        return {
          url: targetEndpoint,
          token: localOwnerToken,
          serverId,
          identity: targetIdentity,
          serverVersion: 'fixture-version',
          dangerousBypassAuth: false as const,
          buildChannel: 'stable',
        };
      }),
      tunnel: vi.fn(async (): Promise<SshTunnelProcess> => {
        const controller = new AbortController();
        return { endpoint: targetEndpoint, signal: controller.signal, close: async () => { controller.abort(); } };
      }),
      close: vi.fn(async () => {}),
    };

    const connector = new SshRemoteConnector({ process: mockProcess as unknown as SystemSshProcess, serverVersion: 'fixture-version' });
    connectors.push(connector);
    const manager = new RemoteConnectionManager(sourceHome, sourceIdentity, connector);
    await manager.ready();

    const registry = new PeerBridgeRegistry();
    let reverseHits = 0;
    const peerConn = new PeerBridgeConnection(approval.grantId, registry, (frame) => {
      if (frame.type === 'bridge_request' && typeof frame.id === 'string') {
        reverseHits += 1;
        peerConn.receive({
          type: 'bridge_response',
          id: frame.id,
          data: { status: 200, envelope: { code: 0, msg: 'ok', data: { via: 'reverse', hit: reverseHits } } },
        });
      }
      return true;
    });
    peerConn.receive({
      type: 'bridge_attach',
      id: 'attach-ssh03',
      data: { operations: ['gui_forward'], capabilities: [PEER_BRIDGE_CAPABILITY_GUI_FORWARD_V1] },
    });
    manager.setPeerBridgeRegistry(registry);

    try {
      const sshProfile = profile();
      const id = randomUUID();
      const record = await manager.storePeer(
        {
          id,
          credentialRef: id,
          label: 'Reverse SSH',
          endpoint: `ssh://${encodeURIComponent(sshProfile.id)}`,
          transport: { kind: 'ssh', profile: sshProfile },
          target: targetIdentity,
          reversePeerGrantId: approval.grantId,
          enabled: true,
          purposes: ['gui', 'bridge'],
          backgroundSummary: false,
          state: 'online',
          activeLeases: 0,
        },
        { ownerToken: approval.peerToken, grant: approval.peerToken, grantId: approval.grantId, revision: approval.revision },
      );

      failDirectMeta = true;
      const leases1 = Array.from({ length: 5 }, () => manager.lease(record.id));
      try {
        const responses = await Promise.all(leases1.map((l) => manager.forward(record.id, { operation: 'meta' }, l.signal)));
        for (const res of responses) {
          expect(res.status).toBe(200);
          expect(await res.json()).toMatchObject({ code: 0, data: { via: 'reverse' } });
        }
      } finally {
        for (const l of leases1) l.release();
      }
      expect(reverseHits).toBe(1);
      expect(queryCalls).toBe(1);

      const leases2 = Array.from({ length: 5 }, () => manager.lease(record.id));
      try {
        const responses = await Promise.all(leases2.map((l) => manager.forward(record.id, { operation: 'meta' }, l.signal)));
        for (const res of responses) {
          expect(res.status).toBe(200);
          expect(await res.json()).toMatchObject({ code: 0, data: { via: 'reverse' } });
        }
      } finally {
        for (const l of leases2) l.release();
      }
      expect(reverseHits).toBe(2);
      expect(queryCalls).toBe(1);
    } finally {
      peerConn.dispose();
      await manager.close();
      await admission.close();
    }
  });

  it('SSH-04: gates new SSH dials behind connectCooldowns for recoverable SSH failures without inflating retryAttempt and clears on retry or network recovery', async () => {
    const f = await mockSshManagerFixture({ backgroundSummary: false });
    const record = await f.addConnection(false);
    let failMode: 'ssh_unreachable' | 'ok' = 'ssh_unreachable';
    let realQueryCalls = 0;
    const originalQuery = f.mockProcess.query.getMockImplementation()!;
    f.mockProcess.query.mockImplementation(async () => {
      realQueryCalls += 1;
      if (failMode === 'ssh_unreachable') {
        throw new AdmissionError(502, 'ssh_network_unreachable');
      }
      return originalQuery();
    });
    try {
      for (let i = 0; i < 4; i += 1) {
        const lease = f.manager.lease(record.id);
        try {
          await expect(f.manager.forward(record.id, { operation: 'meta' }, lease.signal)).rejects.toMatchObject({
            status: 502,
            reason: 'ssh_network_unreachable',
          });
        } finally {
          lease.release();
        }
      }
      expect(realQueryCalls).toBe(1);
      expect(f.manager.get(record.id).retryAttempt).toBe(1);

      failMode = 'ok';
      const retried = await f.manager.retry(record.id);
      expect(retried.state).toBe('online');
      expect(realQueryCalls).toBe(2);

      failMode = 'ssh_unreachable';
      await expect(f.manager.retry(record.id)).rejects.toMatchObject({
        status: 502,
        reason: 'ssh_network_unreachable',
      });
      expect(realQueryCalls).toBe(3);
      expect(f.manager.get(record.id).retryAttempt).toBe(1);

      failMode = 'ok';
      f.manager.notifyNetworkOrWakeChange();
      const leaseAfterWake = f.manager.lease(record.id);
      try {
        const res = await f.manager.forward(record.id, { operation: 'meta' }, leaseAfterWake.signal);
        expect(res.status).toBe(200);
      } finally {
        leaseAfterWake.release();
      }
      expect(realQueryCalls).toBe(4);
    } finally {
      await f.manager.close();
      await f.admission.close();
    }
  });

  it('SSH-05: propagates identity_changed to coalesced singleflight waiters while keeping normal user cancellation as abort', async () => {
    const f = await mockSshManagerFixture({ backgroundSummary: true });
    const record = await f.addConnection(true);
    let releaseQuery!: () => void;
    let queryCalls = 0;
    const wrongIdentity = identity();
    const originalQuery = f.mockProcess.query.getMockImplementation()!;
    f.mockProcess.query.mockImplementation(async () => {
      queryCalls += 1;
      await new Promise<void>((resolveWait) => { releaseQuery = resolveWait; });
      const base = await originalQuery();
      return { ...base, identity: wrongIdentity };
    });
    try {
      const pollPromise = f.manager.pollSummaries();
      await vi.waitFor(() => expect(queryCalls).toBe(1));
      const shortLease = f.manager.lease(record.id);
      const shortPromise = f.manager.forward(record.id, { operation: 'spaceSummary' }, shortLease.signal);

      const userAbortController = new AbortController();
      const userLease = f.manager.lease(record.id, userAbortController.signal);
      const userPromise = f.manager.forward(record.id, { operation: 'spaceSummary' }, userLease.signal);
      const userCancelReason = new Error('user_cancelled_request');
      userAbortController.abort(userCancelReason);
      await expect(userPromise).rejects.toBe(userCancelReason);
      userLease.release();

      releaseQuery();
      await expect(shortPromise).rejects.toMatchObject({ status: 409, reason: 'identity_changed' });
      shortLease.release();
      await pollPromise;

      expect(f.manager.get(record.id).state).toBe('identity_changed');
      expect(f.manager.get(record.id).lastError).toBe('identity_changed');
      expect(f.manager.list()[0]?.activeLeases).toBe(0);
      await f.manager.pollSummaries();
      expect(queryCalls).toBe(1);
    } finally {
      await f.manager.close();
      await f.admission.close();
    }
  });

  it('SSH-01/05 R2: observes late identity_changed after short singleflight times out while summaryLease holds pending SSH open', async () => {
    const f = await mockSshManagerFixture({ backgroundSummary: true });
    const record = await f.addConnection(true);
    let releaseQuery!: () => void;
    let queryCalls = 0;
    const wrongIdentity = identity();
    const originalQuery = f.mockProcess.query.getMockImplementation()!;
    f.mockProcess.query.mockImplementation(async () => {
      queryCalls += 1;
      await new Promise<void>((resolveWait) => { releaseQuery = resolveWait; });
      const base = await originalQuery();
      return { ...base, identity: wrongIdentity };
    });
    try {
      const shortLease = f.manager.lease(record.id, AbortSignal.timeout(120));
      const shortPromise = f.manager.forward(record.id, { operation: 'spaceSummary' }, shortLease.signal);
      await vi.waitFor(() => expect(queryCalls).toBe(1));

      const pollPromise = f.manager.pollSummaries();
      await expect(shortPromise).rejects.toThrow();
      shortLease.release();

      expect(f.connector.isConnecting(record.id)).toBe(true);
      releaseQuery();
      await pollPromise;

      await vi.waitFor(() => expect(f.manager.get(record.id).state).toBe('identity_changed'));
      expect(f.manager.get(record.id).lastError).toBe('identity_changed');
      expect(f.manager.list()[0]?.activeLeases).toBe(0);
      expect(f.connector.status(record.id).state).toBe('offline');
      expect(queryCalls).toBe(1);
    } finally {
      await f.manager.close();
      await f.admission.close();
    }
  });

  it('SSH-02/REV-01 R2: evicting dead SSH port does not abort active summary singleflight GET so reverse self-heal succeeds on first request', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kiki-ssh02-f5-'));
    paths.push(root);
    const sourceHome = join(root, 'source');
    const targetHome = join(root, 'target');
    await mkdir(sourceHome, { recursive: true });
    await mkdir(targetHome, { recursive: true });
    const sourceIdentity = identity();
    const targetIdentity = identity();
    const serverId = randomUUID();
    const localOwnerToken = 'g'.repeat(43);
    const admission = new ConnectionAdmission(targetHome, targetIdentity);
    await admission.setEnabled(true);
    const approval = await admission.approvePeer(sourceIdentity, 'Source');

    let dropOldPort = false;
    const oldServer = createServer((req, res) => {
      if (dropOldPort) {
        req.socket.destroy();
        return;
      }
      res.setHeader('content-type', 'application/json');
      if (req.url === '/api/meta') {
        res.end(JSON.stringify({ code: 0, data: { server_home_id: targetIdentity.homeId, server_id: serverId, server_version: 'fixture-version', dangerous_bypass_auth: false } }));
        return;
      }
      if (req.url === '/api/space-summary') {
        res.end(JSON.stringify({ code: 0, data: { online: true, busy_sessions: 0, needs_you_sessions: 0, revision: 'rev-old', as_of: Date.now() } }));
        return;
      }
      if (req.url === '/api/remote-connections/handshake') {
        const nonce = String(req.headers['x-kiki-handshake-nonce'] ?? '');
        const proofHeader = String(req.headers['x-kiki-handshake-proof'] ?? '');
        const grantId = typeof req.headers['x-kiki-handshake-grant'] === 'string' ? req.headers['x-kiki-handshake-grant'] : undefined;
        const inspected = admission.inspectHandshakeProof({ nonce, proof: proofHeader, grantId });
        if (inspected !== undefined) {
          res.setHeader('x-kiki-handshake-status', inspected.status);
          res.setHeader('x-kiki-handshake-proof', inspected.proof);
        }
        res.end(JSON.stringify({ code: 0, data: { identity: targetIdentity, serverId, inboundEnabled: true } }));
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    servers.push(oldServer);
    oldServer.listen(0, '127.0.0.1');
    await once(oldServer, 'listening');
    const oldEndpoint = `http://127.0.0.1:${(oldServer.address() as { port: number }).port}`;

    let queryCalls = 0;
    const mockProcess = {
      query: vi.fn(async () => {
        queryCalls += 1;
        return {
          url: oldEndpoint,
          token: localOwnerToken,
          serverId,
          identity: targetIdentity,
          serverVersion: 'fixture-version',
          dangerousBypassAuth: false as const,
          buildChannel: 'stable',
        };
      }),
      tunnel: vi.fn(async (): Promise<SshTunnelProcess> => {
        const controller = new AbortController();
        return {
          endpoint: oldEndpoint,
          signal: controller.signal,
          close: async () => { controller.abort(); },
        };
      }),
      close: vi.fn(async () => {}),
    };
    const connector = new SshRemoteConnector({ process: mockProcess as unknown as SystemSshProcess, idleGraceMs: 1_500, serverVersion: 'fixture-version' });
    connectors.push(connector);
    const manager = new RemoteConnectionManager(sourceHome, sourceIdentity, connector);
    await manager.ready();

    const registry = new PeerBridgeRegistry();
    let reverseMetaHits = 0;
    const reverseConn = new PeerBridgeConnection(approval.grantId, registry, (frame) => {
      if (frame.type !== 'bridge_request' || typeof frame.id !== 'string') return true;
      reverseMetaHits += 1;
      reverseConn.receive({
        type: 'bridge_response',
        id: frame.id,
        data: { status: 200, envelope: { code: 0, msg: 'ok', data: { online: true, busy_sessions: 0, needs_you_sessions: 0, revision: 'rev-reverse', as_of: Date.now(), via: 'reverse' } } },
      });
      return true;
    });
    reverseConn.receive({
      type: 'bridge_attach',
      id: 'attach-f5',
      data: { operations: ['gui_forward'], capabilities: [PEER_BRIDGE_CAPABILITY_GUI_FORWARD_V1] },
    });
    manager.setPeerBridgeRegistry(registry);

    try {
      const recordId = randomUUID();
      await manager.storePeer(
        {
          id: recordId,
          credentialRef: recordId,
          label: 'SSH F5',
          endpoint: 'ssh://f5-host',
          transport: { kind: 'ssh', profile: profile() },
          target: targetIdentity,
          reversePeerGrantId: approval.grantId,
          enabled: true,
          purposes: ['gui'],
          backgroundSummary: true,
          state: 'online',
          activeLeases: 0,
        },
        { ownerToken: approval.peerToken, grant: approval.peerToken, grantId: approval.grantId, revision: approval.revision },
      );

      await manager.pollSummaries();
      expect(queryCalls).toBe(1);
      expect(connector.status(recordId).guiLeases).toBe(1);

      dropOldPort = true;
      const lease = manager.lease(recordId);
      try {
        const res = await manager.forward(recordId, { operation: 'meta' }, lease.signal);
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ data: { via: 'reverse' } });
      } finally {
        lease.release();
      }
      expect(reverseMetaHits).toBe(1);
      expect(queryCalls).toBe(1);

      const coldRecordId = randomUUID();
      await manager.storePeer(
        {
          id: coldRecordId,
          credentialRef: coldRecordId,
          label: 'SSH F5 Cold',
          endpoint: 'ssh://f5-cold-host',
          transport: { kind: 'ssh', profile: profile() },
          target: identity(),
          reversePeerGrantId: approval.grantId,
          enabled: true,
          purposes: ['gui'],
          backgroundSummary: true,
          state: 'online',
          activeLeases: 0,
        },
        { ownerToken: approval.peerToken, grant: approval.peerToken, grantId: approval.grantId, revision: approval.revision },
      );

      let releaseColdQuery!: () => void;
      const coldQueryGate = new Promise<void>((resolve) => {
        releaseColdQuery = resolve;
      });
      mockProcess.query.mockImplementationOnce(async () => {
        queryCalls += 1;
        await coldQueryGate;
        throw new AdmissionError(502, 'ssh_network_unreachable');
      });
      const bgPoll = manager.pollSummaries();
      await vi.waitFor(() => expect(queryCalls).toBe(2));
      const coalescedLease = manager.lease(coldRecordId);
      try {
        const coalescedPromise = manager.forward(coldRecordId, { operation: 'spaceSummary' }, coalescedLease.signal);
        await new Promise((r) => setTimeout(r, 15));
        releaseColdQuery();
        const coalescedRes = await coalescedPromise;
        expect(coalescedRes.status).toBe(200);
        expect(await coalescedRes.json()).toMatchObject({ data: { via: 'reverse' } });
      } finally {
        coalescedLease.release();
      }
      await bgPoll;
      expect(reverseMetaHits).toBe(2);
      expect(manager.get(coldRecordId).state).toBe('online');
    } finally {
      reverseConn.dispose();
      await manager.close();
      await admission.close();
    }
  });

  it('SSH-02/04 R2: gates bridge acquireTransport and auto-retry behind connectCooldowns and lets bridge transport failures evict dead SSH ports with 0 grace', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kiki-ssh0204-bridge-'));
    paths.push(root);
    const sourceHome = join(root, 'source');
    const targetHome = join(root, 'target');
    await mkdir(sourceHome, { recursive: true });
    await mkdir(targetHome, { recursive: true });
    const sourceIdentity = identity();
    const targetIdentity = identity();
    const serverId = randomUUID();
    const localOwnerToken = 'h'.repeat(43);
    const admission = new ConnectionAdmission(targetHome, targetIdentity);
    await admission.setEnabled(true);
    const approval = await admission.approvePeer(sourceIdentity, 'Source');

    let dropOldPort = false;
    let newPortHits = 0;
    const makeSrv = (isNew: boolean) => {
      const srv = createServer((req, res) => {
        if (!isNew && dropOldPort) {
          req.socket.destroy();
          return;
        }
        if (isNew) newPortHits += 1;
        res.setHeader('content-type', 'application/json');
        if (req.url === '/api/meta') {
          res.end(JSON.stringify({ code: 0, data: { server_home_id: targetIdentity.homeId, server_id: serverId, server_version: 'fixture-version', dangerous_bypass_auth: false } }));
          return;
        }
        if (req.url === '/api/remote-connections/handshake') {
          const nonce = String(req.headers['x-kiki-handshake-nonce'] ?? '');
          const proofHeader = String(req.headers['x-kiki-handshake-proof'] ?? '');
          const grantId = typeof req.headers['x-kiki-handshake-grant'] === 'string' ? req.headers['x-kiki-handshake-grant'] : undefined;
          const inspected = admission.inspectHandshakeProof({ nonce, proof: proofHeader, grantId });
          if (inspected !== undefined) {
            res.setHeader('x-kiki-handshake-status', inspected.status);
            res.setHeader('x-kiki-handshake-proof', inspected.proof);
          }
          res.end(JSON.stringify({ code: 0, data: { identity: targetIdentity, serverId, inboundEnabled: true } }));
          return;
        }
        res.statusCode = 404;
        res.end();
      });
      servers.push(srv);
      return srv;
    };
    const oldServer = makeSrv(false);
    const newServer = makeSrv(true);
    oldServer.listen(0, '127.0.0.1');
    newServer.listen(0, '127.0.0.1');
    await Promise.all([once(oldServer, 'listening'), once(newServer, 'listening')]);
    const oldEndpoint = `http://127.0.0.1:${(oldServer.address() as { port: number }).port}`;
    const newEndpoint = `http://127.0.0.1:${(newServer.address() as { port: number }).port}`;

    let queryCalls = 0;
    let tunnelCloseCalls = 0;
    let failBootstrapMeta = true;
    let failQueryWith502 = false;
    let activeEndpoint = oldEndpoint;
    const mockProcess = {
      query: vi.fn(async () => {
        queryCalls += 1;
        if (failQueryWith502) throw new AdmissionError(502, 'ssh_network_unreachable');
        return {
          url: activeEndpoint,
          token: localOwnerToken,
          serverId,
          identity: targetIdentity,
          serverVersion: 'fixture-version',
          dangerousBypassAuth: false as const,
          buildChannel: 'stable',
        };
      }),
      tunnel: vi.fn(async (): Promise<SshTunnelProcess> => {
        const controller = new AbortController();
        let closed = false;
        return {
          endpoint: activeEndpoint,
          signal: controller.signal,
          close: async () => {
            if (!closed) {
              closed = true;
              tunnelCloseCalls += 1;
              controller.abort();
            }
          },
        };
      }),
      close: vi.fn(async () => {}),
    };
    const connector = new SshRemoteConnector({ process: mockProcess as unknown as SystemSshProcess, idleGraceMs: 1_500, serverVersion: 'fixture-version' });
    connectors.push(connector);
    const manager = new RemoteConnectionManager(sourceHome, sourceIdentity, connector);
    await manager.ready();

    try {
      const recordId = randomUUID();
      await manager.storePeer(
        {
          id: recordId,
          credentialRef: recordId,
          label: 'SSH Bridge Cooldown & Evict',
          endpoint: 'ssh://bridge-ssh-host',
          transport: { kind: 'ssh', profile: profile() },
          target: targetIdentity,
          enabled: true,
          purposes: ['gui', 'bridge'],
          backgroundSummary: false,
          state: 'online',
          activeLeases: 0,
        },
        { ownerToken: approval.peerToken, grant: approval.peerToken, grantId: approval.grantId, revision: approval.revision },
      );

      dropOldPort = failBootstrapMeta;
      const bootFailLease = manager.lease(recordId);
      try {
        await expect(manager.forward(recordId, { operation: 'meta' }, bootFailLease.signal)).rejects.toThrow();
      } finally {
        bootFailLease.release();
      }
      expect(queryCalls).toBe(1);

      for (let i = 0; i < 3; i += 1) {
        const bLease = manager.lease(recordId, undefined, 'bridge');
        try {
          await expect(manager.acquireTransport(recordId, bLease.signal, 'bridge')).rejects.toMatchObject({ status: 502 });
        } finally {
          bLease.release();
        }
      }
      expect(queryCalls).toBe(1);

      failQueryWith502 = true;
      manager.notifyNetworkOrWakeChange();
      const bFailLease = manager.lease(recordId, undefined, 'bridge');
      try {
        await expect(manager.acquireTransport(recordId, bFailLease.signal, 'bridge')).rejects.toMatchObject({
          status: 502,
          reason: 'ssh_network_unreachable',
        });
      } finally {
        bFailLease.release();
      }
      expect(queryCalls).toBe(2);
      const bCooldownLease = manager.lease(recordId, undefined, 'bridge');
      try {
        await expect(manager.acquireTransport(recordId, bCooldownLease.signal, 'bridge')).rejects.toMatchObject({
          status: 502,
          reason: 'ssh_network_unreachable',
        });
      } finally {
        bCooldownLease.release();
      }
      expect(queryCalls).toBe(2);

      failQueryWith502 = false;
      failBootstrapMeta = false;
      dropOldPort = false;
      manager.notifyNetworkOrWakeChange();
      const warmBridgeLease = manager.lease(recordId, undefined, 'bridge');
      let firstTransportEndpoint = '';
      try {
        const t1 = await manager.acquireTransport(recordId, warmBridgeLease.signal, 'bridge');
        firstTransportEndpoint = t1.endpoint;
        expect(firstTransportEndpoint).toBe(oldEndpoint);
      } finally {
        warmBridgeLease.release();
      }
      expect(queryCalls).toBe(3);

      dropOldPort = true;
      activeEndpoint = newEndpoint;
      const deadBridgeLease = manager.lease(recordId, undefined, 'bridge');
      try {
        const tDead = await manager.acquireTransport(recordId, deadBridgeLease.signal, 'bridge');
        expect(tDead.endpoint).toBe(oldEndpoint);
        const err = Object.assign(new Error('fetch failed'), { cause: Object.assign(new Error('socket closed'), { code: 'ECONNRESET' }) });
        expect(manager.invalidateSshTunnelIfUnreachable(recordId, tDead.endpoint, err)).toBe(true);
      } finally {
        deadBridgeLease.release();
      }
      expect(tunnelCloseCalls).toBe(2);

      const nextBridgeLease = manager.lease(recordId, undefined, 'bridge');
      try {
        const tNew = await manager.acquireTransport(recordId, nextBridgeLease.signal, 'bridge');
        expect(tNew.endpoint).toBe(newEndpoint);
        const res = await fetch(`${tNew.endpoint}/api/meta`);
        expect(res.status).toBe(200);
      } finally {
        nextBridgeLease.release();
      }
      expect(queryCalls).toBe(4);
      expect(newPortHits).toBeGreaterThanOrEqual(1);
    } finally {
      await manager.close();
      await admission.close();
    }
  });
});
