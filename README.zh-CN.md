<p align="center">
  <a href="https://x-t-e-r.github.io/kiki/zh/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/public/assets/banner-dark.svg">
      <source media="(prefers-color-scheme: light)" srcset="docs/public/assets/banner-light.svg">
      <img src="docs/public/assets/banner-light.svg" alt="Kiki" width="720">
    </picture>
  </a>
</p>
<p align="center"><strong>自带模型，跑你自己的 Agent 引擎。</strong></p>
<p align="center">
  <a href="https://github.com/X-T-E-R/kiki/releases"><img alt="Release" src="https://img.shields.io/github/v/release/X-T-E-R/kiki?include_prereleases&style=flat-square&label=release&color=e8590c"></a>
  <a href="https://www.npmjs.com/package/kiki-agent"><img alt="npm" src="https://img.shields.io/npm/v/kiki-agent?style=flat-square&label=npm&color=272522"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-3a3632?style=flat-square"></a>
</p>
<p align="center">
  <a href="https://x-t-e-r.github.io/kiki/zh/">官网</a> ·
  <a href="https://x-t-e-r.github.io/kiki/zh/getting-started/first-launch">文档</a> ·
  <a href="https://github.com/X-T-E-R/kiki/releases">发布版本</a> ·
  <a href="https://github.com/X-T-E-R/kiki-plugins">插件</a> ·
  <a href="https://github.com/X-T-E-R/kiki-recipes">配方</a>
  <br>
  <a href="README.md">English</a> · 简体中文 · <a href="docs/i18n/README.tr.md">Türkçe</a>
</p>

<p align="center">
  <a href="https://x-t-e-r.github.io/kiki/zh/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/public/assets/readme-hero-zh-dark.png">
      <source media="(prefers-color-scheme: light)" srcset="docs/public/assets/readme-hero-zh-light.png">
      <img src="docs/public/assets/readme-hero-zh-light.png" alt="Kiki 开源 Agent 运行时：同一会话按角色分派 Kimi、Gemini、Codex 与 Claude，并常驻 60fps 安卓真机面板" width="100%">
    </picture>
  </a>
</p>

Kiki 是运行在你电脑上的开源 Agent 运行时。接上已有的 API 密钥、Codex / Copilot 订阅或本地模型，在同一会话里把实现和只读审查交给不同模型，也能直接操作桌面、终端、浏览器与手机真机。规则与记忆全留 `~/.kiki` 明文文件，MIT 开源，零默认遥测。

## 安装

```sh
# Linux / macOS 独立 CLI（免装 Node.js）
curl -fsSL https://github.com/X-T-E-R/kiki/releases/latest/download/install.sh | sh

# npm（需 Node.js 24.22.1+ 或 26.12.1+；仅装终端可用 kiki-agent-lite）
npm install -g kiki-agent
```

