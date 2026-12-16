import assert from 'node:assert/strict';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { createWriteStream, existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createRequire, registerHooks } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Page } from 'playwright';
import {
  installTimelineMonitor,
  drainTimeline,
  labelTimeline,
  collectTimelineIntegrity,
  assertTimelineIntegrity,
} from './timeline-integrity.mjs';

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('.md') || url.includes('?raw')) {
      const clean = url.split('?')[0]!;
      const text = readFileSync(fileURLToPath(clean), 'utf8');
      return { format: 'module', shortCircuit: true, source: `export default ${JSON.stringify(text)};` };
    }
    return nextLoad(url, context);
  },
});

const {
  IAgentLifecycleService,
  IEventBus,
  ISessionManager,
  ISessionMetadata,
  getLiveSessionById,
} = await import('../../../packages/agent-core-v2/src/index');
const { startServer } = await import('../../../packages/kap-server/src/start');
const { streamLogicalWireRecordsAwaited } = await import('../../../packages/kap-server/src/services/history/logicalWireRead');
const { TranscriptWireAdapter } = await import('../../../packages/transcript/src/facts/wireAdapter');
const { TranscriptFactReducer } = await import('../../../packages/transcript/src/facts/reducer');
const { AgentTranscript } = await import('../../../packages/transcript/src/store/agentTranscript');
type Event2 = import('../../../packages/agent-core-v2/src/index').Event2;
type RunningServer = import('../../../packages/kap-server/src/start').RunningServer;
type AgentHandle = NonNullable<ReturnType<import('../../../packages/agent-core-v2/src/index').IAgentLifecycleService['get']>>;
type WireRecord = Parameters<InstanceType<typeof TranscriptWireAdapter>['add']>[0];

const __dirname = dirname(fileURLToPath(import.meta.url));
const GUI_ROOT = resolve(__dirname, '..');
const guiRequire = createRequire(join(GUI_ROOT, 'package.json'));
const { chromium } = guiRequire('playwright') as typeof import('playwright');
const { createServer: createViteServer } = await import(pathToFileURL(guiRequire.resolve('vite')).href) as typeof import('vite');

const TEST_HOST_IDENTITY = {
  productName: 'test-host',
  version: '0.0.0-test',
  platform: 'test_platform',
};

interface CliOptions {
  readonly sessionsRoot?: string;
  readonly mainSession?: string;
  readonly thinkingSession?: string;
  readonly thinkingAgentId?: string;
  readonly cjkSession?: string;
  readonly subagentId: string;
  readonly outFile?: string;
  readonly shotsDir?: string;
}

function parseCliArgs(argv: readonly string[]): CliOptions {
  let sessionsRoot: string | undefined;
  let mainSession: string | undefined;
  let thinkingSession: string | undefined;
  let thinkingAgentId: string | undefined;
  let cjkSession: string | undefined;
  let subagentId = 'agent-replay-sub';
  let outFile: string | undefined;
  let shotsDir: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === '--sessions-root' && next !== undefined) { sessionsRoot = resolve(next); i += 1; }
    else if (arg === '--main-session' && next !== undefined) { mainSession = next; i += 1; }
    else if (arg === '--thinking-session' && next !== undefined) { thinkingSession = next; i += 1; }
    else if (arg === '--thinking-agent' && next !== undefined) { thinkingAgentId = next; i += 1; }
    else if (arg === '--cjk-session' && next !== undefined) { cjkSession = next; i += 1; }
    else if (arg === '--subagent-id' && next !== undefined) { subagentId = next; i += 1; }
    else if (arg === '--out-file' && next !== undefined) { outFile = resolve(next); i += 1; }
    else if (arg === '--shots-dir' && next !== undefined) { shotsDir = resolve(next); i += 1; }
  }
  return { sessionsRoot, mainSession, thinkingSession, thinkingAgentId, cjkSession, subagentId, outFile, shotsDir };
}

interface ZeroRequestCounters {
  provider_attempts: number;
  prompt_admissions: number;
  external_egress: number;
  violations: string[];
}

type ReplayBusEvent =
  | { type: 'turn.started'; turnId: number; promptId: string; origin: { kind: 'user' }; time: number }
  | { type: 'turn.step.started'; turnId: number; step: number; stepId: string; time: number }
  | { type: 'turn.step.completed'; turnId: number; step: number; stepId: string; finishReason: 'stop'; time: number }
  | { type: 'turn.ended'; turnId: number; reason: 'completed'; time: number }
  | { type: 'assistant.delta'; turnId: number; step: number; stepId: string; partId: string; delta: string; time: number }
  | { type: 'thinking.delta'; turnId: number; step: number; stepId: string; partId: string; delta: string; time: number }
  | { type: 'tool.call.delta'; turnId: number; step: number; stepId: string; toolCallId: string; name: string; argumentsPart: string; time: number }
  | { type: 'tool.call.started'; turnId: number; toolCallId: string; name: string; args: Record<string, unknown>; time: number }
  | { type: 'tool.call.completed'; turnId: number; toolCallId: string; name: string; output: string; isError: boolean; time: number }
  | { type: 'subagent.spawned'; subagentId: string; parentAgentId: string; parentToolCallId: string; taskId: string; profile: string; description: string; time: number }
  | { type: 'subagent.started'; subagentId: string; parentAgentId: string; parentToolCallId: string; taskId: string; time: number };

interface ReplayEmitter {
  emit(event: ReplayBusEvent): void;
  subscriberCount(): number;
}

interface ReplayPayloads {
  longSingleParagraph: string;
  longThinking: string;
  longToolName: string;
  longToolInputText: string;
  longToolOutput: string;
  longCjkProse: string;
  subagentProse: string;
  subagentTools: Array<{ name: string; inputText: string; output: string }>;
}

interface ReplayAgentSummary {
  sampleCount: number;
  baselineY: number | null;
  settledY: number | null;
  maxAbsAnchorDriftPx: number | null;
  steadyAnchorResidualPx: number | null;
  scrollTopReversals: number;
  maxDistEndPx: number;
  finalDistEndPx: number | null;
  finalScrollTop: number | null;
  shrinkEvents: number;
  maxShrinkDrop: number;
  textShrinkEvents: number;
  maxTextShrinkDrop: number;
  focusShrinkEvents: number;
  focusMaxShrinkDrop: number;
  focusTextShrinkEvents: number;
  focusMaxTextShrinkDrop: number;
  finalFocusTextLen: number | null;
  textShrinkSamples: Array<{ i: number; prevTextLen: number; curTextLen: number; prevSh: number; curSh: number; activeBlocks: string[] }>;
  shrinkSamples: Array<{ i: number; prevSh: number; curSh: number; drop: number; prevCw?: number; curCw?: number; prevTextLen: number; curTextLen: number; activeBlocks: string[] }>;
  rangeErrors: number;
  lastRangeError: string | null;
}

interface S1ActionSummary {
  action: string;
  sampleCount: number;
  baselineY: number | null;
  settledY: number | null;
  steadyDriftPx: number | null;
  maxAbsDriftPx: number | null;
  scrollTopReversals: number;
  finalScrollTop: number | null;
}

interface LockParaResult {
  ok: boolean;
  reason?: string;
  height?: number;
  scrollTop?: number;
}

interface RangeAnchorResult {
  ok: boolean;
  offset?: number;
}

interface ReplaySamplerApi {
  lockMidParagraph(agentId: string, minHeight?: number): LockParaResult;
  start(agentIds: string[], anchorSelector?: string, focusSelector?: string): void;
  reset(agentId: string): void;
  captureRangeAnchor(agentId: string): RangeAnchorResult;
  summarizeWindow(agentId: string, clearSamples?: boolean): ReplayAgentSummary | null;
  stopAndSummarize(): Record<string, ReplayAgentSummary>;
}

declare global {
  interface Window {
    __kikiReplaySampler?: ReplaySamplerApi;
  }
}

function createPrng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x1_0000_0000;
  };
}

function sliceDeterministic(text: string, minChunk: number, maxChunk: number, rand: () => number): string[] {
  const chunks: string[] = [];
  let offset = 0;
  while (offset < text.length) {
    const rawSize = minChunk + Math.floor(rand() * (maxChunk - minChunk + 1));
    let end = Math.min(text.length, offset + rawSize);
    if (end < text.length && /[\uD800-\uDBFF]/u.test(text[end - 1]!)) {
      end += 1;
    }
    chunks.push(text.slice(offset, end));
    offset = end;
  }
  return chunks;
}

