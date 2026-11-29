import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { WebSocket } from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  closeSessionById,
  IModelCatalog,
  type ScopeSeed,
} from '@kiki/agent-core-v2';

import { type RunningServer, startServer } from '../src/start';
import {
  encodeJsonLineBounded,
  encodeJsonTextBounded,
  encodeJsonValueBounded,
  encodeSharedOutboundFrame,
  markSharedOutboundFrame,
} from '../src/transport/ws/v1/boundedJsonEncoder';
import { JournalWatermarkIndex } from '../src/transport/ws/v1/journalWatermarkIndex';
import { SessionEventBroadcaster } from '../src/transport/ws/v1/sessionEventBroadcaster';
import { WsConnectionV1 } from '../src/transport/ws/v1/wsConnectionV1';
import type { IConnectionRegistry } from '../src/transport/ws/connectionRegistry';
import { authHeaders } from './helpers/auth';
import { TEST_HOST_IDENTITY } from './helpers/hostIdentity';

interface Envelope<T> {
  code: number;
  msg: string;
  data: T;
  request_id: string;
}

interface PlanContract {
  agent_id: string;
  plans: {
    tool_call_id: string;
    turn_id: string;
    source: 'interaction' | 'display' | 'output';
    plan: string;
    path?: string;
    review?: { state: string; selected_option?: string; feedback?: string };
  }[];
}

class FakeSocket {
  readonly OPEN = 1;
  readonly CLOSED = 3;
  readyState = 1;
  bufferedAmount = 0;
  sent: string[] = [];
  closeCalls: Array<{ code?: number; reason?: string }> = [];
  terminateCalls = 0;
  private readonly handlers = new Map<string, Array<(...a: unknown[]) => void>>();

  on(event: string, cb: (...a: unknown[]) => void): this {
    const list = this.handlers.get(event) ?? [];
    list.push(cb);
    this.handlers.set(event, list);
    return this;
  }

  send(data: string | Buffer, options?: { fin: boolean } | ((error?: Error) => void), callback?: (error?: Error) => void): void {
    const cb = typeof options === 'function' ? options : callback;
    this.sent.push(typeof data === 'string' ? data : data.toString('utf8'));
    cb?.();
  }

  close(code?: number, reason?: string): void {
    this.closeCalls.push({ code, reason });
    this.readyState = this.CLOSED;
    for (const h of this.handlers.get('close') ?? []) h(code, reason);
  }

  terminate(): void {
    this.terminateCalls += 1;
    this.readyState = this.CLOSED;
  }

  ping(): void {}
}

function makeModelCatalogStub(): IModelCatalog {
  return {
    _serviceBrand: undefined,
    get: () => {
      throw new Error('not exercised');
    },
    getRequester: () => {
      throw new Error('not exercised');
    },
    getConnectionRequester: () => {
      throw new Error('not exercised');
    },
    getConnectionEndpoint: () => {
      throw new Error('not exercised');
    },
    inspect: () => {
      throw new Error('not exercised');
    },
    ping: () => {
      throw new Error('not exercised');
    },
    findByName: () => [],
    listModels: async () => [],
    listProviders: async () => [],
    getProvider: async () => {
      throw new Error('not exercised');
    },
    setDefaultModel: async () => {
      throw new Error('not exercised');
    },
  };
}