| 平台 | 从 [GitHub Releases](https://github.com/X-T-E-R/kiki/releases/latest) 下载 | 说明 |
| --- | --- | --- |
| Windows x64 | [`Kiki_*_x64-setup.exe`](https://github.com/X-T-E-R/kiki/releases/latest) | Electron 44 桌面端 + 自动写入 `kiki` 到 `PATH`；内置便携 Git Bash 与 `rg` |
| macOS 13.5+ | [`Kiki_*_aarch64.dmg`](https://github.com/X-T-E-R/kiki/releases/latest) · [`Kiki_*_x64.dmg`](https://github.com/X-T-E-R/kiki/releases/latest) | Apple Silicon 与 Intel；Apple Developer ID 签名与公证 |
| Linux x64 / ARM64 | [`Kiki_*_amd64.deb`](https://github.com/X-T-E-R/kiki/releases/latest) · `.AppImage` · `kiki-linux-{x64,arm64}` | `.deb` 自动配置 `kiki` 命令；另附 x64 / ARM64 免依赖 CLI |
| Android 7.0+ | [`Kiki_*_android-release.apk`](https://github.com/X-T-E-R/kiki/releases/latest) | 经局域网或 E2EE `kiki-relay` 远程连电脑（源码 `apps/kiki-android` 含 Bionic Node 本地宿主） |

<details>
<summary>哈希校验、系统签名说明与默认隐私边界</summary>

- **SHA-256 校验：** 所有安装包、APK 与独立可执行文件均附带同名 `.sha256` 校验文件（Android 发布另附 `android-receipt.json`）。完整校验命令与 `install.sh --apply` 云端空间同步见[安装指南](https://x-t-e-r.github.io/kiki/zh/getting-started/installation)。
- **macOS 与 Windows：** `0.7.0+` 官方 macOS `.dmg` 已完成 Apple Developer ID 签名与公证（若需在终端调用 `kiki`，配合上方 `curl` 一行脚本即可写入 `~/.local/bin`）。Windows SmartScreen 提示说明见[桌面版指南](https://x-t-e-r.github.io/kiki/zh/getting-started/desktop-app)；在 Windows 上仅用 npm 安装 `kiki-agent-lite` 时需备好 [Git for Windows](https://gitforwindows.org/)。
- **零遥测与本地边界：** 开源构建默认 0 遥测、0 统计上报；绝不哈希采集或上传 `~/.claude`、`~/.codex` 及浏览器第三方登录凭据；模型请求仅直连你配置的地址。可选自建的 `kiki-relay` 全程透传绑定目标空间 P-256 SPKI 指纹（`fp`）的内层 TLS 1.3。

</details>

## 核心能力

- **按角色混编多模型与配方** — 通过纯文本 `agents/*.md` 在同一会话将探查、实现与独立审查路由给 Kimi、Claude、Codex/OpenAI、Gemini 或本地模型，并用版本化 [Recipe](https://github.com/X-T-E-R/kiki-recipes) 打包调优配置（[子智能体与多模型](https://x-t-e-r.github.io/kiki/zh/features/workbench) · [Agent 配置](https://x-t-e-r.github.io/kiki/zh/customization/agents-and-subagents)）。
- **一个本机守护进程，贯通四端** — Electron 44 桌面端、差分渲染 `kiki` TUI、`kiki web`、`kiki acp`（Zed / JetBrains）、Kiki for VS Code、微信 / QQ 桥接与 Android 客户端共享同一份本地会话存储（[多空间与远程](https://x-t-e-r.github.io/kiki/zh/features/spaces) · [ACP 与本地服务](https://x-t-e-r.github.io/kiki/zh/server/acp)）。
- **60fps 直控真机与多屏桌面** — 经 `kiki-phone`（暖流 `scrcpy`）、`kiki-cua`（本机多 DPI 桌面）与 `kiki-uu-remote`（UU 远程 / Proxmox VE / VNC）操控真实屏幕，支持 `0ms` 面板保活切换与键鼠即刻人工接管（[浏览器与电脑控制](https://x-t-e-r.github.io/kiki/zh/features/browser-and-computer)）。
- **长程任务与 6 层本地提示词** — 支持 `/goal` 目标推进、按时机送达队列、定时 Cron、3GB+ 会话 `< 1s` 流式冷启、`250k+` 上下文 `>= 99%` KV-Cache 命中压缩、可撤销 `/memory`，以及 `kiki prompt-fields explain` 本机 6 层组装链核查（[长线工作](https://x-t-e-r.github.io/kiki/zh/features/long-work) · [提示词字段](https://x-t-e-r.github.io/kiki/zh/customization/prompt-fields)）。
- **本地办公文档与 MIT 插件** — 本地提取 PDF 与 Office 文档（`kiki-extract`）、原生读写 Word / Excel / PowerPoint（`kiki-office`），并通过 `kiki seat` 挂载或暴露 MCP 服务（[插件与扩展](https://x-t-e-r.github.io/kiki/zh/features/extend) · [插件市场](https://github.com/X-T-E-R/kiki-plugins)）。

## 快速开始

在任意项目目录启动 `kiki`（或打开桌面版 **设置 → AI**），运行 `/login` 连接 Kimi Code OAuth、API 密钥或[平台与模型](https://x-t-e-r.github.io/kiki/zh/configuration/providers)中的任意供应商：

```sh
cd your-project
kiki        # 终端 TUI · `kiki web` 打开浏览器 · `kiki desktop` 打开桌面应用
```

进入后执行 `/login` 即可开始交办任务。新会话默认采用「自动」模式（`/permission` 可在 `manual`、`auto`、`review`、`yolo` 间切换）。完整指南见[中文文档站](https://x-t-e-r.github.io/kiki/zh/)与[界面截图巡览](docs/gallery/gallery.zh-CN.md)。

## 源码构建与许可证

从源码构建需 Node.js `24.22.1+`（或 `26.12.1+`）与 `pnpm@10.33.0`：

```sh
git clone https://github.com/X-T-E-R/kiki.git && cd kiki && pnpm install
pnpm dev:cli    # 开发模式运行 CLI · pnpm test · pnpm typecheck · pnpm lint
```

- **社区与协作：** [CONTRIBUTING.md](CONTRIBUTING.md) · [SUPPORT.md](.github/SUPPORT.md) · [SECURITY.md](.github/SECURITY.md) · [Discussions](https://github.com/X-T-E-R/kiki/discussions) · [Issues](https://github.com/X-T-E-R/kiki/issues)
- **插件与配方：** [官方与社区插件](https://github.com/X-T-E-R/kiki-plugins) · [模型配方 Recipes](https://github.com/X-T-E-R/kiki-recipes) · [更新日志](https://x-t-e-r.github.io/kiki/zh/release-notes/changelog)
- **致谢：** Kiki 最初衍生自 [Kimi Code](https://github.com/MoonshotAI/kimi-code) 并独立演进，终端界面基于 [`pi-tui`](https://github.com/earendil-works/pi-mono/tree/main/packages/tui)，桌面端开源致谢见 [ACKNOWLEDGEMENTS.zh-CN.md](docs/i18n/ACKNOWLEDGEMENTS.zh-CN.md)。感谢 [LINUX DO](https://linux.do/) 社区开发者的测试与反馈。
- **许可证：** 基于 [MIT 许可证](LICENSE)发布。
