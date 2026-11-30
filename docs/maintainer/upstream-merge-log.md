# Upstream Synchronization Log (`kimi-code` → `kiki`)

Rule owner: [`docs/maintainer/upstream-sync.md`](./upstream-sync.md). Review cadence: every upstream release tag or every four weeks, whichever comes first, plus immediate review for security/CVE fixes, provider protocol mismatches, and wire or persistence data-corruption fixes.

Record every accepted, adapted, deferred, rejected, or already-covered upstream commit using the date / upstream commit / disposition / local HEAD / notes format below.

---

## 2026-12-01 — Upstream review sweep (`upstream/main` `e88ccccfd8`, 747 commits since `2026-09-15`)

Local baseline: `d99a7c0498` (`0.7.0`); ported on branch `fix/070-upstream-batch0-ports`. Window: `2026-10-24` → `e88ccccfd8` (565 non-merge commits) + gap back-check `2026-09-15` → `2026-10-23` (182 non-merge commits).

### Disposition: `adopt` / `adapt` (Batch 0 — landed in `0.7.0`)

| Date | Upstream commit | Disposition | Local HEAD | Notes |
| --- | --- | --- | --- | --- |
| 2026-12-01 | [f56a260fee](https://github.com/MoonshotAI/kimi-code/commit/f56a260fee) #5334 | adapt | `fix/070-upstream-batch0-ports` | `google-genai.ts` `_extractUsage` 将 `thoughtsTokenCount` 计入 `output`，避免 Gemini 2.5/3/4 思考 token 在用量与计费统计中漏算。补流式/非流式回归。 |
| 2026-12-01 | [c5d039d2ae](https://github.com/MoonshotAI/kimi-code/commit/c5d039d2ae) #5639 (core half) | adapt | `fix/070-upstream-batch0-ports` | `fullCompactionService.ts` 在 `thinkingEffort !== 'off'` 或响应含 `think` 分片时置空 `summaryOutputTokens`（与 `summaryAddedTokens`），回落到摘要文本估算，避免压缩思考 token 虚高 `tokensAfter`（telemetry 仍保留原始 `output_tokens`）。同步覆盖 `summarizeHistoryWithGuard`。 |
| 2026-12-01 | [63338e9d06](https://github.com/MoonshotAI/kimi-code/commit/63338e9d06) #5244 | adapt | `fix/070-upstream-batch0-ports` | `PromptSubmitContext` 增加 `signal?: AbortSignal`，`promptService.ts` 在 launch 与 steer 路径传入对应中止信号并在取消/轮次结束/drain 时中止；`agentExternalHooksService.ts` 消费 `ctx.signal`，防止已取消轮次的 `UserPromptSubmit` hook 泄漏 block 到下一轮。 |
| 2026-12-01 | [0235ca0c06](https://github.com/MoonshotAI/kimi-code/commit/0235ca0c06) #5532 (`fsService` half) | adapt | `fix/070-upstream-batch0-ports` | `workspaceFs/fsService.ts` 的 `suggestWithRg` 与 `grepWithRg` 在 `spawn` 失败时通过 `.catch` 释放 runtime lease，避免永久泄漏阻塞 workspace 回收（`gitService.ts:178` 既有覆盖）。 |
| 2026-12-01 | [98c1cfbfbd](https://github.com/MoonshotAI/kimi-code/commit/98c1cfbfbd) #4431 | adopt | `fix/070-upstream-batch0-ports` | `mcpCore/oauth/callback-server.ts` 响应显式设置 `connection: close` 并追踪销毁空闲 `unusedSockets`，消除 Chromium 预连接导致 `server.close()` 挂死。 |
| 2026-12-01 | [b53e7a8b5b](https://github.com/MoonshotAI/kimi-code/commit/b53e7a8b5b) #5239 | adapt | `fix/070-upstream-batch0-ports` | `bashTool.ts` `backgroundStartedResult` 复用 `sliceUtf16(..., 0, DEFAULT_TOOL_RESULT_MAX_CHARS)` 截断 detach 时的 `foreground_output` 并附 `TaskOutput` 指针（禁用 task 工具时改为自动通知提示），防止噪声命令撑爆上下文。 |
| 2026-12-01 | [8985b71d7a](https://github.com/MoonshotAI/kimi-code/commit/8985b71d7a) #4644 | adapt | `fix/070-upstream-batch0-ports` | 复用 `@kiki/kaos` `decodeTextWithErrors(..., ignoreBOM)`，沿 `IHostFileSystem.readText` / `HostFileSystem` / `SshHostFileSystem` 贯通 `preserveBOM?: boolean`，`FileEditService.edit()` 传入 `preserveBOM: true`，保住 Windows `.ps1`/`.cs`/`.csv` 等文件 UTF-8 BOM。 |
| 2026-12-01 | [4ac656c502](https://github.com/MoonshotAI/kimi-code/commit/4ac656c502) #4822 | adapt | `fix/070-upstream-batch0-ports` | `fullCompactionService.ts` `historySafeToCompact` 允许压缩期间追加的 `origin.kind === 'injection'`，并通过 `appendedInjectionCount` 在 `compactionHandoff` / `contextEvents` / `contextOps` / `contextTranscript` 保留压缩后新增提醒并计入 `tokensAfter`，同时保留 Kiki 既有的未压缩尾部旧 injection 丢弃语义。 |
| 2026-12-01 | [41b7acceb3](https://github.com/MoonshotAI/kimi-code/commit/41b7acceb3) #4825 | adapt | `fix/070-upstream-batch0-ports` | `globTool.ts` 在 Windows `searchRoot.length >= 260` 时向上钳制 `rg` `cwd` 并为 `--glob` 补转义相对前缀（保留 `--max-depth` 与 `--glob-case-insensitive`）；`hostProcessService.ts` 在 `waitForSpawn` 内托管启动管道错误直至关闭，防长路径/失败 spawn 触发未捕获 pipe error。 |

### Queued in parallel branches (out of this slice's write boundary)

| Upstream | Disposition | Notes |
| --- | --- | --- |
| #5685 (`fd1e8dfd15`) | queued (desktop runtime branch) | `apps/kiki-desktop/package.json` `build.mac.extendInfo` 补充 `NSLocalNetworkUsageDescription` 与 Desktop/Documents/Downloads TCC 描述，归并行桌面运行时分支落地。 |
| #4777 (`b9c18978ac`) | defer (`kap-server` slice) | 从 `kap-server` HTTP 错误信封剥离 `err.stack`（`packages/kap-server` 属独立切片，落地前需核对本地集成测试断言）。 |

### Disposition: `defer` (Batch 1 — `0.7.1`)

| Upstream | Notes |
| --- | --- |
| #5659 (`d0a3bbe172`) + #5268 (`3a43c683de`) | Prompt-cache-preserving tool call resume order (`callIndex`) 与原始参数字节 (`argsRaw`)。 |
| #5101/#5234 (`9492766742`) + #5231 (`29953c86bb`) | 流结束时校验并重试非法 tool call JSON 参数。 |
| #5454 (`5b4fa96cb8`) + #4883 (`638c6ffe03`) | 自动压缩竞态收敛与基于实测 usage 锚定的 token 计数。 |
| #5730 (`d4f14dda08`) + #5592 (`10cbda8cc3`) + #5438 (`523bc8f747`) + #5302 (`9f04403761`) | 压缩后动态工具目录合并与 `unload_tools` 替换序卫生。 |
| #5301 (`afa8ef65ee`) + #4413 (`8dabf4a10e`) + #4767 (`97637e54a0`) | 远端上传媒体 400 失效重传恢复与 MCP 返回图片上传复用。 |
| #5509 (`df01263496`) | 外部 `PreToolUse`/`PostToolUse` hook 上下文注入与工具 I/O 改写。 |
| #5253 (`c0e9faf0bd`) | 基于 `@kiki/tree-sitter-bash` 的静态只读 Bash 命令自动放行（仅改善 `manual`/`auto`，保留 `yolo` 不受限）。 |
| #5720 (`02aedb3d4e`, desktop wake half) | Electron `powerMonitor` `resume`/`unlock-screen` 触发 SSH/远端连接主动探活重连与 `host_not_found` 退避重试。 |
| #5643 (`31b168d300`) | 可编辑 provider `display_name` 与不可变 key。 |
| #5433 (`357a3118c5`) + #4283 (`4be3f0b741`) + #4643 (`42cb675304`) | MCP 启动 2s 等待上限、瞬断自动重连与 OAuth waiter 取消隔离。 |
| #5573 (`abde108ee3`) + #4770 (`823c159a38`) + #4766 (`adc46cc072`) | 多根 workspace 项目 skills 发现与 resume 后监控。 |
| #5333 (`a731006e02`) / #5646 (`9304e3b26d`) + #5292 (`8286e8f626`) / #4895 (`88e3c20739`) + #5056 (`b37c9bb857`) | Beta vs Experimental 标志分层、活跃会话迁移至 Git worktree、Bedrock 与 Vertex AI ADC。 |
| #4541/#5357/#5446/#5447/#5547/#5586/#5455 | `packages/acp-server` 缺陷打包修复。 |
| #5590/#5594/#5588/#5466/#3851 | TUI 全屏鼠标、`Ctrl+F` 搜索与 Mermaid 图（仅按需语义移植到 `DaemonTUI`）。 |

### Disposition: `covered` (verified against local Kiki code)

#5754 (`e88ccccfd8`, `AgentTaskService.reconcile` 读单条 `agents[agentId]` 元数据，不扫全量 wire)、#5505 (`d98f858e15`, `fileLock.ts` 已校验 `processStartedAt` + `queryWin32ProcessCreationFileTime`)、#5250 (`e9538e3704`, `Scope.dispose()` 已返回异步 teardown Promise 并在 server close await)、#5494 (`e30834aab1`, `metadata.drain()` 先 await `this.ready`)、#5377 (`87011ba460`, `google-genai.ts` 已透传 `abortSignal` 且逐块提取 `usageMetadata`)、#4208/#4230 (`20b59915bb`/`b2603264ec`, Gemini 4 `thinkingLevel`)、#5576 (`cad77bfb10`, `workspaceRootKey`)、#4868 (`68b849c90d`, `timeoutMs > 0`)、#4365 (`eb1205c402`, `sliceUtf16`)、#4183 (`c15638b0a1`, video uploader `signal`)、#3846 (`31f1b6824d`, MCP 401→`needs-auth`)、#5342 (`4f4dde7b8f`, `ToolListChangedNotificationSchema`)、#3887 (`e3f48a225b`, `TASKKILL_TIMEOUT_MS`)、#4791 (`4d44cc6ee6`, `windowsCommandLine.ts`)、#4800/#4563 (`4b4cf3a9de`/`1eb3c537eb`, RFC 5987 `contentDisposition.ts`)、#4434/#5185 (`f47400a418`/`89d92177cf`, `securityHeaders.ts` CSP)、#4486 (`180b7f81e7`, `AppendLogStore` committed-boundary 恢复)、#5620 (`2c5ce9af45`, `WorkspacePathIndex` 共享递归 watcher)、#5532 `gitService` half (`gitService.ts:178`)、#4773 (`881e61b407`, Kiki 明确保留 queued manual compaction 契约)、#4410 (`a9dc3a9af4`)、#4242 (`c1459a6184`, `agentHookDirectories`)。

### Disposition: `reject`

| Category | Representative PRs / SHAs | Notes |
| --- | --- | --- |
| SSH stdio `Duplex` pipe EPIPE | #5724 (`46cb5b2caf`) | Kiki `SystemSshProcess` 使用 OpenSSH `-L` TCP 转发且 `stdio: ['ignore', 'pipe', 'pipe']`，结构性免疫。 |
| `packages/core` 提取与 actor/xstate/human 重写 | #4352/#4630/#4820/#5132/#5211/#5359/#5541/#5595/#5544/#5626/#5599/#5394/#5745 | 按 `upstream-sync.md` 排除；Kiki 保持 Event2/Fiber/Scope DI 与 `AgentPromptService`/`FileLock` 架构。 |
| Tower / Secondary-model / Remote-Control / Cloud Feedback / Telemetry | #5725/#5665/#5709/#5481/#5479/#5613/#5150/#4427/#5018/#5037/#4311/#4272/#4192/#4169 | Kiki 已退役或无对应产品面。 |
| 上游 Vue Desktop/Web UI 与 KAP v1 turns-and-items | #5079 (`5db75e0c20`)、#4663/#4891/#4963/#5113/#5093/#5707/#5734 等 | Kiki 保持 React 19 `apps/kiki-gui` + 独立进程 `kiki-server` daemon + `@kiki/transcript` op-batch 契约，不回退到 Electron 主进程内嵌 server。 |
| 上游已自回滚实验 | #4655 (reverted #5649)、#5351 (reverted #5489)、#3964 (reverted #4013)、#3911 (dropped #5538) | 上游已撤回，不移植。 |
| `Workspace`→`Project` 重命名与移除 `kaos`/`kosong` | #5206/#4184/#4599/#5254 | Kiki 持续使用 `@kiki/kaos` 与 Workspace/Space 术语。 |
| 上游 legacy TUI controller 与 CI/dist 同步噪声 | #5628/#5460/#5137/#5140 及 ~220 条 dist/changelog 提交 | Kiki 使用 `DaemonTUI`，无对应代码或产品增量。 |

---

## 2026-10-25 — Provider media & managed selection follow-ups

| Date | Upstream commit | Disposition | Local HEAD | Notes |
| --- | --- | --- | --- | --- |
| 2026-10-25 | [5653c739b9c0dbafd1e4b3d36edeb0fe44ec71f4](https://github.com/MoonshotAI/kimi-code/commit/5653c739b9c0dbafd1e4b3d36edeb0fe44ec71f4) image file ref | adapt | `5ebfddcc7` | 复用 Kimi Files 与现有 media resolver，只对已确认的 Kimi 官方 HTTPS 端点、Chat Completions / Messages 上传已保存图片。上传及缓存校验均使用当前鉴权与显式请求身份；缓存按端点、协议、provider、凭据和图片变体隔离，只存远端 ID。每次复用先 retrieve，404/410/到期重新上传；暂时失败保原件并走 inline，鉴权与取消不吞。远端副本遵循 provider 留存策略，本地关闭/删除不触发远端删除；双语 providers 页说明。 |
| 2026-10-25 | `5653c739b9c0dbafd1e4b3d36edeb0fe44ec71f4` fixed 20MB/drop | reject (partial) | `5ebfddcc7` | 保留 composer 现有 20 MiB 附件准入及原 canonical 字节，不增加请求累计预算、不静默丢较早媒体，也不移植失败 retry 丢附件。定向回归覆盖累计超过 20 MiB 仍保两张原图。 |
| 2026-10-25 | #3293 unchanged-catalog default selection | adapt | `2b83f458d` | 目录不变时仅恢复真正缺失的 managed 默认模型/thinking 选择；保明确选择及 fetch 期间新选择。API-key/manual discovery 仍只给 suggestions，不自动写入配置。OAuth 21 项回归及包 typecheck 通过。 |

## 2026-10-25 — Provider credential env reference

| Date | Upstream commit | Disposition | Local HEAD | Notes |
| --- | --- | --- | --- | --- |
| 2026-10-25 | [c5ad17f06aa12702d2b30dff63acba9ed08f688d](https://github.com/MoonshotAI/kimi-code/commit/c5ad17f06aa12702d2b30dff63acba9ed08f688d) `api_key_env` | adapt | `070832863` | 显式变量名接入 config/schema、SDK、模型鉴权、readiness、模型发现与 provider create/patch/clear。保留模型凭证、provider inline 优先级及未声明时原 env bag 合同；同名 bag 空值不回落，不隐式读取 vendor shell key，不复制运行时值进凭证存储。共享 resolver、fake-env 请求/冷读/失败脱敏回归及双语配置参考随实现交付；无 GUI、默认模型选择或协议路由变更。 |

---

## 2026-09-15 — Review sweep (merge-base `38a5a934ae`, 299 upstream commits)

Local HEAD: `88a28cb07`. Shards: ① engine core, ② server/protocol, ③ oauth/config, ④ periphery.

### Disposition: `adopt` / `adapt`

| Upstream | Title | Disposition | Priority | Notes |
| --- | --- | --- | --- | --- |
| #3787 | oauth managed usage 换 quota 模型 | adapt | P0 | **线上回归**：/usage 计划用量行现在为空；provider 协议不匹配类，仓规要求立即复核；REST 契约变更需 changeset 标注 |
| #3776 | DI 图释放已 dispose 的 agent scope | adopt/adapt | P0 | 核心文件与上游修复前逐字节相同；慢性内存泄漏，subagent 活跃下每次生命周期都漏 |
| #3618 | session index 扫描跳过非目录条目 | adapt | P0 | 一个杂文件即可让索引永久退化/崩；XS |
| #3750 | compaction 重试上限可配 + 计数缺陷 | adapt | P0 | 三个独立计数器交替失败可超预算=无上限烧钱；我们逐行同源 |
| #3657 | goal 去 24h 上限 + setTimeout 钳制 | adapt | P0 | **两项必须同批**，否则 deadline 重排退化为 1ms 热循环；离线时间语义另开子批 |
| #3681 | [models] 缺 model 字段告警 | adopt | P0 | config plumbing 三文件 verbatim 可 apply；其 collectDiagnostics 钩子也是 #3785 替代方案（已移除节告警）的落点 |
| #3728 | env 关 auto 模式提醒 | adapt | P0 | 2-3h；省 auto 模式每轮重复注入 ~130 token；命名按仓规 KIKI_PERMISSION_MODE_REMINDER |
| #3734 | llm 重试时流式 attempt 态失效 | adapt | P1 | 重试后分片缓冲污染；S-M |
| #3601 | 空 reasoning 分片合并文本 delta | adapt | P1 | 我们缺"空 think 分片直接丢弃"早返回，一段文本被拆两块；XS |
| #3697 | steer 打断后台任务等待 | adapt | P1 | steerSignal 链全缺；TaskWait 把用户新输入卡到 timeout，可直接感知 |
| #3717+#3720 | 拆除后迟到任务结算静默 + remove 前压制 | adapt | P1 | 同一机制同批；doRemove 无 quiescence、taskService 三处无条件派发=幽灵通知；Promise.all 短路 |
| #3631 | 搜索结果对照 session 源验证 | adapt | P1 | 唯一一处"返回不存在数据"的正确性缺陷；我们 search 三文件同构可点对点适配 |
| #3777 | TUI swarm 进度渲染批处理+缓存 | adapt | P1 | 每帧 O(成员²) 默认路径性能缺陷；estimator 与上游父版逐字节相同，近零冲突 |
| #3560 | `kimi web` 自动开 localhost + 修 `--host ::` 崩溃 | adopt | P1 | 两处真实缺陷均在（run.ts:195/464）；2 hunk |
| #3802 | diff 代码块高亮 | adopt | P1 | 文件与上游父版完全相同，palette 已具备，+3 行 |
| #3670 | 会话选择器内删除会话 | adapt | P1 | 后端 API 齐全（klient delete + kap-server 路由），只缺 TUI 接线与确认 |
| #3688 | MCP 遗漏附件保留原件 | adapt | P2 | 唯一一处不可逆数据丢失；ISessionMediaStore 已有；2-3 人日；完整形态需 #3649/#3652 前置 |
| #3649/#3652 | provider 感知图像格式（HEIC/HEIF/BMP + 回退默认模型） | adapt | P2 | 静态白名单把 iPhone HEIC 误杀；provider 能力面缺口；1-2 人日 + 能力事实确认 |
| #3694 | 存储故障重建索引（只切搜索 sync 预算 + minidb 锁保护 wipe） | adapt (split) | P2 | 同步防雪崩 + 别 rm -rf 别人持有的活库；跨切片（kap-server search + minidb wipe） |
| #3548 | wire 层附件名 | adapt | P2 | 文件名在压缩/转存后丢失；0.5-1 人日 |
| #3219 | 插件市场版本查询加超时 + 首帧不等网络 | adapt | P2 | fetchLatestReleaseTag 无超时；配置远端目录源时卡首帧 |
| #3531 | print 退出前 flush wire | adapt (partial) | P2 | print 路径无 flush；尾记录可丢；M-L，跨 CLI 切片 |
| #3785 | secondary_model.default_effort fail fast | reject (code) → adapt (alt) | P2 | 该域已删；改收"已移除配置节的诊断告警"（复用 #3681 的 collectDiagnostics） |

### Disposition: `defer`

| Upstream | Notes |
| --- | --- |
| reasoning_details 家族（#3492/#3601?→#3735/#3765） | provider 协议面缺口；全家 3-5 人日特性移植，单独收任何一环都无效；需独立立项 |
| #3749 AI 会话标题毕业 | **产品决策**：always-on 还是保留 GUI 逃生阀（建议先 default=true 留阀） |
| pi-tui 重基线 (#3780) | 须按本仓 pi-tui AGENTS.md 的 8 条守护分叉走 re-vendor 流程；大 |
| #3206 lifecycle context through teardown | 与 #3717/#3720 同族，M；di/scope 基础件 4/9 逐字节相同 |
| #3391 信任提示默认 "Trust this folder" | **产品决策**（默认更宽松 vs 现在默认退出） |
| #3803 WebBridge 改名 | **产品决策**（品牌口径混搭） |
| #3473 未确认文件改动警示（独立小修部分） | 依赖上游口径改名，只摘 warning + 缩进小修 |
| #3517 remove staleGuard | 产品取舍（上游嫌体验差删除；我们仍发布中） |
| #3293 refreshProviderModels 默认选择重配部分 | byte-identical，2h 可摘（2026-10-25 已在 `2b83f458d` 适配） |
| #2862 双 OAuth 登录端点 | 产品确认是否要同语义 |
| #3425 kimi session list / #3593 trust 提示 / #3372 doctor 校验 | CLI 增量面，价值中低 |
| #3136 cloudbase 目录项 / #3774 skills 文档澄清 | 小改，随手可做 |

### Disposition: `reject`

| Category | Notes |
| --- | --- |
| runtime-to-DI/actor/xstate/human 层迁移族（#3737/#3710/#3641/#3580/#3606/#3678/#3747/#3662/#3682/#3691/#3626 等 ~30 项） | 仓规首轮排除；我们架构（Event2/Fiber/Scope）本就不同 |
| tower 族（#3752/#3648 等 9 项） | Tower 已退役（88a28cb07），仅留历史解码 |
| remote-control 族（#3034/#3718/#3709/#3707/#3696 等） | 我们无该产品面；#3709 的 V8 正则栈溢出已做同款核查：仅一处同类形态、无风险 |
| secondary-model 族（#3403 等） | 仓规排除；我们已移除该域 |
| 云/问卷/telemetry 族（#3516/#3795/#3616/#3638 等） | 无对应物/云依赖 |
| UI/web 同步（code-app dist、#3539/#3524/#3532 客户端、#3803 部分） | 与 GUI 不同源；#3532 换协议路线不值得（我们 op 游标+四级 grade 断线完整性更强） |
| file-history / updater CLI 自更新（已删）/ xstate 面 | 无对应物 |
| 测试基建/CI/docs-only（#3643/#3269 等） | NA |

### Disposition: `covered`

#3281/#3282（wire repair 逐字节相同）、#3348（torn read 已是上游终态）、#3121（config 有损写防护）、#3122（close drain 全接线）、#3241（两处均在）、#3095、#3375、#2200、#3392、#3325、#3226（check-no-comments 已入 lint）、#3542（v1 早已删除）、#3493（天然只出一次日志）、#3492?（无：reasoning-key 只认字符串，不解析 details，#3735 病灶不可达）。

### Cross-cutting notes from 2026-09-15 sweep

- 三份 wire 折叠口径（transcript wireAdapter / transcript-live liveAdapter / kap-server wireExtract）需要后续收敛到 transcript 读模型——观察项，未评估工作量。
- #3694 与 #3531 的验收跨切片（session index 与搜索索引同源 minidb wipe；CLI print 生命周期），单独做一半会造成两套不一致的"不可恢复"判定。

---

## 2026-09-02 — U1 upstream intake batch 1 (merge commit `0dd083f12` onto `6d63e0956`)

### Accepted / adapted commits

| Order | Upstream commit | Local commit | Conflict surface | Resolution |
| ---: | --- | --- | --- | --- |
| 1 | `3899079a2` | `7a4dadb02` | `packages/agent-core-v2/test/app/config/config.test.ts` | 保留 Kiki 的 thread communication 与 model-service 覆盖，并合入上游持久化 guard 所需的 cron 默认值与 env overlay。 |
| 2 | `616d51045` | `2b00eb47b` | — | 直接接收，在 lossy-write guard 之后加入 raw TOML 格式保真写回。 |
| 3 | `9d2304c23` | `38fcd163f` | `packages/kap-server/test/prompts.integration.ts`（上游路径已改名） | 保留 Kiki integration 测试结构，只移入 atomic `config.toml` 替换辅助逻辑与 torn-read 覆盖。 |
| 4 | `33eee4260` | `cc5ffe83e` | session-index source/projector/service、storage/query store 及相关测试 | 将 mtime checkpoint 与 freshness scan 叠加到 Kiki 的共享扫描、usage reconciliation、mirror epoch、fail-closed read model 和 storage lock 契约上。 |
| 5 | `75c94c4a0` | `772a1511d` | — | 直接接收：无显式 id 时从 `kimi-file` URL 取得 attachment file id。 |
| 6 | `b17bd61ce` | `66dc17390` | `sessionOutcomeMirrorService.ts`、`turnOps.test.ts`、`sessionOutcomeMirror.test.ts` | 适配 Kiki 的 `IAgentScopeHandle` registry 与本地 event payload，保留 restore reconciliation 和 undo range 判断。 |
| 7 | `d8317d81e` | `aabaf0bbc` | `workspaceAliasesService.test.ts`；上游修改的 `test/session/subagent/forkParity.test.ts` 本地已删除 | 保留 Kiki 的 derived session-index seed 与已删除测试边界，加入 snapshot cache、同步写失效和 generation-safe reload。 |
| 8 | `5e57618fc` | `c1d2538f8` | `sessionLifecycleService.ts`、`workspaceInstanceManagerService.ts` | 仅删除已退役的 model-pool preflight，保留 workspace lease/flag 依赖与 config/model/provider ready 等待。 |
| 9 | `82bf0a8dd` | `4b884c72b` | — | 直接接收 NUL-delimited porcelain 解析与非 ASCII/rename 测试。 |
| 10 | `442b56391` | `5d28288dc` | `AGENTS.md`、双语 `env-vars.md`、`towerFeature.test.ts` | 保留 Kiki-only flags 与 Tower hard-disabled 口径，只接收 per-flag env > config > master env > default 的代码、测试与对应文档。 |
| 11 | `0f39b2cf3` | `b1750e539` | `registerApiV1Routes.ts`、`sessions.ts` | 复用 Kiki 既有 broadcaster 参数，同时服务 optimistic cursor 检查和 GET watermark，并保留本地 usage projection。 |
| 12 | `8f2c60b32` | `8c90049c1` | —（手工移植） | 只移植 `agent-core-v2/src/kosong/**` 与 `packages/oauth`：增加 Kimi `openai_responses` definition，并映射 managed `"response"`。 |
| 13 | `6595955b3` | `e350954e0` | —（手工移植） | protocol 字段保持 optional，kap-server 本地 schema 设为 required，并从实际 `detached` 状态投影 `run_in_background`。 |
| 14 | `2adc6a1c6` | `a8e3f672e` | —（手工移植） | 只取 v2：ACP terminal 不适用时回退 local process、stdio MCP 绑定 local runtime、移除后的 session runtime 可重注册。 |
| 15a | `ffa877cfd` | `db18c4907` | —（语义移植） | 保持 AGENTS.md 变化不重建基础 system prompt。 |
| 15b | `243f34832` | `db18c4907` | —（语义移植） | 不做 in-place system prompt refresh，继续走 `appendSystemReminder`。 |
| 15c | `0b8808a2c` | `db18c4907` | —（语义移植） | context loss 后再次访问目录时允许重新提示未注入的子目录 AGENTS.md。 |
| 15d | `4d7f32e1a` | `db18c4907` | —（语义移植） | reminder 文案只保留可执行的读取要求，不描述 compaction mechanics。 |
| 15e | `ad5f0a5fa` | `db18c4907` | —（语义移植） | discovery 进入 step-head queue；按实际直接读取抑制；同 step 去重；删除前复核文件仍存在。 |
| Policy | — | `e4ad8c502` | `AGENTS.md` | `apps/*`、`packages/*` 全部改为只 cherry-pick/语义移植；每个 release tag 或每 4 周巡检，先到者为准；高风险类别随到随巡。 |
| Fixup | — | `56511fd51` | Agent DI | 将 step-head flush 注册移入独立的 Agent-scope eager bridge，`AgentAgentsMdReminderService` 不再构造依赖 `IAgentLoopService`。 |
| Fixup | — | `b349d7a49` / `27279bf1e` | ACP | 补齐 ACP stdio MCP 在 `session/new` 与 `session/load` 的行为覆盖；ACP composition root 在接收请求前等待 session index ready。 |

### Deferred in U1 batch

- transcript identity / provenance：`2f1246930`、`c48858609`、`5634cb556`、`b3f08b68c`、`f143130c0`、`dc6028dc6`、`cbe0a77f3`、`58b74cfea`、`9e881528a`（等待 session-core / transcript-live 稳定，避免在移动结构上重复移植）。
- `eac9ea88e` cron durable（等待 cron/session persistence 基座稳定）。
- `4d5147ba5` lifecycle teardown（随本地 runtimeBinding 生命周期工作处理）。
- `23921e9f2` 后台任务终止通知（随统一 task lifecycle 处理）。
- `ca87c58e6` 委派层级上限、`ea0626ad4` 后台提问受 task controls 约束、`3b69765cf` 双发 spawned（随 external seat / delegation follow-up 处理）。
- `b6b9b374d` forced-stop handoff、`742e1197a` durable retry/interrupt、`9c37feb47` fast fork、`692bb0a40` task detach、`496bb6ce4` swarm timeout、`2bf7ed22d` auth readiness、`a23ff5635` add-dir、`4e7738b73` server-local attachments（只取语义并随各自 Kiki 基座或公共契约迁移实施）。

### Rejected in U1 batch

- `650d12f6c` fileHistory：未纳入当前存储与产品范围。
- Tower 全组 `c3bf6f9d2`、`ece96185e`、`d3b27cc77`、`15f20537c`、`0f44537c1`：用户配置已禁用 `tower-worker`。
- `b4ae7f875` Bash cwd 越界：Kiki §7 cwd 政策更严格。
- `71caabdc6` fs:suggest：归 HostAdapter/session-core。
- `15da84606` workspace-grouped sessions：Kiki 基座自行定义。
- `f1208c8d7` 标题摘录：不接收上游用户可见标题策略。
- `4b9888b73` dangerous bash：不接收上游强制审批策略；仅分析器能力另立 opt-in policy lane，manual/auto 默认开、yolo 默认关。
