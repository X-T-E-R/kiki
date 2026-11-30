/**
 * d39-calm-comms — realistic 2-turn multi-surface communication & folding
 * scenario exercising outbound `ThreadSend` (peer + `#room`), inbound
 * `peer_thread` and `room_message` colleague messages, intermediate failed
 * `Bash`, mid-turn assistant prose, and unified persona `SendMessage` speech
 * (with reply quote and consecutive same-speaker continuation) across both
 * Process View and Message View.
 */

import { sessionRecord, ts } from './helpers.mjs';

export const SID_D39 = 'session_fixture_d39_calm_comms';
export const SID_PEER = 'session_fixture_mac_air';
export const ROOM_ID = 'release-070';

const WS_MAIN = 'wd_fixture_000000000000';
const PERSONA = { id: 'xiao-you', name: '小柚' };
const MODEL_PRO = 'gateway/model-pro';

const personas = [
  {
    definition: {
      id: PERSONA.id,
      name: PERSONA.name,
      title: '发布协调',
      job: '负责跨机联调、发版门禁与群内同步。',
      modelAlias: MODEL_PRO,
      thinkingEffort: 'high',
      delivery: 'message',
      description: '你是小柚，干脆通透，先亮结论与证据。',
    },
  },
];

const models = [
  { id: MODEL_PRO, provider_id: 'gateway', remote_id: 'model-pro', display_name: 'Model Pro', provider_display_name: 'Gateway', max_context_size: 1_048_576 },
];

const providers = [
  { id: 'gateway', name: 'Cloud Gateway', kind: 'openai-compatible', configured: true },
];

