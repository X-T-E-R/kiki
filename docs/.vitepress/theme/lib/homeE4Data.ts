export type HomeLocale = 'zh' | 'en'
export type HarnessHeroMode = 0 | 1 | 2
export type LoopScenarioId = 0 | 1 | 2
export type ActuatorSurfaceId = 0 | 1 | 2 | 3
export type KikiFileId = 'config' | 'reviewer' | 'recipe' | 'agents'

export const KIKI_RELEASE_VERSION = 'v0.7.4'

export const KIKI_LINKS = {
  releases: 'https://github.com/X-T-E-R/kiki/releases/latest',
  github: 'https://github.com/X-T-E-R/kiki',
  plugins: 'https://github.com/X-T-E-R/kiki-plugins',
  recipes: 'https://github.com/X-T-E-R/kiki-recipes',
} as const

export const KIKI_COMMANDS = {
  curl: 'curl -fsSL https://github.com/X-T-E-R/kiki/releases/latest/download/install.sh | sh',
  npm: 'npm install -g kiki-agent',
} as const

export const KIKI_LOGO_PATHS = {
  viewBox: '0 0 512 512',
  kPath: 'M154 112h70v153l96-90h91L298 278l122 122h-94L224 296v104h-70z',
  dot: { cx: 393, cy: 116, r: 34 },
} as const

export interface HeroModeSpec {
  id: HarnessHeroMode
  index: string
  label: string
  traceLead: string
  traceResult: string
}

export interface LoopScenarioSpec {
  id: LoopScenarioId
  title: string
  summary: string
  sessionTag: string
  badge: string
  badgeTone: 'ok' | 'accent'
}

export interface ActuatorSurfaceSpec {
  id: ActuatorSurfaceId
  index: string
  label: string
  title: string
  lead: string
  steps: readonly [
    { kind: string; text: string },
    { kind: string; text: string },
    { kind: string; text: string },
  ]
  telemetryTitle: string
  telemetryStatus: string
  telemetryRows: readonly { label: string; value: string; emphasis?: boolean }[]
}

export interface KikiFileEntry {
  id: KikiFileId
  path: string
  note: string
  lines: readonly { num: string; text: string; kind?: 'comment' | 'key' | 'heading' | 'plain' }[]
}

export interface HomeE4LocaleCopy {
  primaryCta: string
  nav: {
    loop: string
    surfaces: string
    kikiDir: string
    docs: string
    plugins: string
    recipes: string
    changelog: string
    github: string
  }
  hero: {
    headline: string
    subhead: string
    docsLink: string
    copyIdle: string
    copyDone: string
    copyFail: string
    modes: readonly [HeroModeSpec, HeroModeSpec, HeroModeSpec]
  }
  loop: {
    eyebrow: string
    heading: string
    lead: string
    scenarios: readonly [LoopScenarioSpec, LoopScenarioSpec, LoopScenarioSpec]
    stageCopy: {
      coordinatorRole: string
      coordinatorCmd: string
      laneAFile: string
      laneACheck: string
      laneBFile: string
      laneBCheck: string
      gateTitle: string
      gateNote: string
      gateOutcome: string
      cacheTitle: string
      cacheColdStartLabel: string
      cacheColdStartSub: string
      cachePrefixLabel: string
      cachePrefixSub: string
      cacheDeltaLabel: string
      cacheDeltaSub: string
      cacheCostNote: string
      roomTriggerLabel: string
      roomTriggerDetail: string
      roomWakeLabel: string
      roomWakeDetail: string
      roomMergeLabel: string
      roomMergeDetail: string
    }
  }
  surfaces: {
    eyebrow: string
    heading: string
    lead: string
    items: readonly [
      ActuatorSurfaceSpec,
      ActuatorSurfaceSpec,
      ActuatorSurfaceSpec,
      ActuatorSurfaceSpec,
    ]
  }
  kikiDir: {
    eyebrow: string
    heading: string
    lead: string
    facts: readonly { title: string; detail: string }[]
    files: readonly KikiFileEntry[]
  }
  closing: {
    heading: string
    meta: string
    footerNote: string
  }
}

