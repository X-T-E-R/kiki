import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import Fastify from 'fastify';
import {
  getLiveSessionById,
  IAgentGoalService,
  IAgentLifecycleService,
  IAgentLoopService,
  IAgentProfileService,
  IAgentPromptService,
  IConfigService,
  ISessionManager,
} from '@kiki/agent-core-v2';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { ExternalClientStore } from '../src/externalClients/store';
import { registerSessionAccessHandoffRoutes } from '../src/routes/sessionAccessHandoff';
import { SessionAccessHandoff } from '../src/services/sessionAccess/handoff';
import { startServer, type RunningServer } from '../src/start';
import { TEST_HOST_IDENTITY } from './helpers/hostIdentity';
import { PROMPT_TOML } from './helpers/promptFixture';

interface Envelope<T> { code: number; msg: string; data: T }
interface ApiResponse<T> { status: number; body: Envelope<T> }
interface Presence { close(): Promise<void> }
interface Ticket { ticket: string; expires_at: number }
interface TicketAndVerifier extends Ticket { verifier: string }
interface ConnectedSocket { socket: WebSocket; closed: Promise<void> }

const presenceGraceMs = 500;
const nonLoopbackAddress = Object.values(networkInterfaces()).flatMap((entries) => entries ?? [])
  .find((entry) => entry.family === 'IPv4' && !entry.internal)?.address;
const externalDelegationEnvNames = [
  'KIKI_EXTERNAL_PRINCIPAL_ID',
  'KIKI_EXTERNAL_SESSION_ID',
  'KIKI_EXTERNAL_DELEGATION_TOKEN',
  'KIKI_EXTERNAL_WORKSPACE_PATH',
  'KIKI_EXTERNAL_MODEL_ALIAS',
  'KIKI_EXTERNAL_THINKING_EFFORT',
  'KIKI_EXTERNAL_PERMISSION_MODE',
  'KIKI_EXTERNAL_SESSION_TITLE',
] as const;

let server: RunningServer;
let home: string;
let base: string;
let now: number;
const presences: Presence[] = [];
const sockets: WebSocket[] = [];
const additionalServers: RunningServer[] = [];
const additionalHomes: string[] = [];

