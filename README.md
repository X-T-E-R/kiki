<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/public/assets/banner-dark.svg">
  <img src="docs/public/assets/banner-light.svg" alt="Kiki — Local Multi-Model Agent Workbench" width="720">
</picture>

[![Release](https://img.shields.io/github/v/release/X-T-E-R/kiki?include_prereleases&label=release&color=c8401a)](https://github.com/X-T-E-R/kiki/releases) [![npm](https://img.shields.io/npm/v/kiki-agent?label=npm&color=4b453e)](https://www.npmjs.com/package/kiki-agent) [![License: MIT](https://img.shields.io/badge/license-MIT-1d4d6d)](LICENSE)

[Download](#start-here) · [Docs](https://x-t-e-r.github.io/kiki/en/) · [Plugins](https://github.com/X-T-E-R/kiki-plugins) · [Recipes](https://github.com/X-T-E-R/kiki-recipes) · [Gallery](docs/gallery/gallery.en.md) · [Issues](https://github.com/X-T-E-R/kiki/issues)

English · [简体中文](README.zh-CN.md) · [Türkçe](docs/i18n/README.tr.md)

</div>

**One task, several models, across your desktop, terminal, browser, and phone.** Kiki is a local-first, MIT-licensed agent workbench: dispatch subagents across Kimi, Claude, GPT, and Gemini in one session, and operate real phones, desktops, VMs, and Office files.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/public/shots/theme-dark/hero-workbench.en.dark.png">
  <img src="docs/public/shots/index/hero-workbench.en.png" alt="The Kiki workbench: a lead session with the subagents it dispatched, an active goal, and a queued message (rendered example).">
</picture>

## Why Kiki

| Area | What it gives you | Deep dive |
| --- | --- | --- |
| **Multi-vendor fleet & Recipes** | Run Kimi, Anthropic, OpenAI/Codex, Gemini, Vertex AI, GitHub Copilot, and ChatGPT in one dispatch tree; tune each model once via [Recipes](https://github.com/X-T-E-R/kiki-recipes) and plain-Markdown agent profiles. | [Workbench](https://x-t-e-r.github.io/kiki/en/features/workbench) · [Recipes](https://x-t-e-r.github.io/kiki/en/customization/recipes) |
| **Real devices & remote GUIs** | Official plugins control physical Android/iOS phones (`kiki-phone` over warm `scrcpy`), local multi-DPI desktops (`kiki-cua`), and UU Remote / Proxmox VE / VNC (`kiki-uu-remote`) with 60fps resident previews (`0ms` re-open) and Human Takeover. | [Browser & computer](https://x-t-e-r.github.io/kiki/en/features/browser-and-computer) · [Plugins](https://github.com/X-T-E-R/kiki-plugins) |
| **Cross-device, local-first** | Electron 44 desktop, `kiki` TUI, `kiki web`, dual-mode Android (connect to PC over LAN / E2EE `kiki-relay` or run locally with Bionic Node), Spaces, SSH, and WeChat/QQ share one local home. | [Spaces](https://x-t-e-r.github.io/kiki/en/features/spaces) · [Phone](https://x-t-e-r.github.io/kiki/en/features/phone) |
| **Long-running work & scale** | `/goal`, queued messages with per-message timing, cron prompts, undoable scoped Memory, sub-second cold open on 3GB+ sessions, and cache-safe compaction (`>=99%` KV-cache retention on 250k+ runs). | [Long work](https://x-t-e-r.github.io/kiki/en/features/long-work) · [Memory](https://x-t-e-r.github.io/kiki/en/guides/memory) |
| **Personas, rooms & threads** | Long-term Markdown Personas with isolated memory, 2–6 member moderated Rooms, and cross-session peer threads (`ThreadSend`, `ThreadRead`, `@Thread`). | [People](https://x-t-e-r.github.io/kiki/en/features/people) |
| **Documents, media & ecosystem** | Local PDF/Office extraction (`kiki-extract`), Word/Excel/PPT editing (`kiki-office`), CSV checks (`kiki-work`), media/3D (`kiki-media`), `kiki prompt-fields`, history import, `kiki acp` (Zed/JetBrains), and `kiki seat` MCP. | [Extend](https://x-t-e-r.github.io/kiki/en/features/extend) · [Ecosystem](https://x-t-e-r.github.io/kiki/en/features/ecosystem) |

## Start here

### Download desktop, Android, or CLI

Pick your platform from [GitHub Releases](https://github.com/X-T-E-R/kiki/releases) (`kiki-v<version>`):

| Platform | Desktop / Mobile App | Standalone CLI / TUI |
| --- | --- | --- |
| Windows x64 | [`Kiki_*_x64-setup.exe`](https://github.com/X-T-E-R/kiki/releases/latest) (adds `kiki` to user `PATH`; bundles self-contained Git Bash and `rg` in 0.7+) | Included in the installer |
| macOS Apple Silicon | [`Kiki_*_aarch64.dmg`](https://github.com/X-T-E-R/kiki/releases/latest) | [`kiki-darwin-arm64`](https://github.com/X-T-E-R/kiki/releases/latest/download/kiki-darwin-arm64) |
| macOS Intel | [`Kiki_*_x64.dmg`](https://github.com/X-T-E-R/kiki/releases/latest) | [`kiki-darwin-x64`](https://github.com/X-T-E-R/kiki/releases/latest/download/kiki-darwin-x64) |
| Linux x64 | [`Kiki_*_amd64.deb`](https://github.com/X-T-E-R/kiki/releases/latest) (adds `kiki` to `PATH`) or `.AppImage` | [`kiki-linux-x64`](https://github.com/X-T-E-R/kiki/releases/latest/download/kiki-linux-x64) |
| Linux ARM64 | — | [`kiki-linux-arm64`](https://github.com/X-T-E-R/kiki/releases/latest/download/kiki-linux-arm64) |
| Android 7.0+ | [`Kiki_*_android-release.apk`](https://github.com/X-T-E-R/kiki/releases/latest) (connect to PC or run standalone on phone; signed in-app updater) | — |

On first desktop launch, connect a model (account sign-in, verified API key, or an existing sign-in on this machine), or run the one-minute offline tour (**Discover Kiki** in the sidebar).

On Linux or macOS, install the standalone CLI without Node.js:

```sh
curl -fsSL https://github.com/X-T-E-R/kiki/releases/latest/download/install.sh | sh
```

Or install with npm (Node.js 24.22.1+ or 26.12.1+):

```sh
npm install -g kiki-agent   # CLI/TUI + matching desktop build (`kiki-agent-lite` for CLI/TUI only)
cd your-project
kiki                        # terminal UI; `kiki web` for browser, `kiki desktop` for desktop app
```

<details>
<summary>Checksums, macOS first-launch, and Windows CLI notes</summary>

- Every installer, APK, and standalone CLI asset ships with an adjacent `.sha256` checksum file (Android releases also include `android-receipt.json`). Verify with `kiki --version` after install.
- **macOS:** official `0.7+` `.dmg` releases are signed with an Apple Developer ID certificate and notarized (`0.6.2` and unsigned local builds still require verifying the checksum, dragging Kiki to Applications, and using **Control-click → Open** on first launch). Link the bundled CLI manually if you want `kiki` on `PATH`.
- **Windows:** the 0.7+ Electron desktop installer bundles its own relocatable Git Bash, `git`, and `rg` toolchain with zero extra downloads. If you install only the CLI via npm on Windows without the desktop bundle, install [Git for Windows](https://gitforwindows.org/) (or set `KIKI_SHELL_PATH` to `bash.exe`).
- See [Installation](https://x-t-e-r.github.io/kiki/en/getting-started/installation) for checksum commands, update channels, and `install.sh --apply` cloud-notebook space cloning.

</details>

<details>
<summary>Network &amp; privacy defaults</summary>

- **Zero telemetry by default:** open-source builds send no telemetry, crash reports, or usage analytics.
- **No third-party credential harvesting:** Kiki never hashes, collects, or uploads local credential files such as `~/.claude`, `~/.codex`, or browser login stores (any optional local sign-in detection stays strictly on your machine).
- **Direct provider traffic only:** model requests go strictly to the provider endpoints or local servers you configure.
- **End-to-end encrypted relay:** optional self-hosted `kiki-relay` tunnels inner TLS 1.3 pinned to the target space's P-256 SPKI fingerprint (`fp`), so the relay node cannot terminate TLS or inspect session contents.

</details>

### First task

Run `/login` in the terminal (or open **Settings → AI** in the desktop app) to connect Kimi Code OAuth, a Kimi Platform key, or any other provider in [Providers and models](https://x-t-e-r.github.io/kiki/en/configuration/providers). Then ask for something concrete:

```
Take a look at this project and explain its main directories.
```

The same workbench handles non-code folders. Install [Kiki Extract](https://x-t-e-r.github.io/kiki/en/customization/plugins#local-document-extraction) (PDF/Office conversion uses Python with MarkItDown) or [Kiki Office Suite](https://github.com/X-T-E-R/kiki-plugins/tree/main/plugins/official/kiki-office), then ask:

```
Read the PDFs in ./sources, check their figures against budget.xlsx, and write summary.md with the file each number came from.
```

New sessions start in **Auto**: routine work runs on its own, and you are asked before touching sensitive files or running dangerous commands. `/permission` switches among Ask every time (`manual`), Auto (`auto`), Approve for me (`review`), and Full access (`yolo`).

## Highlights

### Give every agent its own model

The lead agent splits your task across isolated subagents, each bound to its own model or vendor in the same session — strong reasoning to plan, cheaper models for routine steps, and a different vendor to review. Every profile is a plain Markdown file you own; open any subagent to read its transcript or message it directly. See [Subagents & Multi-Model](https://x-t-e-r.github.io/kiki/en/features/workbench) and [Agent Profiles](https://x-t-e-r.github.io/kiki/en/features/agent-workflows).

![One session, several models: each agent in the dispatch tree bound to a different model (rendered example).](docs/public/shots/workbench/workbench-per-role-models.en.png)

### Inspectable cost, concurrency, and history

Finished tool stretches fold into one expandable line, the right rail follows you into subagents, and `HistorySearch` / `HistoryRead` search earlier turns even across compactions. The **Usage** page breaks down tokens, cost, and cache hit rate (marking unreported calls unknown rather than zero) and names the concurrency rule holding each waiting request — with opt-in, content-free external sync. See [Timeline, Approvals & Usage](https://x-t-e-r.github.io/kiki/en/features/daily) and the [Screenshot tour](docs/gallery/gallery.en.md).

![The usage page's Live tab: a request waiting on a named concurrency rule, with the rule list below showing one enabled and one paused (rendered example).](docs/public/shots/daily/ux-usage-live.en.png)

## Docs

[All features](https://x-t-e-r.github.io/kiki/en/features/) · [First launch](https://x-t-e-r.github.io/kiki/en/getting-started/first-launch) · [Desktop app](https://x-t-e-r.github.io/kiki/en/getting-started/desktop-app) · [Agent profiles](https://x-t-e-r.github.io/kiki/en/customization/agent-profiles) · [Plugins](https://x-t-e-r.github.io/kiki/en/customization/plugins) · [Interaction & approvals](https://x-t-e-r.github.io/kiki/en/guides/interaction) · [Configuration](https://x-t-e-r.github.io/kiki/en/configuration/config-files) · [Command reference](https://x-t-e-r.github.io/kiki/en/reference/command) · [Tool reference](https://x-t-e-r.github.io/kiki/en/reference/tools)

## Develop from source

Requirements: Node.js 24.22.1+ or 26.12.1+, pnpm 10.33.0.

```sh
git clone https://github.com/X-T-E-R/kiki.git && cd kiki && pnpm install
pnpm dev:cli    # run the CLI in dev mode
pnpm test       # tests  ·  pnpm typecheck  ·  pnpm lint  ·  pnpm build
```

See [CONTRIBUTING.md](CONTRIBUTING.md) and the [Code of Conduct](.github/CODE_OF_CONDUCT.md) before opening a pull request. For questions and support channels, see [SUPPORT.md](.github/SUPPORT.md) or [Discussions](https://github.com/X-T-E-R/kiki/discussions); report bugs in [Issues](https://github.com/X-T-E-R/kiki/issues), and report security vulnerabilities privately per [SECURITY.md](.github/SECURITY.md).

## Acknowledgements

Kiki began as a fork of [Kimi Code](https://github.com/MoonshotAI/kimi-code) and is now developed independently. Its TUI is built on [`pi-tui`](https://github.com/earendil-works/pi-mono/tree/main/packages/tui), and the desktop app adapts code and interaction patterns from several open-source projects listed in [ACKNOWLEDGEMENTS.md](ACKNOWLEDGEMENTS.md). Thanks as well to developers in the [LINUX DO](https://linux.do/) community for early testing and feedback.

## License

Released under the [MIT License](LICENSE).

## Friends

[LINUX DO](https://linux.do/)