function buildSanitizedPayloads(): ReplayPayloads {
  const cjkUnit = '时间线排布稳定性回归样本段落：当侧栏展开或收起、检视面板切换、视口宽度变化或页面缩放调整时，读者正在阅读的段落文本锚点应当保持在稳定视口纵坐标位置，既不跳回顶部也不回落到底部。';
  const longSingleParagraph = Array.from({ length: 18 }, (_, i) => `第${i + 1}段：${cjkUnit}`).join(' ');
  const longThinking = Array.from(
    { length: 360 },
    (_, i) => `思考步骤 ${i + 1}：核对流式增量前缀单调性、JSON字节边界阈值与展开区域锚点稳定度（sample-token-${i}）。\n`,
  ).join('');
  const longToolInputText = JSON.stringify({
    command: 'verify-timeline-streaming',
    entries: Array.from({ length: 80 }, (_, i) => ({
      id: `item-${i}`,
      note: `Synthetic streaming tool argument payload segment ${i} crossing the 1 KiB threshold cleanly.`,
    })),
  });
  const longToolOutput = Array.from({ length: 40 }, (_, i) => `output line ${i + 1}: ok`).join('\n');
  const longCjkProse = Array.from(
    { length: 240 },
    (_, i) => `流式中文正文输出行 ${i + 1}：本段用于覆盖十六千字节以上的中文编码边界，验证展开思考与连续增量吐字期间不出现内容回缩或错误码四零九二二。\n\n`,
  ).join('');
  const subagentProse = Array.from(
    { length: 240 },
    (_, i) => `Subagent streaming analysis row ${i + 1}: verifying per-agent transcript isolation, smooth follow at bottom, and zero shrink rollback across 16 KiB boundaries.\n\n`,
  ).join('');
  const subagentTools = [
    { name: 'Read', inputText: JSON.stringify({ path: 'example/module-a.ts', lines: '1-200', detail: 'x'.repeat(1400) }), output: 'Read completed (200 lines).' },
    { name: 'Grep', inputText: JSON.stringify({ query: 'timelineViewport', scope: 'example/src', extra: 'y'.repeat(1400) }), output: 'Matched 12 occurrences.' },
  ];
  return {
    longSingleParagraph,
    longThinking,
    longToolName: 'RunCheck',
    longToolInputText,
    longToolOutput,
    longCjkProse,
    subagentProse,
    subagentTools,
  };
}

async function foldWireSnapshot(wirePath: string) {
  const store = new AgentTranscript('extract');
  const adapter = new TranscriptWireAdapter('extract');
  const reducer = new TranscriptFactReducer(store);
  await streamLogicalWireRecordsAwaited(wirePath, {
    onRecord: (rec) => {
      reducer.apply(adapter.add(rec as WireRecord));
    },
  });
  reducer.apply(adapter.finish());
  return store.snapshot();
}

