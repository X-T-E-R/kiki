/**
 * error-heavy-timeline — realistic multi-error timeline fixture covering both
 * Message View and Process View under sustained failures:
 *
 *   - Turns 1–4: four consecutive failed turns inside the same epoch, mixing
 *     bare generic failures (no diagnostic text) with real HTTP 502 / 429 +
 *     `request_id` diagnostics, preceded by dense `Read`/`Bash`/`thinking` steps.
 *     All four are historical and MUST render as calm borderless superseded rows.
 *   - Compaction epoch divider (`上下文已压缩 · 已重新开始`) right after Turn 4
 *     (verifying Turn 4's failure stays before the divider and never collides with
 *     the floating `↓ 跳到最新` pill).
 *   - Historical compaction interruption (`phase: 'interrupted'`) superseded by
 *     Turn 5 (`completed`), which also folds mid-turn failed `Bash` (exit 1) and
 *     `task.failed` into `> 已处理`.
 *   - Turn 6 (`failed`, active tail): the ONLY prominent `TimelineErrorCallout`
 *     with real HTTP 503 capacity diagnostics, `request_id`, raw details, and
 *     recovery actions.
 */

import { sessionRecord, ts } from './helpers.mjs';

export const SID_ERROR_HEAVY = 'session_fixture_error_heavy_timeline';

const WS_MAIN = 'wd_fixture_000000000000';
const PERSONA_ARIA = { id: 'aria', name: 'Aria' };
const MODEL_PRO = 'gateway/model-pro';

const models = [
  {
    id: MODEL_PRO,
    provider_id: 'gateway',
    remote_id: 'model-pro',
    display_name: 'Model Pro',
    provider_display_name: 'Gateway',
    max_context_size: 1_048_576,
  },
];

const providers = [
  { id: 'gateway', name: 'Cloud Gateway', kind: 'openai-compatible', configured: true },
];

const workspaces = [
  { id: WS_MAIN, root: 'C:/fixture/easyagent', name: 'EasyAgent', created_at: ts(4000), last_opened_at: ts(1), session_count: 1, pinned: true },
];

const personas = [
  {
    definition: {
      id: PERSONA_ARIA.id,
      name: PERSONA_ARIA.name,
      title: '主控搭档',
      job: '负责时间线体验打磨与复杂故障回归验收。',
      modelAlias: MODEL_PRO,
      thinkingEffort: 'high',
      delivery: 'message',
      greeting: '在的，今天先收哪一条故障回归线？',
      description: '你是 Aria，先亮结论与证据。',
    },
  },
];

const ERROR_502_MSG =
  'Upstream error: 502 Bad Gateway — upstream stream reset before first byte (request_id: req_502_euwest_9a4f1c)';
const ERROR_502_DETAILS = JSON.stringify({
  error: {
    status: 502,
    code: 'bad_gateway',
    message: 'Upstream stream reset before first byte on edge node eu-west-2',
    request_id: 'req_502_euwest_9a4f1c',
  },
});

const ERROR_429_MSG =
  'rate_limit_exceeded: Too many requests per minute for model-pro (429, request_id: req_429_tpm_7c2e8b)';
const ERROR_429_DETAILS = JSON.stringify({
  error: {
    status: 429,
    code: 'rate_limit_exceeded',
    message: 'Too many requests per minute reached; retry after 12s',
    request_id: 'req_429_tpm_7c2e8b',
  },
});

const ERROR_503_TAIL_MSG =
  'Upstream error: gateway_stream_terminal_error: No capacity available for model model-pro on upstream pool (503)';
const ERROR_503_TAIL_DETAILS = JSON.stringify({
  error: {
    type: 'gateway_stream_terminal_error',
    status: 503,
    code: 'model_overloaded',
    message: 'No capacity available for model model-pro on upstream pool',
    request_id: 'req_503_tail_live_44e9',
  },
});