function buildColdWireLines(turnCount: number, withPlanAtTurn?: number): string {
  const lines: string[] = [];
  lines.push(
    JSON.stringify({
      type: 'llm.tools_snapshot',
      tools: [
        { name: 'Bash', description: 'Run shell' },
        { name: 'ExitPlanMode', description: 'Submit plan for review' },
      ],
      time: 1,
    }),
  );
  for (let i = 1; i <= turnCount; i += 1) {
    lines.push(
      JSON.stringify({
        type: 'turn.prompt',
        turnId: i,
        input: [{ type: 'text', text: `user turn ${i}` }],
        origin: { kind: 'user' },
        time: i * 10,
      }),
    );
    if (withPlanAtTurn === i) {
      lines.push(
        JSON.stringify({
          type: 'context.append_message',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'Submitting plan' }],
            toolCalls: [
              {
                id: 'call_plan_cold',
                name: 'ExitPlanMode',
                arguments: JSON.stringify({ plan: '# Cold Plan' }),
              },
            ],
          },
          time: i * 10 + 1,
        }),
      );
      lines.push(
        JSON.stringify({
          type: 'interaction.request',
          id: 'apr_plan_cold',
          kind: 'approval',
          turnId: i,
          toolCallId: 'call_plan_cold',
          request: {
            toolCallId: 'call_plan_cold',
            toolName: 'ExitPlanMode',
            action: 'Presenting plan',
            display: { kind: 'plan_review', plan: '# Cold Plan', path: '/tmp/cold-plan.md' },
          },
          origin: { agentId: 'main', turnId: i },
          time: i * 10 + 2,
        }),
      );
      lines.push(
        JSON.stringify({
          type: 'interaction.resolved',
          id: 'apr_plan_cold',
          response: { decision: 'approved' },
          time: i * 10 + 3,
        }),
      );
      lines.push(
        JSON.stringify({
          type: 'context.append_message',
          message: {
            role: 'tool',
            toolCallId: 'call_plan_cold',
            content: [{ type: 'text', text: 'Plan approved' }],
          },
          time: i * 10 + 4,
        }),
      );
    } else {
      lines.push(
        JSON.stringify({
          type: 'context.append_loop_event',
          turnId: i,
          stepId: `t${i}.1`,
          event: {
            role: 'assistant',
            content: [{ type: 'text', text: `assistant reply ${i}` }],
          },
          time: i * 10 + 1,
        }),
      );
    }
    lines.push(
      JSON.stringify({
        type: 'turn.ended',
        turnId: i,
        reason: 'completed',
        time: i * 10 + 5,
      }),
    );
  }
  return `${lines.join('\n')}\n`;
}

