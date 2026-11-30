<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/public/assets/banner-dark.svg">
  <img src="docs/public/assets/banner-light.svg" alt="Kiki — 本地多模型智能体工作台" width="720">
</picture>

[![Release](https://img.shields.io/github/v/release/X-T-E-R/kiki?include_prereleases&label=release&color=c8401a)](https://github.com/X-T-E-R/kiki/releases) [![npm](https://img.shields.io/npm/v/kiki-agent?label=npm&color=4b453e)](https://www.npmjs.com/package/kiki-agent) [![License: MIT](https://img.shields.io/badge/license-MIT-1d4d6d)](LICENSE)

[下载安装](#从这里开始) · [文档](https://x-t-e-r.github.io/kiki/zh/) · [插件市场](https://github.com/X-T-E-R/kiki-plugins) · [模型配方](https://github.com/X-T-E-R/kiki-recipes) · [截图巡览](docs/gallery/gallery.zh-CN.md) · [问题反馈](https://github.com/X-T-E-R/kiki/issues)

[English](README.md) · 简体中文 · [Türkçe](docs/i18n/README.tr.md)

</div>

**一件事，几家模型分工做；桌面、终端、浏览器与手机连成同一个工作台。** Kiki 是 MIT 开源的本地智能体工作台：同一会话内跨 Kimi、Claude、GPT 与 Gemini 派发子智能体，并操控真机、本机桌面、远程虚拟机与 Office 文档。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/public/shots/theme-dark/hero-workbench.zh.dark.png">
  <img src="docs/public/shots/index/hero-workbench.zh.png" alt="Kiki 工作台：主会话派出的子智能体、进行中的目标和一条排队消息（示例画面）。">
</picture>

## 核心能力

| 方向 | 能力概览 | 详细说明 |
| --- | --- | --- |
| **多厂商分工与配方** | 同一派发树混用 Kimi、Anthropic、OpenAI/Codex、Gemini、Vertex AI、GitHub Copilot 与 ChatGPT；用[模型配方](https://github.com/X-T-E-R/kiki-recipes)与纯文本 Markdown Profile 给每个模型配专武。 | [子智能体与多模型](https://x-t-e-r.github.io/kiki/zh/features/workbench) · [Recipe](https://x-t-e-r.github.io/kiki/zh/customization/recipes) |
| **真机与远程桌面操控** | 官方插件操控实体安卓 / iOS 手机（`kiki-phone` 常驻热连 `scrcpy`）、本机多屏高分桌面（`kiki-cua`）与 UU 远程 / Proxmox VE / VNC（`kiki-uu-remote`），60fps 预览常驻（`0ms` 重开）并支持一键人工接管。 | [浏览器与电脑控制](https://x-t-e-r.github.io/kiki/zh/features/browser-and-computer) · [插件市场](https://github.com/X-T-E-R/kiki-plugins) |
| **跨设备直连与本地优先** | Electron 44 桌面端、`kiki` 终端、`kiki web`、双模式安卓客户端（经局域网或自建端到端加密 `kiki-relay` 连电脑，或内置 Bionic Node 独立运行）、多空间、SSH 与微信 / QQ 共用本机数据。 | [多空间与远程](https://x-t-e-r.github.io/kiki/zh/features/spaces) · [手机会话](https://x-t-e-r.github.io/kiki/zh/features/phone) |
| **长线任务与大历史性能** | `/goal` 目标模式、按时机送达的消息队列、Cron 定时提示词、可逐条撤销的分层记忆；3GB+ 长会话亚秒级冷打开，缓存安全压缩在 250k+ 长跑中保持 `>=99%` KV-cache 命中。 | [长线工作](https://x-t-e-r.github.io/kiki/zh/features/long-work) · [记忆指南](https://x-t-e-r.github.io/kiki/zh/guides/memory) |
| **常驻角色、房间与线程** | 自带独立记忆的 Markdown 常驻角色、2–6 人有序讨论房间，以及跨会话对等线程通信（`ThreadSend`、`ThreadRead`、`@Thread`）。 | [角色与房间](https://x-t-e-r.github.io/kiki/zh/features/people) |
| **文档、媒体与开放生态** | 本地 PDF / Office 提取（`kiki-extract`）、Word / Excel / PPT 编辑（`kiki-office`）、CSV 核对（`kiki-work`）、媒体 / 3D 生成（`kiki-media`）、`kiki prompt-fields`、历史导入、`kiki acp`（Zed / JetBrains）与 `kiki seat` MCP。 | [插件与扩展](https://x-t-e-r.github.io/kiki/zh/features/extend) · [生态集成](https://x-t-e-r.github.io/kiki/zh/features/ecosystem) |

## 从这里开始

### 下载桌面版、安卓版或 CLI

从 [GitHub Releases](https://github.com/X-T-E-R/kiki/releases) 的 `kiki-v<版本号>` 直接下载对应平台：

| 平台 | 桌面 / 移动应用 | 独立 CLI / TUI |
| --- | --- | --- |
| Windows x64 | [`Kiki_*_x64-setup.exe`](https://github.com/X-T-E-R/kiki/releases/latest)（自动把 `kiki` 加入用户 `PATH`；0.7+ 内置自包含 Git Bash 与 `rg` 工具链） | 已包含在安装包里 |
| macOS Apple Silicon | [`Kiki_*_aarch64.dmg`](https://github.com/X-T-E-R/kiki/releases/latest) | [`kiki-darwin-arm64`](https://github.com/X-T-E-R/kiki/releases/latest/download/kiki-darwin-arm64) |
| macOS Intel | [`Kiki_*_x64.dmg`](https://github.com/X-T-E-R/kiki/releases/latest) | [`kiki-darwin-x64`](https://github.com/X-T-E-R/kiki/releases/latest/download/kiki-darwin-x64) |
| Linux x64 | [`Kiki_*_amd64.deb`](https://github.com/X-T-E-R/kiki/releases/latest)（安装 `kiki` 命令）或 `.AppImage` | [`kiki-linux-x64`](https://github.com/X-T-E-R/kiki/releases/latest/download/kiki-linux-x64) |
| Linux ARM64 | — | [`kiki-linux-arm64`](https://github.com/X-T-E-R/kiki/releases/latest/download/kiki-linux-arm64) |
| Android 7.0+ | [`Kiki_*_android-release.apk`](https://github.com/X-T-E-R/kiki/releases/latest)（支持连电脑或手机本地独立运行；内置签名校验自动更新） | — |

首次打开桌面版时，连接一个模型（账号登录、填入先验证再保存的 API 密钥，或检测本机已有登录），也可以先开一分钟离线导览（侧栏的 **发现 Kiki** 随时可再次打开）。

Linux 或 macOS 无需 Node.js，一行安装独立 CLI：

```sh
curl -fsSL https://github.com/X-T-E-R/kiki/releases/latest/download/install.sh | sh
```

也可以通过 npm 安装（需要 Node.js 24.22.1+ 或 26.12.1+）：

```sh
npm install -g kiki-agent   # CLI/TUI + 对应桌面构建（仅装终端用 `kiki-agent-lite`）
cd your-project
kiki                        # 终端界面；`kiki web` 打开浏览器界面，`kiki desktop` 打开桌面应用
```

<details>
<summary>校验文件、macOS 首次打开与 Windows CLI 说明</summary>

- 所有安装包、APK 与独立 CLI 均附带同名 `.sha256` 校验文件（安卓发布另附 `android-receipt.json`）。安装后运行 `kiki --version` 验证。
- **macOS：** `0.7+` 官方 `.dmg` 采用 Apple Developer ID 签名并完成公证（`0.6.2` 及本地未签名自编译包请先校验 `.sha256`、拖入「应用程序」，首次启动使用 **按住 Control 键点按 → 打开**）；dmg 不会修改 `PATH`，如需在终端调用 `kiki` 可手动软链内置可执行文件。
- **Windows：** 0.7+ 的 Electron 桌面安装包已自带可移植的 Git Bash、`git` 与 `rg`，开箱即用无需额外下载。若在 Windows 上仅通过 npm 安装 CLI（不含桌面包），需安装 [Git for Windows](https://gitforwindows.org/)，或将 `KIKI_SHELL_PATH` 设为 `bash.exe` 的绝对路径。
- 校验命令、更新通道与 `install.sh --apply` 云端笔记本一键同步空间，见[安装](https://x-t-e-r.github.io/kiki/zh/getting-started/installation)。

</details>

<details>
<summary>默认网络外联与隐私边界</summary>

- **默认零遥测：** 开源构建默认 0 遥测、0 统计上报，不外发崩溃日志或使用习惯。
- **不采集、不上传第三方凭据：** 绝不对本机 `~/.claude`、`~/.codex` 或浏览器第三方登录凭据文件做哈希采集或外发上传（仅在你主动选择检测本机已有登录时做本地只读识别，凭据绝不离开本机）。
- **模型请求仅直连配置地址：** 模型请求只发往你自己配置的接口地址或本地模型服务。
- **自建中转端到端加密：** 可选自建的 `kiki-relay` 全程透传绑定目标空间 P-256 SPKI 指纹（`fp`）的内层 TLS 1.3，中转节点无法终止 TLS，也无法解密会话内容。

</details>

### 第一次任务

在终端运行 `/login`（或在桌面版打开 **设置 → AI**），选择 Kimi Code OAuth、Kimi 开放平台 API 密钥或[平台与模型](https://x-t-e-r.github.io/kiki/zh/configuration/providers)中的其他供应商，然后直接交任务：

```
帮我看一下这个项目的目录结构，简单介绍一下每个目录是做什么的
```

文件夹里不是代码也一样。从插件目录安装 [Kiki Extract](https://x-t-e-r.github.io/kiki/zh/customization/plugins#本地文档提取)（处理 PDF 与 Office 需本机备好 Python 与 MarkItDown）或 [Kiki Office Suite](https://github.com/X-T-E-R/kiki-plugins/tree/main/plugins/official/kiki-office)，再直接下达任务：

```
把 ./sources 里的 PDF 读一遍，拿里面的数字和 budget.xlsx 核对，把结果和每个数字来自哪个文件写进 summary.md
```

新会话默认是「自动」模式：日常操作直接执行，碰到敏感文件或危险命令仍会先问你。`/permission` 在「每步询问」（`manual`）、「自动」（`auto`）、「替我审批」（`review`）和「完全放行」（`yolo`）之间切换。

## 重点画面

### 每个智能体各用各的模型

主智能体把任务拆给上下文隔离的子智能体，同一会话里每个角色都能绑定不同模型或不同厂商——强推理模型规划、便宜模型跑日常、换一家厂商独立审查。每个智能体都是你自己的纯文本 Markdown 文件，点开任意子智能体即可读它的独立记录或直接对话。见[子智能体与多模型](https://x-t-e-r.github.io/kiki/zh/features/workbench)和[智能体配置与复用](https://x-t-e-r.github.io/kiki/zh/features/agent-workflows)。

![同一个会话里用了好几种模型：派发树中每个智能体绑定不同的模型（示例画面）。](docs/public/shots/workbench/workbench-per-role-models.zh.png)

### 花费、限流与历史全程可见

做完的工具调用折叠成可展开的一行，右栏随你切换进子智能体，`HistorySearch` / `HistoryRead` 可跨压缩检索历史记录。**用量（Usage）** 页按区间统计 token、费用与缓存命中率（未上报调用标为未知而非伪装成 0），并直接点名挡住等待请求的并发规则，支持经你同意后才启用的无正文外部同步。见[日常界面与用量监控](https://x-t-e-r.github.io/kiki/zh/features/daily)和[截图巡览](docs/gallery/gallery.zh-CN.md)。

![用量页的「实时」页签：一条正在等待的请求写明挡住它的并发规则，下方规则列表一条启用、一条已停用（示例画面）。](docs/public/shots/daily/ux-usage-live.zh.png)

## 文档

[全部功能](https://x-t-e-r.github.io/kiki/zh/features/) · [首次启动](https://x-t-e-r.github.io/kiki/zh/getting-started/first-launch) · [Kiki 桌面版](https://x-t-e-r.github.io/kiki/zh/getting-started/desktop-app) · [Agent Profiles](https://x-t-e-r.github.io/kiki/zh/customization/agent-profiles) · [插件](https://x-t-e-r.github.io/kiki/zh/customization/plugins) · [交互与审批](https://x-t-e-r.github.io/kiki/zh/guides/interaction) · [配置](https://x-t-e-r.github.io/kiki/zh/configuration/config-files) · [命令参考](https://x-t-e-r.github.io/kiki/zh/reference/command) · [工具参考](https://x-t-e-r.github.io/kiki/zh/reference/tools)

## 从源码开发

环境要求：Node.js 24.22.1+ 或 26.12.1+，pnpm 10.33.0。

```sh
git clone https://github.com/X-T-E-R/kiki.git && cd kiki && pnpm install
pnpm dev:cli    # 以开发模式运行 CLI
pnpm test       # 测试  ·  pnpm typecheck  ·  pnpm lint  ·  pnpm build
```

提 PR 前请先阅读 [CONTRIBUTING.md](CONTRIBUTING.md) 与[行为准则](.github/CODE_OF_CONDUCT.md)。使用提问与求助渠道见 [SUPPORT.md](.github/SUPPORT.md) 或 [Discussions](https://github.com/X-T-E-R/kiki/discussions)；程序缺陷请提到 [Issues](https://github.com/X-T-E-R/kiki/issues)；安全漏洞请参见 [SECURITY.md](.github/SECURITY.md) 私密上报。

## 致谢

Kiki 最初是 [Kimi Code](https://github.com/MoonshotAI/kimi-code) 的 fork，现已独立发展；TUI 构建于 [`pi-tui`](https://github.com/earendil-works/pi-mono/tree/main/packages/tui) 之上，桌面应用改编的代码与交互来源详见 [ACKNOWLEDGEMENTS.zh-CN.md](docs/i18n/ACKNOWLEDGEMENTS.zh-CN.md)。也感谢 [LINUX DO](https://linux.do/) 社区开发者的实测反馈与讨论。

## 许可证

基于 [MIT 许可证](LICENSE)发布。

## 友链

[LINUX DO](https://linux.do/)
