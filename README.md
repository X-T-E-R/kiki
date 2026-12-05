<p align="center">
  <a href="https://x-t-e-r.github.io/kiki/en/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/public/assets/banner-dark.svg">
      <source media="(prefers-color-scheme: light)" srcset="docs/public/assets/banner-light.svg">
      <img src="docs/public/assets/banner-light.svg" alt="Kiki" width="720">
    </picture>
  </a>
</p>
<p align="center"><strong>Bring your models. Own the harness.</strong></p>
<p align="center">
  <a href="https://github.com/X-T-E-R/kiki/releases"><img alt="Release" src="https://img.shields.io/github/v/release/X-T-E-R/kiki?include_prereleases&style=flat-square&label=release&color=e8590c"></a>
  <a href="https://www.npmjs.com/package/kiki-agent"><img alt="npm" src="https://img.shields.io/npm/v/kiki-agent?style=flat-square&label=npm&color=272522"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-3a3632?style=flat-square"></a>
</p>
<p align="center">
  <a href="https://x-t-e-r.github.io/kiki/en/">Website</a> ·
  <a href="https://x-t-e-r.github.io/kiki/en/getting-started/first-launch">Docs</a> ·
  <a href="https://github.com/X-T-E-R/kiki/releases">Releases</a> ·
  <a href="https://github.com/X-T-E-R/kiki-plugins">Plugins</a> ·
  <a href="https://github.com/X-T-E-R/kiki-recipes">Recipes</a>
  <br>
  English · <a href="README.zh-CN.md">简体中文</a> · <a href="docs/i18n/README.tr.md">Türkçe</a>
</p>

<p align="center">
  <a href="https://x-t-e-r.github.io/kiki/en/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/public/assets/readme-hero-en-dark.png">
      <source media="(prefers-color-scheme: light)" srcset="docs/public/assets/readme-hero-en-light.png">
      <img src="docs/public/assets/readme-hero-en-light.png" alt="Kiki agent harness dispatching Kimi, Gemini, Codex, and Claude in one session alongside a 60fps Android preview" width="100%">
    </picture>
  </a>
</p>

Kiki is an open-source agent runtime on your machine. Plug in Claude, Codex, Gemini, Kimi, or local models—assign implementation and read-only review to different models in one session, and drive your desktop, terminal, browser, and phone. Plain files in `~/.kiki`, MIT licensed, zero telemetry.

## Installation

```sh
# Linux & macOS standalone CLI (no Node.js required)
curl -fsSL https://github.com/X-T-E-R/kiki/releases/latest/download/install.sh | sh

# npm (Node.js 24.22.1+ or 26.12.1+; use kiki-agent-lite for CLI/TUI only)
npm install -g kiki-agent
```