const items = [
  {
    kind: 'turn',
    turnId: 't1',
    ordinal: 1,
    state: 'completed',
    origin: { kind: 'user' },
    userMessageId: 'um_d39_1',
    assistantMessageId: 'am_d39_1',
    prompt: '帮我查一下 macOS 测试包为什么弹不出麦克风授权框，顺便看看单空间下侧栏「运行」入口怎么不见了。',
    startedAt: ts(22),
    endedAt: ts(19),
    durationMs: 31_000,
    steps: [
      {
        kind: 'step',
        stepId: 't1.1',
        turnId: 't1',
        ordinal: 1,
        state: 'completed',
        timing: { llmFirstTokenLatencyMs: 900 },
        usage: { inputOther: 8_400, output: 620, inputCacheRead: 16_000, inputCacheCreation: 0 },
        frames: [
          {
            kind: 'text',
            frameId: 'asst-d39-mid-1',
            role: 'assistant',
            text: '我先读取 `electron-builder.yml` 与侧栏导航过滤逻辑，同时发消息请 Studio MacBook Air 上的签名专列核验实机包状态。',
          },
          {
            kind: 'thinking',
            frameId: 'th-d39-1',
            text: '核对 macOS Helper 渲染进程 entitlementsInherit 与单空间侧栏过滤条件。',
          },
          {
            kind: 'tool',
            frameId: 'tl-d39-grep-1',
            toolCallId: 'call-d39-grep-1',
            name: 'Grep',
            state: 'done',
            input: { pattern: 'entitlementsInherit', path: 'apps/kiki-desktop' },
            output: 'apps/kiki-desktop/electron-builder.yml:42: entitlements: build/entitlements.mac.plist',
          },
          {
            kind: 'tool',
            frameId: 'tl-d39-read-1',
            toolCallId: 'call-d39-read-1',
            name: 'Read',
            state: 'done',
            input: { path: 'apps/kiki-desktop/electron-builder.yml' },
            display: { kind: 'file_io', operation: 'read', path: 'apps/kiki-desktop/electron-builder.yml' },
            output: '42\tentitlements: build/entitlements.mac.plist',
          },
          {
            kind: 'tool',
            frameId: 'tl-d39-bash-err',
            toolCallId: 'call-d39-bash-err',
            name: 'Bash',
            state: 'error',
            input: { command: 'codesign --verify --deep --strict /Applications/Kiki.app' },
            display: { kind: 'command', command: 'codesign --verify --deep --strict /Applications/Kiki.app' },
            output: 'missing audio-input entitlement on Kiki Helper (Renderer).app',
            error: 'Command exited with code 1',
          },
          {
            kind: 'tool',
            frameId: 'tl-d39-ts-peer',
            toolCallId: 'call-d39-ts-peer',
            name: 'ThreadSend',
            state: 'done',
            input: {
              thread: { session_id: SID_PEER },
              content: '请核验 `/Applications/Kiki.app` 正式签名与 `spctl` 公证状态。',
            },
            output: JSON.stringify({ messageId: 'm_d39_peer_out', delivery: 'delivered' }),
          },
          {
            kind: 'text',
            frameId: 'usr-d39-peer-in',
            role: 'user',
            text: 'Message from thread "Studio MacBook Air" (session_fixture_mac_air):\n\nHelper 已补齐继承签名，`spctl` 公证通过，冷启动点击语音输入已正常弹出麦克风授权框；实测误差满足 $|\\Delta t| < 10^{-4}$ 且预算控制在 $10 and $20 以内。',
            origin: {
              kind: 'peer_thread',
              source: { workspaceId: WS_MAIN, sessionId: SID_PEER },
              messageId: 'm_d39_peer_in',
            },
          },
          {
            kind: 'tool',
            frameId: 'tl-d39-edit-1',
            toolCallId: 'call-d39-edit-1',
            name: 'Edit',
            state: 'done',
            input: { path: 'apps/kiki-desktop/electron-builder.yml' },
            display: { kind: 'file_io', operation: 'edit', path: 'apps/kiki-desktop/electron-builder.yml' },
            output: 'Applied 1 edit to apps/kiki-desktop/electron-builder.yml',
          },
          {
            kind: 'tool',
            frameId: 'tl-d39-edit-2',
            toolCallId: 'call-d39-edit-2',
            name: 'Edit',
            state: 'done',
            input: { path: 'apps/kiki-gui/src/components/Sidebar.tsx' },
            display: { kind: 'file_io', operation: 'edit', path: 'apps/kiki-gui/src/components/Sidebar.tsx' },
            output: 'Applied 1 edit to apps/kiki-gui/src/components/Sidebar.tsx',
          },
          {
            kind: 'text',
            frameId: 'asst-d39-final-1',
            role: 'assistant',
            text: [
              '两个问题都已定位并修妥：`electron-builder.yml` 中辅助渲染进程漏挂了 `entitlementsInherit`，补齐后经 Studio MacBook Air 实机重签公证已正常弹出麦克风授权框；单空间侧栏误筛掉的「运行」入口也已恢复默认常驻。',
              '',
              '顺带核对延迟与公式渲染：质能方程 $E = mc^2$ 与麦克斯韦方程 \\( \\nabla \\cdot \\mathbf{E} = \\frac{\\rho}{\\varepsilon_0} \\)，费用为 $10 and $20（原样保留）。',
              '',
              '\\[ \\int_{-\\infty}^{\\infty} e^{-x^2}\\,dx = \\sqrt{\\pi} \\]',
              '',
              '\\begin{aligned}',
              'a &= b + c \\\\',
              'd &= e - f',
              '\\end{aligned}',
            ].join('\n'),
          },
        ],
      },
    ],
  },
  {
    kind: 'turn',
    turnId: 't2',
    ordinal: 2,
    state: 'completed',
    origin: { kind: 'user' },
    userMessageId: 'um_d39_2',
    assistantMessageId: 'am_d39_2',
    prompt: '修得好，把侧栏单测跑一遍，没问题就在发版群知会一声，再同步到飞书研发群。',
    startedAt: ts(12),
    endedAt: ts(10),
    durationMs: 16_400,
    steps: [
      {
        kind: 'step',
        stepId: 't2.1',
        turnId: 't2',
        ordinal: 1,
        state: 'completed',
        timing: { llmFirstTokenLatencyMs: 800 },
        usage: { inputOther: 9_600, output: 540, inputCacheRead: 20_000, inputCacheCreation: 0 },
        frames: [
          {
            kind: 'tool',
            frameId: 'tl-d39-bash-ok',
            toolCallId: 'call-d39-bash-ok',
            name: 'Bash',
            state: 'done',
            input: { command: 'pnpm --filter @kiki/gui test Sidebar.test.tsx && pnpm run check:meta' },
            display: { kind: 'command', command: 'pnpm --filter @kiki/gui test Sidebar.test.tsx && pnpm run check:meta' },
            output: '18 passed (18)\ncheck-repo-meta: 8/8 passed',
          },
          {
            kind: 'tool',
            frameId: 'tl-d39-ts-room',
            toolCallId: 'call-d39-ts-room',
            name: 'ThreadSend',
            state: 'done',
            input: {
              room: ROOM_ID,
              content: '@运营专列 macOS 正式签名与侧栏修复已过单测，可进冒烟。',
            },
            output: JSON.stringify({ messageId: 'm_d39_room_out', delivery: 'logged' }),
          },
          {
            kind: 'text',
            frameId: 'usr-d39-room-in',
            role: 'user',
            text: '群聊 #release-070：\n\n@小柚 冒烟清单全部绿灯，今晚 20:00 准时锁仓触发正式构建。',
            origin: {
              kind: 'room_message',
              roomId: ROOM_ID,
              messageId: 'rm_d39_01',
              targeted: true,
            },
          },
          {
            kind: 'tool',
            frameId: 'tl-d39-send-ok',
            toolCallId: 'call-d39-send-ok',
            name: 'SendMessage',
            state: 'done',
            input: {
              text: '0.7.0 的 macOS 麦克风授权弹窗与单空间「运行」入口都修妥了，侧栏 18 项单测和 `check:meta` 全绿，已同步发版群。',
              reply_to: 'user-agent-turn-t2-prompt',
            },
            output: JSON.stringify({
              message_id: 'send:d39:1',
              delivered_to: ['user', 'im:feishu-dev'],
              delivery: 'delivered',
              channels: [
                { channel_id: 'internal', status: 'delivered' },
                { channel_id: 'im:feishu-dev', status: 'delivered' },
              ],
              attachments: [],
              sender: { persona_id: PERSONA.id, name: PERSONA.name, session_id: SID_D39 },
            }),
          },
          {
            kind: 'tool',
            frameId: 'tl-d39-send-ok-2',
            toolCallId: 'call-d39-send-ok-2',
            name: 'SendMessage',
            state: 'done',
            input: {
              text: '另外，飞书研发群与发版单都已补录签核记录，今晚 20:00 锁仓前不需要再额外打补丁。',
            },
            output: JSON.stringify({
              message_id: 'send:d39:2',
              delivered_to: ['user'],
              delivery: 'delivered',
              channels: [
                { channel_id: 'internal', status: 'delivered' },
              ],
              attachments: [],
              sender: { persona_id: PERSONA.id, name: PERSONA.name, session_id: SID_D39 },
            }),
          },
          {
            kind: 'text',
            frameId: 'asst-d39-final-2',
            role: 'assistant',
            text: '`Sidebar.test.tsx` 18 项用例与 `check:meta` 均已通过，进展已同步至 `#release-070` 与飞书研发群。',
          },
        ],
      },
    ],
  },
];