async function requestAt<T = unknown>(
  endpoint: string,
  method: string,
  path: string,
  body?: unknown,
  options: { token?: string | null; headers?: HeadersInit } = {},
): Promise<ApiResponse<T>> {
  const headers = new Headers(options.headers);
  const token = options.token === undefined ? server.localOwnerToken : options.token;
  if (token !== null) headers.set('authorization', `Bearer ${token}`);
  if (body !== undefined) headers.set('content-type', 'application/json');
  const response = await fetch(`${endpoint}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() as Envelope<T> };
}

async function requestWithHost<T>(endpoint: string, method: string, path: string, body: unknown, host: string): Promise<ApiResponse<T>> {
  const target = new URL(endpoint);
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      hostname: target.hostname,
      port: target.port,
      path,
      method,
      headers: { host, 'content-type': 'application/json' },
    }, (response) => {
      let content = '';
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => { content += chunk; });
      response.on('end', () => {
        let body: Envelope<T>;
        try { body = JSON.parse(content) as Envelope<T>; }
        catch (error) { reject(error); return; }
        resolve({ status: response.statusCode ?? 0, body });
      });
    });
    request.on('error', reject);
    request.end(JSON.stringify(body));
  });
}

function successful<T>(response: ApiResponse<T>): T {
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  expect(response.body.code, response.body.msg).toBe(0);
  return response.body.data;
}

function expectInvalidTicket(response: ApiResponse<unknown>): void {
  expect(response).toMatchObject({ status: 401, body: { code: 40101, msg: 'invalid_ticket' } });
}

async function createSession(endpoint = base, token = server.localOwnerToken): Promise<string> {
  const data = successful(await requestAt<{ id: string }>(endpoint, 'POST', '/api/sessions', { metadata: { cwd: home } }, { token }));
  return data.id;
}

function newVerifier(): string { return randomBytes(32).toString('base64url'); }
function challengeFor(verifier: string): string { return createHash('sha256').update(verifier, 'ascii').digest('base64url'); }
function newHolderId(): string { return `holder-${randomBytes(12).toString('hex')}`; }

async function openPresenceAt(endpoint: string, holder_id: string, token = server.localOwnerToken): Promise<Presence> {
  const response = await fetch(`${endpoint}/api/session-access/holders/${holder_id}/presence`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (response.status !== 200) throw new Error(`Presence request failed: ${response.status} ${await response.text()}`);
  expect(response.headers.get('content-type')).toContain('text/event-stream');
  const reader = response.body?.getReader();
  if (reader === undefined) throw new Error('Presence stream has no response body');
  const decoder = new TextDecoder();
  let ready = '';
  while (!ready.includes('event: ready')) {
    const next = await reader.read();
    if (next.done) throw new Error('Presence stream ended before ready');
    ready += decoder.decode(next.value, { stream: true });
  }
  let closed = false;
  const presence: Presence = {
    close: async () => {
      if (closed) return;
      closed = true;
      await reader.cancel().catch(() => undefined);
    },
  };
  presences.push(presence);
  return presence;
}

async function issueTicketAt(endpoint: string, session_id: string, holder_id: string, verifier = newVerifier(), token = server.localOwnerToken): Promise<TicketAndVerifier> {
  const data = successful(await requestAt<Ticket>(endpoint, 'POST', '/api/session-access/tickets', {
    session_id, challenge: challengeFor(verifier), holder_id,
  }, { token }));
  return { ...data, verifier };
}

async function issueTicket(session_id: string, holder_id: string, verifier = newVerifier()): Promise<TicketAndVerifier> {
  return issueTicketAt(base, session_id, holder_id, verifier);
}

async function exchangeAt(endpoint: string, ticket: string, verifier: string, headers: HeadersInit = {}): Promise<ApiResponse<unknown>> {
  return requestAt(endpoint, 'POST', '/api/session-access/exchange', {
    ticket, verifier, client: { name: 'example-terminal', version: '1.2.3' },
  }, { token: null, headers });
}

async function exchange(ticket: string, verifier: string, headers: HeadersInit = {}): Promise<ApiResponse<unknown>> {
  return exchangeAt(base, ticket, verifier, headers);
}

async function issueOwnerToken(session_id: string): Promise<string> {
  const data = successful(await requestAt<{ token: string }>(base, 'POST', '/api/session-access/tokens', {
    session_id, scopes: ['read'], client: { name: 'example-owner' }, ttl_seconds: 60,
  }));
  return data.token;
}

async function connectSocket(token: string): Promise<ConnectedSocket> {
  const socket = new WebSocket(`ws://127.0.0.1:${server.port}/api/ws`, [`kimi-code.bearer.${token}`]);
  sockets.push(socket);
  socket.on('error', () => undefined);
  const opened = new Promise<void>((resolve, reject) => {
    socket.once('open', resolve);
    socket.once('error', reject);
  });
  const closed = new Promise<void>((resolve) => socket.once('close', () => { resolve(); }));
  await opened;
  return { socket, closed };
}

async function enterWeb(): Promise<{ origin: string; cookie: string }> {
  const status = successful(await requestAt(base, 'PUT', '/api/web-access', { mode: 'temporary', port: 0 }));
  expect(status).toBeDefined();
  const link = successful(await requestAt<{ url: string }>(base, 'POST', '/api/web-access/links', {}));
  const url = new URL(link.url);
  const code = url.hash.slice('#access='.length);
  const response = await fetch(`${url.origin}/api/web-access/exchange`, {
    method: 'POST',
    headers: { origin: url.origin, 'content-type': 'application/json' },
    body: JSON.stringify({ code }),
  });
  expect(response.status).toBe(200);
  const cookie = response.headers.get('set-cookie')?.split(';')[0];
  if (cookie === undefined) throw new Error('Web exchange did not return a session cookie');
  return { origin: url.origin, cookie };
}

beforeEach(async () => {
  vi.stubEnv('KIKI_SEARCH_DISABLED', '1');
  vi.stubEnv('KIKI_EXPERIMENTAL_EXTERNAL_CLIENTS', 'true');
  for (const name of externalDelegationEnvNames) vi.stubEnv(name, undefined);
  home = await mkdtemp(join(tmpdir(), 'session-access-handoff-'));
  await writeFile(join(home, 'config.toml'), PROMPT_TOML);
  now = Date.now();
  server = await startServer({
    hostIdentity: TEST_HOST_IDENTITY,
    homeDir: home,
    host: '127.0.0.1',
    port: 0,
    logLevel: 'silent',
    disableHostCheck: false,
    sessionAccessClock: () => now,
    sessionAccessPresenceGraceMs: presenceGraceMs,
  });
  base = `http://127.0.0.1:${server.port}`;
});

afterEach(async () => {
  for (const presence of presences.splice(0)) await presence.close();
  for (const socket of sockets.splice(0)) {
    if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) socket.terminate();
  }
  for (const running of additionalServers.splice(0)) await running.close();
  await server?.close();
  for (const path of [...additionalHomes.splice(0), home]) await rm(path, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  vi.unstubAllEnvs();
});

describe('session access terminal hand-off over the real server', () => {
  it('requires the owner to request a ticket, then exchanges its S256 ticket without authentication', async () => {
    const session_id = await createSession();
    const holder_id = newHolderId();
    const ticketBody = { session_id, challenge: challengeFor(newVerifier()), holder_id };
    await expect(requestAt(base, 'POST', '/api/session-access/tickets', ticketBody, { token: null }))
      .resolves.toMatchObject({ status: 401, body: { code: 40101, msg: 'local_owner_required' } });
    await expect(requestAt(base, 'POST', '/api/session-access/tickets', ticketBody))
      .resolves.toMatchObject({ status: 409, body: { code: 40901, msg: 'holder_not_present' } });
    await openPresenceAt(base, holder_id);
    const { ticket, verifier, expires_at } = await issueTicket(session_id, holder_id);
    expect(expires_at).toBe(now + 60_000);
    const result = successful(await exchange(ticket, verifier)) as {
      token: string; expires_at: number; session_id: string; scopes: string[]; server_id: string; server_version: string; session_access: number;
    };
    expect(result).toMatchObject({
      expires_at: now + 3_600_000,
      session_id,
      scopes: ['read', 'prompt', 'abort', 'interact', 'control'],
      server_id: server.serverId,
      server_version: expect.any(String),
      session_access: 2,
    });
    const listing = successful(await requestAt<{ version: number; terminal_control: boolean; tokens: Array<{ session_id: string; scopes: string[]; client: { name: string; version?: string }; channel: string }> }>(base, 'GET', '/api/session-access'));
    expect(listing.version).toBe(2);
    expect(listing.terminal_control).toBe(true);
    expect(listing.tokens).toContainEqual(expect.objectContaining({
      session_id,
      scopes: ['read', 'prompt', 'abort', 'interact', 'control'],
      client: { name: 'example-terminal', version: '1.2.3' },
      channel: 'terminal',
    }));
    expect((await requestAt(base, 'GET', `/api/sessions/${session_id}`, undefined, { token: result.token })).status).toBe(200);
    expectInvalidTicket(await exchange(ticket, verifier));
  });

  it('returns the same exchange error and consumes tickets on a wrong verifier, strict-body failure, expiry, and Origin', async () => {
    const session_id = await createSession();
    const holder_id = newHolderId();
    await openPresenceAt(base, holder_id);
    const wrongVerifierTicket = await issueTicket(session_id, holder_id);
    const wrongVerifier = await exchange(wrongVerifierTicket.ticket, newVerifier());
    expectInvalidTicket(wrongVerifier);
    expectInvalidTicket(await exchange(wrongVerifierTicket.ticket, wrongVerifierTicket.verifier));

    const extraFieldTicket = await issueTicket(session_id, holder_id);
    const strictBody = await requestAt(base, 'POST', '/api/session-access/exchange', {
      ticket: extraFieldTicket.ticket,
      verifier: extraFieldTicket.verifier,
      client: { name: 'example-terminal' },
      extra: true,
    }, { token: null });
    expectInvalidTicket(strictBody);
    expectInvalidTicket(await exchange(extraFieldTicket.ticket, extraFieldTicket.verifier));

    const expiredTicket = await issueTicket(session_id, holder_id);
    now += 60_001;
    expectInvalidTicket(await exchange(expiredTicket.ticket, expiredTicket.verifier));

    for (const origin of [base, 'null', 'https://example.test', 'http://example.kiki-document.localhost']) {
      const originTicket = await issueTicket(session_id, holder_id);
      const originFailure = await exchange(originTicket.ticket, originTicket.verifier, { origin });
      expectInvalidTicket(originFailure);
      expectInvalidTicket(await exchange(originTicket.ticket, originTicket.verifier));
    }

    const invalidAuthorizationTicket = await issueTicket(session_id, holder_id);
    const invalidAuthorization = await requestAt(base, 'POST', '/api/session-access/exchange', {
      ticket: invalidAuthorizationTicket.ticket,
      verifier: newVerifier(),
      client: { name: 'example-terminal', version: '1.2.3' },
    }, { token: null, headers: { authorization: 'Bearer invalid' } });
    expectInvalidTicket(invalidAuthorization);
    expectInvalidTicket(await exchange(invalidAuthorizationTicket.ticket, invalidAuthorizationTicket.verifier));

    const invalidHostTicket = await issueTicket(session_id, holder_id);
    const invalidHost = await requestWithHost(base, 'POST', '/api/session-access/exchange', {
      ticket: invalidHostTicket.ticket,
      verifier: invalidHostTicket.verifier,
      client: { name: 'example-terminal', version: '1.2.3' },
    }, 'rejected.example.test');
    expectInvalidTicket(invalidHost);
    expectInvalidTicket(await exchange(invalidHostTicket.ticket, invalidHostTicket.verifier));
  });

  it.skipIf(nonLoopbackAddress === undefined)('returns the same error to a real non-loopback socket and consumes its ticket', async () => {
    const remoteHome = await mkdtemp(join(tmpdir(), 'session-access-handoff-lan-'));
    additionalHomes.push(remoteHome);
    const remote = await startServer({
      hostIdentity: TEST_HOST_IDENTITY,
      homeDir: remoteHome,
      host: '0.0.0.0',
      bindClass: 'lan',
      insecureNoTls: true,
      port: 0,
      logLevel: 'silent',
      sessionAccessClock: () => now,
      sessionAccessPresenceGraceMs: presenceGraceMs,
    });
    additionalServers.push(remote);
    const loopback = `http://127.0.0.1:${remote.port}`;
    const nonLoopback = `http://${nonLoopbackAddress}:${remote.port}`;
    const session_id = await createSession(loopback, remote.localOwnerToken);
    const holder_id = newHolderId();
    await openPresenceAt(loopback, holder_id, remote.localOwnerToken);
    const { ticket, verifier } = await issueTicketAt(loopback, session_id, holder_id, newVerifier(), remote.localOwnerToken);
    expectInvalidTicket(await exchangeAt(nonLoopback, ticket, verifier));
    expectInvalidTicket(await exchangeAt(loopback, ticket, verifier));
  });

  it('drops the oldest ticket once a holder has more than eight unexpired tickets', async () => {
    const session_id = await createSession();
    const holder_id = newHolderId();
    await openPresenceAt(base, holder_id);
    const tickets: TicketAndVerifier[] = [];
    for (let index = 0; index < 9; index += 1) tickets.push(await issueTicket(session_id, holder_id));
    expectInvalidTicket(await exchange(tickets[0]!.ticket, tickets[0]!.verifier));
    expect(successful(await exchange(tickets[8]!.ticket, tickets[8]!.verifier))).toMatchObject({ session_id, scopes: ['read', 'prompt', 'abort', 'interact', 'control'] });
  });

  it('preserves tokens when the holder reconnects inside grace and revokes them after a later disconnect', async () => {
    const session_id = await createSession();
    const holder_id = newHolderId();
    const first = await openPresenceAt(base, holder_id);
    const firstTicket = await issueTicket(session_id, holder_id);
    const terminal = successful(await exchange(firstTicket.ticket, firstTicket.verifier)) as { token: string };
    await first.close();
    await delay(10);
    const reconnected = await openPresenceAt(base, holder_id);
    await delay(presenceGraceMs * 2);
    expect((await requestAt(base, 'GET', `/api/sessions/${session_id}`, undefined, { token: terminal.token })).status).toBe(200);

    const pendingTicket = await issueTicket(session_id, holder_id);
    await reconnected.close();
    await delay(presenceGraceMs * 2);
    expectInvalidTicket(await exchange(pendingTicket.ticket, pendingTicket.verifier));
    expect((await requestAt(base, 'GET', `/api/sessions/${session_id}`, undefined, { token: terminal.token })).status).toBe(401);
  });

  it('aborts an in-flight v2 control request when holder presence is lost after grace', async () => {
    const session_id = await createSession();
    const holder_id = newHolderId();
    const presence = await openPresenceAt(base, holder_id);
    const ticket = await issueTicket(session_id, holder_id);
    const terminal = successful(await exchange(ticket.ticket, ticket.verifier)) as { token: string };
    const manager = server.core.accessor.get(ISessionManager);
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const acquire = manager.acquire!.bind(manager);
    const pending = vi.spyOn(manager, 'acquire').mockImplementationOnce(async (...args) => {
      entered();
      await gate;
      return acquire(...args);
    });
    try {
      const inflight = requestAt(base, 'POST', `/api/sessions/${session_id}/profile`, { agent_config: { plan_mode: true } }, { token: terminal.token })
        .catch((error: unknown) => error);
      await started;
      await presence.close();
      await delay(presenceGraceMs * 2);
      expect(await inflight).toBeInstanceOf(Error);
      expect(pending.mock.calls[0]![3]!.aborted).toBe(true);
      release();
      await Promise.allSettled([pending.mock.results[0]!.value]);
    } finally {
      release();
      pending.mockRestore();
    }
  });

  it('selectively and wholly releases tickets and tokens and closes attached WebSocket connections', async () => {
    const firstSession = await createSession();
    const secondSession = await createSession();
    const holder_id = newHolderId();
    await openPresenceAt(base, holder_id);
    const firstTicket = await issueTicket(firstSession, holder_id);
    const firstToken = successful(await exchange(firstTicket.ticket, firstTicket.verifier)) as { token: string };
    const firstSocket = await connectSocket(firstToken.token);
    const firstPending = await issueTicket(firstSession, holder_id);
    const secondTicket = await issueTicket(secondSession, holder_id);
    const secondToken = successful(await exchange(secondTicket.ticket, secondTicket.verifier)) as { token: string };
    const secondSocket = await connectSocket(secondToken.token);
    const secondPending = await issueTicket(secondSession, holder_id);

    const selective = successful(await requestAt<{ revoked: number }>(base, 'POST', '/api/session-access/release', { holder_id, session_id: firstSession }));
    expect(selective.revoked).toBe(2);
    await firstSocket.closed;
    expect((await requestAt(base, 'GET', `/api/sessions/${firstSession}`, undefined, { token: firstToken.token })).status).toBe(401);
    expect((await requestAt(base, 'GET', `/api/sessions/${secondSession}`, undefined, { token: secondToken.token })).status).toBe(200);
    expectInvalidTicket(await exchange(firstPending.ticket, firstPending.verifier));
    const secondPendingToken = successful(await exchange(secondPending.ticket, secondPending.verifier)) as { token: string };
    const allPending = await issueTicket(secondSession, holder_id);

    const all = successful(await requestAt<{ revoked: number }>(base, 'POST', '/api/session-access/release', { holder_id }));
    expect(all.revoked).toBe(3);
    await secondSocket.closed;
    for (const token of [secondToken.token, secondPendingToken.token]) {
      expect((await requestAt(base, 'GET', `/api/sessions/${secondSession}`, undefined, { token })).status).toBe(401);
    }
    expectInvalidTicket(await exchange(allPending.ticket, allPending.verifier));
  });

  it('gates terminal hand-off independently from owner-channel tokens', async () => {
    const session_id = await createSession();
    const holder_id = newHolderId();
    await openPresenceAt(base, holder_id);
    const ownerToken = await issueOwnerToken(session_id);
    const terminalTicket = await issueTicket(session_id, holder_id);
    const terminalToken = successful(await exchange(terminalTicket.ticket, terminalTicket.verifier)) as { token: string };
    const pendingTicket = await issueTicket(session_id, holder_id);

    await server.core.accessor.get(IConfigService).set('sessionAccess', { enabled: true, terminalHandoff: false });
    expect((await requestAt(base, 'POST', '/api/session-access/tickets', {
      session_id, challenge: challengeFor(newVerifier()), holder_id,
    })).status).toBe(403);
    expectInvalidTicket(await exchange(pendingTicket.ticket, pendingTicket.verifier));
    expect((await requestAt(base, 'GET', `/api/sessions/${session_id}`, undefined, { token: ownerToken })).status).toBe(200);
    expect((await requestAt(base, 'GET', `/api/sessions/${session_id}`, undefined, { token: terminalToken.token })).status).toBe(401);
  });

  it('narrows terminal scopes and revokes live control terminal tokens when terminalControl is disabled', async () => {
    const session_id = await createSession();
    const holder_id = newHolderId();
    await openPresenceAt(base, holder_id);
    const firstTicket = await issueTicket(session_id, holder_id);
    const firstToken = successful(await exchange(firstTicket.ticket, firstTicket.verifier)) as { token: string; scopes: string[] };
    expect(firstToken.scopes).toEqual(['read', 'prompt', 'abort', 'interact', 'control']);

    await server.core.accessor.get(IConfigService).set('sessionAccess', { enabled: true, terminalHandoff: true, terminalControl: false });
    expect((await requestAt(base, 'GET', `/api/sessions/${session_id}`, undefined, { token: firstToken.token })).status).toBe(401);

    const secondTicket = await issueTicket(session_id, holder_id);
    const secondToken = successful(await exchange(secondTicket.ticket, secondTicket.verifier)) as { token: string; scopes: string[] };
    expect(secondToken.scopes).toEqual(['read', 'prompt', 'abort']);
    expect((await requestAt(base, 'POST', `/api/sessions/${session_id}/profile`, { agent_config: { plan_mode: true } }, { token: secondToken.token })).status).toBe(403);
  });

  it('disables tickets, presence, release, and exchange when session access is off', async () => {
    const session_id = await createSession();
    const holder_id = newHolderId();
    await openPresenceAt(base, holder_id);
    const pendingTicket = await issueTicket(session_id, holder_id);
    await server.core.accessor.get(IConfigService).set('sessionAccess', { enabled: false, terminalHandoff: true });
    expect((await requestAt(base, 'POST', '/api/session-access/tickets', {
      session_id, challenge: challengeFor(newVerifier()), holder_id,
    })).status).toBe(403);
    expect((await requestAt(base, 'GET', `/api/session-access/holders/${holder_id}/presence`)).status).toBe(403);
    expect((await requestAt(base, 'POST', '/api/session-access/release', { holder_id })).status).toBe(403);
    expectInvalidTicket(await exchange(pendingTicket.ticket, pendingTicket.verifier));
  });

  it('idle-exits while only a holder presence stream remains open', async () => {
    const idleHome = await mkdtemp(join(tmpdir(), 'session-access-handoff-idle-'));
    additionalHomes.push(idleHome);
    const idleServer = await startServer({
      hostIdentity: TEST_HOST_IDENTITY,
      homeDir: idleHome,
      host: '127.0.0.1',
      port: 0,
      logLevel: 'silent',
      idleExitMs: 800,
      sessionAccessPresenceGraceMs: presenceGraceMs,
    });
    additionalServers.push(idleServer);
    const presence = await openPresenceAt(`http://127.0.0.1:${idleServer.port}`, newHolderId(), idleServer.localOwnerToken);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let didClose: boolean;
    try {
      didClose = await Promise.race([
        idleServer.closed.then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => { resolve(false); }, 5_000);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      await presence.close();
    }
    if (didClose) additionalServers.splice(additionalServers.indexOf(idleServer), 1);
    expect(didClose).toBe(true);
  });

  it('requires the local owner credential for ticket, presence, and release routes', async () => {
    const session_id = await createSession();
    const ownerToken = await issueOwnerToken(session_id);
    const externalConnection = successful(await requestAt<{ connection: { id: string } }>(base, 'POST', '/api/external-clients', {
      name: 'External fixture', workspace: home, mode: 'manual',
    }));
    const externalToken = await new ExternalClientStore(server.core).credential(externalConnection.connection.id);
    const seat = successful(await requestAt<{ delegationToken: string }>(base, 'POST', '/api/external-delegation/seats', {
      workspace: home, principal: 'fixture-principal', mode: 'auto',
    }));
    await server.admission.setEnabled(true);
    const sourceIdentity = { ...server.admission.identity, hostId: `${server.admission.identity.hostId}-peer` };
    const invitation = await server.admission.invite(sourceIdentity, 'Fixture peer');
    const peer = await server.admission.claim(invitation.invitation, sourceIdentity);
    const web = await enterWeb();
    const holder_id = newHolderId();
    const routes = [
      { method: 'POST', path: '/api/session-access/tickets', body: { session_id, challenge: challengeFor(newVerifier()), holder_id } },
      { method: 'GET', path: `/api/session-access/holders/${holder_id}/presence` },
      { method: 'POST', path: '/api/session-access/release', body: { holder_id } },
    ] as const;
    const credentials: Array<{ name: string; token: string | null; headers?: HeadersInit; endpoint?: string }> = [
      { name: 'peer', token: server.authTokenService.getToken(), headers: { 'x-kiki-connection-grant': peer.grant } },
      { name: 'web cookie', token: null, headers: { cookie: web.cookie, origin: web.origin }, endpoint: web.origin },
      { name: 'external client', token: externalToken.token },
      { name: 'seat delegation', token: seat.delegationToken },
      { name: 'session access', token: ownerToken },
    ];
    for (const credential of credentials) {
      for (const route of routes) {
        const endpoint = credential.endpoint ?? base;
        const response = await requestAt(endpoint, route.method, route.path, 'body' in route ? route.body : undefined, {
          token: credential.token,
          headers: credential.headers,
        });
        expect([401, 403], `${credential.name} on ${route.path}: ${JSON.stringify(response.body)}`).toContain(response.status);
        expect(response.body.code).not.toBe(0);
      }
    }
    const ownerThroughWeb = await requestAt(web.origin, 'POST', '/api/session-access/release', { holder_id }, {
      token: server.localOwnerToken,
      headers: { cookie: web.cookie, origin: web.origin },
    });
    expect(ownerThroughWeb.status).toBe(403);
  });

  it('emits periodic SSE keepalive comments on presence streams and cleans up on disconnect', async () => {
    const app = Fastify();
    const store = { config: () => ({ enabled: true, terminalHandoff: true, terminalControl: true }), revokeWhere: () => 0 };
    const handoff = new SessionAccessHandoff(server.core, store as never, 200);
    registerSessionAccessHandoffRoutes(app, {
      core: server.core,
      store: store as never,
      handoff,
      server_id: 'srv-test',
      server_version: '0.0.0-test',
      canExchange: () => true,
      presenceKeepaliveMs: 25,
    });
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    const holderId = newHolderId();
    try {
      const received = await new Promise<string>((resolve, reject) => {
        let buffer = '';
        const req = httpRequest(`${address}/api/session-access/holders/${holderId}/presence`, (res) => {
          res.setEncoding('utf8');
          res.on('data', (chunk: string) => {
            buffer += chunk;
            if (buffer.includes('event: ready') && buffer.includes(': ping\n\n')) {
              req.destroy();
              resolve(buffer);
            }
          });
          res.on('error', () => {
            if (buffer.includes(': ping\n\n')) resolve(buffer);
          });
        });
        req.on('error', (err) => {
          if (!buffer.includes(': ping\n\n')) reject(err);
        });
        req.end();
      });
      expect(received).toContain('event: ready\ndata: {}\n\n');
      expect(received).toContain(': ping\n\n');
      await delay(30);
    } finally {
      handoff.close();
      await app.close();
    }
  });
});

describe('terminal-channel prompt delivery over the real server', () => {
  interface PromptSubmitData {
    prompt_id: string;
    user_message_id?: string;
    status: 'running' | 'queued' | 'blocked';
    delivery_state?: string;
    delivery_reason?: string;
    created_at?: string;
  }

  async function issueTerminalToken(session_id: string): Promise<{ token: string; release(): Promise<void> }> {
    const holder_id = newHolderId();
    const presence = await openPresenceAt(base, holder_id);
    const ticket = await issueTicket(session_id, holder_id);
    const issued = successful(await exchange(ticket.ticket, ticket.verifier)) as { token: string; channel?: string };
    return { token: issued.token, release: () => presence.close() };
  }

  async function createHeldMain(session_id: string): Promise<void> {
    const session = getLiveSessionById(server.core.accessor, session_id);
    expect(session).toBeDefined();
    const main = await session!.accessor.get(IAgentLifecycleService).create({ agentId: 'main' });
    await main.accessor.get(IAgentProfileService).bind({ profile: 'agent', model: 'stub' });
    main.accessor.get(IAgentLoopService).hooks.onWillBeginStep.register('hold-terminal-turn', async (ctx) => {
      await new Promise<void>((resolve) => {
        if (ctx.signal.aborted) resolve();
        else ctx.signal.addEventListener('abort', () => resolve(), { once: true });
      });
      ctx.signal.throwIfAborted();
    }, { before: 'context-injector' });
  }

  function mainAgentOf(session_id: string) {
    return getLiveSessionById(server.core.accessor, session_id)!.accessor.get(IAgentLifecycleService).get('main')!;
  }

  async function submitWithToken<T = PromptSubmitData>(session_id: string, token: string, body: Record<string, unknown>): Promise<ApiResponse<T>> {
    return requestAt<T>(base, 'POST', `/api/sessions/${session_id}/prompts`, body, { token });
  }

  it('launches synchronously with status running when the terminal target is idle', async () => {
    const session_id = await createSession();
    await createHeldMain(session_id);
    const terminal = await issueTerminalToken(session_id);
    try {
      const submitted = successful(await submitWithToken(session_id, terminal.token, {
        prompt_id: 'terminal-idle-first', content: [{ type: 'text', text: 'Start work.' }],
      }));
      expect(submitted).toMatchObject({ prompt_id: 'terminal-idle-first', status: 'running' });
      const main = mainAgentOf(session_id);
      await vi.waitFor(() => expect(main.accessor.get(IAgentLoopService).status().activeTurnId).toBeDefined());
      expect(main.accessor.get(IAgentPromptService).lookup('terminal-idle-first')?.steerAccepted).not.toBe(true);
    } finally {
      await terminal.release();
    }
  });

  it('steers into the active turn when the terminal target is busy and delivery_mode is omitted', async () => {
    const session_id = await createSession();
    await createHeldMain(session_id);
    const terminal = await issueTerminalToken(session_id);
    try {
      const first = successful(await submitWithToken(session_id, terminal.token, {
        prompt_id: 'terminal-busy-active', content: [{ type: 'text', text: 'Start the held turn.' }],
      }));
      expect(first).toMatchObject({ status: 'running' });
      const main = mainAgentOf(session_id);
      await vi.waitFor(() => expect(main.accessor.get(IAgentLoopService).status().activeTurnId).toBeDefined());

      const steered = successful(await submitWithToken(session_id, terminal.token, {
        prompt_id: 'terminal-busy-send-now', content: [{ type: 'text', text: 'Send now into the active turn.' }],
      }));
      expect(['accepted', 'steered', 'started']).toContain(steered.delivery_state);
      await vi.waitFor(() => expect(main.accessor.get(IAgentPromptService).lookup('terminal-busy-send-now')?.steerAccepted).toBe(true));
    } finally {
      await terminal.release();
    }
  });

  it('keeps ordinary queue semantics for explicit queue delivery and active goals', async () => {
    const session_id = await createSession();
    await createHeldMain(session_id);
    const terminal = await issueTerminalToken(session_id);
    try {
      const first = successful(await submitWithToken(session_id, terminal.token, {
        prompt_id: 'terminal-queue-active', content: [{ type: 'text', text: 'Start the held turn.' }],
      }));
      expect(first).toMatchObject({ status: 'running' });
      const main = mainAgentOf(session_id);
      await vi.waitFor(() => expect(main.accessor.get(IAgentLoopService).status().activeTurnId).toBeDefined());

      const explicitQueue = successful(await submitWithToken(session_id, terminal.token, {
        prompt_id: 'terminal-explicit-queue', delivery_mode: 'queue',
        content: [{ type: 'text', text: 'Explicit queue never steers.' }],
      }));
      expect(explicitQueue).toMatchObject({ prompt_id: 'terminal-explicit-queue', status: 'queued' });
      expect(explicitQueue.delivery_state).not.toBe('steered');
      expect(explicitQueue.delivery_state).not.toBe('accepted');
      expect(main.accessor.get(IAgentPromptService).lookup('terminal-explicit-queue')?.steerAccepted).not.toBe(true);

      const explicitSteer = successful(await submitWithToken(session_id, terminal.token, {
        prompt_id: 'terminal-explicit-steer', delivery_mode: 'steer', preempt_foreground: false,
        content: [{ type: 'text', text: 'Explicit steer while busy.' }],
      }));
      expect(['accepted', 'steered', 'started']).toContain(explicitSteer.delivery_state);
      await vi.waitFor(() => expect(main.accessor.get(IAgentPromptService).lookup('terminal-explicit-steer')?.steerAccepted).toBe(true));

      await main.accessor.get(IAgentGoalService).createGoal({ objective: 'Hold the goal for this test.' });
      const duringGoal = successful(await submitWithToken(session_id, terminal.token, {
        prompt_id: 'terminal-goal-queue', content: [{ type: 'text', text: 'Omitted mode under an active goal queues.' }],
      }));
      expect(duringGoal).toMatchObject({ prompt_id: 'terminal-goal-queue', status: 'queued' });
      expect(duringGoal.delivery_state).not.toBe('steered');
      expect(duringGoal.delivery_state).not.toBe('accepted');
      expect(main.accessor.get(IAgentPromptService).lookup('terminal-goal-queue')?.steerAccepted).not.toBe(true);
    } finally {
      await terminal.release();
    }
  });

  it('replays the original receipt on an idempotent retry after the resolution state flips without a conflict', async () => {
    const session_id = await createSession();
    await createHeldMain(session_id);
    const terminal = await issueTerminalToken(session_id);
    try {
      const first = successful(await submitWithToken(session_id, terminal.token, {
        prompt_id: 'terminal-retry-active', content: [{ type: 'text', text: 'Start the held turn.' }],
      }));
      expect(first).toMatchObject({ status: 'running' });
      const main = mainAgentOf(session_id);
      await vi.waitFor(() => expect(main.accessor.get(IAgentLoopService).status().activeTurnId).toBeDefined());

      const content = [{ type: 'text', text: 'Send now, then retry under an active goal.' }];
      const original = successful(await submitWithToken(session_id, terminal.token, {
        prompt_id: 'terminal-retry-send-now', content,
      }));
      expect(['accepted', 'steered', 'started']).toContain(original.delivery_state);
      await vi.waitFor(() => expect(main.accessor.get(IAgentPromptService).lookup('terminal-retry-send-now')?.steerAccepted).toBe(true));

      await main.accessor.get(IAgentGoalService).createGoal({ objective: 'Flip the implicit steer resolution off.' });
      expect(main.accessor.get(IAgentGoalService).getGoal().goal?.status).toBe('active');

      const replay = successful(await submitWithToken(session_id, terminal.token, {
        prompt_id: 'terminal-retry-send-now', content,
      }));
      expect(replay.prompt_id).toBe('terminal-retry-send-now');
      expect(replay.delivery_state).toBe(original.delivery_state);
      expect(replay.delivery_reason).toBe(original.delivery_reason);
      expect(replay).toEqual(original);
    } finally {
      await terminal.release();
    }
  });

  it('never steers an originally queued prompt on an idempotent retry after the goal clears', async () => {
    const session_id = await createSession();
    await createHeldMain(session_id);
    const terminal = await issueTerminalToken(session_id);
    try {
      const first = successful(await submitWithToken(session_id, terminal.token, {
        prompt_id: 'terminal-reverse-active', content: [{ type: 'text', text: 'Start the held turn.' }],
      }));
      expect(first).toMatchObject({ status: 'running' });
      const main = mainAgentOf(session_id);
      await vi.waitFor(() => expect(main.accessor.get(IAgentLoopService).status().activeTurnId).toBeDefined());

      await main.accessor.get(IAgentGoalService).createGoal({ objective: 'Queue while this goal is active.' });
      const content = [{ type: 'text', text: 'Queued under a goal, retried after it clears.' }];
      const original = successful(await submitWithToken(session_id, terminal.token, {
        prompt_id: 'terminal-reverse-send-now', content,
      }));
      expect(original).toMatchObject({ prompt_id: 'terminal-reverse-send-now', status: 'queued' });
      expect(original.delivery_state).not.toBe('steered');
      expect(original.delivery_state).not.toBe('accepted');

      const heldTurnId = main.accessor.get(IAgentLoopService).status().activeTurnId;
      await main.accessor.get(IAgentGoalService).markComplete({ reason: 'Goal finished without ending the turn.' }, 'user');
      expect(main.accessor.get(IAgentGoalService).getGoal().goal?.status).not.toBe('active');
      expect(main.accessor.get(IAgentLoopService).status().activeTurnId).toBe(heldTurnId);

      const replay = successful(await submitWithToken(session_id, terminal.token, {
        prompt_id: 'terminal-reverse-send-now', content,
      }));
      expect(replay).toEqual(original);
      expect(replay.prompt_id).toBe('terminal-reverse-send-now');
      expect(replay.delivery_state).not.toBe('steered');
      expect(replay.delivery_state).not.toBe('accepted');
      expect(main.accessor.get(IAgentPromptService).lookup('terminal-reverse-send-now')?.steerAccepted).not.toBe(true);
      expect(main.accessor.get(IAgentPromptService).list().pending.some((item) => item.id === 'terminal-reverse-send-now')).toBe(true);
    } finally {
      await terminal.release();
    }
  });
});
