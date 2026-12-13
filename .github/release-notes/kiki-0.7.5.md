# Kiki 0.7.5

**Recommended release — unified paper-crane identity, full Main-parity in-session branches, native OpenAI Responses audio & hosted search, prompt-cache stability, and desktop/TUI polish:**

1. **Unified paper-crane identity & instant Windows taskbar icon refresh.** Kiki `0.7.5` refreshes every desktop, mobile, web, VS Code, TUI, and docs icon to the unified paper-crane brand mark, sets an explicit `BrowserWindow` icon on Windows and Linux, and triggers a Windows shell icon-cache refresh during in-place upgrades so the taskbar updates immediately without a reboot.
2. **In-session branches now work like first-class peer conversations.** Native branches share the same queue editing, message rewrite, attachment handoff, inspector focus, and default send behavior as main threads across Engine, Server, GUI, Mobile, and TUI.
3. **Your existing `~/.kiki` data stays intact.** Sessions, working notes, memory, spaces, model configs, and installed plugins carry over unchanged. Close running Kiki windows and background daemons using the same home before upgrading.
4. **Verify before running.** Every installer, APK, and standalone CLI asset ships with an adjacent `.sha256` checksum file (Android also includes `android-receipt.json`). After installing, run `kiki --version` to confirm `0.7.5`.

## Highlights

- **Unified brand identity & desktop polish.**
  - Replaced legacy icons across Electron Desktop, GUI PWA, Android, iOS, VS Code, TUI welcome chrome, and documentation with the unified paper-crane visual identity (`ac04bb190f`).
  - Passed explicit platform window icons to Electron `BrowserWindow` and triggered `SHChangeNotify(SHCNE_ASSOCCHANGED)` during NSIS upgrades and local promotions so Windows taskbars refresh immediately (`507483279c`).
  - Positioned the virtualized transcript window with `top` instead of `translate3d` to eliminate brief text blur after scrolling on Windows Electron (`#156`, `ba356425d0`), and displayed uncompressed original images in the timeline lightbox (`456bb29995`).
- **Branch-Main parity across the full stack.**
  - Scoped queued prompts, queue edits, history rewrites, media settlement, and `SendMessage`/inspector focus to native branches across `@kiki/protocol`, `@kiki/kap-server`, `@kiki/session-core`, `@kiki/klient`, `apps/kiki-gui`, and `apps/kimi-code` TUI (`fcae247c1e`, `95bebc585d`, `59d4c787e7`, `f93d2cff9c`, `c197db8f7f`).
  - Fixed branch right-rail subagent focus, mobile route ownership, TUI `/btw` delta leases, and `/merge` eligibility (`f2984e479f`, `f06622301b`, `a079a32cbd`).
- **OpenAI Responses audio, Codex 0.177 alignment, hosted search & prompt-cache stability.**
  - Added native OpenAI Responses `input_audio` support (user turns and in-place tool results) with container MIME validation, duration checks, large-media HTTP SSE fallback, non-destructive 413 handling, and targeted 400 media isolation (`33070347fa`, `96111c9bf7`, `b06ec59b4d`, `89fa448c66`).
  - Aligned `codex_compatible` wire metadata and headers with Codex CLI `0.177.3`, mapped `persistent` thinking effort onto the Responses wire (`64895dacaf`, `a40787ba3e`), and added Responses hosted `web_search` / `x_search` tool pass-through with multi-turn state preservation (`170fd0dfab`).
  - Converged redundant context/capability injections, preserved soft prompt-cache prefixes, and introduced context-budget inspection, strict `NewContextWindow`, and an interruptible `Clock` tool (`0098e104e1`, `e1daf266a4`).
- **Cross-harness workspace compatibility, IM Service Desk & TUI upgrades.**
  - Normalized project-level `.mcp.json` `"type"` transport fields and isolated non-fatal MCP/profile startup errors so sharing a workspace with other harnesses never blocks Kiki from starting (`ab3fbfb8b1`).
  - Added IM Service Desk routes, chat-scoped session binding, and durable delivery recovery without resending (`5cc3155a6e`).
  - Aligned TUI mid-turn steer and terminal handoff with `send_now`, added OSC 10 auto-theme tracking, kept ultra-long streaming output smooth without visual jitter, and guarded cross-machine usage sync & import totals (`badd3258d9`, `51626946ad`, `73ae5323aa`, `2221b45214`).

## Upgrade & Verification

Close any other Kiki processes sharing the same home directory before upgrading.

Download the package for your platform from this release. Every binary ships with an adjacent `.sha256` file:

| Platform | Asset |
| --- | --- |
| Windows x64 (includes Git Bash, `git`, `rg`, and CLI) | `Kiki_0.7.5_x64-setup.exe` |
| Linux x64 | `Kiki_0.7.5_amd64.AppImage` or `Kiki_0.7.5_amd64.deb` |
| macOS Apple Silicon | `Kiki_0.7.5_aarch64.dmg` |
| macOS Intel | `Kiki_0.7.5_x64.dmg` |
| Android 7.0+ (remote pairing shell over LAN or self-hosted E2EE `kiki-relay`) | `Kiki_0.7.5_android-release.apk` (with `android-receipt.json`) |

Standalone CLI executables for Linux and macOS (each with an adjacent `.sha256` file): `kiki-linux-x64`, `kiki-linux-arm64`, `kiki-darwin-x64`, and `kiki-darwin-arm64`, or install via:

```sh
curl -fsSL https://github.com/X-T-E-R/kiki/releases/latest/download/install.sh | sh
```

For npm (requires Node.js 24.22.1+ on the 24 line, or 26.12.1+; Node.js 25 and earlier 26 releases are not supported):

```sh
npm install -g kiki-agent@0.7.5
```

For CLI/TUI only:

```sh
npm install -g kiki-agent-lite@0.7.5
```

**Platform notes:**

- **Windows:** `Kiki_0.7.5_x64-setup.exe` is not Authenticode-signed; Windows SmartScreen may show **Unknown publisher**. Verify the downloaded installer against `Kiki_0.7.5_x64-setup.exe.sha256` before running. Automatic updates use a separate signed release-key manifest.
- **macOS:** Official `0.7.5` `.dmg` downloads are signed with an Apple Developer ID certificate and notarized—mount the `.dmg` and drag Kiki to Applications. See the [installation guide](https://x-t-e-r.github.io/kiki/en/getting-started/installation#install-the-desktop-app) to link the bundled CLI. Linux and macOS desktop updates currently use manual replacement.
- **Android:** `Kiki_0.7.5_android-release.apk` is built from `apps/kiki-gui/mobile` and connects to your desktop Kiki over LAN or a self-hosted E2EE `kiki-relay` (the standalone local Bionic Node Android host source lives in `apps/kiki-android`).

[Installation guide](https://x-t-e-r.github.io/kiki/en/getting-started/installation) · [Desktop update channels](https://x-t-e-r.github.io/kiki/en/getting-started/desktop-app) · [Support & Discussions](https://github.com/X-T-E-R/kiki/discussions) · [Report a bug](https://github.com/X-T-E-R/kiki/issues/new?template=1-bug-report.yml)