async function extractExternalPayloads(opts: CliOptions): Promise<ReplayPayloads> {
  assert.ok(opts.sessionsRoot && opts.mainSession, '--sessions-root requires --main-session');
  const mainWire = join(opts.sessionsRoot, opts.mainSession, 'agents/main/wire.jsonl');
  const subWire = join(opts.sessionsRoot, opts.mainSession, `agents/${opts.subagentId}/wire.jsonl`);
  const thinkWire = opts.thinkingSession
    ? join(opts.sessionsRoot, opts.thinkingSession, `agents/${opts.thinkingAgentId ?? 'main'}/wire.jsonl`)
    : mainWire;
  const cjkWire = opts.cjkSession
    ? join(opts.sessionsRoot, opts.cjkSession, 'agents/main/wire.jsonl')
    : mainWire;

  assert.ok(existsSync(mainWire), `Missing main wire.jsonl: ${mainWire}`);
  assert.ok(existsSync(thinkWire), `Missing thinking wire.jsonl: ${thinkWire}`);
  assert.ok(existsSync(cjkWire), `Missing CJK wire.jsonl: ${cjkWire}`);

  const thinkSnap = await foldWireSnapshot(thinkWire);
  let longThinking = '';
  let longToolName = 'Write';
  let longToolInputText = '';
  let longToolOutput = '';
  for (const item of thinkSnap.items) {
    if (item.kind !== 'turn') continue;
    for (const st of item.steps) {
      for (const fr of st.frames) {
        if (fr.kind === 'thinking' && (fr.text?.length ?? 0) > longThinking.length) {
          longThinking = fr.text ?? '';
        } else if (fr.kind === 'tool') {
          const inp = typeof fr.inputText === 'string' && fr.inputText.length > 0
            ? fr.inputText
            : JSON.stringify(fr.input ?? {});
          if (inp.length > longToolInputText.length) {
            longToolName = fr.name || 'Write';
            longToolInputText = inp;
            longToolOutput = typeof fr.output === 'string' ? fr.output : JSON.stringify(fr.output ?? '');
          }
        }
      }
    }
  }

  const cjkSnap = cjkWire === thinkWire ? thinkSnap : await foldWireSnapshot(cjkWire);
  let longCjkProse = '';
  for (const item of cjkSnap.items) {
    if (item.kind !== 'turn') continue;
    for (const st of item.steps) {
      for (const fr of st.frames) {
        if (fr.kind === 'text' && fr.role === 'assistant' && (fr.text?.length ?? 0) > longCjkProse.length) {
          longCjkProse = fr.text ?? '';
        }
      }
    }
  }

  assert.ok(existsSync(subWire), `Missing subagent wire.jsonl: ${subWire}`);
  const subSnap = await foldWireSnapshot(subWire);
  let subagentProse = '';
  const subagentTools: Array<{ name: string; inputText: string; output: string }> = [];
  for (const item of subSnap.items) {
    if (item.kind !== 'turn') continue;
    for (const st of item.steps) {
      for (const fr of st.frames) {
        if (fr.kind === 'text' && fr.role === 'assistant' && (fr.text?.length ?? 0) > subagentProse.length) {
          subagentProse = fr.text ?? '';
        } else if (fr.kind === 'tool' && subagentTools.length < 4) {
          const inp = typeof fr.inputText === 'string' && fr.inputText.length > 0
            ? fr.inputText
            : JSON.stringify(fr.input ?? {});
          const out = typeof fr.output === 'string' ? fr.output : JSON.stringify(fr.output ?? '');
          if (out.length > 200 || inp.length > 100) {
            subagentTools.push({
              name: fr.name || 'Read',
              inputText: inp.slice(0, 24_000),
              output: out.slice(0, 24_000),
            });
          }
        }
      }
    }
  }

  assert.ok(longThinking.length >= 2_000, `External wire lacks >=2000-char thinking payload (${longThinking.length})`);
  assert.ok(longToolInputText.length >= 200, `External wire lacks tool payload (${longToolInputText.length})`);
  assert.ok(longCjkProse.length >= 2_000, `External wire lacks >=2000-char prose payload (${longCjkProse.length})`);
  assert.ok(subagentProse.length >= 2_000, `External wire lacks >=2000-char subagent prose (${subagentProse.length})`);

  const longSingleParagraph = longCjkProse
    .split(/\n+/)
    .map((line) => line.replace(/^#+\s*/, '').trim())
    .filter((line) => line.length >= 30 && !line.startsWith('|'))
    .slice(0, 12)
    .join(' ');
  assert.ok(longSingleParagraph.length >= 600, `External wire lacks tall single-paragraph corpus (${longSingleParagraph.length})`);

  return {
    longSingleParagraph,
    longThinking: longThinking.slice(0, 36_000),
    longToolName,
    longToolInputText: longToolInputText.slice(0, 28_000),
    longToolOutput: longToolOutput.slice(0, 12_000),
    longCjkProse: longCjkProse.slice(0, 36_000),
    subagentProse: subagentProse.slice(0, 36_000),
    subagentTools,
  };
}

async function seedSyntheticMainWire(destPath: string): Promise<number> {
  const out = createWriteStream(destPath, { encoding: 'utf8' });
  const baseTime = Date.UTC(2026, 0, 1, 0, 0, 0);
  const writeRecord = (record: Record<string, unknown>) => {
    out.write(`${JSON.stringify(record)}\n`);
  };
  writeRecord({ type: 'metadata', protocol_version: '1.6', created_at: baseTime });

  const turnCount = 14;
  for (let turnId = 0; turnId < turnCount; turnId += 1) {
    const t = baseTime + (turnId + 1) * 1000;
    const stepUuid = `seed-step-${turnId}`;
    writeRecord({
      type: 'turn.prompt',
      turnId,
      promptId: `seed-prompt-${turnId}`,
      origin: { kind: 'user' },
      input: [{ type: 'text', text: `Synthetic history turn ${turnId + 1}: prepare timeline anchor baseline.` }],
      time: t,
    });
    writeRecord({
      type: 'context.append_loop_event',
      event: { type: 'step.begin', turnId, step: 1, uuid: stepUuid },
      time: t + 10,
    });
    const body = Array.from(
      { length: 5 },
      (_, p) => `Turn ${turnId + 1} paragraph ${p + 1}: deterministic timeline content used to verify scroll height, virtualized measurements, and cross-width anchor stability without any real user data.`,
    ).join('\n\n');
    writeRecord({
      type: 'context.append_message',
      message: { id: `seed-asst-${turnId}`, role: 'assistant', content: [{ type: 'text', text: body }], toolCalls: [] },
      time: t + 20,
    });
    writeRecord({
      type: 'context.append_loop_event',
      event: { type: 'step.end', turnId, step: 1, uuid: stepUuid, finishReason: 'stop' },
      time: t + 30,
    });
    writeRecord({ type: 'turn.ended', turnId, reason: 'completed', time: t + 40 });
  }

  await new Promise<void>((res, rej) => {
    out.end();
    out.on('finish', res);
    out.on('error', rej);
  });
  return turnCount - 1;
}

async function copyExternalWirePrefix(
  srcPath: string,
  destPath: string,
  workspaceId: string,
  subagentId: string,
): Promise<number> {
  const out = createWriteStream(destPath, { encoding: 'utf8' });
  let lastTurnId = 0;
  let stopped = false;

  await streamLogicalWireRecordsAwaited(srcPath, {
    onRecord: async (rec) => {
      if (stopped) return;
      let obj = rec as Record<string, unknown>;
      if (obj['type'] === 'turn.prompt' && typeof obj['turnId'] === 'number' && obj['turnId'] > lastTurnId) {
        lastTurnId = obj['turnId'];
      }
      if (obj['type'] === 'metadata') {
        obj = { ...obj, workspaceId };
      } else if (obj['type'] === 'runtime.set_binding') {
        const binding = obj['binding'] as Record<string, unknown> | undefined;
        if (binding === undefined) return;
        obj = { ...obj, binding: { ...binding, workspaceId } };
      } else if (obj['type'] === 'profile.bind') {
        obj = {
          type: 'profile.bind',
          modelAlias: 'example/model',
          thinkingEffort: 'high',
          profileName: 'agent',
          time: obj['time'] ?? 1_010,
        };
      } else if (typeof obj['type'] === 'string' && obj['type'].startsWith('swarm_mode.')) {
        return;
      }
      if (!out.write(`${JSON.stringify(obj)}\n`)) {
        await new Promise<void>((r) => out.once('drain', r));
      }
      if (obj['type'] === 'subagent.spawned' && obj['subagentId'] === subagentId) {
        stopped = true;
      }
    },
  });

  await new Promise<void>((res, rej) => {
    out.end();
    out.on('finish', res);
    out.on('error', rej);
  });
  return lastTurnId;
}

function hookReplayOnlyBus(agentHandle: AgentHandle): ReplayEmitter {
  const bus = agentHandle.accessor.get(IEventBus);
  const listeners = new Set<(event: Event2) => void>();
  const origSubscribe = bus.subscribe.bind(bus);

  const wrappedSubscribe: typeof bus.subscribe = (...args: unknown[]) => {
    const sub = Reflect.apply(origSubscribe, bus, args) as { dispose: () => void };
    const first = args[0];
    if (args.length === 1 && typeof first === 'function') {
      const fn = first as (event: Event2) => void;
      listeners.add(fn);
      return {
        dispose() {
          listeners.delete(fn);
          sub.dispose();
        },
      };
    }
    return sub;
  };
  bus.subscribe = wrappedSubscribe;

  return {
    emit(event: ReplayBusEvent) {
      const syntheticEvent = Object.assign(
        { serialize: () => event },
        event,
      ) as Event2;
      for (const listener of [...listeners]) {
        listener(syntheticEvent);
      }
    },
    subscriberCount() {
      return listeners.size;
    },
  };
}

async function installReplayPageSampler(page: Page): Promise<void> {
  await page.addInitScript(`(() => {
    const samplers = new Map();
    function getScroll(agentId) {
      return document.querySelector('[data-agent-workspace-target="' + agentId + '"] [data-transcript-scroll]');
    }
    function sampleOne(state) {
      const el = getScroll(state.agentId);
      if (!el || el.clientHeight <= 0) return;
      const top = el.scrollTop;
      const sh = el.scrollHeight;
      const ch = el.clientHeight;
      const cw = el.clientWidth;
      const distEnd = Math.max(0, sh - ch - top);
      const zoom = Number.parseFloat(getComputedStyle(document.documentElement).zoom || '1') || 1;
      const viewportTop = el.getBoundingClientRect().top;
      let anchorY = null;
      if (state.rangeNode && state.rangeNode.isConnected) {
        try {
          const r = document.createRange();
          const safeOffset = Math.min(state.rangeOffset, Math.max(0, state.rangeNode.length - 1));
          r.setStart(state.rangeNode, safeOffset);
          r.setEnd(state.rangeNode, Math.min(state.rangeNode.length, safeOffset + 1));
          anchorY = (r.getBoundingClientRect().top - viewportTop) / zoom;
        } catch (err) {
          state.rangeErrors += 1;
          state.lastRangeError = err instanceof Error ? err.message : String(err);
        }
      } else if (state.anchorSelector) {
        const node = el.querySelector(state.anchorSelector);
        if (node) anchorY = (node.getBoundingClientRect().top - viewportTop) / zoom;
      }
      const focusNode = state.focusSelector ? el.querySelector(state.focusSelector) : null;
      const focusHeight = focusNode ? focusNode.getBoundingClientRect().height / zoom : null;
      const focusTextLen = focusNode ? (focusNode.textContent || '').length : null;
      const textLen = (el.textContent || '').length;
      const activeBlocks = [...el.querySelectorAll('[data-block-id]')].slice(-4).map((n) => n.getAttribute('data-block-id') + ':' + (n.textContent || '').length);
      state.samples.push({ t: performance.now(), top, sh, ch, cw, distEnd, anchorY, textLen, focusHeight, focusTextLen, activeBlocks });
    }
    function summarizeState(st, baselineOverride) {
      const samples = st.samples;
      let scrollTopReversals = 0;
      let prevSign = 0;
      let shrinkEvents = 0;
      let maxShrinkDrop = 0;
      let textShrinkEvents = 0;
      let maxTextShrinkDrop = 0;
      let focusShrinkEvents = 0;
      let focusMaxShrinkDrop = 0;
      let focusTextShrinkEvents = 0;
      let focusMaxTextShrinkDrop = 0;
      const textShrinkSamples = [];
      const shrinkSamples = [];
      let maxDistEndPx = 0;
      let baselineY = baselineOverride !== undefined ? baselineOverride : null;
      let settledY = null;
      let maxAbsAnchorDriftPx = null;
      let steadyAnchorResidualPx = null;
      let finalFocusTextLen = null;
      for (let i = 0; i < samples.length; i += 1) {
        const cur = samples[i];
        if (cur.distEnd > maxDistEndPx) maxDistEndPx = cur.distEnd;
        if (cur.focusTextLen !== null) finalFocusTextLen = cur.focusTextLen;
        if (cur.anchorY !== null) {
          if (baselineY === null) baselineY = cur.anchorY;
          settledY = cur.anchorY;
          const absDrift = Math.abs(cur.anchorY - baselineY);
          if (maxAbsAnchorDriftPx === null || absDrift > maxAbsAnchorDriftPx) maxAbsAnchorDriftPx = absDrift;
          steadyAnchorResidualPx = absDrift;
        }
        if (i > 0) {
          const prev = samples[i - 1];
          const dTop = cur.top - prev.top;
          if (Math.abs(dTop) >= 8) {
            const sign = dTop > 0 ? 1 : -1;
            if (prevSign !== 0 && sign !== prevSign) scrollTopReversals += 1;
            prevSign = sign;
          }
          if (cur.textLen < prev.textLen - 500) {
            textShrinkEvents += 1;
            maxTextShrinkDrop = Math.max(maxTextShrinkDrop, prev.textLen - cur.textLen);
            if (textShrinkSamples.length < 5) {
              textShrinkSamples.push({
                i,
                prevTextLen: prev.textLen,
                curTextLen: cur.textLen,
                prevSh: Math.round(prev.sh),
                curSh: Math.round(cur.sh),
                activeBlocks: cur.activeBlocks,
              });
            }
          }
          if (cur.sh < prev.sh - 200) {
            shrinkEvents += 1;
            maxShrinkDrop = Math.max(maxShrinkDrop, prev.sh - cur.sh);
            if (shrinkSamples.length < 5) {
              shrinkSamples.push({
                i,
                prevSh: Math.round(prev.sh),
                curSh: Math.round(cur.sh),
                drop: Math.round(prev.sh - cur.sh),
                prevCw: Math.round(prev.cw),
                curCw: Math.round(cur.cw),
                prevTextLen: prev.textLen,
                curTextLen: cur.textLen,
                activeBlocks: cur.activeBlocks,
              });
            }
          }
          if (prev.focusHeight !== null && cur.focusHeight !== null && cur.focusHeight < prev.focusHeight - 40) {
            focusShrinkEvents += 1;
            focusMaxShrinkDrop = Math.max(focusMaxShrinkDrop, prev.focusHeight - cur.focusHeight);
          }
          if (prev.focusTextLen !== null && cur.focusTextLen !== null && cur.focusTextLen < prev.focusTextLen - 200) {
            focusTextShrinkEvents += 1;
            focusMaxTextShrinkDrop = Math.max(focusMaxTextShrinkDrop, prev.focusTextLen - cur.focusTextLen);
          }
        }
      }
      return {
        sampleCount: samples.length,
        baselineY,
        settledY,
        maxAbsAnchorDriftPx,
        steadyAnchorResidualPx,
        scrollTopReversals,
        maxDistEndPx: Math.round(maxDistEndPx),
        finalDistEndPx: samples.length > 0 ? Math.round(samples[samples.length - 1].distEnd) : null,
        finalScrollTop: samples.length > 0 ? Math.round(samples[samples.length - 1].top) : null,
        shrinkEvents,
        maxShrinkDrop: Math.round(maxShrinkDrop),
        textShrinkEvents,
        maxTextShrinkDrop: Math.round(maxTextShrinkDrop),
        focusShrinkEvents,
        focusMaxShrinkDrop: Math.round(focusMaxShrinkDrop),
        focusTextShrinkEvents,
        focusMaxTextShrinkDrop: Math.round(focusMaxTextShrinkDrop),
        finalFocusTextLen,
        textShrinkSamples,
        shrinkSamples,
        rangeErrors: st.rangeErrors,
        lastRangeError: st.lastRangeError,
      };
    }
    function tick() {
      for (const st of samplers.values()) {
        if (st.active) sampleOne(st);
      }
      requestAnimationFrame(tick);
    }
    requestAnimationFrame(tick);

    window.__kikiReplaySampler = {
      lockMidParagraph(agentId, minHeight) {
        const el = getScroll(agentId);
        if (!el) return { ok: false, reason: 'no_scroll' };
        const paras = [...el.querySelectorAll('.kiki-md p')];
        let best = null;
        for (const p of paras) {
          const h = p.getBoundingClientRect().height;
          if (h >= (minHeight || 300) && (!best || h > best.getBoundingClientRect().height)) {
            best = p;
          }
        }
        if (!best) return { ok: false, reason: 'no_tall_paragraph' };
        const pRect = best.getBoundingClientRect();
        const sRect = el.getBoundingClientRect();
        const targetOffsetInP = pRect.height * 0.45;
        el.scrollTop = Math.max(0, el.scrollTop + (pRect.top - sRect.top) + targetOffsetInP);
        el.dispatchEvent(new Event('scroll'));
        return { ok: true, height: pRect.height, scrollTop: el.scrollTop };
      },
      start(agentIds, anchorSelector, focusSelector) {
        samplers.clear();
        for (const agentId of agentIds) {
          samplers.set(agentId, {
            agentId,
            active: true,
            anchorSelector: anchorSelector || null,
            focusSelector: focusSelector || null,
            rangeNode: null,
            rangeOffset: 0,
            baselineY: null,
            rangeErrors: 0,
            lastRangeError: null,
            samples: [],
          });
        }
      },
      reset(agentId) {
        const st = samplers.get(agentId);
        if (st) {
          st.samples = [];
          st.rangeErrors = 0;
          st.lastRangeError = null;
        }
      },
      captureRangeAnchor(agentId) {
        const st = samplers.get(agentId);
        const el = getScroll(agentId);
        if (!st || !el) return { ok: false };
        const zoom = Number.parseFloat(getComputedStyle(document.documentElement).zoom || '1') || 1;
        const vTop = el.getBoundingClientRect().top;
        const targetY = vTop + 24 * zoom;
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        const range = document.createRange();
        let node = walker.nextNode();
        while (node) {
          if (node.nodeValue && node.nodeValue.trim().length > 20) {
            range.selectNodeContents(node);
            const r = range.getBoundingClientRect();
            if (r.top <= targetY && r.bottom >= targetY) {
              const len = node.nodeValue.length;
              let bestOff = 0;
              let bestDist = Infinity;
              let bestTop = r.top;
              for (let i = 0; i < len; i += 1) {
                range.setStart(node, i);
                range.setEnd(node, Math.min(len, i + 1));
                const cr = range.getBoundingClientRect();
                if (cr.height <= 0) continue;
                const d = Math.abs(cr.top - targetY);
                if (d < bestDist - 0.5) {
                  bestDist = d;
                  bestOff = i;
                  bestTop = cr.top;
                }
              }
              st.rangeNode = node;
              st.rangeOffset = bestOff;
              st.baselineY = (bestTop - vTop) / zoom;
              return { ok: true, offset: bestOff };
            }
          }
          node = walker.nextNode();
        }
        return { ok: false };
      },
      summarizeWindow(agentId, clearSamples) {
        const st = samplers.get(agentId);
        if (!st) return null;
        const summary = summarizeState(st, st.baselineY !== null ? st.baselineY : undefined);
        if (clearSamples) {
          st.samples = [];
        }
        return summary;
      },
      stopAndSummarize() {
        const out = {};
        for (const [agentId, st] of samplers.entries()) {
          st.active = false;
          out[agentId] = summarizeState(st, st.baselineY !== null ? st.baselineY : undefined);
        }
        return out;
      },
    };
  })();`);
}

async function wait(ms: number): Promise<void> {
  await new Promise<void>((r) => setTimeout(r, ms));
}

async function main(): Promise<void> {
  const opts = parseCliArgs(process.argv.slice(2));
  const payloads = opts.sessionsRoot
    ? await extractExternalPayloads(opts)
    : buildSanitizedPayloads();
  const zeroProof: ZeroRequestCounters = {
    provider_attempts: 0,
    prompt_admissions: 0,
    external_egress: 0,
    violations: [],
  };

  const providerStub: HttpServer = createHttpServer((req, res) => {
    zeroProof.provider_attempts += 1;
    zeroProof.violations.push(`provider_attempt:${req.method}:${req.url}`);
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'ZERO_LLM_REPLAY_FORBIDDEN' }));
  });
  await new Promise<void>((r) => providerStub.listen(0, '127.0.0.1', r));
  const providerAddr = providerStub.address();
  assert.ok(providerAddr && typeof providerAddr !== 'string', 'Provider stub did not bind a TCP port');
  const providerPort = providerAddr.port;

  const tempHome = await mkdtemp(join(tmpdir(), 'kiki-timeline-e2e-'));
  const tempCwd = join(tempHome, 'workspace');
  await mkdir(tempCwd, { recursive: true });
  await writeFile(
    join(tempHome, 'config.toml'),
    [
      '[search]',
      'enabled = false',
      '[cron]',
      'manualTick = true',
      '[plugins]',
      'enabled = false',
      '[providers.example]',
      'type = "openai"',
      `base_url = "http://127.0.0.1:${providerPort}/v1"`,
      'api_key = "YOUR_API_KEY"',
      '[models."example/model"]',
      'provider = "example"',
      'model = "example-model"',
      'max_context_size = 200000',
      '',
    ].join('\n'),
  );

  let sessionId = '';
  let workspaceId = '';
  const bootstrap = await startServer({
    hostIdentity: TEST_HOST_IDENTITY,
    host: '127.0.0.1',
    port: 0,
    homeDir: tempHome,
    logLevel: 'silent',
  });
  try {
    const res = await fetch(`http://127.0.0.1:${bootstrap.port}/api/sessions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${bootstrap.localOwnerToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ metadata: { cwd: tempCwd } }),
    });
    const created = (await res.json()) as { code: number; data: { id: string; workspace_id: string } };
    assert.equal(created.code, 0, 'Bootstrap session creation failed');
    sessionId = created.data.id;
    workspaceId = created.data.workspace_id;
    const live = getLiveSessionById(bootstrap.core.accessor, sessionId);
    assert.ok(live, 'Bootstrap live session missing');
    const meta = live.accessor.get(ISessionMetadata);
    const current = await meta.read();
    await meta.update({
      agents: {
        ...(current.agents ?? {}),
        [opts.subagentId]: {
          type: 'sub',
          parentAgentId: 'main',
          model: 'example/model',
          executor: 'native',
        },
      },
    });
  } finally {
    await bootstrap.close();
  }

  const destSessionDir = join(tempHome, 'sessions', workspaceId, sessionId);
  await mkdir(join(destSessionDir, 'agents/main'), { recursive: true });
  const mainWirePath = join(destSessionDir, 'agents/main/wire.jsonl');
  const lastTurnId = opts.sessionsRoot && opts.mainSession
    ? await copyExternalWirePrefix(
        join(opts.sessionsRoot, opts.mainSession, 'agents/main/wire.jsonl'),
        mainWirePath,
        workspaceId,
        opts.subagentId,
      )
    : await seedSyntheticMainWire(mainWirePath);

  const server: RunningServer = await startServer({
    hostIdentity: TEST_HOST_IDENTITY,
    host: '127.0.0.1',
    port: 0,
    homeDir: tempHome,
    logLevel: 'silent',
  });
  const serverUrl = `http://127.0.0.1:${server.port}`;

  const rpc40922: string[] = [];
  server.app.server.on('request', (req, res) => {
    const url = req.url ?? '';
    if (req.method === 'POST' && /\/prompts(?:$|\?|\/)/.test(url)) {
      zeroProof.prompt_admissions += 1;
      zeroProof.violations.push(`http_prompt:${url}`);
    }
    if (url.startsWith('/api/')) {
      const chunks: Buffer[] = [];
      const origWrite = res.write.bind(res);
      const origEnd = res.end.bind(res);
      res.write = ((chunk: unknown, ...rest: unknown[]) => {
        if (typeof chunk === 'string') chunks.push(Buffer.from(chunk));
        else if (Buffer.isBuffer(chunk)) chunks.push(chunk);
        else if (chunk instanceof Uint8Array) chunks.push(Buffer.from(chunk));
        return Reflect.apply(origWrite, res, [chunk, ...rest]) as boolean;
      }) as typeof res.write;
      res.end = ((chunk?: unknown, ...rest: unknown[]) => {
        if (typeof chunk === 'string') chunks.push(Buffer.from(chunk));
        else if (Buffer.isBuffer(chunk)) chunks.push(chunk);
        else if (chunk instanceof Uint8Array) chunks.push(Buffer.from(chunk));
        if (chunks.length > 0 && Buffer.concat(chunks).toString('utf8').includes('"code":40922')) {
          rpc40922.push(url);
        }
        return Reflect.apply(origEnd, res, chunk === undefined ? rest : [chunk, ...rest]) as typeof res;
      }) as typeof res.end;
    }
  });

  const sessionManager = server.core.accessor.get(ISessionManager);
  const liveSession = await sessionManager.resume(sessionId);
  assert.ok(liveSession, 'Failed to resume isolated session');
  const lifecycle = liveSession.accessor.get(IAgentLifecycleService);
  const mainHandle = lifecycle.get('main') ?? await lifecycle.create({ agentId: 'main' });
  const subHandle = lifecycle.get(opts.subagentId) ?? await lifecycle.create({
    agentId: opts.subagentId,
    delegator: { kind: 'agent', agentId: 'main' },
  });
  const mainEmitter = hookReplayOnlyBus(mainHandle);
  const subEmitter = hookReplayOnlyBus(subHandle);

  process.env['KIKI_SERVER_URL'] = serverUrl;
  const vite = await createViteServer({
    root: GUI_ROOT,
    configFile: join(GUI_ROOT, 'vite.config.ts'),
    server: { host: '127.0.0.1', port: 0, strictPort: false },
    logLevel: 'warn',
  });
  await vite.listen();
  const viteAddr = vite.httpServer?.address();
  assert.ok(viteAddr && typeof viteAddr !== 'string', 'Vite dev server did not bind a TCP port');
  const guiUrl = `http://127.0.0.1:${viteAddr.port}`;

  const browser = await chromium.launch({ args: ['--no-proxy-server'] });
  const context = await browser.newContext({ viewport: { width: 1440, height: 960 }, reducedMotion: 'reduce' });
  const page = await context.newPage();

  const pageErrors: string[] = [];
  const harnessErrors: string[] = [];
  const cleanupErrors: string[] = [];
  const viewErrors: Array<{ code?: unknown; msg?: string }> = [];
  const wsResets: Array<{ agentId?: string; t: number }> = [];
  let isClosing = false;

  await page.route('**/*', async (route) => {
    const reqUrl = new URL(route.request().url());
    if (reqUrl.hostname !== '127.0.0.1' && reqUrl.hostname !== 'localhost') {
      zeroProof.external_egress += 1;
      zeroProof.violations.push(`external_egress:${route.request().url()}`);
      await route.abort('blockedbyclient');
      return;
    }
    if (route.request().method() === 'POST' && /\/api\/klient\/call/.test(reqUrl.pathname)) {
      const bodyText = route.request().postData() ?? '';
      if (/"method"\s*:\s*"(?:prompt|submit|executeTool|runTool)"/.test(bodyText)) {
        zeroProof.prompt_admissions += 1;
        zeroProof.violations.push(`klient_call:${bodyText.slice(0, 120)}`);
      }
    }
    await route.continue();
  });

  page.on('pageerror', (err) => pageErrors.push(err.message));
  page.on('websocket', (ws) => {
    ws.on('framereceived', ({ payload }) => {
      if (typeof payload !== 'string') return;
      try {
        const f = JSON.parse(payload) as {
          type?: string;
          code?: unknown;
          msg?: string;
          data?: { type?: string; event?: { type?: string; agent_id?: string; agentId?: string } };
        };
        if (f.type === 'view_error') viewErrors.push({ code: f.code, msg: f.msg });
        if (f.type === 'view_signal' && f.data?.type === 'transcript' && f.data.event?.type === 'transcript.reset') {
          wsResets.push({ agentId: f.data.event.agent_id ?? f.data.event.agentId, t: Date.now() });
        }
      } catch (err) {
        harnessErrors.push(`ws_frame_json_error: ${err instanceof Error ? err.message : String(err)}`);
      }
    });
  });

  await installTimelineMonitor(page);
  await installReplayPageSampler(page);
  await page.addInitScript(() => { localStorage.setItem('kiki.locale', 'zh'); });

  let streamingActive = false;
  try {
    await page.goto(
      `${guiUrl}/s/${sessionId}?server=${encodeURIComponent(serverUrl)}&token=${encodeURIComponent(server.localOwnerToken)}`,
      { timeout: 60_000 },
    );
    await page.locator('[data-agent-workspace-target="main"] [data-transcript-scroll]').waitFor({ timeout: 30_000 });
    await page.locator('[data-agent-workspace-target="main"] [data-block-id]').first().waitFor({ timeout: 30_000 });
    await wait(900);
    await drainTimeline(page);

    // Scenario 1: sidebar / inspector / viewport width / 1.15x zoom reflow mid-paragraph
    await labelTimeline(page, 'scenario1-sidebar-reflow');
    const s1TurnId = lastTurnId + 1;
    mainEmitter.emit({ type: 'turn.started', turnId: s1TurnId, promptId: 'e2e-s1', origin: { kind: 'user' }, time: Date.now() });
    mainEmitter.emit({ type: 'turn.step.started', turnId: s1TurnId, step: 1, stepId: `t${s1TurnId}.1`, time: Date.now() });
    mainEmitter.emit({
      type: 'assistant.delta',
      turnId: s1TurnId,
      step: 1,
      stepId: `t${s1TurnId}.1`,
      partId: `s1-para-${s1TurnId}`,
      delta: `${payloads.longSingleParagraph}\n\n${payloads.longCjkProse.slice(0, 1500)}`,
      time: Date.now(),
    });
    mainEmitter.emit({ type: 'turn.step.completed', turnId: s1TurnId, step: 1, stepId: `t${s1TurnId}.1`, finishReason: 'stop', time: Date.now() });
    mainEmitter.emit({ type: 'turn.ended', turnId: s1TurnId, reason: 'completed', time: Date.now() });
    await wait(450);

    await page.evaluate(() => {
      const s = document.querySelector<HTMLElement>('[data-agent-workspace-target="main"] [data-transcript-scroll]');
      if (s) { s.scrollTop = s.scrollHeight; s.dispatchEvent(new Event('scroll')); }
    });
    await wait(200);
    let locked: LockParaResult = { ok: false, reason: 'not_started' };
    for (let step = 0; step < 8; step += 1) {
      locked = await page.evaluate(() => {
        const sampler = window.__kikiReplaySampler;
        if (!sampler) throw new Error('Replay sampler missing');
        return sampler.lockMidParagraph('main', 300);
      });
      if (locked.ok) break;
      await page.evaluate(() => {
        const s = document.querySelector<HTMLElement>('[data-agent-workspace-target="main"] [data-transcript-scroll]');
        if (s) { s.scrollTop = Math.max(0, s.scrollTop - 360); s.dispatchEvent(new Event('scroll')); }
      });
      await wait(120);
    }
    assert.equal(locked.ok, true, `Scenario 1 failed to lock mid-paragraph: ${JSON.stringify(locked)}`);
    await wait(300);
    const rangeAnchor = await page.evaluate(() => {
      const sampler = window.__kikiReplaySampler;
      if (!sampler) throw new Error('Replay sampler missing');
      sampler.start(['main']);
      return sampler.captureRangeAnchor('main');
    });
    assert.equal(rangeAnchor.ok, true, `Scenario 1 failed to capture text range anchor: ${JSON.stringify(rangeAnchor)}`);
    await drainTimeline(page);

    const clickRequired = async (selector: string, label: string) => {
      const btn = page.locator(selector).first();
      const count = await btn.count();
      assert.ok(count > 0, `Required control missing for ${label}: ${selector}`);
      await btn.click();
      await wait(400);
    };
    const s1Actions: S1ActionSummary[] = [];
    const runS1Action = async (action: string, run: () => Promise<void>) => {
      await page.evaluate(() => {
        window.__kikiReplaySampler?.summarizeWindow('main', true);
      });
      await run();
      const win = await page.evaluate(() => {
        const sampler = window.__kikiReplaySampler;
        if (!sampler) throw new Error('Replay sampler missing');
        return sampler.summarizeWindow('main', false);
      });
      assert.ok(win !== null, `Scenario 1 missing window summary for ${action}`);
      s1Actions.push({
        action,
        sampleCount: win.sampleCount,
        baselineY: win.baselineY,
        settledY: win.settledY,
        steadyDriftPx: win.steadyAnchorResidualPx,
        maxAbsDriftPx: win.maxAbsAnchorDriftPx,
        scrollTopReversals: win.scrollTopReversals,
        finalScrollTop: win.finalScrollTop,
      });
    };

    await runS1Action('collapse-sidebar', async () => {
      await clickRequired('[data-sidebar-toggle]', 'collapse sidebar');
    });
    if (opts.shotsDir) {
      await mkdir(opts.shotsDir, { recursive: true });
      await page.screenshot({ path: join(opts.shotsDir, 's1-collapsed.png') });
    }
    await runS1Action('expand-sidebar', async () => {
      await clickRequired('[data-sidebar-toggle]', 'expand sidebar');
    });
    await runS1Action('toggle-rail-off', async () => {
      await clickRequired('[data-rail-toggle]', 'toggle inspector rail off');
    });
    await runS1Action('toggle-rail-on', async () => {
      await clickRequired('[data-rail-toggle]', 'toggle inspector rail on');
    });
    await runS1Action('viewport-1040', async () => {
      await page.setViewportSize({ width: 1040, height: 960 });
      await wait(350);
    });
    await runS1Action('viewport-860', async () => {
      await page.setViewportSize({ width: 860, height: 960 });
      await wait(350);
    });
    await runS1Action('viewport-1440', async () => {
      await page.setViewportSize({ width: 1440, height: 960 });
      await wait(350);
    });
    await runS1Action('zoom-1.15', async () => {
      await page.evaluate(() => { document.documentElement.style.zoom = '1.15'; });
      await wait(300);
    });
    await runS1Action('zoom-1.0', async () => {
      await page.evaluate(() => { document.documentElement.style.zoom = '1'; });
      await wait(300);
    });
    if (opts.shotsDir) {
      await page.screenshot({ path: join(opts.shotsDir, 's1-after-reflow.png') });
    }
    const s1 = await page.evaluate(() => {
      const sampler = window.__kikiReplaySampler;
      if (!sampler) throw new Error('Replay sampler missing');
      return sampler.stopAndSummarize();
    });
    const s1Integrity = await collectTimelineIntegrity(page, { requireNonEmpty: true });

    // Scenario 2: open active streaming large subagent while main stays pinned at bottom
    await labelTimeline(page, 'scenario2-streaming-subagent');
    const s2MainTurn = s1TurnId + 1;
    const subTurnId = 0;
    const spawnToolCallId = 'e2e-spawn-sub';
    const spawnTaskId = 'agent-e2esub01';
    mainEmitter.emit({ type: 'turn.started', turnId: s2MainTurn, promptId: 'e2e-s2-main', origin: { kind: 'user' }, time: Date.now() });
    mainEmitter.emit({ type: 'turn.step.started', turnId: s2MainTurn, step: 1, stepId: `t${s2MainTurn}.1`, time: Date.now() });
    mainEmitter.emit({
      type: 'tool.call.started',
      turnId: s2MainTurn,
      toolCallId: spawnToolCallId,
      name: 'AgentRun',
      args: { description: 'Synthetic streaming subagent', profile: 'explore', prompt: 'Replay streaming subagent' },
      time: Date.now(),
    });
    mainEmitter.emit({
      type: 'subagent.spawned',
      subagentId: opts.subagentId,
      parentAgentId: 'main',
      parentToolCallId: spawnToolCallId,
      taskId: spawnTaskId,
      profile: 'explore',
      description: 'Synthetic streaming subagent',
      time: Date.now(),
    });
    mainEmitter.emit({
      type: 'subagent.started',
      subagentId: opts.subagentId,
      parentAgentId: 'main',
      parentToolCallId: spawnToolCallId,
      taskId: spawnTaskId,
      time: Date.now(),
    });
    await wait(300);
    await page.evaluate(() => {
      const s = document.querySelector<HTMLElement>('[data-agent-workspace-target="main"] [data-transcript-scroll]');
      if (s) { s.scrollTop = s.scrollHeight; s.dispatchEvent(new Event('scroll')); }
    });
    const latestBtn = page.locator('[data-agent-workspace-target="main"] [data-jump-latest], [data-agent-workspace-target="main"] button:has-text("最新")').first();
    if (await latestBtn.isVisible()) {
      await latestBtn.click();
    }
    await wait(250);

    subEmitter.emit({ type: 'turn.started', turnId: subTurnId, promptId: 'e2e-s2-sub', origin: { kind: 'user' }, time: Date.now() });
    subEmitter.emit({ type: 'turn.step.started', turnId: subTurnId, step: 1, stepId: `t${subTurnId}.1`, time: Date.now() });

    const rand = createPrng(20261216);
    const subChunks = sliceDeterministic(payloads.subagentProse, 90, 220, rand);
    streamingActive = true;
    let subIdx = 0;
    const subPump = (async () => {
      for (const tool of payloads.subagentTools) {
        if (!streamingActive) break;
        const callId = `sub-tool-${tool.name}`;
        for (const chunk of sliceDeterministic(tool.inputText, 120, 260, rand)) {
          if (!streamingActive) break;
          subEmitter.emit({
            type: 'tool.call.delta',
            turnId: subTurnId,
            step: 1,
            stepId: `t${subTurnId}.1`,
            toolCallId: callId,
            name: tool.name,
            argumentsPart: chunk,
            time: Date.now(),
          });
          await wait(10);
        }
        subEmitter.emit({ type: 'tool.call.started', turnId: subTurnId, toolCallId: callId, name: tool.name, args: { bytes: tool.inputText.length }, time: Date.now() });
        subEmitter.emit({ type: 'tool.call.completed', turnId: subTurnId, toolCallId: callId, name: tool.name, output: tool.output, isError: false, time: Date.now() });
      }
      while (streamingActive && subIdx < subChunks.length) {
        subEmitter.emit({
          type: 'assistant.delta',
          turnId: subTurnId,
          step: 1,
          stepId: `t${subTurnId}.1`,
          partId: 'sub-stream-prose',
          delta: subChunks[subIdx]!,
          time: Date.now(),
        });
        subIdx += 1;
        await wait(12);
      }
    })();

    const resetsBeforeSubOpen = wsResets.filter((r) => r.agentId === 'main').length;
    await page.evaluate((subId) => {
      const sampler = window.__kikiReplaySampler;
      if (!sampler) throw new Error('Replay sampler missing');
      sampler.start(['main', subId]);
    }, opts.subagentId);

    const openSubBtn = page.locator(`[data-agent-open="${opts.subagentId}"], [data-activity-open]`).first();
    const railAgent = page.locator(`[data-rail-agent="${opts.subagentId}"]`).first();
    if (await openSubBtn.count() > 0) {
      await openSubBtn.click();
    } else if (await railAgent.count() > 0) {
      await railAgent.click();
    } else {
      throw new Error(`Scenario 2 could not locate opener for subagent ${opts.subagentId}`);
    }
    const subScroll = page.locator(`[data-agent-workspace-target="${opts.subagentId}"] [data-transcript-scroll]`).first();
    await subScroll.waitFor({ state: 'visible', timeout: 15_000 });
    const subTextBefore = await subScroll.evaluate((el) => (el.textContent ?? '').length);

    for (let i = 1; i <= 10; i += 1) {
      mainEmitter.emit({
        type: 'assistant.delta',
        turnId: s2MainTurn,
        step: 1,
        stepId: `t${s2MainTurn}.1`,
        partId: 'main-follow-probe',
        delta: `Main follow check line ${i}: stays pinned at bottom while subagent streams.\n\n`,
        time: Date.now(),
      });
      await wait(120);
    }
    await wait(450);
    const subTextAfter = await subScroll.evaluate((el) => (el.textContent ?? '').length);
    const s2DomErrors = await page.evaluate(() => {
      const bodyText = document.body.textContent ?? '';
      const subagentOutcomes = [...document.querySelectorAll<HTMLElement>('[data-subagent-outcome]')]
        .map((el) => el.getAttribute('data-subagent-outcome') ?? '');
      const hasTimedOutOutcome = subagentOutcomes.includes('timedOut');
      const hasZhTimeout = bodyText.includes('超时');
      const hasEnTimeout = bodyText.toLowerCase().includes('timed out');
      return {
        hasResyncBanner: bodyText.includes('已刷新视图') || bodyText.includes('View refreshed'),
        hasTimedOutRow: hasTimedOutOutcome || hasZhTimeout || hasEnTimeout,
        subagentOutcomes,
      };
    });
    if (opts.shotsDir) {
      await page.screenshot({ path: join(opts.shotsDir, 's2-streaming-subagent.png') });
    }
    const s2 = await page.evaluate(() => {
      const sampler = window.__kikiReplaySampler;
      if (!sampler) throw new Error('Replay sampler missing');
      return sampler.stopAndSummarize();
    });
    const mainResetsDuringSubOpen = wsResets.filter((r) => r.agentId === 'main').length - resetsBeforeSubOpen;
    streamingActive = false;
    await subPump;
    subEmitter.emit({ type: 'turn.step.completed', turnId: subTurnId, step: 1, stepId: `t${subTurnId}.1`, finishReason: 'stop', time: Date.now() });
    subEmitter.emit({ type: 'turn.ended', turnId: subTurnId, reason: 'completed', time: Date.now() });
    mainEmitter.emit({ type: 'turn.step.completed', turnId: s2MainTurn, step: 1, stepId: `t${s2MainTurn}.1`, finishReason: 'stop', time: Date.now() });
    mainEmitter.emit({ type: 'turn.ended', turnId: s2MainTurn, reason: 'completed', time: Date.now() });

    // Scenario 3: expand streaming thinking + tool + CJK prose past 1 KiB / 16 KiB thresholds
    await labelTimeline(page, 'scenario3-expanded-streaming');
    const s3Turn = s2MainTurn + 1;
    const s3ThinkPart = `s3-think-${s3Turn}`;
    mainEmitter.emit({ type: 'turn.started', turnId: s3Turn, promptId: 'e2e-s3', origin: { kind: 'user' }, time: Date.now() });
    mainEmitter.emit({ type: 'turn.step.started', turnId: s3Turn, step: 1, stepId: `t${s3Turn}.1`, time: Date.now() });
    const thinkingChunks = sliceDeterministic(payloads.longThinking, 220, 420, rand);
    for (let i = 0; i < Math.min(4, thinkingChunks.length); i += 1) {
      mainEmitter.emit({ type: 'thinking.delta', turnId: s3Turn, step: 1, stepId: `t${s3Turn}.1`, partId: s3ThinkPart, delta: thinkingChunks[i]!, time: Date.now() });
    }
    await wait(350);
    await page.evaluate(() => {
      const s = document.querySelector<HTMLElement>('[data-agent-workspace-target="main"] [data-transcript-scroll]');
      if (s) { s.scrollTop = s.scrollHeight; s.dispatchEvent(new Event('scroll')); }
    });
    await wait(200);

    const thinkToggle = page.locator('[data-agent-workspace-target="main"] [data-thinking-toggle], [data-agent-workspace-target="main"] button[aria-expanded]').last();
    await thinkToggle.waitFor({ state: 'visible', timeout: 10_000 });
    await page.evaluate(() => {
      const buttons = [...document.querySelectorAll<HTMLElement>('[data-agent-workspace-target="main"] [data-transcript-scroll] button[aria-expanded]')];
      const last = buttons.at(-1);
      if (last) {
        last.setAttribute('data-e2e-s3-think', '1');
        const row = last.closest<HTMLElement>('[data-transcript-virtual-item], [data-block-id]');
        if (row) row.setAttribute('data-e2e-s3-think-row', '1');
      }
      const sampler = window.__kikiReplaySampler;
      if (!sampler) throw new Error('Replay sampler missing');
      sampler.start(['main'], '[data-e2e-s3-think="1"]', '[data-e2e-s3-think-row="1"]');
    });
    await thinkToggle.click();
    await wait(250);
    assert.equal(await thinkToggle.getAttribute('aria-expanded'), 'true', 'Scenario 3 thinking block must remain expanded');

    let s3ThinkingChars = thinkingChunks.slice(0, 4).reduce((sum, part) => sum + part.length, 0);
    let s3ToolInputChars = 0;
    let s3ProseChars = 0;
    for (let i = 4; i < thinkingChunks.length; i += 1) {
      mainEmitter.emit({ type: 'thinking.delta', turnId: s3Turn, step: 1, stepId: `t${s3Turn}.1`, partId: s3ThinkPart, delta: thinkingChunks[i]!, time: Date.now() });
      s3ThinkingChars += thinkingChunks[i]!.length;
      await wait(8);
    }
    for (const chunk of sliceDeterministic(payloads.longToolInputText, 240, 420, rand)) {
      mainEmitter.emit({
        type: 'tool.call.delta',
        turnId: s3Turn,
        step: 1,
        stepId: `t${s3Turn}.1`,
        toolCallId: 's3-tool-1',
        name: payloads.longToolName,
        argumentsPart: chunk,
        time: Date.now(),
      });
      s3ToolInputChars += chunk.length;
      await wait(8);
    }
    mainEmitter.emit({ type: 'tool.call.started', turnId: s3Turn, toolCallId: 's3-tool-1', name: payloads.longToolName, args: { bytes: payloads.longToolInputText.length }, time: Date.now() });
    for (const chunk of sliceDeterministic(payloads.longCjkProse, 260, 480, rand)) {
      mainEmitter.emit({ type: 'assistant.delta', turnId: s3Turn, step: 1, stepId: `t${s3Turn}.1`, partId: 's3-cjk-prose', delta: chunk, time: Date.now() });
      s3ProseChars += chunk.length;
      await wait(8);
    }
    await wait(350);
    if (opts.shotsDir) {
      await page.screenshot({ path: join(opts.shotsDir, 's3-expanded-streaming.png') });
    }
    const s3 = await page.evaluate(() => {
      const sampler = window.__kikiReplaySampler;
      if (!sampler) throw new Error('Replay sampler missing');
      return sampler.stopAndSummarize();
    });
    mainEmitter.emit({ type: 'tool.call.completed', turnId: s3Turn, toolCallId: 's3-tool-1', name: payloads.longToolName, output: payloads.longToolOutput, isError: false, time: Date.now() });
    mainEmitter.emit({ type: 'turn.step.completed', turnId: s3Turn, step: 1, stepId: `t${s3Turn}.1`, finishReason: 'stop', time: Date.now() });
    mainEmitter.emit({ type: 'turn.ended', turnId: s3Turn, reason: 'completed', time: Date.now() });
    await wait(150);

    const finalIntegrity = await collectTimelineIntegrity(page, { requireNonEmpty: true });
    const postIntegrityReport = await drainTimeline(page);

    // Self-test the integrity monitor by injecting one real overlapping visible virtual row pair and confirming assertTimelineIntegrity rejects it.
    let overlapSelfTestCaught = false;
    await page.evaluate(() => {
      const scroller = document.querySelector<HTMLElement>('[data-agent-workspace-target="main"] [data-transcript-scroll]');
      if (!scroller) throw new Error('Missing main scroller for overlap self-test');
      const vRect = scroller.getBoundingClientRect();
      const rows = [...scroller.querySelectorAll<HTMLElement>('[data-transcript-virtual-item]')]
        .map((el) => ({ el, idx: Number(el.getAttribute('data-index') ?? -1), rect: el.getBoundingClientRect() }))
        .sort((a, b) => a.idx - b.idx)
        .filter((r) => r.rect.height > 1 && r.rect.bottom > vRect.top && r.rect.top < vRect.bottom);
      let pair: [HTMLElement, HTMLElement] | undefined;
      for (let i = 0; i + 1 < rows.length; i += 1) {
        if (rows[i + 1]!.idx === rows[i]!.idx + 1) {
          pair = [rows[i]!.el, rows[i + 1]!.el];
          break;
        }
      }
      if (!pair) throw new Error(`Need two consecutive visible virtual rows for overlap self-test (visible=${rows.length})`);
      pair[1].dataset['e2eOrigTransform'] = pair[1].style.transform;
      const overlapShift = Math.max(16, Math.round(pair[0].getBoundingClientRect().height / 2));
      pair[1].style.transform = `translateY(-${overlapShift}px)`;
    });
    await wait(120);
    try {
      await assertTimelineIntegrity(page, 'overlap-self-test', { frames: 2, timeoutMs: 1000 });
    } catch (err) {
      overlapSelfTestCaught = err instanceof Error && /overlap/.test(err.message);
    } finally {
      await page.evaluate(() => {
        for (const el of document.querySelectorAll<HTMLElement>('[data-e2e-orig-transform]')) {
          el.style.transform = el.dataset['e2eOrigTransform'] ?? '';
          delete el.dataset['e2eOrigTransform'];
        }
      });
      await drainTimeline(page);
    }

    const summary = {
      mode: opts.sessionsRoot ? 'external-sessions-root' : 'sanitized-deterministic',
      zeroRequestProof: zeroProof,
      pageErrors,
      harnessErrors,
      viewErrors,
      rpc40922Count: rpc40922.length,
      mainResetsDuringSubOpen,
      s1Locked: locked,
      s1RangeAnchor: rangeAnchor,
      s1Actions,
      s1: s1['main'],
      s1Integrity: { installed: s1Integrity.installed, frames: s1Integrity.frames, totals: s1Integrity.totals, failureCount: s1Integrity.failures.length, failures: s1Integrity.failures.slice(0, 4) },
      s2Main: s2['main'],
      s2Sub: s2[opts.subagentId],
      s2SubTextGrowth: { before: subTextBefore, after: subTextAfter },
      s2DomErrors,
      s3ThinkingChars,
      s3ToolInputChars,
      s3ProseChars,
      s3Main: s3['main'],
      finalIntegrity: {
        installed: finalIntegrity.installed,
        frames: finalIntegrity.frames,
        totals: finalIntegrity.totals,
        counts: postIntegrityReport.counts,
        failureCount: finalIntegrity.failures.length,
        failures: finalIntegrity.failures.slice(0, 4),
      },
      overlapSelfTestCaught,
    };
    if (opts.outFile) {
      await mkdir(dirname(opts.outFile), { recursive: true });
      await writeFile(opts.outFile, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
    }
    console.log('[timeline-streaming-replay.e2e]', JSON.stringify(summary));

    const s1Main = s1['main'];
    const s2Main = s2['main'];
    const s2Sub = s2[opts.subagentId];
    const s3Main = s3['main'];

    assert.equal(zeroProof.provider_attempts, 0, 'provider_attempts must be 0');
    assert.equal(zeroProof.prompt_admissions, 0, 'prompt_admissions must be 0');
    assert.equal(zeroProof.external_egress, 0, 'external_egress must be 0');
    assert.equal(pageErrors.length, 0, `Unexpected pageErrors: ${pageErrors.join('; ')}`);
    assert.equal(harnessErrors.length, 0, `Unexpected harnessErrors: ${harnessErrors.join('; ')}`);
    assert.equal(viewErrors.length, 0, `Unexpected viewErrors: ${JSON.stringify(viewErrors)}`);
    assert.equal(rpc40922.length, 0, `Unexpected 40922 responses: ${rpc40922.join(', ')}`);
    assert.equal(mainResetsDuringSubOpen, 0, 'Opening streaming subagent must not reset main');
    assert.equal(s2DomErrors.hasResyncBanner, false, 'Scenario 2 must not render resync banner');
    assert.equal(s2DomErrors.hasTimedOutRow, false, `Scenario 2 must not render timed out row: ${JSON.stringify(s2DomErrors)}`);

    assert.ok(s1Main && s1Main.sampleCount > 10, `Scenario 1 sampled too few frames: ${JSON.stringify(s1Main)}`);
    assert.equal(s1Main.rangeErrors, 0, `Scenario 1 range errors: ${s1Main.lastRangeError}`);
    assert.equal(s1Actions.length, 9, `Expected 9 Scenario 1 reflow actions, got ${s1Actions.length}`);
    for (const step of s1Actions) {
      assert.ok(step.sampleCount > 0, `Scenario 1 action ${step.action} sampled 0 frames`);
      assert.ok((step.finalScrollTop ?? 0) > 0, `Scenario 1 action ${step.action} jumped back to top`);
      assert.ok((step.steadyDriftPx ?? 999) <= 2, `Scenario 1 action ${step.action} steady drift too high: ${step.steadyDriftPx}`);
      assert.equal(step.scrollTopReversals, 0, `Scenario 1 action ${step.action} reversed scroll: ${step.scrollTopReversals}`);
    }
    assert.equal(s1Integrity.installed, true, 'Scenario 1 timeline monitor must be installed');
    assert.ok(s1Integrity.frames > 0, 'Scenario 1 timeline monitor must sample frames');
    assert.equal(s1Integrity.failures.length, 0, `Scenario 1 timeline integrity failures: ${JSON.stringify(s1Integrity.failures.slice(0, 4))}`);

    assert.ok(s2Main && s2Main.sampleCount > 10, `Scenario 2 main sampled too few frames: ${JSON.stringify(s2Main)}`);
    assert.equal(s2Main.scrollTopReversals, 0, 'Scenario 2 main must not reverse scroll');
    assert.equal(s2Main.shrinkEvents, 0, 'Scenario 2 main must not shrink');
    assert.ok((s2Main.finalDistEndPx ?? 999) <= 2, `Scenario 2 main lost follow: ${s2Main.finalDistEndPx}`);

    assert.ok(s2Sub && s2Sub.sampleCount > 10, `Scenario 2 subagent pane must be sampled: ${JSON.stringify(s2Sub)}`);
    assert.ok(subTextAfter > subTextBefore && subTextAfter > 2_000, `Scenario 2 subagent content did not stream: ${subTextBefore} -> ${subTextAfter}`);
    assert.equal(s2Sub.scrollTopReversals, 0, 'Scenario 2 subagent must not reverse scroll');
    assert.equal(s2Sub.shrinkEvents, 0, 'Scenario 2 subagent must not shrink');
    assert.equal(s2Sub.textShrinkEvents, 0, `Scenario 2 subagent text must not shrink (drop=${s2Sub.maxTextShrinkDrop})`);
    assert.ok((s2Sub.finalDistEndPx ?? 999) <= 2, `Scenario 2 subagent lost follow: ${s2Sub.finalDistEndPx}`);

    assert.ok(s3ThinkingChars > 16_384, `Scenario 3 thinking itself must stream >16 KiB (${s3ThinkingChars})`);
    assert.ok(s3ProseChars > 16_384, `Scenario 3 prose itself must stream >16 KiB (${s3ProseChars})`);
    assert.ok(s3Main && s3Main.sampleCount > 10, `Scenario 3 sampled too few frames: ${JSON.stringify(s3Main)}`);
    assert.equal(s3Main.rangeErrors, 0, `Scenario 3 range errors: ${s3Main.lastRangeError}`);
    assert.equal(s3Main.scrollTopReversals, 0, 'Scenario 3 expanded thinking must not reverse scroll');
    assert.equal(s3Main.focusShrinkEvents, 0, `Scenario 3 expanded thinking block must not shrink height (drop=${s3Main.focusMaxShrinkDrop})`);
    assert.equal(s3Main.focusTextShrinkEvents, 0, `Scenario 3 expanded thinking block must not shrink text (drop=${s3Main.focusMaxTextShrinkDrop})`);
    assert.ok((s3Main.finalFocusTextLen ?? 0) > 10_000, `Scenario 3 expanded thinking block must retain streamed text (${s3Main.finalFocusTextLen})`);
    assert.equal(s3Main.shrinkEvents, 0, `Scenario 3 must not shrink (drop=${s3Main.maxShrinkDrop})`);
    assert.equal(s3Main.textShrinkEvents, 0, `Scenario 3 text must not shrink (drop=${s3Main.maxTextShrinkDrop})`);
    assert.ok((s3Main.maxAbsAnchorDriftPx ?? 999) <= 2, `Scenario 3 anchor drifted: ${s3Main.maxAbsAnchorDriftPx}`);
    assert.ok((s3Main.steadyAnchorResidualPx ?? 999) <= 2, `Scenario 3 steady anchor residual too high: ${s3Main.steadyAnchorResidualPx}`);

    assert.equal(finalIntegrity.installed, true, 'Final timeline monitor must be installed');
    assert.ok(finalIntegrity.frames > 0, 'Final timeline monitor must sample frames');
    assert.equal(finalIntegrity.failures.length, 0, `Final timeline integrity failures: ${JSON.stringify(finalIntegrity.failures.slice(0, 4))}`);
    assert.equal(overlapSelfTestCaught, true, 'Timeline integrity self-test must catch an injected overlap frame');
  } finally {
    isClosing = true;
    streamingActive = false;
    const recordCleanupError = (step: string) => (err: unknown) => {
      cleanupErrors.push(`${step}: ${err instanceof Error ? err.message : String(err)}`);
    };
    await browser.close().catch(recordCleanupError('browser.close'));
    await vite.close().catch(recordCleanupError('vite.close'));
    await server.close().catch(recordCleanupError('server.close'));
    providerStub.closeAllConnections();
    await new Promise<void>((r) => providerStub.close(() => r()));
    await rm(tempHome, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }).catch(recordCleanupError('rm(tempHome)'));
    if (cleanupErrors.length > 0) {
      console.warn('[timeline-streaming-replay.e2e] cleanup warnings:', cleanupErrors);
    }
  }
}

main().then(() => {
  process.exit(0);
}).catch((err) => {
  console.error('[timeline-streaming-replay.e2e] FAILED:', err);
  process.exit(1);
});