export default {
  workspaces: [
    { id: WS_MAIN, root: '/workspace/kiki', name: 'kiki', created_at: ts(5_000), last_opened_at: ts(2), session_count: 2, pinned: true },
  ],
  config: {
    default_model: MODEL_PRO,
    default_permission_mode: 'auto',
    providers,
    thread_communication: { enabled: true },
  },
  models,
  personas,
  sessions: [
    sessionRecord(SID_D39, {
      title: 'Kiki 0.7.0 跨机渲染与签名排障',
      workspace_id: WS_MAIN,
      delivery: 'message',
      metadata: { cwd: '/workspace/kiki', bot_persona_id: PERSONA.id },
      agent_config: { model: '', persona: PERSONA },
      updated_at: ts(2),
      last_seq: 12,
    }),
    sessionRecord(SID_PEER, {
      title: 'Studio MacBook Air',
      workspace_id: WS_MAIN,
      metadata: { cwd: '/workspace/kiki-mac' },
      agent_config: { model: '' },
      updated_at: ts(15),
      last_seq: 4,
    }),
  ],
  rooms: [
    {
      room: {
        version: 1,
        id: ROOM_ID,
        name: ROOM_ID,
        host: SID_D39,
        mode: 'mention',
        members: [
          { kind: 'thread', sessionId: SID_D39, muted: false, joinedAt: ts(120), queueWhenBusy: true },
          { kind: 'thread', sessionId: SID_PEER, muted: false, joinedAt: ts(120), queueWhenBusy: true },
        ],
        budget: { botMessagesPerUserMessage: 12 },
        workspace: '/workspace/kiki',
        createdAt: ts(120),
        generation: 0,
        paused: false,
        budgetUsed: 2,
        userMessageCount: 1,
        cursors: {},
      },
      log: [],
    },
  ],
  snapshots: {
    [SID_D39]: {
      messages: [],
      has_more: false,
      agent_transcripts: {
        main: { agent_id: 'main', has_more: false, seq: 12, items },
      },
    },
    [SID_PEER]: {
      messages: [],
      has_more: false,
      agent_transcripts: {
        main: { agent_id: 'main', has_more: false, seq: 1, items: [] },
      },
    },
  },
};
