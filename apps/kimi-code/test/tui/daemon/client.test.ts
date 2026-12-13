import { createServer } from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import { createKlient } from '@kiki/klient/http';

import { DaemonClient } from '#/tui/daemon/client';

function fakeKlient() {
  const sessions = { list: vi.fn(), create: vi.fn() };
  const durablePrompts = { getPrompt: vi.fn(), listPrompts: vi.fn() };
  const personas = { list: vi.fn() };
  const agent = {
    prompt: vi.fn(),
    setModel: vi.fn(),
    setPermission: vi.fn(),
    runCommand: vi.fn(),
    runShellCommand: vi.fn(),
  };
  const interactions = {
    list: vi.fn(),
    respond: vi.fn(),
    acquireConsumer: vi.fn(),
    releaseConsumer: vi.fn(),
  };
  const commands = { timing: vi.fn(), replace: vi.fn(), move: vi.fn(), hold: vi.fn(), steer: vi.fn(), steerPrompts: vi.fn() };
  const session = vi.fn(() => ({ agent: vi.fn(() => agent), interactions, commands, agents: vi.fn(), resume: async () => true }));
  const klient = {
    global: { sessions, personas, kosong: { listModels: vi.fn() } },
    rest: { sessions: durablePrompts },
    session,
    close: vi.fn(),
  };
  return { klient, sessions, durablePrompts, personas, agent, interactions, commands };
}

function requestUrl(input: string | URL | Request): string {
  if (typeof input === 'string') return input;
  return input instanceof URL ? input.href : input.url;
}

function jsonRequestBody(init: RequestInit | undefined): unknown {
  if (typeof init?.body !== 'string') throw new Error('Expected a JSON request body.');
  return JSON.parse(init.body) as unknown;
}