| Platform | Download from [GitHub Releases](https://github.com/X-T-E-R/kiki/releases/latest) | Notes |
| --- | --- | --- |
| Windows x64 | [`Kiki_*_x64-setup.exe`](https://github.com/X-T-E-R/kiki/releases/latest) | Electron 44 desktop + `kiki` on `PATH`; bundles self-contained Git Bash & `rg` |
| macOS 13.5+ | [`Kiki_*_aarch64.dmg`](https://github.com/X-T-E-R/kiki/releases/latest) · [`Kiki_*_x64.dmg`](https://github.com/X-T-E-R/kiki/releases/latest) | Apple Silicon & Intel; Apple Developer ID signed & notarized |
| Linux x64 / ARM64 | [`Kiki_*_amd64.deb`](https://github.com/X-T-E-R/kiki/releases/latest) · `.AppImage` · `kiki-linux-{x64,arm64}` | `.deb` adds `kiki` to `PATH`; standalone CLI binaries for x64 & ARM64 |
| Android 7.0+ | [`Kiki_*_android-release.apk`](https://github.com/X-T-E-R/kiki/releases/latest) | Connects to PC over LAN or E2EE `kiki-relay` (`apps/kiki-android` embeds Bionic Node local-host source) |

<details>
<summary>Checksums, OS signing notes &amp; privacy defaults</summary>

- **SHA-256 verification:** every installer, APK, and standalone CLI ships with an adjacent `.sha256` checksum file (Android releases also include `android-receipt.json`). Full checksum commands and `install.sh --apply` space cloning are in [Installation](https://x-t-e-r.github.io/kiki/en/getting-started/installation).
- **macOS & Windows:** `0.7.0+` macOS `.dmg` builds are Apple Developer ID signed and notarized (pair with the `curl` script above if you also want `kiki` in `~/.local/bin`). On Windows, see [Desktop app](https://x-t-e-r.github.io/kiki/en/getting-started/desktop-app) for SmartScreen details; CLI-only `kiki-agent-lite` installs on Windows use [Git for Windows](https://gitforwindows.org/).
- **Zero telemetry & local boundaries:** open-source builds send zero telemetry, crash reports, or analytics; never hash or upload third-party local credential stores (`~/.claude`, `~/.codex`, browser cookies); and send model traffic strictly to endpoints you configure. Optional self-hosted `kiki-relay` tunnels inner TLS 1.3 pinned to your space's P-256 SPKI fingerprint (`fp`).

</details>

## Capabilities

- **Multi-model dispatch & Recipes** — Bind `explore`, `implementer`, and `reviewer` subagents (`agents/*.md`) to Kimi, Claude, Codex/OpenAI, Gemini, or local servers in one session, and package per-model tuning as versioned [Recipes](https://github.com/X-T-E-R/kiki-recipes) ([Workbench](https://x-t-e-r.github.io/kiki/en/features/workbench) · [Agent profiles](https://x-t-e-r.github.io/kiki/en/customization/agents-and-subagents)).
- **One local daemon, every surface** — Share live sessions across the Electron 44 desktop app, differential `kiki` TUI, `kiki web`, `kiki acp` (Zed / JetBrains), Kiki for VS Code, WeChat / QQ bridges, and Android ([Spaces](https://x-t-e-r.github.io/kiki/en/features/spaces) · [ACP & server](https://x-t-e-r.github.io/kiki/en/server/acp)).
- **60fps real phones & remote desktops** — Control physical Android/iOS phones (`kiki-phone` over warm `scrcpy`), multi-DPI local desktops (`kiki-cua`), and UU Remote / Proxmox VE / VNC (`kiki-uu-remote`) with `0ms` panel keep-alive and instant Human Takeover ([Browser & computer](https://x-t-e-r.github.io/kiki/en/features/browser-and-computer)).
- **Long-horizon runs & 6-layer local prompts** — Run `/goal` loops, timed message queues, and Cron prompts with `< 1s` cold open on 3GB+ histories, `>= 99%` KV-cache retention on 250k+ runs, undoable `/memory`, and `kiki prompt-fields explain` across the 6 local override layers ([Long work](https://x-t-e-r.github.io/kiki/en/features/long-work) · [Prompt fields](https://x-t-e-r.github.io/kiki/en/customization/prompt-fields)).
- **Local documents & MIT plugins** — Extract PDFs and Office files locally (`kiki-extract`), natively edit Word, Excel, and PowerPoint (`kiki-office`), and expose or mount MCP servers via `kiki seat` ([Extend](https://x-t-e-r.github.io/kiki/en/features/extend) · [Plugins](https://github.com/X-T-E-R/kiki-plugins)).

## Quick start

Launch `kiki` in any project folder (or open **Settings → AI** in the desktop app), then run `/login` to connect Kimi Code OAuth, an API key, or another provider in [Providers](https://x-t-e-r.github.io/kiki/en/configuration/providers):

```sh
cd your-project
kiki        # terminal TUI · `kiki web` for browser · `kiki desktop` for desktop app
```

Inside Kiki, run `/login`, then hand it a concrete task. New sessions start in **Auto** (`/permission` switches between `manual`, `auto`, `review`, and `yolo`). Browse the full documentation at [x-t-e-r.github.io/kiki/en/](https://x-t-e-r.github.io/kiki/en/) and the [Screenshot gallery](docs/gallery/gallery.en.md).

## Source & license

Build from source with Node.js `24.22.1+` (or `26.12.1+`) and `pnpm@10.33.0`:

```sh
git clone https://github.com/X-T-E-R/kiki.git && cd kiki && pnpm install
pnpm dev:cli    # run CLI in dev mode · pnpm test · pnpm typecheck · pnpm lint
```

- **Community & governance:** [CONTRIBUTING.md](CONTRIBUTING.md) · [SUPPORT.md](.github/SUPPORT.md) · [SECURITY.md](.github/SECURITY.md) · [Discussions](https://github.com/X-T-E-R/kiki/discussions) · [Issues](https://github.com/X-T-E-R/kiki/issues)
- **Plugins & Recipes:** [Official & community plugins](https://github.com/X-T-E-R/kiki-plugins) · [Model Recipes](https://github.com/X-T-E-R/kiki-recipes) · [Changelog](https://x-t-e-r.github.io/kiki/en/release-notes/changelog)
- **Acknowledgements:** Kiki began as a fork of [Kimi Code](https://github.com/MoonshotAI/kimi-code) and is developed independently, with its TUI built on [`pi-tui`](https://github.com/earendil-works/pi-mono/tree/main/packages/tui) and desktop patterns credited in [ACKNOWLEDGEMENTS.md](ACKNOWLEDGEMENTS.md). Thanks to the [LINUX DO](https://linux.do/) community for testing and feedback.
- **License:** Released under the [MIT License](LICENSE).