const errorHeavyItems = [
  {
    kind: 'turn',
    turnId: 't1',
    ordinal: 1,
    state: 'failed',
    origin: { kind: 'user' },
    userMessageId: 'um_eh_1',
    prompt: '帮我批量排查一下 8 个核心模块的报错收敛逻辑，并跑一轮门禁命令。',
    startedAt: ts(36),
    endedAt: ts(35),
    durationMs: 8_300,
    steps: [
      {
        kind: 'step',
        stepId: 't1.1',
        turnId: 't1',
        ordinal: 1,
        state: 'failed',
        frames: [
          ...Array.from({ length: 8 }, (_, idx) => ({
            kind: 'tool',
            frameId: `eh-t1-read-${idx + 1}`,
            toolCallId: `call-eh-t1-read-${idx + 1}`,
            name: 'Read',
            state: 'done',
            input: { path: `apps/kiki-gui/src/components/timeline/module-${idx + 1}.tsx` },
            display: { kind: 'file_io', operation: 'read', path: `apps/kiki-gui/src/components/timeline/module-${idx + 1}.tsx` },
            output: `1\t// module ${idx + 1}`,
          })),
          ...Array.from({ length: 3 }, (_, idx) => ({
            kind: 'tool',
            frameId: `eh-t1-bash-ok-${idx + 1}`,
            toolCallId: `call-eh-t1-bash-ok-${idx + 1}`,
            name: 'Bash',
            state: 'done',
            input: { command: `pnpm --filter @kiki/gui test -- suite-${idx + 1}` },
            display: { kind: 'command', command: `pnpm --filter @kiki/gui test -- suite-${idx + 1}` },
            output: 'passed',
          })),
          {
            kind: 'tool',
            frameId: 'eh-t1-bash-fail',
            toolCallId: 'call-eh-t1-bash-fail',
            name: 'Bash',
            state: 'error',
            input: { command: 'pnpm --filter @kiki/gui check:timeline' },
            display: { kind: 'command', command: 'pnpm --filter @kiki/gui check:timeline' },
            output: 'Exit code: 1',
            error: 'Command exited with code 1',
          },
          {
            kind: 'notice',
            frameId: 'eh-t1-fail-notice',
            level: 'error',
            message: '轮次失败',
          },
        ],
      },
    ],
  },
  {
    kind: 'turn',
    turnId: 't2',
    ordinal: 2,
    state: 'failed',
    error: ERROR_502_MSG,
    errorDetails: ERROR_502_DETAILS,
    origin: { kind: 'user' },
    userMessageId: 'um_eh_2',
    prompt: '重试一次构建与回归测试。',
    startedAt: ts(30),
    endedAt: ts(28),
    durationMs: 66_000,
    steps: [
      {
        kind: 'step',
        stepId: 't2.1',
        turnId: 't2',
        ordinal: 1,
        state: 'failed',
        frames: [
          ...Array.from({ length: 4 }, (_, idx) => ({
            kind: 'tool',
            frameId: `eh-t2-bash-${idx + 1}`,
            toolCallId: `call-eh-t2-bash-${idx + 1}`,
            name: 'Bash',
            state: 'done',
            input: { command: `node scripts/verify-slice-${idx + 1}.mjs` },
            display: { kind: 'command', command: `node scripts/verify-slice-${idx + 1}.mjs` },
            output: 'ok',
          })),
          ...Array.from({ length: 3 }, (_, idx) => ({
            kind: 'tool',
            frameId: `eh-t2-grep-${idx + 1}`,
            toolCallId: `call-eh-t2-grep-${idx + 1}`,
            name: 'Grep',
            state: 'done',
            input: { pattern: `superseded_${idx + 1}`, path: 'apps/kiki-gui/src' },
            display: { kind: 'search', pattern: `superseded_${idx + 1}`, path: 'apps/kiki-gui/src' },
            output: '2 matches',
          })),
          {
            kind: 'notice',
            frameId: 'eh-t2-fail-notice',
            level: 'error',
            message: ERROR_502_MSG,
            errorDetails: ERROR_502_DETAILS,
          },
        ],
      },
    ],
  },
  {
    kind: 'turn',
    turnId: 't3',
    ordinal: 3,
    state: 'failed',
    error: ERROR_429_MSG,
    errorDetails: ERROR_429_DETAILS,
    origin: { kind: 'user' },
    userMessageId: 'um_eh_3',
    prompt: '换个出口再跑一遍。',
    startedAt: ts(24),
    endedAt: ts(23),
    durationMs: 2_400,
    steps: [
      {
        kind: 'step',
        stepId: 't3.1',
        turnId: 't3',
        ordinal: 1,
        state: 'failed',
        frames: [
          {
            kind: 'thinking',
            frameId: 'eh-t3-think',
            text: '等待上游限流窗口冷却后重新请求。',
          },
          {
            kind: 'notice',
            frameId: 'eh-t3-fail-notice',
            level: 'error',
            message: ERROR_429_MSG,
            errorDetails: ERROR_429_DETAILS,
          },
        ],
      },
    ],
  },
  {
    kind: 'marker',
    markerId: 'mk-eh-compact-fresh',
    marker: 'compaction',
    at: ts(21),
    payload: {
      phase: 'completed',
      strategy: 'relay',
      summary: '已清理前 3 轮连续故障积累的上下文，以全新上下文继续推进。',
    },
  },
  {
    kind: 'turn',
    turnId: 't4',
    ordinal: 4,
    state: 'failed',
    origin: { kind: 'user' },
    userMessageId: 'um_eh_4',
    prompt: '再试一下。',
    startedAt: ts(20),
    endedAt: ts(19),
    durationMs: 1_800,
    steps: [
      {
        kind: 'step',
        stepId: 't4.1',
        turnId: 't4',
        ordinal: 1,
        state: 'failed',
        frames: [
          {
            kind: 'thinking',
            frameId: 'eh-t4-think',
            text: '准备重新发起上下文请求。',
          },
          {
            kind: 'notice',
            frameId: 'eh-t4-fail-notice',
            level: 'error',
            message: '轮次失败',
          },
        ],
      },
    ],
  },
  {
    kind: 'marker',
    markerId: 'mk-eh-compact-failed',
    marker: 'compaction',
    at: ts(15),
    payload: {
      phase: 'failed',
      reason: 'Compaction summary timed out after 30s on upstream gateway',
    },
  },
  {
    kind: 'marker',
    markerId: 'mk-eh-compact-interrupted',
    marker: 'compaction',
    at: ts(14),
    payload: {
      phase: 'interrupted',
      reason: 'Compaction interrupted while server restarted during summary flush',
    },
  },
  {
    kind: 'turn',
    turnId: 't5',
    ordinal: 5,
    state: 'completed',
    origin: { kind: 'user' },
    userMessageId: 'um_eh_5',
    assistantMessageId: 'am_eh_5',
    prompt: '继续收尾前面的单测，后台命令失败的也先确认原因。',
    startedAt: ts(12),
    endedAt: ts(8),
    durationMs: 28_400,
    steps: [
      {
        kind: 'step',
        stepId: 't5.1',
        turnId: 't5',
        ordinal: 1,
        state: 'completed',
        timing: { llmFirstTokenLatencyMs: 1_900 },
        usage: { inputOther: 12_600, output: 840, inputCacheRead: 16_000, inputCacheCreation: 0 },
        frames: [
          {
            kind: 'thinking',
            frameId: 'eh-t5-think',
            text: '先复跑失败命令定位退出码 1，再确认已修复并通过验证。',
          },
          {
            kind: 'tool',
            frameId: 'eh-t5-bash-fail',
            toolCallId: 'call-eh-t5-bash-fail',
            name: 'Bash',
            state: 'error',
            input: { command: 'pnpm --filter @kiki/gui test -- TimelineErrorCallout' },
            display: { kind: 'command', command: 'pnpm --filter @kiki/gui test -- TimelineErrorCallout' },
            output: 'FAIL expected 1 active callout, received 5 · Exit code: 1',
            error: 'Command exited with code 1',
          },
          {
            kind: 'text',
            frameId: 'eh-t5-task-fail',
            role: 'user',
            text: 'Title: Background verification failed\nSeverity: error\nRun visual regression matrix for superseded error rows · Exit code: 1',
            origin: {
              kind: 'task_notification',
              taskId: 'bg-task-eh-5',
              status: 'failed',
              severity: 'error',
              title: 'Background verification failed',
              description: 'Run visual regression matrix for superseded error rows',
              exitCode: 1,
            },
          },
          {
            kind: 'tool',
            frameId: 'eh-t5-bash-ok',
            toolCallId: 'call-eh-t5-bash-ok',
            name: 'Bash',
            state: 'done',
            input: { command: 'pnpm --filter @kiki/gui test -- timeline061 Transcript.messageView' },
            display: { kind: 'command', command: 'pnpm --filter @kiki/gui test -- timeline061 Transcript.messageView' },
            output: 'Test Files 2 passed (2)',
          },
          {
            kind: 'text',
            frameId: 'eh-t5-asst',
            role: 'assistant',
            text: '历史失败轮次的降噪和单行折叠已经跑通：前 4 轮连续故障与历史压缩中断全部降级为无边框安静单行，本轮内失败的命令和后台任务也正常收进折叠段。',
          },
        ],
      },
    ],
  },
  {
    kind: 'turn',
    turnId: 't6',
    ordinal: 6,
    state: 'failed',
    error: ERROR_503_TAIL_MSG,
    errorDetails: ERROR_503_TAIL_DETAILS,
    origin: { kind: 'user' },
    userMessageId: 'um_eh_6',
    prompt: '最后再跑一遍全量 @2x 视觉回归确认尾轮报错卡片的层次感。',
    startedAt: ts(3),
    endedAt: ts(1),
    durationMs: 4_100,
    steps: [
      {
        kind: 'step',
        stepId: 't6.1',
        turnId: 't6',
        ordinal: 1,
        state: 'failed',
        frames: [
          {
            kind: 'tool',
            frameId: 'eh-t6-read',
            toolCallId: 'call-eh-t6-read',
            name: 'Read',
            state: 'done',
            input: { path: 'apps/kiki-gui/src/components/timeline/TimelineErrorCallout.tsx' },
            display: { kind: 'file_io', operation: 'read', path: 'apps/kiki-gui/src/components/timeline/TimelineErrorCallout.tsx' },
            output: '1\timport { memo, useId, useMemo, useState } from \'react\';',
          },
          {
            kind: 'tool',
            frameId: 'eh-t6-bash',
            toolCallId: 'call-eh-t6-bash',
            name: 'Bash',
            state: 'done',
            input: { command: 'pnpm --filter @kiki/gui build' },
            display: { kind: 'command', command: 'pnpm --filter @kiki/gui build' },
            output: 'built in 6.4s',
          },
        ],
      },
    ],
  },
];

export default {
  models,
  providers,
  workspaces,
  personas,
  agentProfiles: [
    { name: 'agent', source: 'builtin', description: 'General-purpose built-in agent.', main: true, routes: [] },
  ],
  sessions: [
    sessionRecord(SID_ERROR_HEAVY, {
      title: '多报错复杂时间线回归',
      workspace_id: WS_MAIN,
      delivery: 'message',
      updated_at: ts(1),
      metadata: { cwd: 'C:/fixture/easyagent', bot_persona_id: PERSONA_ARIA.id },
      agent_config: { model: MODEL_PRO, persona: { id: PERSONA_ARIA.id, name: PERSONA_ARIA.name } },
    }),
  ],
  snapshots: {
    [SID_ERROR_HEAVY]: {
      messages: [],
      has_more: false,
      agent_transcripts: {
        main: {
          agent_id: 'main',
          has_more: false,
          seq: 24,
          items: errorHeavyItems,
        },
      },
    },
  },
};
