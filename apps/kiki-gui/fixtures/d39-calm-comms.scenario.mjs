/**
 * d39-calm-comms — realistic multi-surface communication, collapsible
 * borderless peer/AgentNotify bubbles, KaTeX math, and multi-persona sidebar
 * scenario exercising:
 *   - human warm bubble (`bg-bubble-user`) vs borderless cool-slate peer &
 *     `AgentNotify` bubbles (`bg-bubble-peer`) with short + long collapsible
 *     messages (`展开全文` / `收起`);
 *   - outbound `ThreadSend` (peer + `#room`), inbound `room_message`,
 *     intermediate failed `Bash`, mid-turn assistant prose, and unified persona
 *     `SendMessage` speech across Process View and Message View;
 *   - 7 personas (`小柚` + `妮娅`, `妮娅·极速`, `导演`, `科学家`, `掌柜`, `情报哨所`)
 *     with non-empty `homeSessionId` main conversations visible in `会话`,
 *     12+ topic conversations on `妮娅` for scrollable `PersonaConversationSwitcher`,
 *     and staggered activity timestamps for dual-mode persona sorting.
 */

import { sessionRecord, ts } from './helpers.mjs';

export const SID_D39 = 'session_fixture_d39_calm_comms';
export const SID_PEER = 'session_fixture_mac_air';
export const ROOM_ID = 'release-070';

export const SID_NIA_HOME = 'session_fixture_nia_home';
export const SID_SCIENTIST_HOME = 'session_fixture_scientist_home';
export const SID_DIRECTOR_HOME = 'session_fixture_director_home';
export const SID_FAST_HOME = 'session_fixture_fast_home';
export const SID_SHOPKEEPER_HOME = 'session_fixture_shopkeeper_home';
export const SID_SCOUT_HOME = 'session_fixture_scout_home';

const WS_MAIN = 'wd_fixture_000000000000';
const PERSONA = { id: 'xiao-you', name: '小柚' };
const MODEL_PRO = 'gateway/model-pro';