describe('DaemonClient', () => {
  it('uses klient http facades for creation and agent commands', async () => {
    const fake = fakeKlient();
    fake.sessions.create.mockResolvedValue({ id: 'session-1' });
    const client = new DaemonClient({
      url: 'http://127.0.0.1:57580',
      token: 'secret',
      klient: fake.klient as never,
    });

    await client.createSession({ workDir: 'C:\\repo' });
    await client.runShellCommand('session-1', 'pwd');

    expect(fake.sessions.create).toHaveBeenCalledWith({ workDir: 'C:\\repo' });
    expect(fake.agent.runShellCommand).toHaveBeenCalledWith({ command: 'pwd' });
  });

  it('delegates durable ingress reads through klient REST with admission, agent, and cursor filters', async () => {
    const fake = fakeKlient();
    fake.durablePrompts.getPrompt.mockResolvedValue({ prompt_id: 'prompt-1', admission: 'held' });
    fake.durablePrompts.listPrompts.mockResolvedValue({ ingress: [], ingress_next_cursor: 'next-page' });
    const client = new DaemonClient({
      url: 'http://127.0.0.1:57580',
      token: 'secret',
      klient: fake.klient as never,
    });

    await expect(client.getDurableIngress('session-1', 'prompt-1', 'agent-1')).resolves.toEqual({
      prompt_id: 'prompt-1', admission: 'held',
    });
    await expect(client.listDurableIngress('session-1', { agentId: 'agent-2', cursor: 'cursor-1' })).resolves.toEqual({
      ingress: [], ingress_next_cursor: 'next-page',
    });

    expect(fake.durablePrompts.getPrompt).toHaveBeenCalledExactlyOnceWith('session-1', 'prompt-1', {
      admission: 'durable', agent_id: 'agent-1',
    });
    expect(fake.durablePrompts.listPrompts).toHaveBeenCalledExactlyOnceWith('session-1', {
      admission: 'durable', agent_id: 'agent-2', cursor: 'cursor-1',
    });
  });

  it('forwards persona binding and lists global persona summaries through klient facades', async () => {
    const fake = fakeKlient();
    fake.sessions.create.mockResolvedValue({ id: 'session-persona' });
    fake.personas.list.mockResolvedValue([
      { id: 'xiao-you', name: 'Yuzu', revision: '2', archived: false },
      { id: 'old', name: 'Old', revision: '1', archived: true },
    ]);
    const client = new DaemonClient({
      url: 'http://127.0.0.1:57580',
      token: 'secret',
      klient: fake.klient as never,
    });

    await client.createSession({ workDir: 'C:\\repo', persona: 'xiao-you' });
    await expect(client.listPersonas()).resolves.toEqual([
      { id: 'xiao-you', name: 'Yuzu', revision: '2', archived: false },
      { id: 'old', name: 'Old', revision: '1', archived: true },
    ]);

    expect(fake.sessions.create).toHaveBeenCalledWith({
      workDir: 'C:\\repo',
      persona: 'xiao-you',
    });
    expect(fake.personas.list).toHaveBeenCalledOnce();
  });

  it('aborts an exact turn through the authenticated session command transport', async () => {
    const fetch = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => Response.json({
      code: 0, msg: 'ok', data: { aborted: true },
    }));
    const klient = createKlient({ endpoint: 'http://127.0.0.1:57580', token: 'secret', fetch: fetch as typeof globalThis.fetch });
    const client = new DaemonClient({ url: 'http://127.0.0.1:57580', token: 'secret', klient });
    try {
      await expect(client.abortTurn('session 1', 0)).resolves.toEqual({ aborted: true });
      expect(requestUrl(fetch.mock.calls[0]![0])).toBe('http://127.0.0.1:57580/api/sessions/session%201/turns/0:abort');
      expect(fetch.mock.calls[0]?.[1]).toMatchObject({
        method: 'POST',
        headers: { authorization: 'Bearer secret' },
        body: '{}',
      });
    } finally {
      await client.close();
    }
  });

  it('delegates queued prompt timing changes through the session command transport', async () => {
    const fake = fakeKlient();
    fake.commands.timing.mockResolvedValue({
      prompt_id: 'prompt-1',
      append_timing: 'subagents_done',
      revision: 2,
    });
    const client = new DaemonClient({
      url: 'http://127.0.0.1:57580',
      token: 'secret',
      klient: fake.klient as never,
    });

    await expect(client.timingPrompt('session-1', 'prompt-1', {
      append_timing: 'subagents_done',
    })).resolves.toMatchObject({ prompt_id: 'prompt-1', append_timing: 'subagents_done' });
    expect(fake.commands.timing).toHaveBeenCalledWith('prompt-1', {
      append_timing: 'subagents_done',
    }, undefined);
  });

  it('keeps branch queue actions scoped through the shared command transport', async () => {
    const { klient, commands } = fakeKlient();
    const client = new DaemonClient({ url: 'http://127.0.0.1:57580', token: 'secret', klient: klient as never });
    const content = [{ type: 'text' as const, text: 'changed' }];
    await client.replacePrompt('s', 'same', { content }, 'side');
    expect(commands.replace).toHaveBeenCalledWith('same', { content }, 'side');
    await client.movePrompt('s', 'same', { target_index: 2 }, 'side');
    expect(commands.move).toHaveBeenCalledWith('same', { target_index: 2 }, 'side');
    await client.timingPrompt('s', 'same', { append_timing: 'tasks_done' }, 'side');
    expect(commands.timing).toHaveBeenCalledWith('same', { append_timing: 'tasks_done' }, 'side');
    await client.holdPrompt('s', 'same', { held: true }, 'side');
    expect(commands.hold).toHaveBeenCalledWith('same', { held: true }, 'side');
    await client.steerPrompt('s', 'same', 'side');
    expect(commands.steer).toHaveBeenCalledWith('same', 'side');
    const batch = { agent_id: 'side', prompt_ids: ['same', 'tail'], accelerate: true, expected_turn_id: 7 };
    await client.steerPrompts('s', batch);
    expect(commands.steerPrompts).toHaveBeenCalledWith(batch);
  });

  it('lists daemon sessions through the klient keyset facade', async () => {
    const fake = fakeKlient();
    fake.sessions.list.mockResolvedValue({
      items: [
        {
          id: 'session-1',
          title: 'Example',
          lastPrompt: 'Hello',
          cwd: 'C:\\repo',
          updatedAt: 123,
          custom: { source: 'test' },
        },
      ],
      nextCursor: 'session-0',
    });
    const client = new DaemonClient({
      url: 'http://127.0.0.1:57580',
      token: 'secret',
      klient: fake.klient as never,
    });

    await expect(client.listSessions(25, 'session-2')).resolves.toEqual({
      items: [
        {
          id: 'session-1',
          title: 'Example',
          lastPrompt: 'Hello',
          cwd: 'C:\\repo',
          updatedAt: 123,
          custom: { source: 'test' },
        },
      ],
      nextCursor: 'session-0',
    });
    expect(fake.sessions.list).toHaveBeenCalledWith({
      limit: 25,
      before: 'session-2',
      includeArchived: false,
    });
  });

  it('uses REST model, agent profile, and session profile endpoints', async () => {
    const fake = fakeKlient();
    const fetch = vi.fn(async (input: string | URL | Request, _init?: RequestInit) => ({
      json: async () => ({
        code: 0,
        msg: 'ok',
        data: requestUrl(input).endsWith('/models') || requestUrl(input).includes('/agents?')
          ? { items: [] }
          : { id: 'session-1' },
      }),
    }) as Response);
    const client = new DaemonClient({
      url: 'http://127.0.0.1:57580',
      token: 'secret',
      fetch: fetch as typeof globalThis.fetch,
      klient: fake.klient as never,
    });

    await client.listModels();
    await client.listAgentProfiles();
    await client.listAgentProfiles('workspace-a');
    await client.listAgentProfiles('workspace-b');
    await client.listSkills('session-1');
    await client.activateSkill('session-1', 'review', 'staged changes', undefined, 'branch-2');
    await client.setModel('session-1', 'model-b');
    await client.setPermission('session-1', 'auto');
    await client.setProfile('session-1', 'reviewer');
    await client.setThinking('session-1', 'high');

    expect(fetch.mock.calls.map(([input]) => requestUrl(input))).toEqual([
      'http://127.0.0.1:57580/api/models',
      'http://127.0.0.1:57580/api/agents?expand=true',
      'http://127.0.0.1:57580/api/agents?workspace_id=workspace-a&effective=true',
      'http://127.0.0.1:57580/api/agents?workspace_id=workspace-b&effective=true',
      'http://127.0.0.1:57580/api/sessions/session-1/skills',
      'http://127.0.0.1:57580/api/sessions/session-1/skills/review:activate',
      'http://127.0.0.1:57580/api/sessions/session-1/profile',
      'http://127.0.0.1:57580/api/sessions/session-1/profile',
      'http://127.0.0.1:57580/api/sessions/session-1/profile',
      'http://127.0.0.1:57580/api/sessions/session-1/profile',
    ]);
    expect(fetch.mock.calls.slice(5).map(([, init]) => jsonRequestBody(init))).toEqual([
      { args: 'staged changes', agent_id: 'branch-2' },
      { agent_config: { model: 'model-b' } },
      { agent_config: { permission_mode: 'auto' } },
      { agent_config: { profile: 'reviewer' } },
      { agent_config: { thinking: 'high' } },
    ]);
  });

  it('loads the active goal through the real kap-server envelope shape', async () => {
    const fake = fakeKlient();
    const goal = {
      goalId: 'goal-1',
      objective: 'Ship the release',
      status: 'active' as const,
      turnsUsed: 1,
      tokensUsed: 12,
      wallClockMs: 25,
      budget: {
        tokenBudget: null,
        turnBudget: null,
        wallClockBudgetMs: null,
        remainingTokens: null,
        remainingTurns: null,
        remainingWallClockMs: null,
        tokenBudgetReached: false,
        turnBudgetReached: false,
        wallClockBudgetReached: false,
        overBudget: false,
      },
    };
    const fetch = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => ({
      json: async () => ({ code: 0, msg: 'ok', data: goal }),
    }) as Response);
    const client = new DaemonClient({
      url: 'http://127.0.0.1:57580/',
      token: 'secret',
      fetch: fetch as typeof globalThis.fetch,
      klient: fake.klient as never,
    });

    await expect(client.getGoal('session 1')).resolves.toEqual(goal);
    expect(requestUrl(fetch.mock.calls[0]![0])).toBe(
      'http://127.0.0.1:57580/api/sessions/session%201/goal',
    );
    expect(fetch.mock.calls[0]?.[1]).toMatchObject({
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Authorization: 'Bearer secret',
      },
    });
  });

  it('creates and renews server leases through kap-server REST', async () => {
    const fake = fakeKlient();
    const fetch = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => ({
      json: async () => ({
        code: 0,
        msg: 'ok',
        data: { lease_id: 'lease-1', expires_at: 1234 },
      }),
    }) as Response);
    const client = new DaemonClient({
      url: 'http://127.0.0.1:57580/',
      token: 'secret',
      fetch: fetch as typeof globalThis.fetch,
      klient: fake.klient as never,
    });

    await client.renewServerLease('lease-1');

    expect(requestUrl(fetch.mock.calls[0]![0])).toBe('http://127.0.0.1:57580/api/leases');
    expect(jsonRequestBody(fetch.mock.calls[0]?.[1])).toEqual({ lease_id: 'lease-1' });
  });

  it('updates a session-owned source overlay through kap-server REST', async () => {
    const fake = fakeKlient();
    const fetch = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => ({
      json: async () => ({ code: 0, msg: 'ok', data: { profiles: 1, skills: 2 } }),
    }) as Response);
    const client = new DaemonClient({
      url: 'http://127.0.0.1:57580/',
      token: 'secret',
      fetch: fetch as typeof globalThis.fetch,
      klient: fake.klient as never,
    });
    const body = {
      lease_id: 'lease-1',
      agent_files: ['reviewer.md'],
      skill_dirs: ['skills'],
    };

    await expect(client.updateSessionSourceOverlay('session 1', body)).resolves.toEqual({
      profiles: 1,
      skills: 2,
    });
    expect(requestUrl(fetch.mock.calls[0]![0])).toBe(
      'http://127.0.0.1:57580/api/sessions/session%201/source-overlay',
    );
    expect(fetch.mock.calls[0]?.[1]).toMatchObject({ method: 'POST' });
    expect(jsonRequestBody(fetch.mock.calls[0]?.[1])).toEqual(body);
  });

  it('preserves a disabled-access 403 reason when presence is refused', async () => {
    const fake = fakeKlient();
    const fetch = vi.fn(async () => Response.json({ code: 40101, msg: 'session_access_disabled', data: null }, { status: 403 }));
    const client = new DaemonClient({ url: 'http://127.0.0.1:57580', token: 'secret', fetch, klient: fake.klient as never });
    const presence = client.openSessionAccessPresence('holder');
    await expect(presence.ready).rejects.toMatchObject({ code: 40101, reason: 'session_access_disabled' });
    await presence.closed;
    await client.close();
  });

  it('streams session-access presence over node:http with zero body timeout and ignores SSE ping comments', async () => {
    const fake = fakeKlient();
    const server = createServer((req, res) => {
      if (req.url === '/api/session-access/holders/h-ok/presence') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
        res.write(': ping\n\n');
        setTimeout(() => {
          res.write('event: ready\ndata: {}\n\n');
          res.write(': ping\n\n');
        }, 10);
        return;
      }
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 40101, msg: 'session_access_disabled', data: null }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    const client = new DaemonClient({ url: `http://127.0.0.1:${String(port)}`, token: 'secret', klient: fake.klient as never });
    try {
      const okPresence = client.openSessionAccessPresence('h-ok');
      await expect(okPresence.ready).resolves.toBeUndefined();
      okPresence.close();
      await okPresence.closed;

      const refused = client.openSessionAccessPresence('h-denied');
      await expect(refused.ready).rejects.toMatchObject({ code: 40101, reason: 'session_access_disabled' });
      await refused.closed;
    } finally {
      await client.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('loads transcript snapshots through the authenticated Klient view', async () => {
    const fetch = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => Response.json({
      code: 0, msg: 'ok', data: { as_of_seq: 4, epoch: 'e1' },
    }));
    const klient = createKlient({ endpoint: 'http://127.0.0.1:57580', token: 'secret', fetch: fetch as typeof globalThis.fetch, validate: false });
    const client = new DaemonClient({ url: 'http://127.0.0.1:57580', token: 'secret', klient });
    try {
      await expect(client.klient.session('session 1').view.snapshot()).resolves.toMatchObject({ as_of_seq: 4, epoch: 'e1' });
      expect(requestUrl(fetch.mock.calls[0]![0])).toBe('http://127.0.0.1:57580/api/klient/session-view/session%201/snapshot');
      expect(fetch.mock.calls[0]?.[1]).toMatchObject({ headers: { accept: 'application/json', authorization: 'Bearer secret' } });
    } finally {
      await client.close();
    }
  });
});