describe('Lens 1 soak/memory/scale regressions (kap-server)', () => {
  const tempDirs: string[] = [];
  let server: RunningServer | undefined;

  afterEach(async () => {
    vi.restoreAllMocks();
    if (server !== undefined) {
      await server.close();
      server = undefined;
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('serves cold 5,000-turn GET transcript/plan without O(N) projection when no ExitPlanMode tool call exists and preserves parity when present', async () => {
    const home = await mkdtemp(join(tmpdir(), 'kimi-plan-scale-'));
    const workdir = await mkdtemp(join(tmpdir(), 'kimi-plan-work-'));
    tempDirs.push(home, workdir);
    await writeFile(join(home, 'config.toml'), '[search]\nenabled = false\n[cron]\nmanualTick = true\n');
    const seeds: ScopeSeed = [[IModelCatalog, makeModelCatalogStub()]];
    server = await startServer({
      hostIdentity: TEST_HOST_IDENTITY,
      host: '127.0.0.1',
      port: 0,
      homeDir: home,
      userSkillDir: join(home, 'isolated-skills'),
      logLevel: 'silent',
      seeds,
    });
    const base = `http://127.0.0.1:${server.port}`;

    const createSession = async (): Promise<{ id: string; workspaceId: string }> => {
      const res = await fetch(`${base}/api/sessions`, {
        method: 'POST',
        headers: { ...authHeaders(server!), 'Content-Type': 'application/json' },
        body: JSON.stringify({ cwd: workdir }),
      });
      const json = (await res.json()) as Envelope<{ id: string; workspace_id: string }>;
      expect(json.code).toBe(0);
      return { id: json.data.id, workspaceId: json.data.workspace_id };
    };

    const s1 = await createSession();
    await closeSessionById(server.core.accessor, s1.id);
    const wirePath1 = join(home, 'sessions', s1.workspaceId, s1.id, 'agents', 'main', 'wire.jsonl');
    await mkdir(dirname(wirePath1), { recursive: true });
    await writeFile(wirePath1, buildColdWireLines(5_000), 'utf8');

    const coldStart = performance.now();
    const res1Cold = await fetch(`${base}/api/sessions/${s1.id}/transcript/plan?agent_id=main`, {
      headers: authHeaders(server),
    });
    const body1Cold = (await res1Cold.json()) as Envelope<PlanContract>;
    const coldMs = performance.now() - coldStart;
    expect(body1Cold.code).toBe(0);
    expect(body1Cold.data.plans).toEqual([]);
    expect(coldMs).toBeLessThan(1_500);

    const warmStart = performance.now();
    const res1Warm = await fetch(`${base}/api/sessions/${s1.id}/transcript/plan?agent_id=main`, {
      headers: authHeaders(server),
    });
    const body1Warm = (await res1Warm.json()) as Envelope<PlanContract>;
    const warmMs = performance.now() - warmStart;
    expect(body1Warm.code).toBe(0);
    expect(body1Warm.data.plans).toEqual([]);
    expect(warmMs).toBeLessThan(50);

    const s2 = await createSession();
    await closeSessionById(server.core.accessor, s2.id);
    const wirePath2 = join(home, 'sessions', s2.workspaceId, s2.id, 'agents', 'main', 'wire.jsonl');
    await mkdir(dirname(wirePath2), { recursive: true });
    await writeFile(wirePath2, buildColdWireLines(200, 100), 'utf8');

    const res2 = await fetch(`${base}/api/sessions/${s2.id}/transcript/plan?agent_id=main`, {
      headers: authHeaders(server),
    });
    const body2 = (await res2.json()) as Envelope<PlanContract>;
    expect(body2.code).toBe(0);
    expect(body2.data.plans).toHaveLength(1);
    expect(body2.data.plans[0]).toMatchObject({
      tool_call_id: 'call_plan_cold',
      plan: '# Cold Plan',
      path: '/tmp/cold-plan.md',
      review: { state: 'approved' },
    });
  });

  it('encodes bounded JSON via native fast path with exact byte caps and safe fallbacks', () => {
    const sample = {
      type: 'session_event',
      seq: 42,
      payload: {
        text: 'Hello 世界 🚀 "quoted"\n\t\\slash',
        nums: [1, 2.5, 0, -0, null, true, false],
        omitted: undefined,
        nested: { a: 'x', b: [undefined, 'y'] },
      },
    };
    const expectedJson = JSON.stringify(sample);
    const expectedBytes = Buffer.byteLength(expectedJson, 'utf8');

    const exactText = encodeJsonTextBounded(sample, expectedBytes);
    expect(exactText.ok).toBe(true);
    if (exactText.ok) {
      expect(exactText.text).toBe(expectedJson);
      expect(exactText.bytes).toBe(expectedBytes);
    }

    const overText = encodeJsonTextBounded(sample, expectedBytes - 1);
    expect(overText.ok).toBe(false);
    if (!overText.ok) expect(overText.reason).toBe('exceeded');

    const exactVal = encodeJsonValueBounded(sample, expectedBytes);
    expect(exactVal.ok).toBe(true);
    if (exactVal.ok) {
      expect(exactVal.buffer.toString('utf8')).toBe(expectedJson);
      expect(exactVal.bytes).toBe(expectedBytes);
    }

    const exactLine = encodeJsonLineBounded(sample, expectedBytes + 1);
    expect(exactLine.ok).toBe(true);
    if (exactLine.ok) {
      expect(exactLine.buffer.toString('utf8')).toBe(`${expectedJson}\n`);
      expect(exactLine.bytes).toBe(expectedBytes + 1);
    }

    const overLine = encodeJsonLineBounded(sample, expectedBytes);
    expect(overLine.ok).toBe(false);
    if (!overLine.ok) expect(overLine.reason).toBe('exceeded');

    const huge = { type: 'big', payload: 'A'.repeat(2 * 1024 * 1024) };
    const stringifySpy = vi.spyOn(JSON, 'stringify');
    const hugeRes = encodeJsonTextBounded(huge, 4096);
    expect(hugeRes.ok).toBe(false);
    if (!hugeRes.ok) expect(hugeRes.reason).toBe('exceeded');
    expect(stringifySpy).not.toHaveBeenCalled();
    stringifySpy.mockRestore();

    const withToJson = { toJSON: () => ({ custom: 1 }) };
    const toJsonRes = encodeJsonTextBounded(withToJson, 64);
    expect(toJsonRes.ok).toBe(true);
    if (toJsonRes.ok) expect(toJsonRes.text).toBe('{"custom":1}');

    const circular: Record<string, unknown> = {};
    circular['self'] = circular;
    const circRes = encodeJsonTextBounded(circular, 1024);
    expect(circRes.ok).toBe(false);
    if (!circRes.ok) expect(circRes.reason).toBe('invalid');

    const bigIntRes = encodeJsonTextBounded({ n: 10n }, 1024);
    expect(bigIntRes.ok).toBe(false);
    if (!bigIntRes.ok) expect(bigIntRes.reason).toBe('invalid');
  });

  it('shares outbound payload serialization across 20 subscribers while enforcing per-connection byte bounds', async () => {
    const fakeBroadcaster = {
      addGlobalTarget: () => {},
      removeGlobalTarget: () => {},
      removeTargetFromAll: () => {},
      addSessionTarget: () => {},
      removeSessionTarget: () => {},
    } as unknown as SessionEventBroadcaster;

    const registry: IConnectionRegistry = {
      add: () => {},
      remove: () => {},
      get: () => undefined,
      values: () => [],
      size: () => 0,
      closeAll: () => {},
    };

    const sockets: FakeSocket[] = [];
    const connections: WsConnectionV1[] = [];
    const subscriberCount = 20;

    for (let i = 0; i < subscriberCount; i += 1) {
      const ws = new FakeSocket();
      const maxOutboundBufferBytes = i === subscriberCount - 1 ? 128 : 4 * 1024 * 1024;
      const conn = new WsConnectionV1({
        socket: ws as unknown as WebSocket,
        broadcaster: fakeBroadcaster,
        connectionRegistry: registry,
        remoteAddress: null,
        userAgent: null,
        maxOutboundBufferBytes,
        heartbeatIntervalMs: 0,
      });
      sockets.push(ws);
      connections.push(conn);
    }

    const payloadChunk = 'Z'.repeat(2_048);
    const eventCount = 25;
    const stringifySpy = vi.spyOn(JSON, 'stringify');

    const startedAt = performance.now();
    for (let i = 0; i < eventCount; i += 1) {
      const frame = markSharedOutboundFrame({
        type: 'assistant.delta',
        session_id: 'sess-fanout',
        seq: i + 1,
        timestamp: '2026-11-30T00:00:00.000Z',
        payload: {
          turnId: 1,
          delta: `${i}:${payloadChunk}`,
        },
      });
      for (const conn of connections) {
        conn.send(frame);
      }
    }
    await Promise.all(connections.slice(0, -1).map((conn) => conn.drain()));
    await expect(connections[subscriberCount - 1]!.drain()).rejects.toThrow();
    const elapsedMs = performance.now() - startedAt;

    expect(stringifySpy.mock.calls.length).toBeLessThanOrEqual(eventCount + 2);
    expect(elapsedMs).toBeLessThan(200);

    for (let i = 0; i < subscriberCount - 1; i += 1) {
      expect(sockets[i]!.sent.length).toBeGreaterThanOrEqual(eventCount);
    }
    expect(sockets[subscriberCount - 1]!.terminateCalls).toBeGreaterThan(0);
    expect(sockets[subscriberCount - 1]!.sent.length).toBeLessThanOrEqual(1);

    const shared = markSharedOutboundFrame({ ok: true, data: 'x'.repeat(200) });
    const full = encodeSharedOutboundFrame(shared, 1024);
    expect(full.text).toBeDefined();
    const tight = encodeSharedOutboundFrame(shared, 32);
    expect(tight.text).toBeUndefined();
    expect(tight.bytes).toBeGreaterThan(32);

    for (const conn of connections) conn.close();
  });

  it('prunes mutationSeq entries when sessions are removed and flushed in JournalWatermarkIndex', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kimi-wm-prune-'));
    tempDirs.push(dir);
    const index = new JournalWatermarkIndex(dir);
    await index.prepare();

    for (let i = 0; i < 40; i += 1) {
      const id = `sess_${i}`;
      const p = join(dir, `${id}.jsonl`);
      await writeFile(p, '{"type":"turn.started","seq":1}\n', 'utf8');
      const st = await stat(p);
      const hook = index.hookFor(id);
      hook.onBeforeWrite('append');
      hook.onDurableFlush(
        { seq: 1, epoch: 'ep_1', attentionSeq: 0 },
        { size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs },
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 90));

    const mutMap = (index as unknown as { mutationSeq: Map<string, number> }).mutationSeq;
    expect(mutMap.size).toBe(40);

    for (let i = 0; i < 30; i += 1) {
      index.recordRemoved(`sess_${i}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 90));

    expect(mutMap.size).toBe(10);
    for (let i = 0; i < 30; i += 1) {
      expect(mutMap.has(`sess_${i}`)).toBe(false);
    }
    const kept = await index.getCoveredAsync('sess_35');
    expect(kept).toMatchObject({ seq: 1, epoch: 'ep_1' });

    await index.close();
    expect(mutMap.size).toBe(0);
  });
});
