# Kiki 0.7.2

**Before you upgrade — three things to know:**

1. **Your existing `~/.kiki` data stays intact.** Sessions, working notes, memory, spaces, model configs, and installed plugins carry over unchanged. Close running Kiki windows and background daemons using the same home before upgrading.
2. **Release continuity.** `0.7.2` supersedes the unpublished `kiki-v0.7.1` tag (blocked in CI by a stale Android version test assertion) and ships every fix landed since `0.7.0`, including the overhauled transcript timeline, zero-drop Chinese/CJK IME composer typing, TUI rendering and presence upgrades, and hardened desktop hot-switch & daemon reliability.
3. **Verify before running.** Every installer, APK, and standalone CLI asset ships with an adjacent `.sha256` checksum file (Android also includes `android-receipt.json`). After installing, run `kiki --version` to confirm `0.7.2`.

## Highlights

- **Rebuilt high-scale transcript timeline.** Unified viewport ownership and follow FSM (removing `use-stick-to-bottom`), switched streaming Markdown to zero-unmount single-root AST suffix partitioning, moved the composer seat into flex flow, added bucketed row height estimation with a 16-session timeline LRU cache, epoch-deferred virtualized history folding, calmer historical error callouts, live compaction state preservation (no false "interrupted" banners during active compaction), and end-to-end opening of folder, POSIX, `file://`, range, and `~` path links.
- **Zero-drop CJK IME typing and smoother live sessions.** Rebuilt composer input ownership around keyed CodeMirror instances with real-time Chinese IME commit fidelity during streaming bursts, isolated the 1Hz request-governance timer out of the `SessionView` root, and prevented stale session list snapshots from rolling back live model switches (e.g. fresh-context switches to models with different thinking-effort levels).
- **Stronger agent engine, branching, and persona routing.** Hardened branch promotion, fork, and `/btw` lifecycles with split timeouts and idempotent creation IDs; fixed persona click navigation and daily session visibility; synchronized autonomous-wake subagent status with failed-task guidance and `AgentList`; eliminated `fs.watch` deleted-recreate spins and bounded `AGENTS.md` discovery & tool finalization; made clean-slate LLM step retries yield immediately to pending `Send Now` steers; and ensured consecutive subagent receipt turns receive model steering reliably.
- **Kiki CLI/TUI polish and SSE presence keepalive.** Added narrow-terminal table card fallback with 75ms width-resize debounce, deferred turn folding without scrollback flashes, collapsible multiline Bash heredoc blocks, single-line footer shedding, 5-minute SSE presence keepalive, and pre-turn `thinking_effort` / `permission_mode` resolution in `/api/sessions/:id/models`.
- **Resilient remote connections, crash diagnostics, and desktop hot-switch.** Capped remote connection endpoint accumulation with startup recovery so oversized `outbound-connections.json` files never crash-loop the daemon; added Windows NTSTATUS and host commit-pressure crash diagnostics; remapped build paths in vendored `codex-browser-bridge.exe` with a binary leak check; aligned client telemetry batch caps with the server (`<= 50`); and hardened Windows desktop hot-switch with transient lock retries, Electron subprocess tree reaping, and stopping-phase rollback.

## Community Contributors

Thank you to **@ElfenZ** for 14 pull requests landed in this release cycle:

- Permanent Responses API error retry stop (#116), fragmented plugin panel WebSocket frame decoding (#118), stored provider connection settings hydration (#121), sanitized timeout error request details (#122), draft restore context stripping (#123), Mermaid multiline label rendering (#129), retired cancelled approval/question prompt cleanup (#130), queued-resume watcher guard (#131), graceful history search degradation during privacy filter (#132), saved task description reuse on subagent resume (#133), GUI typecheck restoration (#135), connection admission observer isolation (#140), Cordis callback receiver and waterfall cleanup order (#141), and official Anthropic endpoint message threading (#142).

## Upgrade & Verification

Close any other Kiki processes sharing the same home directory before upgrading.

Download the package for your platform from this release. Every binary ships with an adjacent `.sha256` file:

| Platform | Asset |
| --- | --- |
| Windows x64 (includes Git Bash, `git`, `rg`, and CLI) | `Kiki_0.7.2_x64-setup.exe` |
| Linux x64 | `Kiki_0.7.2_amd64.AppImage` or `Kiki_0.7.2_amd64.deb` |
| macOS Apple Silicon | `Kiki_0.7.2_aarch64.dmg` |
| macOS Intel | `Kiki_0.7.2_x64.dmg` |
| Android 7.0+ (remote pairing shell over LAN or self-hosted E2EE `kiki-relay`) | `Kiki_0.7.2_android-release.apk` (with `android-receipt.json`) |

Standalone CLI executables for Linux and macOS (each with an adjacent `.sha256` file): `kiki-linux-x64`, `kiki-linux-arm64`, `kiki-darwin-x64`, and `kiki-darwin-arm64`, or install via:

```sh
curl -fsSL https://github.com/X-T-E-R/kiki/releases/latest/download/install.sh | sh
```

For npm (requires Node.js 24.22.1+ on the 24 line, or 26.12.1+; Node.js 25 and earlier 26 releases are not supported):

```sh
npm install -g kiki-agent@0.7.2
```

For CLI/TUI only:

```sh
npm install -g kiki-agent-lite@0.7.2
```

**Platform notes:**

- **Windows:** `Kiki_0.7.2_x64-setup.exe` is not Authenticode-signed; Windows SmartScreen may show **Unknown publisher**. Verify the downloaded installer against `Kiki_0.7.2_x64-setup.exe.sha256` before running. Automatic updates use a separate signed release-key manifest.
- **macOS:** Official `0.7.2` `.dmg` downloads are signed with an Apple Developer ID certificate and notarized—mount the `.dmg` and drag Kiki to Applications. See the [installation guide](https://x-t-e-r.github.io/kiki/en/getting-started/installation#install-the-desktop-app) to link the bundled CLI. Linux and macOS desktop updates currently use manual replacement.
- **Android:** `Kiki_0.7.2_android-release.apk` is built from `apps/kiki-gui/mobile` and connects to your desktop Kiki over LAN or a self-hosted E2EE `kiki-relay` (the standalone local Bionic Node Android host source lives in `apps/kiki-android`).

[Installation guide](https://x-t-e-r.github.io/kiki/en/getting-started/installation) · [Desktop update channels](https://x-t-e-r.github.io/kiki/en/getting-started/desktop-app) · [Support & Discussions](https://github.com/X-T-E-R/kiki/discussions) · [Report a bug](https://github.com/X-T-E-R/kiki/issues/new?template=1-bug-report.yml)
