export type HomeLocale = 'zh' | 'en'
export type HarnessHeroMode = 0 | 1 | 2
export type OrchestrateScenarioId = 0 | 1 | 2
export type SurfaceTabId = 0 | 1 | 2 | 3
export type AlwaysOnScenarioId = 0 | 1 | 2
export type LocalFileId = 'reviewer' | 'config' | 'recipe' | 'explain'
export type DownloadPlatform = 'default' | 'macos-arm64' | 'macos-x64' | 'windows' | 'linux' | 'android'

export const KIKI_RELEASE_VERSION = 'v0.7.6'
const RELEASE_TAG_URL = `https://github.com/X-T-E-R/kiki/releases/tag/kiki-${KIKI_RELEASE_VERSION}`
const RELEASE_DL_BASE = `https://github.com/X-T-E-R/kiki/releases/download/kiki-${KIKI_RELEASE_VERSION}`

export const KIKI_DOWNLOAD_URLS: Record<DownloadPlatform, string> = {
  default: RELEASE_TAG_URL,
  'macos-arm64': `${RELEASE_DL_BASE}/Kiki_0.7.6_aarch64.dmg`,
  'macos-x64': `${RELEASE_DL_BASE}/Kiki_0.7.6_x64.dmg`,
  windows: `${RELEASE_DL_BASE}/Kiki_0.7.6_x64-setup.exe`,
  linux: `${RELEASE_DL_BASE}/Kiki_0.7.6_amd64.AppImage`,
  android: `${RELEASE_DL_BASE}/Kiki_0.7.6_android-release.apk`,
}

export const KIKI_LINKS = {
  releases: RELEASE_TAG_URL,
  github: 'https://github.com/X-T-E-R/kiki',
  plugins: 'https://github.com/X-T-E-R/kiki-plugins',
  recipes: 'https://github.com/X-T-E-R/kiki-recipes',
} as const

export const KIKI_COMMANDS = {
  npm: 'npm install -g kiki-agent',
  curl: 'curl -fsSL https://github.com/X-T-E-R/kiki/releases/latest/download/install.sh | sh',
} as const

export const KIKI_LOGO_PATHS = {
  viewBox: '0 0 512 512',
  bodyPath: 'M34 211L120 120H168L246 230L441 415C277 424 201 386 171 309L120 177Z',
  wingPath: 'M157 273L442 68Q404 276 259 339Z',
  ink: '#1B1A17',
  vermilion: '#C8401A',
} as const

export interface HeroModeSpec {
  id: HarnessHeroMode
  index: string
  label: string
  traceLead: string
  traceResult: string
}

export interface ScenarioSelectorSpec<TId extends number> {
  id: TId
  title: string
  summary: string
  sessionTag: string
  badge: string
  badgeTone: 'ok' | 'accent'
}

export interface SurfaceSpec {
  id: SurfaceTabId
  index: string
  label: string
  title: string
  lead: string
  steps: readonly [
    { kind: string; text: string },
    { kind: string; text: string },
    { kind: string; text: string },
  ]
  stageTitle: string
  stageStatus: string
  diagramItems: readonly { tag: string; label: string; detail: string; emphasis?: boolean }[]
  facts: readonly { label: string; value: string; emphasis?: boolean }[]
}

export interface LocalFileEntry {
  id: LocalFileId
  path: string
  note: string
  lines: readonly { num: string; text: string; kind?: 'comment' | 'key' | 'heading' | 'plain' }[]
}

