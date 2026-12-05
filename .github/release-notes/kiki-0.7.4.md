# Kiki 0.7.4

**Recommended stability and UX update — long-running memory fixes, upgraded embedded Markdown, and reliability hardening:**

1. **Long-running stability & memory fixes (update recommended).** Kiki `0.7.4` fixes Cordis session-slot leaks on duplicate attach and synchronous `onWillDispose` teardown, eliminates IM idle-eviction ping-pong with aged-first heap eviction, adds 60-second signature deduplication for error telemetry bursts, and hardens HTTP/WebSocket LLM transports.
2. **Your existing `~/.kiki` data stays intact.** Sessions, working notes, memory, spaces, model configs, and installed plugins carry over unchanged. Close running Kiki windows and background daemons using the same home before upgrading.
3. **Verify before running.** Every installer, APK, and standalone CLI asset ships with an adjacent `.sha256` checksum file (Android also includes `android-receipt.json`). After installing, run `kiki --version` to confirm `0.7.4`.

## Highlights

- **Runtime stability, memory & telemetry hygiene.**
  - Fixed Cordis session-slot retention leaks with synchronous `onWillDispose` release (`c0cda8f4f1`), prevented IM session eviction ping-pong with aged-first resident-heap reclamation (`e3a63317a6`), and guarded concurrent session disposal in desktop lifecycle and space summaries (`fe5b112f6e`).
  - Added 60-second same-signature deduplication in `ErrorTelemetryAppender` (`fe5b112f6e`) to prevent repeated lock or poll errors from flooding telemetry.
  - Preserved underlying network error `cause` codes on LLM transport failures, hardened HTTP connection handling, and proactively rotated OpenAI Responses WebSocket sessions before the 60-minute limit (`9f2ea8b36f`).
- **Agent engine recovery, tools & Memory Gardener.**
  - Allowed bounded `StopFailure` continuation recovery for structured `antigravity_malformed_response` errors while preserving permanent 4xx/quota/safety denials (`af976226f9`).
  - Added active namespaced tool suggestions (`plugin__*` / `mcp__*`) when a bare tool name is not found (`62cb8a45cc`), projected root-level Anthropic tool schema combinators into flat object `input_schema` (`2af30e1046`), fixed post-reasoning-trim context accounting (`f4619df891`), and granted the Chrome sandbox read access to downloaded browser files on Windows (`7dc93f3f57`, `28baf52ec6`).
  - Introduced `MemoryGardenerService` MVP with tightened memory write cadence, path-containment checks, disabled-workspace isolation, and redzone proposal guards (`1778b78237`, `26841d9ef5`).
  - Resolved `@nb-corp/nb-search@0.6.0` directly from the npm registry (`750187bd79`) and migrated the official Vibe Friends usage-export endpoint to `vibefriends.com` with seamless legacy config upgrade (`646f69f833`).
- **Upgraded embedded Markdown & desktop UX.**
  - Upgraded embedded Markdown rendering across tables (symmetric `896px` breakout cap, card view, and fullscreen modal), code/Diff blocks, Mermaid diagrams, math equations, callouts, and image galleries (`ea9c51224a`, `413609f03b`, `3236b9cc71`).
  - Made keeping active turn steps expanded an optional setting (off by default, `a884c3410a`).
  - Eliminated slow reloads and stalls when jumping from native OS notifications, unifying cold-start and multi-window remote notification routing (`b95b32f0e8`, `dd5f9defd5`, `4bcc5d0b73`, `a5e64c4538`).
  - Removed the native menu bar on Windows and Linux so pressing `Alt` no longer pops open an unwanted top bar (`a9eb924cce`).
- **Community fixes, docs & polish.**
  - Preserved valid default thinking efforts when switching models, read explicit gateway model context/effort limits with metadata validation, clarified static-connection refresh feedback, stabilized sidebar group headers when folding (`#124`), improved workspace-scoped search filter explanations, and kept long interactive questions disabled until fully loaded (`#126`).
  - Refreshed the bilingual documentation homepage and English/Chinese READMEs for `0.7.4` (`5b84543797`).

## Upgrade & Verification

Close any other Kiki processes sharing the same home directory before upgrading.

Download the package for your platform from this release. Every binary ships with an adjacent `.sha256` file:

| Platform | Asset |
| --- | --- |
| Windows x64 (includes Git Bash, `git`, `rg`, and CLI) | `Kiki_0.7.4_x64-setup.exe` |
| Linux x64 | `Kiki_0.7.4_amd64.AppImage` or `Kiki_0.7.4_amd64.deb` |
| macOS Apple Silicon | `Kiki_0.7.4_aarch64.dmg` |
| macOS Intel | `Kiki_0.7.4_x64.dmg` |
| Android 7.0+ (remote pairing shell over LAN or self-hosted E2EE `kiki-relay`) | `Kiki_0.7.4_android-release.apk` (with `android-receipt.json`) |

Standalone CLI executables for Linux and macOS (each with an adjacent `.sha256` file): `kiki-linux-x64`, `kiki-linux-arm64`, `kiki-darwin-x64`, and `kiki-darwin-arm64`, or install via:

```sh
curl -fsSL https://github.com/X-T-E-R/kiki/releases/latest/download/install.sh | sh
```

For npm (requires Node.js 24.22.1+ on the 24 line, or 26.12.1+; Node.js 25 and earlier 26 releases are not supported):

```sh
npm install -g kiki-agent@0.7.4
```

For CLI/TUI only:

```sh
npm install -g kiki-agent-lite@0.7.4
```

**Platform notes:**

- **Windows:** `Kiki_0.7.4_x64-setup.exe` is not Authenticode-signed; Windows SmartScreen may show **Unknown publisher**. Verify the downloaded installer against `Kiki_0.7.4_x64-setup.exe.sha256` before running. Automatic updates use a separate signed release-key manifest.
- **macOS:** Official `0.7.4` `.dmg` downloads are signed with an Apple Developer ID certificate and notarized—mount the `.dmg` and drag Kiki to Applications. See the [installation guide](https://x-t-e-r.github.io/kiki/en/getting-started/installation#install-the-desktop-app) to link the bundled CLI. Linux and macOS desktop updates currently use manual replacement.
- **Android:** `Kiki_0.7.4_android-release.apk` is built from `apps/kiki-gui/mobile` and connects to your desktop Kiki over LAN or a self-hosted E2EE `kiki-relay` (the standalone local Bionic Node Android host source lives in `apps/kiki-android`).

[Installation guide](https://x-t-e-r.github.io/kiki/en/getting-started/installation) · [Desktop update channels](https://x-t-e-r.github.io/kiki/en/getting-started/desktop-app) · [Support & Discussions](https://github.com/X-T-E-R/kiki/discussions) · [Report a bug](https://github.com/X-T-E-R/kiki/issues/new?template=1-bug-report.yml)