export const HOME_E4_COPY: Record<HomeLocale, HomeE4LocaleCopy> = {
  zh: {
    primaryCta: `下载 ${KIKI_RELEASE_VERSION}`,
    nav: {
      loop: '分工互查',
      surfaces: '真机实测',
      kikiDir: '明文规则',
      docs: '文档',
      plugins: '插件',
      recipes: '配方',
      changelog: '更新日志',
      github: 'GitHub',
    },
    hero: {
      headline: '自带模型，跑你自己的 Agent 引擎',
      subhead:
        'Kiki 是跑在你电脑上的开源 Agent 运行时。接上已有的 API 密钥、Codex / Copilot 订阅或本地模型，在同一会话里把实现和只读审查交给不同模型，也能直接操作桌面与真机。',
      docsLink: '阅读文档',
      copyIdle: '复制',
      copyDone: '已复制',
      copyFail: '已选中',
      modes: [
        {
          id: 0,
          index: '01',
          label: '分头写与互查',
          traceLead: 'main → implementer:codex · frontend:gemini → reviewer:claude',
          traceResult: '24 passed · merged',
        },
        {
          id: 1,
          index: '02',
          label: '真机与桌面实测',
          traceLead: 'kiki-phone 60fps scrcpy · desktop CUA · browser',
          traceResult: 'instant takeover',
        },
        {
          id: 2,
          index: '03',
          label: '明文规则与常驻',
          traceLead: 'prompt-fields explain · 3GB+ <1s open',
          traceResult: 'E2EE kiki-relay',
        },
      ],
    },
    loop: {
      eyebrow: '分工与互查',
      heading: '让不同模型分头写，再互相挑刺',
      lead: '把任务交给主会话，它会按角色调起不同模型在隔离工作树里实现，再派只读 reviewer 对着真实 diff 挑刺；审查意见直接回到原会话，不用你在两个窗口之间来回复制粘贴。',
      scenarios: [
        {
          id: 0,
          title: '异构实现与只读审查',
          summary: '写代码的和审代码的不共用同一家模型，审查意见直回主会话',
          sessionTag: 'session/checkout-retry · main',
          badge: 'APPROVE · 24/24',
          badgeTone: 'ok',
        },
        {
          id: 1,
          title: '3GB+ 秒开与保前缀压缩',
          summary: '超大历史记录不到 1 秒恢复，250k+ 长跑保住 99%+ 缓存前缀',
          sessionTag: 'session/kernel-refactor · 256k window',
          badge: '99.2% KV HIT',
          badgeTone: 'ok',
        },
        {
          id: 2,
          title: '关掉窗口照样跑，跨会话发信',
          summary: '会话常驻本机 kiki-server，后台巡检经 ThreadSend 唤醒主会话或拉进 Room',
          sessionTag: 'room/release-v07 · 3 participants',
          badge: 'LIVE WAKE',
          badgeTone: 'accent',
        },
      ],
      stageCopy: {
        coordinatorRole: 'main · 主会话',
        coordinatorCmd: 'AgentRun(implementer → wt-api) + AgentRun(frontend → wt-ui)',
        laneAFile: 'wt-api · src/retry.ts (+28 -9)',
        laneACheck: 'vitest 24/24 passed (1.3s)',
        laneBFile: 'wt-ui · CheckoutSheet.tsx',
        laneBCheck: '@2x visual diff clean',
        gateTitle: '只读独立审查 · reviewer (Claude)',
        gateNote: '捕获 retry.ts:84 并发重试竞态 → 退回 implementer 补齐锁与回归用例',
        gateOutcome: 'R2 复核通过 · 意见回传主会话并合入 main',
        cacheTitle: 'TurnCacheEnvelope 保前缀压缩',
        cacheColdStartLabel: '3.2 GB 历史秒开',
        cacheColdStartSub: '后台索引线程直读尾部，380 ms 恢复可交互状态',
        cachePrefixLabel: '99.2% 提示词缓存命中',
        cachePrefixSub: 'System / Tools / 封存历史零改写，摘要只追加在尾部',
        cacheDeltaLabel: '256k 长程上下文窗口',
        cacheDeltaSub: '41.4k 活跃 token · 单轮续写延迟降低 64%',
        cacheCostNote: '单轮缓存命中成本 $0.08（未命中基线 $1.94）',
        roomTriggerLabel: '09:00 · cron/sys-patrol',
        roomTriggerDetail: '检测到 staging 队列 p99 延迟升至 1.42s，落盘火焰图快照',
        roomWakeLabel: '09:00:04 · ThreadSend(wake=true)',
        roomWakeDetail: '经本机 kiki-server 唤醒空闲主会话，附带定位锚点与最近 3 次提交 diff',
        roomMergeLabel: '09:04:19 · Room #release-v07',
        roomMergeDetail: 'implementer 与 reviewer 同屏核对补丁，通过后向手机推送回执',
      },
    },
    surfaces: {
      eyebrow: '走出终端',
      heading: '改完代码，直接去真机和桌面上验',
      lead: '接入 MIT 官方插件，Agent 就能以 60fps 点按实体 Android 手机、操控多屏桌面与登录态浏览器，把真实测试画面带回原会话；你一碰键鼠，控制权立刻归还。',
      items: [
        {
          id: 0,
          index: '01',
          label: '终端与工作树',
          title: 'PTY 交互终端、隔离工作树与后台守护',
          lead: '按任务建立独立 Git worktree 与持久化 PTY，自动托管构建、测试与开发服务器生命周期，避免多代理互相覆盖文件。',
          steps: [
            { kind: '隔离', text: '为后端与前端分别建立 wt-api / wt-ui 独立目录' },
            { kind: '读取', text: '流式回传测试退出码、堆栈行号与服务健康端口' },
            { kind: '清理', text: '回归全部变绿后自动停止临时服务并回收工作树' },
          ],
          telemetryTitle: 'PTY + WORKTREE RUNNER',
          telemetryStatus: '2 WORKTREES · CLEAN EXIT',
          telemetryRows: [
            { label: 'worktree/api', value: 'pnpm test → 24/24 passed (1.3s)', emphasis: true },
            { label: 'worktree/ui', value: 'tsc --noEmit → 0 errors' },
            { label: 'service/vite', value: 'localhost:5173 · stopped on teardown' },
            { label: 'git diff', value: '4 files changed · 0 untracked leaks' },
          ],
        },
        {
          id: 1,
          index: '02',
          label: '桌面 GUI 与浏览器',
          title: '多屏桌面 CUA 与登录态浏览器，一碰键鼠立即让权',
          lead: '直连系统 UI 自动化树与已登录 Chromium 会话，高 DPI 局部放大后再点击；只要检测到鼠标或键盘人工介入，立刻归还控制权。',
          steps: [
            { kind: '观察', text: '抓取窗口原图与辅助功能树，局部 1:1 放大核对控件' },
            { kind: '让权', text: '命中 Human Takeover Lock (409) 时即刻停手不抢键鼠' },
            { kind: '确认', text: '操作后自动回拍画面，确认弹窗与表单状态真实生效' },
          ],
          telemetryTitle: 'DESKTOP CUA & BROWSER',
          telemetryStatus: 'INSTANT TAKEOVER ARMED',
          telemetryRows: [
            { label: 'target', value: 'Chromium · app.local (logged-in)', emphasis: true },
            { label: 'zoom probe', value: '1:1 crop [620, 310, 420×140] verified' },
            { label: 'takeover lock', value: 'human_takeover_active = false' },
            { label: 'post-action', value: 'DOM state + visual settle confirmed' },
          ],
        },
        {
          id: 2,
          index: '03',
          label: 'Android 60fps 真机',
          title: 'kiki-phone 60fps 实机触控与帧差验收',
          lead: '以 60fps scrcpy 实时画面直控实体 Android 手机，支持语义定位与纯视觉拟人触控，每步点按都用前后帧差确认界面真实跳转。',
          steps: [
            { kind: '定位', text: '读取 1080×2400 实时画面与可交互元素边界框' },
            { kind: '点按', text: '按拟人曲线执行点击与滑动，贴近真实手指操作' },
            { kind: '回看', text: '比对操作前后帧差，并把真实截图带回原会话' },
          ],
          telemetryTitle: 'KIKI-PHONE SCRCPY STREAM',
          telemetryStatus: '1080×2400 · 60 FPS',
          telemetryRows: [
            { label: 'device', value: 'Android USB/Wi-Fi · 14 ms stream', emphasis: true },
            { label: 'gesture', value: 'humanTap(540, 1820) · 92 ms curve' },
            { label: 'frame diff', value: 'Δ 18.4% region change · settled', emphasis: true },
            { label: 'readback', value: 'screen verified · returned to session' },
          ],
        },
        {
          id: 3,
          index: '04',
          label: '手机远程连回家',
          title: '出门在外，手机直连家里的 kiki-server',
          lead: '经局域网或自托管端到端加密 kiki-relay（绑定空间 P-256 SPKI 指纹的内层 TLS 1.3）随时从手机看进度、批权限，流量不经过第三方云。',
          steps: [
            { kind: '验签', text: '手机校验本机空间的 P-256 SPKI 指纹，建立内层 TLS 1.3' },
            { kind: '转发', text: '自托管 kiki-relay 仅透传密文帧，中继节点零明文可见' },
            { kind: '接手', text: '手机实时看 diff、审批高危权限或查看真机测试画面' },
          ],
          telemetryTitle: 'KIKI-RELAY E2EE RENDEZVOUS',
          telemetryStatus: 'SPKI PINNED · 24 MS',
          telemetryRows: [
            { label: 'cipher', value: 'Inner TLS 1.3 · P-256 SPKI pinned', emphasis: true },
            { label: 'route', value: 'Phone → kiki-relay → Home kiki-server' },
            { label: 'latency', value: 'RTT 24 ms · standby failover ready' },
            { label: 'relay visibility', value: '0 bytes plaintext · self-hostable Go bin' },
          ],
        },
      ],
    },
    kikiDir: {
      eyebrow: '明文可控',
      heading: '每条规则都是明文。随时查清，一键分享。',
      lead: '角色 Markdown、技能与可撤销记忆全存在本机 ~/.kiki。跑一句 kiki prompt-fields explain 就能查清本地 6 层指令谁最终生效；调好的提示词与模型参数可打包成 Recipe 发给队友，不带走密钥与聊天记录。',
      facts: [
        { title: '自带订阅与密钥', detail: 'Anthropic · Codex/OpenAI · Gemini · Kimi · Copilot · 本地 Ollama' },
        { title: '6 层指令可追溯', detail: 'kiki prompt-fields explain 逐层显示生效与覆盖来源' },
        { title: 'Recipe 干净分享', detail: '只打包提示词与模型参数，密钥与历史留在你本机' },
        { title: '一处守护全端互通', detail: 'Electron 桌面、TUI、Web、VS Code、Zed ACP 与 Android' },
      ],
      files: [
        {
          id: 'config',
          path: 'config.toml',
          note: '模型别名与角色路由',
          lines: [
            { num: '01', text: '# ~/.kiki/config.toml — model routing', kind: 'comment' },
            { num: '02', text: '[models.default]', kind: 'heading' },
            { num: '03', text: 'coordinator = "claude-sonnet-4"', kind: 'key' },
            { num: '04', text: 'implementer = "openai/codex"', kind: 'key' },
            { num: '05', text: 'frontend    = "google/gemini-pro"', kind: 'key' },
            { num: '06', text: 'reviewer    = "anthropic/claude-opus"', kind: 'key' },
            { num: '07', text: '', kind: 'plain' },
            { num: '08', text: '[session]', kind: 'heading' },
            { num: '09', text: 'cache_envelope = "prefix-stable"', kind: 'key' },
            { num: '10', text: 'telemetry = false', kind: 'key' },
          ],
        },
        {
          id: 'reviewer',
          path: 'agents/reviewer.md',
          note: '只读独立审查角色',
          lines: [
            { num: '01', text: '---', kind: 'comment' },
            { num: '02', text: 'name: reviewer', kind: 'key' },
            { num: '03', text: 'mode: read-only', kind: 'key' },
            { num: '04', text: 'model: anthropic/claude-opus', kind: 'key' },
            { num: '05', text: '---', kind: 'comment' },
            { num: '06', text: '# Read-Only Diff Review', kind: 'heading' },
            { num: '07', text: '1. Inspect git diff and @2x shots first.', kind: 'plain' },
            { num: '08', text: '2. Reject unverified mocks or silent catch.', kind: 'plain' },
            { num: '09', text: '3. Return findings straight to main thread.', kind: 'plain' },
          ],
        },
        {
          id: 'recipe',
          path: 'recipes/review.json',
          note: '脱敏可分享 Recipe',
          lines: [
            { num: '01', text: '{', kind: 'plain' },
            { num: '02', text: '  "name": "split-and-review",', kind: 'heading' },
            { num: '03', text: '  "roles": ["implementer", "reviewer"],', kind: 'key' },
            { num: '04', text: '  "models": {', kind: 'key' },
            { num: '05', text: '    "implementer": "openai/codex",', kind: 'key' },
            { num: '06', text: '    "reviewer": "anthropic/claude-opus"', kind: 'key' },
            { num: '07', text: '  },', kind: 'plain' },
            { num: '08', text: '  "includeSecrets": false,', kind: 'comment' },
            { num: '09', text: '  "includeHistory": false', kind: 'comment' },
            { num: '10', text: '}', kind: 'plain' },
          ],
        },
        {
          id: 'agents',
          path: 'prompt-fields explain',
          note: '6 层指令生效追踪',
          lines: [
            { num: '01', text: '$ kiki prompt-fields explain', kind: 'comment' },
            { num: '02', text: 'L1 built-in   default-harness (base)', kind: 'plain' },
            { num: '03', text: 'L2 user       ~/.kiki/AGENTS.md', kind: 'key' },
            { num: '04', text: 'L3 workspace  ./AGENTS.md (active)', kind: 'heading' },
            { num: '05', text: 'L4 directory  ./src/AGENTS.md', kind: 'key' },
            { num: '06', text: 'L5 role       agents/reviewer.md', kind: 'key' },
            { num: '07', text: 'L6 memory     ~/.kiki/memory/ (undoable)', kind: 'plain' },
            { num: '08', text: '', kind: 'plain' },
            { num: '09', text: 'Winner: L5 -> L4 -> L3 · 0 hidden rules', kind: 'heading' },
          ],
        },
      ],
    },
    closing: {
      heading: 'MIT 开源，零默认遥测。不顺手的地方直接 fork。',
      meta: 'macOS · Windows · Linux · Android · 自带密钥与订阅',
      footerNote: 'Kiki · MIT 开源 Agent 运行时 · 零默认遥测',
    },
  },
  en: {
    primaryCta: `Download ${KIKI_RELEASE_VERSION}`,
    nav: {
      loop: 'Split & Review',
      surfaces: 'Real Screens',
      kikiDir: 'Plain ~/.kiki',
      docs: 'Docs',
      plugins: 'Plugins',
      recipes: 'Recipes',
      changelog: 'Changelog',
      github: 'GitHub',
    },
    hero: {
      headline: 'Bring your models. Own the harness.',
      subhead:
        'Kiki is an open-source agent runtime on your machine. Plug in Claude, Codex, Gemini, or local models—assign implementation and read-only review to different models in one session, and test on real screens.',
      docsLink: 'Documentation',
      copyIdle: 'Copy',
      copyDone: 'Copied',
      copyFail: 'Selected',
      modes: [
        {
          id: 0,
          index: '01',
          label: 'Split & Review',
          traceLead: 'main → implementer:codex · frontend:gemini → reviewer:claude',
          traceResult: '24 passed · merged',
        },
        {
          id: 1,
          index: '02',
          label: 'Real Screens',
          traceLead: 'kiki-phone 60fps scrcpy · desktop CUA · browser',
          traceResult: 'instant takeover',
        },
        {
          id: 2,
          index: '03',
          label: 'Plain ~/.kiki',
          traceLead: 'prompt-fields explain · 3GB+ <1s open',
          traceResult: 'E2EE kiki-relay',
        },
      ],
    },
    loop: {
      eyebrow: 'SPLIT & REVIEW',
      heading: 'Your agents split the work. And review each other.',
      lead: 'Hand a task to your lead session: it dispatches implementation across models in isolated worktrees, then sends a read-only reviewer to check the real diff—returning findings straight back with zero copy-paste.',
      scenarios: [
        {
          id: 0,
          title: 'Write with one model, review with another',
          summary: 'Read-only reviewer inspects the actual diff and reports back in-session',
          sessionTag: 'session/checkout-retry · main',
          badge: 'APPROVE · 24/24',
          badgeTone: 'ok',
        },
        {
          id: 1,
          title: '3GB+ sub-second open & prefix-safe compaction',
          summary: 'Worker index opens 3GB+ histories in <1s while holding 99%+ cache hits',
          sessionTag: 'session/kernel-refactor · 256k window',
          badge: '99.2% KV HIT',
          badgeTone: 'ok',
        },
        {
          id: 2,
          title: 'Close the app, keep running & meet in Rooms',
          summary: 'kiki-server keeps runs alive; cron patrols wake sessions via ThreadSend',
          sessionTag: 'room/release-v07 · 3 participants',
          badge: 'LIVE WAKE',
          badgeTone: 'accent',
        },
      ],
      stageCopy: {
        coordinatorRole: 'main · lead session',
        coordinatorCmd: 'AgentRun(implementer → wt-api) + AgentRun(frontend → wt-ui)',
        laneAFile: 'wt-api · src/retry.ts (+28 -9)',
        laneACheck: 'vitest 24/24 passed (1.3s)',
        laneBFile: 'wt-ui · CheckoutSheet.tsx',
        laneBCheck: '@2x visual diff clean',
        gateTitle: 'Read-Only Review · reviewer (Claude)',
        gateNote: 'Caught race condition at retry.ts:84 → returned to implementer for lock + test',
        gateOutcome: 'R2 approved · findings returned in-session & merged to main',
        cacheTitle: 'TurnCacheEnvelope Prefix Stability',
        cacheColdStartLabel: '3.2 GB Sub-Second Open',
        cacheColdStartSub: 'Background worker index restores live tail in 380 ms',
        cachePrefixLabel: '99.2% Prompt Cache Hit',
        cachePrefixSub: 'System, tools, and sealed turns stay immutable; summaries append at tail',
        cacheDeltaLabel: '256k Long-Horizon Window',
        cacheDeltaSub: '41.4k active tokens · 64% lower continuation latency',
        cacheCostNote: 'Cached continuation $0.08 vs $1.94 uncached baseline',
        roomTriggerLabel: '09:00 · cron/sys-patrol',
        roomTriggerDetail: 'Detected staging queue p99 spike to 1.42s and archived trace snapshot',
        roomWakeLabel: '09:00:04 · ThreadSend(wake=true)',
        roomWakeDetail: 'Woke idle main session on kiki-server with trace anchor and 3 commit diffs',
        roomMergeLabel: '09:04:19 · Room #release-v07',
        roomMergeDetail: 'Implementer and reviewer verified patch in-thread and pushed mobile receipt',
      },
    },
    surfaces: {
      eyebrow: 'BEYOND THE TERMINAL',
      heading: 'Test the fix where the bug actually lives.',
      lead: 'With MIT plugins, your agents tap physical Android phones at 60fps, drive multi-DPI desktops and logged-in browsers, and bring the real screen back to the session—touch your mouse or keyboard and Kiki yields immediately.',
      items: [
        {
          id: 0,
          index: '01',
          label: 'Terminal & Worktrees',
          title: 'Interactive PTY, git worktrees, and managed service watchers',
          lead: 'Isolate parallel writers in dedicated git worktrees with managed dev servers and test runners that tear down cleanly after checks.',
          steps: [
            { kind: 'Isolate', text: 'Provision wt-api and wt-ui worktrees with disjoint write scopes' },
            { kind: 'Observe', text: 'Stream test exit codes, stack frames, and live port health' },
            { kind: 'Verify', text: 'Confirm green suites and terminate temporary services on exit' },
          ],
          telemetryTitle: 'PTY + WORKTREE RUNNER',
          telemetryStatus: '2 WORKTREES · CLEAN EXIT',
          telemetryRows: [
            { label: 'worktree/api', value: 'pnpm test → 24/24 passed (1.3s)', emphasis: true },
            { label: 'worktree/ui', value: 'tsc --noEmit → 0 errors' },
            { label: 'service/vite', value: 'localhost:5173 · stopped on teardown' },
            { label: 'git diff', value: '4 files changed · 0 untracked leaks' },
          ],
        },
        {
          id: 1,
          index: '02',
          label: 'Desktop & Browser',
          title: 'Multi-DPI desktop CUA and logged-in browser with instant takeover',
          lead: 'Inspect native accessibility trees and live Chromium sessions with zoomed region checks — touch your mouse or keyboard and Kiki yields immediately.',
          steps: [
            { kind: 'Inspect', text: 'Capture native window bounds and zoom dense high-DPI controls' },
            { kind: 'Yield', text: 'Pause immediately on Human Takeover Lock (409) without fighting cursor' },
            { kind: 'Verify', text: 'Read back post-action screenshot and settled DOM state' },
          ],
          telemetryTitle: 'DESKTOP CUA & BROWSER',
          telemetryStatus: 'INSTANT TAKEOVER ARMED',
          telemetryRows: [
            { label: 'target', value: 'Chromium · app.local (logged-in)', emphasis: true },
            { label: 'zoom probe', value: '1:1 crop [620, 310, 420×140] verified' },
            { label: 'takeover lock', value: 'human_takeover_active = false' },
            { label: 'post-action', value: 'DOM state + visual settle confirmed' },
          ],
        },
        {
          id: 2,
          index: '03',
          label: 'Android 60fps Phone',
          title: 'kiki-phone 60fps live touch and frame-diff verification',
          lead: 'Control physical Android devices over a 60fps scrcpy stream with semantic or pure-vision humanized touch, proving each tap with real frame-diff deltas.',
          steps: [
            { kind: 'Locate', text: 'Read 1080×2400 live frames and interactive control bounds' },
            { kind: 'Act', text: 'Dispatch humanized tap and swipe trajectories over scrcpy' },
            { kind: 'Verify', text: 'Measure frame-diff delta and bring the real screen back to session' },
          ],
          telemetryTitle: 'KIKI-PHONE SCRCPY STREAM',
          telemetryStatus: '1080×2400 · 60 FPS',
          telemetryRows: [
            { label: 'device', value: 'Android USB/Wi-Fi · 14 ms stream', emphasis: true },
            { label: 'gesture', value: 'humanTap(540, 1820) · 92 ms curve' },
            { label: 'frame diff', value: 'Δ 18.4% region change · settled', emphasis: true },
            { label: 'readback', value: 'screen verified · returned to session' },
          ],
        },
        {
          id: 3,
          index: '04',
          label: 'Pick Up on Phone',
          title: 'Walk away from your desk, steer from your phone',
          lead: 'Connect Android to your desktop kiki-server over LAN or self-hosted E2EE kiki-relay (inner TLS 1.3 pinned to your space P-256 SPKI fingerprint)—zero cloud middleman.',
          steps: [
            { kind: 'Pin', text: 'Verify your space P-256 SPKI fingerprint over inner TLS 1.3' },
            { kind: 'Relay', text: 'Self-hosted kiki-relay forwards encrypted frames with zero plaintext' },
            { kind: 'Steer', text: 'Review diffs, approve actions, or inspect live screens from anywhere' },
          ],
          telemetryTitle: 'KIKI-RELAY E2EE RENDEZVOUS',
          telemetryStatus: 'SPKI PINNED · 24 MS',
          telemetryRows: [
            { label: 'cipher', value: 'Inner TLS 1.3 · P-256 SPKI pinned', emphasis: true },
            { label: 'route', value: 'Phone → kiki-relay → Home kiki-server' },
            { label: 'latency', value: 'RTT 24 ms · standby failover ready' },
            { label: 'relay visibility', value: '0 bytes plaintext · self-hostable Go bin' },
          ],
        },
      ],
    },
    kikiDir: {
      eyebrow: 'PLAIN FILES & RECIPES',
      heading: 'Every rule is a plain file. Trace it or share a Recipe.',
      lead: 'Roles, skills, and undoable memory stay as readable files in ~/.kiki. Run kiki prompt-fields explain to see which of the 6 local layers won, or pack tuned prompts and model settings into a clean Recipe without exposing keys or chat logs.',
      facts: [
        { title: 'Bring Your Own Keys & Subs', detail: 'Anthropic · Codex/OpenAI · Gemini · Kimi · Copilot · local Ollama' },
        { title: '6-Layer Prompt Explain', detail: 'kiki prompt-fields explain traces winning & shadowed files' },
        { title: 'Clean Recipe Sharing', detail: 'Export prompt & model tuning without keys or chat history' },
        { title: 'One Daemon, Every Client', detail: 'Electron 44, TUI, Web, VS Code, Zed ACP, and Android' },
      ],
      files: [
        {
          id: 'config',
          path: 'config.toml',
          note: 'Model aliases & role routing',
          lines: [
            { num: '01', text: '# ~/.kiki/config.toml — model routing', kind: 'comment' },
            { num: '02', text: '[models.default]', kind: 'heading' },
            { num: '03', text: 'coordinator = "claude-sonnet-4"', kind: 'key' },
            { num: '04', text: 'implementer = "openai/codex"', kind: 'key' },
            { num: '05', text: 'frontend    = "google/gemini-pro"', kind: 'key' },
            { num: '06', text: 'reviewer    = "anthropic/claude-opus"', kind: 'key' },
            { num: '07', text: '', kind: 'plain' },
            { num: '08', text: '[session]', kind: 'heading' },
            { num: '09', text: 'cache_envelope = "prefix-stable"', kind: 'key' },
            { num: '10', text: 'telemetry = false', kind: 'key' },
          ],
        },
        {
          id: 'reviewer',
          path: 'agents/reviewer.md',
          note: 'Read-only diff reviewer',
          lines: [
            { num: '01', text: '---', kind: 'comment' },
            { num: '02', text: 'name: reviewer', kind: 'key' },
            { num: '03', text: 'mode: read-only', kind: 'key' },
            { num: '04', text: 'model: anthropic/claude-opus', kind: 'key' },
            { num: '05', text: '---', kind: 'comment' },
            { num: '06', text: '# Read-Only Diff Review', kind: 'heading' },
            { num: '07', text: '1. Inspect git diff and @2x shots first.', kind: 'plain' },
            { num: '08', text: '2. Reject unverified mocks or silent catch.', kind: 'plain' },
            { num: '09', text: '3. Return findings straight to main thread.', kind: 'plain' },
          ],
        },
        {
          id: 'recipe',
          path: 'recipes/review.json',
          note: 'Key-free shareable Recipe',
          lines: [
            { num: '01', text: '{', kind: 'plain' },
            { num: '02', text: '  "name": "split-and-review",', kind: 'heading' },
            { num: '03', text: '  "roles": ["implementer", "reviewer"],', kind: 'key' },
            { num: '04', text: '  "models": {', kind: 'key' },
            { num: '05', text: '    "implementer": "openai/codex",', kind: 'key' },
            { num: '06', text: '    "reviewer": "anthropic/claude-opus"', kind: 'key' },
            { num: '07', text: '  },', kind: 'plain' },
            { num: '08', text: '  "includeSecrets": false,', kind: 'comment' },
            { num: '09', text: '  "includeHistory": false', kind: 'comment' },
            { num: '10', text: '}', kind: 'plain' },
          ],
        },
        {
          id: 'agents',
          path: 'prompt-fields explain',
          note: '6-layer prompt provenance',
          lines: [
            { num: '01', text: '$ kiki prompt-fields explain', kind: 'comment' },
            { num: '02', text: 'L1 built-in   default-harness (base)', kind: 'plain' },
            { num: '03', text: 'L2 user       ~/.kiki/AGENTS.md', kind: 'key' },
            { num: '04', text: 'L3 workspace  ./AGENTS.md (active)', kind: 'heading' },
            { num: '05', text: 'L4 directory  ./src/AGENTS.md', kind: 'key' },
            { num: '06', text: 'L5 role       agents/reviewer.md', kind: 'key' },
            { num: '07', text: 'L6 memory     ~/.kiki/memory/ (undoable)', kind: 'plain' },
            { num: '08', text: '', kind: 'plain' },
            { num: '09', text: 'Winner: L5 -> L4 -> L3 · 0 hidden rules', kind: 'heading' },
          ],
        },
      ],
    },
    closing: {
      heading: 'MIT licensed. Zero telemetry. Fork anything you want to change.',
      meta: 'macOS · Windows · Linux · Android · Bring your own keys & subscriptions',
      footerNote: 'Kiki · Open-Source Agent Runtime · Zero Telemetry',
    },
  },
}