const personas = [
  {
    homeSessionId: SID_D39,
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
  {
    homeSessionId: SID_NIA_HOME,
    definition: {
      id: 'nia',
      name: '妮娅',
      title: '总控大管家',
      job: '统筹日常待办、跨线程协调与长期知识沉淀。',
      modelAlias: MODEL_PRO,
      thinkingEffort: 'high',
      delivery: 'message',
      description: '你是妮娅，冷静果断、先给结论再给行动。',
    },
  },
  {
    homeSessionId: SID_FAST_HOME,
    definition: {
      id: 'nia-fast',
      name: '妮娅·极速',
      title: '极速贴身助理',
      job: '秒级响应碎片查询、短消息整理与即时提醒。',
      modelAlias: MODEL_PRO,
      thinkingEffort: 'low',
      delivery: 'message',
      description: '你是妮娅·极速，短平快直接给答案。',
    },
  },
  {
    homeSessionId: SID_DIRECTOR_HOME,
    definition: {
      id: 'director',
      name: '导演',
      title: '视听统筹',
      job: '分镜编排、代码动画合成与成片质检。',
      modelAlias: MODEL_PRO,
      thinkingEffort: 'high',
      delivery: 'message',
      description: '你是导演，把控节奏、构图与视听一致性。',
    },
  },
  {
    homeSessionId: SID_SCIENTIST_HOME,
    definition: {
      id: 'scientist',
      name: '科学家',
      title: '科研与实证',
      job: '文献检索、实验设计与开源项目打磨。',
      modelAlias: MODEL_PRO,
      thinkingEffort: 'high',
      delivery: 'message',
      description: '你是科学家，追求可证伪假设与严谨基线。',
    },
  },
  {
    homeSessionId: SID_SHOPKEEPER_HOME,
    definition: {
      id: 'shopkeeper',
      name: '掌柜',
      title: '采买与资产台账',
      job: '配额巡检、订阅续费台账与比价采购。',
      modelAlias: MODEL_PRO,
      thinkingEffort: 'medium',
      delivery: 'message',
      description: '你是掌柜，精打细算核实每一笔开销。',
    },
  },
  {
    homeSessionId: SID_SCOUT_HOME,
    definition: {
      id: 'scout',
      name: '情报哨所',
      title: '巡检与动态监测',
      job: '定时扫描上游发布、依赖变更与异常告警。',
      modelAlias: MODEL_PRO,
      thinkingEffort: 'medium',
      delivery: 'message',
      description: '你是情报哨所，按优先级汇总关键异动。',
    },
  },
];

const models = [
  { id: MODEL_PRO, provider_id: 'gateway', remote_id: 'model-pro', display_name: 'Model Pro', provider_display_name: 'Gateway', max_context_size: 1_048_576 },
];

const providers = [
  { id: 'gateway', name: 'Cloud Gateway', kind: 'openai-compatible', configured: true },
];

const longPeerPatrolReport = [
  'Message from thread "Studio MacBook Air" (session_fixture_mac_air):',
  '',
  '【sys-patrol 跨机巡检交接清单 · 0.7.0 RC4】',
  '1. macOS 正式包签名核验：`Kiki.app`、`Kiki Helper (Renderer).app`、`Kiki Helper (GPU).app` 全部补齐 `entitlementsInherit`，`codesign --verify --deep --strict` 通过。',
  '2. 公证回执：`xcrun notarytool info` 返回 Accepted，`spctl --assess --type exec` 放行，冷启动首次点击语音输入正常弹出系统麦克风权限框。',
  '3. 打包产物校验：arm64 dmg 142.4 MB、x64 dmg 148.1 MB、SHA-256 清单已写入发布归档目录，未见漏签 dylib 或孤立符号链接。',
  '4. 侧栏单空间回归：`AppRail` 常驻、`PrimaryNav` 默认保留「记忆 / 角色 / 运行」三项，切换「全部空间」与本机视图无闪烁。',
  '5. 角色会话可见性：12 个活跃角色的主会话与话题会话在「会话」分组和切换器里均可直接检索与滚动打开，不再出现空白黑洞。',
  '6. 字体与公式渲染：KaTeX 样式按需延迟加载，普通纯文本段落零开销，行内与块级公式在 390px 移动端零横向溢出。',
  '7. 性能基线：100 条历史消息滚动帧率稳定 60fps，长沟通气泡默认折叠至舒适高度，展开/收起无明显跳动。',
  '8. 内存驻留：连续切换 10 个工作区与设置面板后渲染进程 RSS 稳定在 210 MB 左右，未见观察者泄漏。',
  '9. Windows 热切预检：保留既有 `18790` 预览实例未受干扰，开发脚本默认分配随机空闲端口。',
  '10. 桌面通知与托盘：离开提醒四项开关与设置导入导出往返校验一致，无额外脏字段写入。',
  '11. 网络重连迟滞：`AppConnectionBanner` 400ms/3000ms/1600ms 迟滞阈值正常，短抖动不刷屏。',
  '12. 权限审批深链：待办收件箱点击待审批项可直达对应子智能体交互锚点。',
  '13. 远端主机状态：macbook-air 与 dorm-3090 心跳正常，SSH 隧道重连耗时 < 1.2s。',
  '14. 主题适配：Paper 浅色与 Inkstone 深色下人类暖色气泡与同事冷灰蓝气泡区分度均通过 WCAG AA 对比度核验。',
  '15. 建议下一步：确认无阻断后通知 `#release-070` 锁仓并触发正式构建。',
].join('\n');

const longAgentNotifyReport = [
  'Message from agent "ci-watcher" (agent_ci_watcher):',
  '',
  '【子智能体回传 · 回归与构建核验摘要】',
  '1. `@kiki/protocol`：40 个测试文件 677/677 全绿，包含 `bubblePeer` 皮肤色槽与 `personaSortBy` 迁移契约。',
  '2. `@kiki/session-core`：`layoutPrefs`、`settingsTransfer`、`grouping`、`messageView` 112/112 全绿。',
  '3. `@kiki/gui`：`Transcript`、`Sidebar`、`SidebarPersonaSection`、`PersonaConversationSwitcher`、`PersonasPage` 回归全绿。',
  '4. 静态门禁：`typecheck`（protocol + session-core + gui）、`check-no-comments`（2960 文件）与 `check:meta` 全部通过。',
  '5. 生产构建：`vite build` 产物校验无循环依赖或未解析静态资源，公式包仅按需懒加载。',
  '6. 移动端 390×844 检查：长气泡折叠渐隐、展开全文、收起按钮触控区域与间距均满足 thumb-friendly 标准。',
  '7. 暗色模式核验：`--color-bubble-peer`（`#21303b`）与人类气泡（`#293238`）及深纸底（`#1b2226`）层次分明。',
  '8. 角色排序核验：默认按名称固定且支持拖拽与 `Alt+↑/↓`，切至按触发时间后拖拽自动落回固定自定义顺序。',
  '9. 跨表面同步：侧栏与 `/personas` 列表共享同一持久化顺序存储，任一侧拖拽另一侧即时同步。',
  '10. 已知非阻断提示：若后续新增自定义皮肤未显式声明 `bubblePeer`，会通过 `color-mix` 自动派生协调底色。',
  '11. 当前结论：全部门禁绿灯，可以进入最终视觉验收与提交阶段。',
].join('\n');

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
            kind: 'text',
            frameId: 'usr-d39-peer-long',
            role: 'user',
            text: longPeerPatrolReport,
            origin: {
              kind: 'peer_thread',
              source: { workspaceId: WS_MAIN, sessionId: SID_PEER },
              messageId: 'm_d39_peer_long',
            },
          },
          {
            kind: 'text',
            frameId: 'usr-d39-agent-notify',
            role: 'user',
            text: longAgentNotifyReport,
            origin: {
              kind: 'agent_message',
              senderAgentId: 'agent_ci_watcher',
              senderTaskName: 'ci-watcher',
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

const niaTopicTitles = [
  '妮娅｜跨机渲染与签名排障追踪',
  '妮娅｜Q4 知识库归档与标签梳理',
  '妮娅｜晨间简报排版与信息密度校准',
  '妮娅｜插件市场权限审计清单',
  '妮娅｜飞书群消息自动摘要规则',
  '妮娅｜移动端离线缓存策略评估',
  '妮娅｜多空间切换快捷键梳理',
  '妮娅｜定时巡检告警降噪方案',
  '妮娅｜模型配额看板日终复盘',
  '妮娅｜设计系统暗色对比度核查',
  '妮娅｜文档站双语目录结构对齐',
  '妮娅｜发版前冒烟脚本清单整理',
];

const niaTopicSessions = niaTopicTitles.map((title, idx) =>
  sessionRecord(`session_fixture_nia_topic_${String(idx + 1).padStart(2, '0')}`, {
    title,
    workspace_id: WS_MAIN,
    delivery: 'message',
    metadata: { cwd: '/workspace/kiki' },
    agent_config: { model: '', persona: { id: 'nia', name: '妮娅' } },
    updated_at: ts(30 + idx * 12),
    last_seq: 4 + idx,
  }),
);

const extraPersonaHomeSessions = [
  sessionRecord(SID_NIA_HOME, {
    title: '微信消息梳理与待办分派',
    workspace_id: WS_MAIN,
    delivery: 'message',
    metadata: { cwd: '/workspace/kiki', bot_persona_id: 'nia', persona_home_managed: true },
    agent_config: { model: '', persona: { id: 'nia', name: '妮娅' } },
    updated_at: ts(5),
    last_seq: 18,
  }),
  sessionRecord(SID_SCOUT_HOME, {
    title: '早间上游依赖与发布雷达',
    workspace_id: WS_MAIN,
    delivery: 'message',
    metadata: { cwd: '/workspace/kiki', bot_persona_id: 'scout', persona_home_managed: true },
    agent_config: { model: '', persona: { id: 'scout', name: '情报哨所' } },
    updated_at: ts(1),
    last_seq: 9,
  }),
  sessionRecord(SID_SCIENTIST_HOME, {
    title: 'NB-Corp/gpt-with-taste 冲千星专项',
    workspace_id: WS_MAIN,
    delivery: 'message',
    metadata: { cwd: '/workspace/kiki', bot_persona_id: 'scientist', persona_home_managed: true },
    agent_config: { model: '', persona: { id: 'scientist', name: '科学家' } },
    updated_at: ts(8),
    last_seq: 14,
  }),
  sessionRecord(SID_DIRECTOR_HOME, {
    title: '0.7.0 宣传短片分镜与节奏校准',
    workspace_id: WS_MAIN,
    delivery: 'message',
    metadata: { cwd: '/workspace/kiki', bot_persona_id: 'director', persona_home_managed: true },
    agent_config: { model: '', persona: { id: 'director', name: '导演' } },
    updated_at: ts(14),
    last_seq: 6,
  }),
  sessionRecord(SID_SHOPKEEPER_HOME, {
    title: '本月云算力与订阅台账核对',
    workspace_id: WS_MAIN,
    delivery: 'message',
    metadata: { cwd: '/workspace/kiki', bot_persona_id: 'shopkeeper', persona_home_managed: true },
    agent_config: { model: '', persona: { id: 'shopkeeper', name: '掌柜' } },
    updated_at: ts(20),
    last_seq: 5,
  }),
  sessionRecord(SID_FAST_HOME, {
    title: '临时查词与快捷备忘',
    workspace_id: WS_MAIN,
    delivery: 'message',
    metadata: { cwd: '/workspace/kiki', bot_persona_id: 'nia-fast', persona_home_managed: true },
    agent_config: { model: '', persona: { id: 'nia-fast', name: '妮娅·极速' } },
    updated_at: ts(26),
    last_seq: 3,
  }),
];

const allSessions = [
  sessionRecord(SID_D39, {
    title: 'Kiki 0.7.0 跨机渲染与签名排障',
    workspace_id: WS_MAIN,
    delivery: 'message',
    metadata: { cwd: '/workspace/kiki', bot_persona_id: PERSONA.id, persona_home_managed: true },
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
  ...extraPersonaHomeSessions,
  ...niaTopicSessions,
];

const snapshots = Object.fromEntries(
  allSessions.map((session) => [
    session.id,
    session.id === SID_D39
      ? {
          messages: [],
          has_more: false,
          agent_transcripts: {
            main: { agent_id: 'main', has_more: false, seq: 12, items },
          },
        }
      : {
          messages: [],
          has_more: false,
          agent_transcripts: {
            main: { agent_id: 'main', has_more: false, seq: 1, items: [] },
          },
        },
  ]),
);

export default {
  workspaces: [
    { id: WS_MAIN, root: '/workspace/kiki', name: 'kiki', created_at: ts(5_000), last_opened_at: ts(1), session_count: allSessions.length, pinned: true },
  ],
  config: {
    default_model: MODEL_PRO,
    default_permission_mode: 'auto',
    providers,
    thread_communication: { enabled: true },
  },
  models,
  personas,
  sessions: allSessions,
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
  snapshots,
};