export interface HomeE4LocaleCopy {
  downloads: {
    labels: Record<DownloadPlatform, string>
    allPlatforms: string
    macosIntelAlt: string
  }
  nav: {
    orchestrate: string
    surfaces: string
    alwaysOn: string
    longRuns: string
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
  orchestrate: {
    eyebrow: string
    heading: string
    lead: string
    scenarios: readonly [
      ScenarioSelectorSpec<0>,
      ScenarioSelectorSpec<1>,
      ScenarioSelectorSpec<2>,
    ]
    stage: {
      leadRole: string
      leadModel: string
      leadTask: string
      branchAName: string
      branchAModel: string
      branchAScope: string
      branchAStatus: string
      branchBName: string
      branchBModel: string
      branchBStatus: string
      branchBScope: string
      checkRole: string
      checkModel: string
      checkNote: string
      checkReturn: string
      personasTitle: string
      personasList: readonly { name: string; role: string; memory: string }[]
      roomTitle: string
      roomNote: string
      roomEntries: readonly { speaker: string; text: string }[]
      importTitle: string
      importSources: readonly { name: string; detail: string }[]
      importReuseTitle: string
      importReuseDetail: string
    }
  }
  surfaces: {
    eyebrow: string
    heading: string
    lead: string
    items: readonly [SurfaceSpec, SurfaceSpec, SurfaceSpec, SurfaceSpec]
  }
  alwaysOn: {
    eyebrow: string
    heading: string
    lead: string
    scenarios: readonly [
      ScenarioSelectorSpec<0>,
      ScenarioSelectorSpec<1>,
      ScenarioSelectorSpec<2>,
    ]
    stage: {
      goalTitle: string
      goalCriteria: readonly string[]
      queueTitle: string
      queueItems: readonly { mode: string; text: string; tone?: 'accent' | 'ok' }[]
      clientsTitle: string
      clientsList: readonly { name: string; note: string }[]
      relayTitle: string
      relayPath: readonly [string, string, string]
      relayDetail: string
      cronTitle: string
      cronItems: readonly { time: string; title: string; detail: string }[]
      inboxTitle: string
      inboxItems: readonly { session: string; prompt: string; state: string; needsYou?: boolean }[]
    }
  }
  longRuns: {
    eyebrow: string
    heading: string
    lead: string
    facts: readonly { title: string; detail: string }[]
    files: readonly LocalFileEntry[]
  }
  closing: {
    heading: string
    meta: string
    footerNote: string
  }
}

export const HOME_E4_COPY: Record<HomeLocale, HomeE4LocaleCopy> = {
  zh: {
    downloads: {
      labels: {
        default: `下载 ${KIKI_RELEASE_VERSION}`,
        'macos-arm64': `下载 macOS 版 ${KIKI_RELEASE_VERSION}`,
        'macos-x64': `下载 macOS Intel 版 ${KIKI_RELEASE_VERSION}`,
        windows: `下载 Windows 版 ${KIKI_RELEASE_VERSION}`,
        linux: `下载 Linux 版 ${KIKI_RELEASE_VERSION}`,
        android: `下载 Android 版 ${KIKI_RELEASE_VERSION}`,
      },
      allPlatforms: '全部平台',
      macosIntelAlt: 'Intel / 全部平台',
    },
    nav: {
      orchestrate: '多模型分工',
      surfaces: '走出终端',
      alwaysOn: '后台与手机',
      longRuns: '长对话与费用',
      docs: '文档',
      plugins: '插件',
      recipes: '配方',
      changelog: '更新日志',
      github: 'GitHub',
    },
    hero: {
      headline: '一个会话，让不同模型一起干活',
      subhead:
        '跑在你电脑上的开源多模型 Agent 工作台（桌面安装包已内置 CLI 与后台服务）。接上已有的 Claude、Codex、Gemini 订阅、API 密钥或本地模型并行派活、结果直回当前对话；还能走出终端操作浏览器、桌面、Android 手机与文档，关掉窗口照样在后台跑。',
      docsLink: '阅读文档',
      copyIdle: '复制',
      copyDone: '已复制',
      copyFail: '已选中',
      modes: [
        {
          id: 0,
          index: '01',
          label: '多模型分工',
          traceLead: 'Codex 改后端 · Gemini 调界面 · Claude 审改动',
          traceResult: '结论直回当前会话',
        },
        {
          id: 1,
          index: '02',
          label: '网页、桌面与真机',
          traceLead: '已登录浏览器 · 桌面软件 · 60fps Android 真机 · Office 文档',
          traceResult: '实操截图带回对话',
        },
        {
          id: 2,
          index: '03',
          label: '关窗续跑与手机接手',
          traceLead: '本机后台持续推进 /goal · 终端桌面网页同会话',
          traceResult: '手机与微信随时审批',
        },
      ],
    },
    orchestrate: {
      eyebrow: '多模型分工',
      heading: '不用在几个窗口间当传话人，结果自己回到原会话',
      lead: '它不是简单的模型下拉框，也不是把几个终端硬摆成一排。主会话按任务把查资料、写代码、调界面和审改动同时派给最合适的模型，子任务各自独立上下文、随时可点开看过程，干完自动汇总回发起处；已有的 Claude Code、Codex、OpenCode 旧对话还能一键导入接着聊。',
      scenarios: [
        {
          id: 0,
          title: '按角色混用不同模型',
          summary: '后端、界面、把关各用最擅长的模型并行推进，结果自动回到当前对话',
          sessionTag: '主会话 · 结账页重试与交互改版',
          badge: '结果已回传主会话',
          badgeTone: 'ok',
        },
        {
          id: 1,
          title: '常驻角色与多角色讨论室（Room）',
          summary: '给常用搭档独立记忆与日常入口，复杂决策拉进同一个多角色讨论室（Room）当面拍板',
          sessionTag: '多角色讨论室（Room）· 架构取舍（3 位参与）',
          badge: '同屏协作',
          badgeTone: 'accent',
        },
        {
          id: 2,
          title: '一键导入 Claude Code 与 Codex',
          summary: '复用本机已有登录，导入旧工具的历史会话继续聊，或把外部 CLI 编入子任务',
          sessionTag: '本机历史迁移 · 原生可续聊',
          badge: '免重头开始',
          badgeTone: 'ok',
        },
      ],
      stage: {
        leadRole: '主会话 · 统筹拆解',
        leadModel: 'Claude',
        leadTask: '拆出接口重试与交互改版两路并行执行，完成后独立核对改动',
        branchAName: '后端实现',
        branchAModel: 'Codex',
        branchAScope: '修改支付重试队列并补齐单元测试',
        branchAStatus: '独立上下文已完成 · 变更已落盘',
        branchBName: '前端界面',
        branchBModel: 'Gemini',
        branchBStatus: '页面交互与实机截图已回传',
        branchBScope: '重做结账弹窗状态与错误恢复提示',
        checkRole: '独立把关 · 只读核对',
        checkModel: 'Claude',
        checkNote: '对照实际改动发现并发重试边界遗漏，直接退回补齐锁与回归测试',
        checkReturn: '核对结论与最终改动自动汇总回主会话',
        personasTitle: '常驻搭档（Persona）',
        personasList: [
          { name: '架构顾问', role: '熟悉仓库历史取舍', memory: '独立长期记忆 · 固定日常入口' },
          { name: '发布值班', role: '盯构建、变更日志与回滚项', memory: '按工作区隔离笔记与偏好' },
        ],
        roomTitle: '多角色讨论室（Room）',
        roomNote: '把 2–6 个常驻角色或现有会话拉进同一线程，在主持人与发言轮次预算下直接定方案',
        roomEntries: [
          { speaker: '后端搭档', text: '建议把幂等键下沉到服务端队列，避免客户端重放。' },
          { speaker: '前端搭档', text: '按钮改为防抖提交并保留草稿状态，断网重连不丢表单。' },
          { speaker: '主持人汇总', text: '方案已定稿，各自回到原会话按约定接口落地。' },
        ],
        importTitle: '内置历史导入（预览后迁入原生会话）',
        importSources: [
          { name: 'Claude Code', detail: '导入本地会话记录，不重复执行旧工具' },
          { name: 'Codex / OpenCode', detail: '直接复用本机 Codex / Copilot 登录继续推进' },
          { name: 'Grok Build / Pi', detail: '保留对话脉络，也支持自定义导入脚本' },
        ],
        importReuseTitle: '外部 CLI 纳入子任务树',
        importReuseDetail: '已装好的外部代理 CLI 也能作为子任务节点被主会话统一调度，无需二选一。',
      },
    },
    surfaces: {
      eyebrow: '走出终端',
      heading: '手伸出终端：网页、桌面、真机和文档直接办',
      lead: '单测通过不代表页面真能点，日常工作也不止写代码。按需开启官方插件并授权后，Kiki 可以直接操作已登录浏览器、桌面软件、60fps Android 手机与本地 Office 文档，把实操画面带回对话。',
      items: [
        {
          id: 0,
          index: '01',
          label: '已登录浏览器',
          title: '直接进你已登录的网页办事，不用截图贴来贴去',
          lead: '免去反复导出截图或把密码交给云端代理：通过 Chrome / Edge 扩展接管现有登录态，或拉起独立隔离窗口，让 Agent 自己看页面、点按钮、带回结果。',
          steps: [
            { kind: '内网核查', text: '带着现有登录态进后台筛选订单、核对异常条目并导出明细表' },
            { kind: '本地回归', text: '自动打开 localhost 跑完表单提交、报错提示与结账流程' },
            { kind: '前后对照', text: '改完前端页面后实拍改版前后截图，直接贴回当前会话核对' },
          ],
          stageTitle: '执行切片 · 核查后台结算并验收结账页',
          stageStatus: '沿用本地登录态',
          diagramItems: [
            { tag: '目标', label: '财务后台与本地 localhost:5173 结账页', detail: '通过 Chrome / Edge 扩展读取现有标签页，免重复扫码登录' },
            { tag: '动作', label: '筛选近 7 日异常单 → 跑通结账表单校验', detail: '按页面真实元素定位点击与填表，等待状态稳定' },
            { tag: '回传', label: '异常订单汇总表 + 改版前后页面截图', detail: '结果直接落回当前对话，无需人工切屏截图', emphasis: true },
          ],
          facts: [
            { label: '连接方式', value: 'Chrome / Edge 扩展 · 独立隔离窗口 · CDP', emphasis: true },
            { label: '权限边界', value: '按浏览器手动开启并逐项授权' },
          ],
        },
        {
          id: 1,
          index: '02',
          label: '桌面软件控制',
          title: '没有 API 的桌面客户端也能直接操作，一碰键鼠立即让权',
          lead: '遇到只提供客户端界面的老软件或图形工具，不用人肉复制粘贴：Kiki 读取原生控件并在高分屏局部放大后操作，同时绝不跟你抢鼠标。',
          steps: [
            { kind: '无 API 录入', text: '操作财务、ERP 或内部桌面客户端，完成重复填单与批量导出' },
            { kind: '跨窗口联动', text: '识别原生控件并局部放大密排按钮，在多个桌面软件间核对状态' },
            { kind: '随时接管', text: 'macOS 支持后台静默点击；交互桌面下你一动键鼠立刻停手让权' },
          ],
          stageTitle: '执行切片 · 核对桌面客户端工单并导出',
          stageStatus: '人工一碰即让权',
          diagramItems: [
            { tag: '目标', label: '本地桌面工单客户端（无开放 API）', detail: '读取系统窗口控件树，密排按钮先局部 1:1 放大确认' },
            { tag: '动作', label: '按条件勾选工单 → 触发批量导出', detail: 'macOS 后台静默执行；Windows 交互桌面检测到人工输入即暂停', emphasis: true },
            { tag: '回传', label: '导出完成弹窗截图 + 本地文件路径', detail: '操作后回看窗口状态，确认动作真实落地' },
          ],
          facts: [
            { label: 'macOS / Windows', value: 'macOS 支持后台静默；Windows 交互桌面随时让权', emphasis: true },
            { label: '启用方式', value: '默认关闭，按需在设置或插件目录开启' },
          ],
        },
        {
          id: 2,
          index: '03',
          label: 'Android 60fps 真机',
          title: '工作台内嵌 60fps 实体手机画面，直接点按验真机',
          lead: '模拟器复现不了的机型错位与触控问题，直接连上实体 Android 手机：60fps 实时画面嵌在工作台右侧，点按滑动全程可见，你随时能插手接管。',
          steps: [
            { kind: '真机复现', text: '沿真实用户路径点按滑动，当场定位移动端弹窗遮挡或错位' },
            { kind: '流程走查', text: '自动跑完搜索、登录、多步表单与返回栈，检查键盘遮挡问题' },
            { kind: '留存实拍', text: '把操作前后的实体手机屏幕画面直接留在会话里供团队复核' },
          ],
          stageTitle: '执行切片 · 实体手机复现结账弹窗遮挡',
          stageStatus: '60fps 实时画面',
          diagramItems: [
            { tag: '目标', label: 'USB / 无线连接的实体 Android 手机', detail: '工作台右侧实时 60fps 投屏预览，告别盲操作' },
            { tag: '动作', label: '打开商品页 → 唤起结算弹窗 → 弹出输入法', detail: '结合控件语义与视觉定位执行点按滑动' },
            { tag: '回传', label: '遮挡现场实拍 + 修复后真机复验截图', detail: '确认界面真实变化后再推进下一步', emphasis: true },
          ],
          facts: [
            { label: '连接方式', value: 'USB / 无线 ADB 实体 Android 手机（scrcpy 60fps）', emphasis: true },
            { label: '协作方式', value: '工作台同屏观看，随时手动点按接管' },
          ],
        },
        {
          id: 3,
          index: '04',
          label: 'Office 文档与远程 SSH',
          title: '敏感文档留在本地直接改，远端服务器也能在同会话直连',
          lead: '合同、财报与汇报稿不必传给第三方网页转换器；本机直接读写 Office 与 PDF，还能在输入框挂上多台 SSH 主机一起排查线上与训练任务。',
          steps: [
            { kind: '本地改文档', text: '本机解析 PDF、修改 Word 批注或更新 PPT 排版，原件不出电脑' },
            { kind: '双表核对', text: '本地比对两份 Excel / CSV 台账差异，直接输出可交付核对表' },
            { kind: '远端 SSH', text: '输入框直接挂载多台 Linux / GPU 服务器，查日志、改配置、盯训练' },
          ],
          stageTitle: '执行切片 · 核对季度台账并查远端训练日志',
          stageStatus: '全程本机与自有主机',
          diagramItems: [
            { tag: '目标', label: '本机季度 Excel 台账 + 远端 GPU 节点', detail: '同一会话里同时访问本地文件夹与已挂载 SSH 主机' },
            { tag: '动作', label: '比对两份表格差异 → 写入修订版 .xlsx → 拉取远端报错栈', detail: '所有文件读写都在本机与自有服务器间完成' },
            { tag: '回传', label: '差异摘要、更新后的表格与远端日志定位', detail: '零外部网盘转存，数据归属清晰', emphasis: true },
          ],
          facts: [
            { label: '官方办公插件', value: 'Kiki Extract · Kiki Office Suite · Kiki Work', emphasis: true },
            { label: '远程能力', value: '原生挂载多台 SSH 主机读写文件与执行命令' },
          ],
        },
      ],
    },
    alwaysOn: {
      eyebrow: '后台运行与手机接手',
      heading: '关掉窗口任务还在跑，离开工位用手机接着管',
      lead: '会话跑在你本机的 kiki-server 后台服务里，关掉界面窗口不会中断正在推进的任务（在托盘主动停止服务才会退出）。桌面版、终端 kiki、网页端、VS Code 与 Zed 打开的是同一段对话；出门在外用 Android、微信或 QQ 就能看进展、回问题、批权限。',
      scenarios: [
        {
          id: 0,
          title: '/goal 目标与排队消息',
          summary: '写清完成标准交给 /goal 跨轮推进，忙时随时追加想法进队列不用干等',
          sessionTag: '本地后台服务 · /goal 持续推进中',
          badge: '关窗不中断',
          badgeTone: 'ok',
        },
        {
          id: 1,
          title: '终端开的活，桌面和手机接着看',
          summary: '全端共享同一个本机会话，外出走局域网或自托管加密中继直连家里电脑',
          sessionTag: 'kiki-server · 多端实时同步',
          badge: '同一段对话',
          badgeTone: 'ok',
        },
        {
          id: 2,
          title: '定时巡检与「需要你」收件箱',
          summary: '按本地时区跑 Cron 定时检查，侧栏只高亮真正等你拍板或审批的会话',
          sessionTag: '后台巡检与待办收件箱',
          badge: '2 项待你确认',
          badgeTone: 'accent',
        },
      ],
      stage: {
        goalTitle: '/goal 挂起目标（跨轮自动推进）',
        goalCriteria: [
          '补齐结算模块的超时重试与并发回归测试',
          '所有受影响单测通过，且不改动外部接口签名',
          '整理改动摘要与风险点，等待合并确认',
        ],
        queueTitle: 'Agent 正忙时的消息队列（逐条控制送达时机）',
        queueItems: [
          { mode: '空闲投递', text: '这轮跑完后，顺手把重试配置说明补进文档。' },
          { mode: '下一步插入', text: '先优先看 timeout 分支，旧日志格式别动。', tone: 'ok' },
          { mode: '立即打断', text: '停一下，先别跑全量构建，改测单个用例。', tone: 'accent' },
        ],
        clientsTitle: '所有入口连向同一个本机 kiki-server',
        clientsList: [
          { name: '桌面版与 Web', note: '关窗留在托盘，重开秒回现场' },
          { name: '终端 kiki (TUI)', note: '命令与对话记录与桌面完全同步' },
          { name: 'VS Code / Zed', note: '在编辑器里直接续接同一个会话' },
          { name: 'Android / 微信 / QQ', note: '外出看进度、回答提问、审批权限' },
        ],
        relayTitle: '离家远程直连',
        relayPath: ['手机 / 微信', '局域网或自托管 kiki-relay', '家里电脑 kiki-server'],
        relayDetail: '走本机局域网或你自己部署的加密中继转发，聊天与代码内容不经过第三方云。',
        cronTitle: '本地时区定时任务（Cron）',
        cronItems: [
          { time: '每天 09:00', title: '依赖与构建巡检', detail: '检查夜间构建日志，有异常才把定位摘要发给负责会话' },
          { time: '每周五 17:30', title: '本周变更整理', detail: '按工作区汇总已合并改动，生成待确认的周报草稿' },
        ],
        inboxTitle: '侧栏「需要你」收件箱',
        inboxItems: [
          { session: 'checkout-retry', prompt: '请求执行数据库迁移脚本，等待权限审批', state: '待审批', needsYou: true },
          { session: 'docs-refresh', prompt: '两个页面导航方案等你二选一', state: '等你回答', needsYou: true },
          { session: 'nightly-tests', prompt: '正在后台执行回归测试', state: '后台静默运行' },
        ],
      },
    },
    longRuns: {
      eyebrow: '长对话与费用',
      heading: '跑一整周也不卡不糊涂，花费和规则全在你手里',
      lead: '跑上几百轮的大任务，最怕客户端越开越卡、压缩完丢掉关键约束，或者额度莫名其妙耗光。Kiki 把会话索引、缓存前缀、用量规则和配置文件全部摊开在你本机。',
      facts: [
        { title: '大对话秒开与保缓存续跑', detail: '几 GB 历史不到 1 秒打开；压缩保留缓存前缀，省去重复计费与手动交接' },
        { title: '工作笔记与可撤销记忆', detail: '跨轮笔记随任务续接，全局 / 工作区 / 角色三层记忆可随时逐条撤销' },
        { title: '用量与并发限流透明可见', detail: '用量面板直接标出哪条并发规则挡住了排队请求，不黑盒干等' },
        { title: '本地归属与配方（Recipe）分享', detail: '密钥、对话和配置都在 ~/.kiki；导出配方（Recipe）只分享提示词与参数' },
      ],
      files: [
        {
          id: 'reviewer',
          path: 'agents/reviewer.md',
          note: '纯文本 Markdown 角色定义',
          lines: [
            { num: '01', text: '---', kind: 'comment' },
            { num: '02', text: 'name: reviewer', kind: 'key' },
            { num: '03', text: 'description: Check diff & test output', kind: 'plain' },
            { num: '04', text: 'model_alias: anthropic/claude-opus', kind: 'key' },
            { num: '05', text: 'thinking_effort: high', kind: 'key' },
            { num: '06', text: 'tools: [Read, Grep, Glob, Bash]', kind: 'key' },
            { num: '07', text: 'disallowedTools: [Write, Edit]', kind: 'heading' },
            { num: '08', text: '---', kind: 'comment' },
            { num: '09', text: '# Independent Diff Check', kind: 'heading' },
            { num: '10', text: 'Read git diff and test output first.', kind: 'plain' },
            { num: '11', text: 'Return findings to the lead session.', kind: 'plain' },
          ],
        },
        {
          id: 'config',
          path: 'config.toml',
          note: '多厂商订阅、API 密钥与本地 Ollama',
          lines: [
            { num: '01', text: '# ~/.kiki/config.toml (keys stay in credentials/credentials.toml)', kind: 'comment' },
            { num: '02', text: 'default_model = "anthropic/claude-sonnet"', kind: 'key' },
            { num: '03', text: '', kind: 'plain' },
            { num: '04', text: '[providers."local-ollama"]', kind: 'heading' },
            { num: '05', text: 'type = "openai"', kind: 'key' },
            { num: '06', text: 'base_url = "http://127.0.0.1:11434/v1"', kind: 'key' },
            { num: '07', text: '', kind: 'plain' },
            { num: '08', text: '[models."local/qwen3-coder"]', kind: 'heading' },
            { num: '09', text: 'provider = "local-ollama"', kind: 'key' },
            { num: '10', text: 'model = "qwen3-coder"', kind: 'key' },
            { num: '11', text: 'capabilities = ["tool_use"]', kind: 'key' },
          ],
        },
        {
          id: 'recipe',
          path: 'recipe.toml',
          note: '可分享的配方（Recipe）清单，不含密钥与历史',
          lines: [
            { num: '01', text: 'schema_version = 1', kind: 'key' },
            { num: '02', text: 'id = "focused-coding"', kind: 'heading' },
            { num: '03', text: 'name = "Focused Coding Preset"', kind: 'key' },
            { num: '04', text: 'version = "1.0.0"', kind: 'key' },
            { num: '05', text: '', kind: 'plain' },
            { num: '06', text: '[options.verify_tests]', kind: 'heading' },
            { num: '07', text: 'name = "Run affected tests before replying"', kind: 'plain' },
            { num: '08', text: 'default = true', kind: 'key' },
            { num: '09', text: '', kind: 'plain' },
            { num: '10', text: '[prompts]', kind: 'heading' },
            { num: '11', text: 'steering = { text = "Verify diffs before finishing.", when = "verify_tests" }', kind: 'plain' },
          ],
        },
        {
          id: 'explain',
          path: '$ kiki prompt-fields',
          note: '查看本地提示词字段的生效来源',
          lines: [
            { num: '01', text: '$ kiki prompt-fields explain system.language', kind: 'comment' },
            { num: '02', text: 'field:  system.language', kind: 'heading' },
            { num: '03', text: 'status: effective', kind: 'key' },
            { num: '04', text: '', kind: 'plain' },
            { num: '05', text: 'source chain (low -> high):', kind: 'comment' },
            { num: '06', text: '  1. built-in default (shadowed)', kind: 'plain' },
            { num: '07', text: '  2. ~/.kiki/config.toml (shadowed)', kind: 'plain' },
            { num: '08', text: '  3. recipe focused-coding (effective)', kind: 'heading' },
            { num: '09', text: '', kind: 'plain' },
            { num: '10', text: 'value: Reply in the user language.', kind: 'key' },
          ],
        },
      ],
    },
    closing: {
      heading: '拿手头正在做的一件事试试。',
      meta: 'MIT 开源 · 默认零遥测 · 自带订阅或密钥 · macOS（已公证） · Windows · Linux · Android',
      footerNote: 'Kiki · MIT 开源多模型 Agent 工作台 · 默认零遥测',
    },
  },
  en: {
    downloads: {
      labels: {
        default: `Download ${KIKI_RELEASE_VERSION}`,
        'macos-arm64': `Download for macOS`,
        'macos-x64': `Download for macOS (Intel)`,
        windows: `Download for Windows`,
        linux: `Download for Linux`,
        android: `Download for Android`,
      },
      allPlatforms: 'All platforms',
      macosIntelAlt: 'Intel / All platforms',
    },
    nav: {
      orchestrate: 'Multi-Model',
      surfaces: 'Beyond Terminal',
      alwaysOn: 'Always On',
      longRuns: 'Long Runs & Cost',
      docs: 'Docs',
      plugins: 'Plugins',
      recipes: 'Recipes',
      changelog: 'Changelog',
      github: 'GitHub',
    },
    hero: {
      headline: 'One session. Every model on its best job.',
      subhead:
        'Kiki is an open-source multi-model agent app and CLI on your machine (the desktop installer includes the CLI and local daemon). Plug in Claude, Codex, or Gemini subscriptions, API keys, or local models like Ollama to delegate work in parallel—drive browsers, desktops, 60fps Android phones, and Office docs, and keep jobs moving when you close the window.',
      docsLink: 'Documentation',
      copyIdle: 'Copy',
      copyDone: 'Copied',
      copyFail: 'Selected',
      modes: [
        {
          id: 0,
          index: '01',
          label: 'Multi-Model',
          traceLead: 'Codex backend · Gemini UI · Claude diff review',
          traceResult: 'back in one session',
        },
        {
          id: 1,
          index: '02',
          label: 'Browser, Desktop & Phone',
          traceLead: 'Signed-in browser · desktop apps · 60fps Android · Office',
          traceResult: 'live screen returned',
        },
        {
          id: 2,
          index: '03',
          label: 'Background & Mobile',
          traceLead: 'Background /goal service · shared across CLI & GUI',
          traceResult: 'steer from phone',
        },
      ],
    },
    orchestrate: {
      eyebrow: 'MULTI-MODEL ORCHESTRATION',
      heading: 'Stop playing courier between four model windows.',
      lead: 'Kiki is neither a plain model dropdown nor four terminal tabs bolted side by side. Your lead session delegates research, coding, UI work, and diff review to the right models in parallel—each in its own inspectable context—and brings results straight back. Existing Claude Code, Codex, and OpenCode chats import in one step.',
      scenarios: [
        {
          id: 0,
          title: 'Mix models by role',
          summary: 'Send backend, UI, and final checks to different models in parallel—results land back in your thread',
          sessionTag: 'Lead session · Checkout retry & UI refresh',
          badge: 'Returned to session',
          badgeTone: 'ok',
        },
        {
          id: 1,
          title: 'Resident personas & Rooms',
          summary: 'Give recurring teammates their own memory and daily chat, or pull 2–6 into one Room to settle a design',
          sessionTag: 'Room · Architecture decision (3 participants)',
          badge: 'Shared thread',
          badgeTone: 'accent',
        },
        {
          id: 2,
          title: 'Import from Claude Code & Codex',
          summary: 'Reuse your existing Codex or Copilot sign-in, import old sessions natively, or dispatch external CLIs',
          sessionTag: 'Local migration · Resumable natively',
          badge: 'No fresh start required',
          badgeTone: 'ok',
        },
      ],
      stage: {
        leadRole: 'Lead session · Orchestrator',
        leadModel: 'Claude',
        leadTask: 'Split API retry handling and checkout UI updates into parallel subagents, then verify the combined diff',
        branchAName: 'Backend work',
        branchAModel: 'Codex',
        branchAScope: 'Update payment retry queue and add unit tests',
        branchAStatus: 'Isolated context done · changes saved',
        branchBName: 'Frontend UI',
        branchBModel: 'Gemini',
        branchBScope: 'Refine checkout states and error recovery copy',
        branchBStatus: 'Interactive states & screenshots returned',
        checkRole: 'Independent check · Read-only',
        checkModel: 'Claude',
        checkNote: 'Spotted a concurrent retry race in the diff and sent it back for a lock plus regression test',
        checkReturn: 'Verified summary and final changes merged back into the lead session',
        personasTitle: 'Resident Personas',
        personasList: [
          { name: 'Architecture Partner', role: 'Knows your repo trade-offs', memory: 'Dedicated long-term memory · pinned daily thread' },
          { name: 'Release Captain', role: 'Tracks builds, changelogs, and rollbacks', memory: 'Scoped notes and preferences per workspace' },
        ],
        roomTitle: 'Multi-Agent Room',
        roomNote: 'Bring 2–6 personas or existing threads into one Room with a moderator and turn budget to decide fast',
        roomEntries: [
          { speaker: 'Backend Persona', text: 'Move idempotency keys into the server queue so client retries stay safe.' },
          { speaker: 'Frontend Persona', text: 'Debounce submit and preserve draft form state across reconnects.' },
          { speaker: 'Moderator', text: 'Decision locked—each owner resumes their branch against the agreed contract.' },
        ],
        importTitle: 'Built-in History Import (preview & resume natively)',
        importSources: [
          { name: 'Claude Code', detail: 'Bring local conversations into Kiki without re-running old tool calls' },
          { name: 'Codex / OpenCode', detail: 'Reuse existing Codex / Copilot auth and pick up mid-project' },
          { name: 'Grok Build / Pi', detail: 'Keep thread history intact, or plug in a custom import parser' },
        ],
        importReuseTitle: 'External CLIs in the same task tree',
        importReuseDetail: 'Keep your existing CLI agents as dispatchable child nodes inside Kiki whenever a job calls for them.',
      },
    },
    surfaces: {
      eyebrow: 'BEYOND THE TERMINAL',
      heading: 'Work doesn’t stop at the terminal. Neither do your agents.',
      lead: 'Passing tests don’t prove a screen works, and real projects live beyond source files. Enable official plugins as needed so Kiki can operate your browser, desktop apps, a 60fps Android phone, and local Office files—bringing the live result back.',
      items: [
        {
          id: 0,
          index: '01',
          label: 'Signed-in Browser',
          title: 'Act inside your signed-in browser instead of pasting screenshots',
          lead: 'Skip exporting CSVs by hand or handing passwords to a cloud proxy: connect via the Chrome / Edge extension or an isolated browser profile and let agents check live pages directly.',
          steps: [
            { kind: 'Admin lookup', text: 'Filter internal dashboards with your existing login and export anomaly rows' },
            { kind: 'Localhost QA', text: 'Walk through forms, error copy, and checkout flows on your local dev server' },
            { kind: 'Visual diff', text: 'Capture before-and-after screenshots after UI edits and drop them right into chat' },
          ],
          stageTitle: 'EXECUTION SLICE · AUDIT DASHBOARD & VERIFY CHECKOUT',
          stageStatus: 'LOCAL COOKIES ONLY',
          diagramItems: [
            { tag: 'Target', label: 'Billing portal + local localhost:5173 checkout', detail: 'Attached via Chrome / Edge extension or isolated browser profile' },
            { tag: 'Action', label: 'Filter last 7 days → run checkout form checks', detail: 'Clicks real DOM elements and waits for page state to settle' },
            { tag: 'Output', label: 'Filtered CSV summary + before/after screen', detail: 'Returned straight to your thread with zero manual screenshotting', emphasis: true },
          ],
          facts: [
            { label: 'Modes', value: 'Chrome / Edge extension · Isolated profile · CDP', emphasis: true },
            { label: 'Control', value: 'Opt-in per browser with explicit approval' },
          ],
        },
        {
          id: 1,
          index: '02',
          label: 'Desktop Apps',
          title: 'Operate native apps without APIs—and yield the instant you move',
          lead: 'When a workflow lives inside a legacy desktop client with no API, Kiki reads native controls, zooms high-DPI buttons before clicking, and never fights your cursor.',
          steps: [
            { kind: 'Legacy forms', text: 'Fill repetitive entries or trigger exports inside finance, ERP, or internal desktop tools' },
            { kind: 'Cross-app flow', text: 'Inspect native UI trees and zoomed HiDPI regions across multiple desktop windows' },
            { kind: 'Instant yield', text: 'Silent background mode on macOS; pauses immediately on interactive desktops when you move' },
          ],
          stageTitle: 'EXECUTION SLICE · RECONCILE DESKTOP TICKETS',
          stageStatus: 'INSTANT HUMAN HANDBACK',
          diagramItems: [
            { tag: 'Target', label: 'Native desktop ticket client (no API)', detail: 'Reads accessibility tree and zooms dense HiDPI buttons first' },
            { tag: 'Action', label: 'Select open items → trigger batch export', detail: 'Runs silently on macOS; yields immediately on Windows input', emphasis: true },
            { tag: 'Output', label: 'Export confirmation capture + output path', detail: 'Verifies the updated window state before reporting completion' },
          ],
          facts: [
            { label: 'macOS / Windows', value: 'Silent background on macOS · instant handback on Windows', emphasis: true },
            { label: 'Activation', value: 'Off by default until installed and authorized by you' },
          ],
        },
        {
          id: 2,
          index: '03',
          label: '60fps Android Phone',
          title: 'Live 60fps physical Android view embedded right in your workspace',
          lead: 'Catch device-only layout and touch bugs emulators miss: stream a physical Android phone at 60fps inside your workspace, watch every tap live, and take over anytime.',
          steps: [
            { kind: 'Device repro', text: 'Follow the exact user tap path on real hardware to catch clipping or overlap' },
            { kind: 'Mobile QA', text: 'Run through sign-up, search, keyboard overlays, and back-stack navigation' },
            { kind: 'Keep proof', text: 'Save before-and-after captures from the real phone directly inside your thread' },
          ],
          stageTitle: 'EXECUTION SLICE · REPRO MOBILE MODAL CLIPPING',
          stageStatus: '60FPS LIVE FEED',
          diagramItems: [
            { tag: 'Target', label: 'Physical Android phone over USB or Wi-Fi ADB', detail: 'Embedded 60fps scrcpy stream right beside your conversation' },
            { tag: 'Action', label: 'Open cart → launch checkout sheet → open keyboard', detail: 'Combines semantic locators with visual tap targeting' },
            { tag: 'Output', label: 'Bug capture + verified post-fix phone frame', detail: 'Confirms the screen actually changed before moving on', emphasis: true },
          ],
          facts: [
            { label: 'Devices', value: 'Physical Android over USB / Wi-Fi ADB (60fps scrcpy)', emphasis: true },
            { label: 'Control', value: 'Live side-by-side preview with direct human takeover' },
          ],
        },
        {
          id: 3,
          index: '04',
          label: 'Office Docs & SSH',
          title: 'Edit sensitive Office files locally—and attach remote SSH hosts in one thread',
          lead: 'Keep contracts, spreadsheets, and slide decks off web converters while reading remote Linux or GPU machines in the exact same conversation.',
          steps: [
            { kind: 'Local Office', text: 'Extract PDFs, edit Word comments, or update PowerPoint decks without cloud uploads' },
            { kind: 'Sheet diffing', text: 'Compare two Excel or CSV ledgers locally and write a clean deliverable sheet' },
            { kind: 'Remote SSH', text: 'Attach multiple Linux or GPU hosts in the composer to read logs and steer jobs' },
          ],
          stageTitle: 'EXECUTION SLICE · DIFF LEDGERS & CHECK GPU LOGS',
          stageStatus: 'LOCAL & OWN HOSTS ONLY',
          diagramItems: [
            { tag: 'Target', label: 'Local quarterly .xlsx files + remote GPU server', detail: 'One thread spanning your local folder and attached SSH hosts' },
            { tag: 'Action', label: 'Diff two spreadsheets → write updated .xlsx → inspect remote trace', detail: 'Files move only between your disk and servers you own' },
            { tag: 'Output', label: 'Diff report, updated workbook, and root-cause line', detail: 'Zero third-party uploads or temporary cloud storage', emphasis: true },
          ],
          facts: [
            { label: 'Official plugins', value: 'Kiki Extract · Kiki Office Suite · Kiki Work', emphasis: true },
            { label: 'Remote hosts', value: 'Attach multiple SSH servers directly in-session' },
          ],
        },
      ],
    },
    alwaysOn: {
      eyebrow: 'BACKGROUND & ANYWHERE',
      heading: 'Close the window. Keep steering from your phone.',
      lead: 'Sessions run inside your local kiki-server background service—closing the window keeps active tasks moving until you stop the service from the tray. Desktop, terminal kiki, Web, VS Code, and Zed open the exact same conversation; step away and steer or approve from Android, WeChat, or QQ.',
      scenarios: [
        {
          id: 0,
          title: '/goal & Message Queue',
          summary: 'Set clear exit criteria with /goal and queue follow-ups while the agent is busy—no waiting around',
          sessionTag: 'Local background service · /goal active',
          badge: 'Runs with window closed',
          badgeTone: 'ok',
        },
        {
          id: 1,
          title: 'Switch clients, same session',
          summary: 'Start in the terminal, inspect on desktop, steer from your phone over LAN or self-hosted encrypted kiki-relay',
          sessionTag: 'kiki-server · Shared local daemon',
          badge: 'One live thread',
          badgeTone: 'ok',
        },
        {
          id: 2,
          title: 'Scheduled Cron & Needs-You',
          summary: 'Run local-timezone Cron checks and let the Needs-You inbox surface only sessions waiting on your call',
          sessionTag: 'Scheduled checks & Needs-You inbox',
          badge: '2 waiting on you',
          badgeTone: 'accent',
        },
      ],
      stage: {
        goalTitle: 'Active /goal objective',
        goalCriteria: [
          'Finish checkout retry queue and concurrency regression tests',
          'Keep all affected suites green without breaking public signatures',
          'Prepare concise diff summary ready for final merge approval',
        ],
        queueTitle: 'Message queue while busy (pick delivery timing per message)',
        queueItems: [
          { mode: 'When idle', text: 'After this run finishes, document the retry flag in configuration.' },
          { mode: 'Next step', text: 'Check the timeout path first and leave the legacy log format intact.', tone: 'ok' },
          { mode: 'Interrupt now', text: 'Pause the full build and run just the targeted retry test.', tone: 'accent' },
        ],
        clientsTitle: 'Every client connects to the same local kiki-server',
        clientsList: [
          { name: 'Desktop & Web', note: 'Close the window; reopen straight back into live progress' },
          { name: 'Terminal kiki (TUI)', note: 'Same session state, approvals, and transcript as GUI' },
          { name: 'VS Code / Zed', note: 'Continue the active thread right beside your editor' },
          { name: 'Android / WeChat / QQ', note: 'Check status, reply to questions, and approve tools remotely' },
        ],
        relayTitle: 'Encrypted remote link home',
        relayPath: ['Phone / WeChat', 'LAN or self-hosted kiki-relay', 'Home kiki-server'],
        relayDetail: 'Connect over local Wi-Fi or your own self-hosted encrypted relay—no third-party cloud reads your sessions.',
        cronTitle: 'Local-timezone Cron routines',
        cronItems: [
          { time: 'Daily 09:00', title: 'Build & dependency check', detail: 'Scans overnight logs and alerts the owning session only when something breaks' },
          { time: 'Fridays 17:30', title: 'Weekly change digest', detail: 'Summarizes merged workspace work into a draft ready for your review' },
        ],
        inboxTitle: 'Sidebar "Needs you" inbox',
        inboxItems: [
          { session: 'checkout-retry', prompt: 'Requesting approval to run migration script', state: 'Approval needed', needsYou: true },
          { session: 'docs-refresh', prompt: 'Waiting on your choice between two navigation layouts', state: 'Question open', needsYou: true },
          { session: 'nightly-tests', prompt: 'Running background test suite', state: 'Running quietly' },
        ],
      },
    },
    longRuns: {
      eyebrow: 'LONG RUNS & COST',
      heading: 'Run all week without losing the thread—or your budget.',
      lead: 'Long runs usually break in three ways: sluggish history loads, compaction that drops your rules, or opaque rate limits. Kiki keeps indexing, cache prefixes, usage rules, and plain config files open on your machine.',
      facts: [
        { title: 'Sub-second open & prefix-safe compaction', detail: 'Multi-GB histories open fast; compaction preserves cache prefixes to avoid paying twice' },
        { title: 'Working notes & undoable memory', detail: 'Notes survive long runs; global, workspace, and persona memory can be undone item by item' },
        { title: 'Clear usage & rate-limit visibility', detail: 'Usage views point to the exact concurrency rule holding a queued call—never guesswork' },
        { title: 'Local files & clean Recipe export', detail: 'Keys and transcripts stay in ~/.kiki; Recipes share prompts and tuning with zero secrets' },
      ],
      files: [
        {
          id: 'reviewer',
          path: 'agents/reviewer.md',
          note: 'Plain Markdown role definition',
          lines: [
            { num: '01', text: '---', kind: 'comment' },
            { num: '02', text: 'name: reviewer', kind: 'key' },
            { num: '03', text: 'description: Check diff & test output', kind: 'plain' },
            { num: '04', text: 'model_alias: anthropic/claude-opus', kind: 'key' },
            { num: '05', text: 'thinking_effort: high', kind: 'key' },
            { num: '06', text: 'tools: [Read, Grep, Glob, Bash]', kind: 'key' },
            { num: '07', text: 'disallowedTools: [Write, Edit]', kind: 'heading' },
            { num: '08', text: '---', kind: 'comment' },
            { num: '09', text: '# Independent Diff Check', kind: 'heading' },
            { num: '10', text: 'Read git diff and test output first.', kind: 'plain' },
            { num: '11', text: 'Return findings to the lead session.', kind: 'plain' },
          ],
        },
        {
          id: 'config',
          path: 'config.toml',
          note: 'Subscriptions, API keys & local Ollama',
          lines: [
            { num: '01', text: '# ~/.kiki/config.toml (keys stay in credentials/credentials.toml)', kind: 'comment' },
            { num: '02', text: 'default_model = "anthropic/claude-sonnet"', kind: 'key' },
            { num: '03', text: '', kind: 'plain' },
            { num: '04', text: '[providers."local-ollama"]', kind: 'heading' },
            { num: '05', text: 'type = "openai"', kind: 'key' },
            { num: '06', text: 'base_url = "http://127.0.0.1:11434/v1"', kind: 'key' },
            { num: '07', text: '', kind: 'plain' },
            { num: '08', text: '[models."local/qwen3-coder"]', kind: 'heading' },
            { num: '09', text: 'provider = "local-ollama"', kind: 'key' },
            { num: '10', text: 'model = "qwen3-coder"', kind: 'key' },
            { num: '11', text: 'capabilities = ["tool_use"]', kind: 'key' },
          ],
        },
        {
          id: 'recipe',
          path: 'recipe.toml',
          note: 'Shareable tuning preset (zero keys or logs)',
          lines: [
            { num: '01', text: 'schema_version = 1', kind: 'key' },
            { num: '02', text: 'id = "focused-coding"', kind: 'heading' },
            { num: '03', text: 'name = "Focused Coding Preset"', kind: 'key' },
            { num: '04', text: 'version = "1.0.0"', kind: 'key' },
            { num: '05', text: '', kind: 'plain' },
            { num: '06', text: '[options.verify_tests]', kind: 'heading' },
            { num: '07', text: 'name = "Run affected tests before replying"', kind: 'plain' },
            { num: '08', text: 'default = true', kind: 'key' },
            { num: '09', text: '', kind: 'plain' },
            { num: '10', text: '[prompts]', kind: 'heading' },
            { num: '11', text: 'steering = { text = "Verify diffs before finishing.", when = "verify_tests" }', kind: 'plain' },
          ],
        },
        {
          id: 'explain',
          path: '$ kiki prompt-fields',
          note: 'Trace which local prompt layer won',
          lines: [
            { num: '01', text: '$ kiki prompt-fields explain system.language', kind: 'comment' },
            { num: '02', text: 'field:  system.language', kind: 'heading' },
            { num: '03', text: 'status: effective', kind: 'key' },
            { num: '04', text: '', kind: 'plain' },
            { num: '05', text: 'source chain (low -> high):', kind: 'comment' },
            { num: '06', text: '  1. built-in default (shadowed)', kind: 'plain' },
            { num: '07', text: '  2. ~/.kiki/config.toml (shadowed)', kind: 'plain' },
            { num: '08', text: '  3. recipe focused-coding (effective)', kind: 'heading' },
            { num: '09', text: '', kind: 'plain' },
            { num: '10', text: 'value: Reply in the user language.', kind: 'key' },
          ],
        },
      ],
    },
    closing: {
      heading: 'Start with a task you already have open.',
      meta: 'MIT licensed · Zero telemetry by default · Bring your own subscriptions or keys · macOS (Notarized) · Windows · Linux · Android',
      footerNote: 'Kiki · MIT-Licensed Multi-Model Agent App & CLI · Zero Telemetry by Default',
    },
  },
}
