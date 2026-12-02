# Kiki 0.7.3

**Recommended update — upgraded search engine and new search providers:**

1. **New built-in search & fetch providers (update recommended).** Kiki `0.7.3` upgrades its built-in `@nb-corp/nb-search` runtime to `0.6.0` with **34 built-in search/fetch providers** (including **Keenable**, **TinyFish**, **Perplexity**, **Octen**, **Parallel**, **Brave LLM Context**, **Serper**, **Nimble**, **You.com**, **Linkup**, **DeepSeek**, **Valyu**, **Kagi**, **Bocha**, **Hacker News**, and **Wikipedia**), split Search/Fetch host & auth overrides, zero-code declarative **`custom-http`** sources, one-click **Test Connection** probing in Settings, and forward-compatible config fallback (`compat: "tolerant"`) so newer subscription configs never break older setups. **We strongly recommend updating to `0.7.3` to switch to the refreshed search providers and improved retrieval order.**
2. **Your existing `~/.kiki` data stays intact.** Sessions, working notes, memory, spaces, model configs, and installed plugins carry over unchanged. Close running Kiki windows and background daemons using the same home before upgrading.
3. **Verify before running.** Every installer, APK, and standalone CLI asset ships with an adjacent `.sha256` checksum file (Android also includes `android-receipt.json`). After installing, run `kiki --version` to confirm `0.7.3`.

## Highlights

- **Built-in `@nb-corp/nb-search@0.6.0` upgrade & declarative custom sources.** Expanded Settings -> Search & Fetch with 34 built-in providers, split `search_base_url` / `fetch_base_url` and per-operation `auth_mode` overrides, zero-code `custom-http` provider configuration, live `POST /api/nb-search/probe` connection testing with DNS-pinned SSRF protection, and `compat: "tolerant"` graceful fallback with non-fatal warnings when configs reference unknown future providers or lanes.
- **Connect to Ego Lite on remote computers without modifying Ego.** Added two zero-patch remote Ego Lite pathways:
  - **SSH Host Ego (`sshHost`):** Run Ego Lite on any configured SSH machine (macOS, Linux, or Windows PowerShell 5.1) directly from Kiki, reusing saved SSH hosts with bounded screenshot transfer, resolved-target approval/lease binding, and clean remote scratch lifecycle.
  - **Space Bridge Federation:** Paired Kiki spaces can now export enabled Ego Lite instances across Space Bridge (`browser_tools_v1` capability negotiation, preserving compatibility with older clients), isolating each caller in its own Ego TaskSpace with bounded screenshot attachment return.
- **Space Bridge federation & reliability fixes.** Synced `SpaceSummaryProjection` on browser and MCP configuration writes, enabled global MCP export even when a space has zero workspaces (with concurrent write invalidation), lifted `tools_call` transport timeouts dynamically (`120s–600s`), capped federated Ego tool names cleanly at `128` characters, and restored surrogate-safe UTF-8 chunk splitting in `peerBridgeSocket.ts`.
- **Subscription compatibility & engine stability.** Subscription fetches now send validated `X-Kiki-Version` and `User-Agent` headers across redirects for version-aware distribution; concurrent `agentsMdReminder` directory reads now share abortable leases without leaking slots on cancellation; and background task wake-token accounting was unified under a single RAII helper covering synchronous errors and `service` task exits.

## Upgrade & Verification

Close any other Kiki processes sharing the same home directory before upgrading.

Download the package for your platform from this release. Every binary ships with an adjacent `.sha256` file:

| Platform | Asset |
| --- | --- |
| Windows x64 (includes Git Bash, `git`, `rg`, and CLI) | `Kiki_0.7.3_x64-setup.exe` |
| Linux x64 | `Kiki_0.7.3_amd64.AppImage` or `Kiki_0.7.3_amd64.deb` |
| macOS Apple Silicon | `Kiki_0.7.3_aarch64.dmg` |
| macOS Intel | `Kiki_0.7.3_x64.dmg` |
| Android 7.0+ (remote pairing shell over LAN or self-hosted E2EE `kiki-relay`) | `Kiki_0.7.3_android-release.apk` (with `android-receipt.json`) |

Standalone CLI executables for Linux and macOS (each with an adjacent `.sha256` file): `kiki-linux-x64`, `kiki-linux-arm64`, `kiki-darwin-x64`, and `kiki-darwin-arm64`, or install via:

```sh
curl -fsSL https://github.com/X-T-E-R/kiki/releases/latest/download/install.sh | sh
```

For npm (requires Node.js 24.22.1+ on the 24 line, or 26.12.1+; Node.js 25 and earlier 26 releases are not supported):

```sh
npm install -g kiki-agent@0.7.3
```

For CLI/TUI only:

```sh
npm install -g kiki-agent-lite@0.7.3
```

**Platform notes:**

- **Windows:** `Kiki_0.7.3_x64-setup.exe` is not Authenticode-signed; Windows SmartScreen may show **Unknown publisher**. Verify the downloaded installer against `Kiki_0.7.3_x64-setup.exe.sha256` before running. Automatic updates use a separate signed release-key manifest.
- **macOS:** Official `0.7.3` `.dmg` downloads are signed with an Apple Developer ID certificate and notarized—mount the `.dmg` and drag Kiki to Applications. See the [installation guide](https://x-t-e-r.github.io/kiki/en/getting-started/installation#install-the-desktop-app) to link the bundled CLI. Linux and macOS desktop updates currently use manual replacement.
- **Android:** `Kiki_0.7.3_android-release.apk` is built from `apps/kiki-gui/mobile` and connects to your desktop Kiki over LAN or a self-hosted E2EE `kiki-relay` (the standalone local Bionic Node Android host source lives in `apps/kiki-android`).

[Installation guide](https://x-t-e-r.github.io/kiki/en/getting-started/installation) · [Desktop update channels](https://x-t-e-r.github.io/kiki/en/getting-started/desktop-app) · [Support & Discussions](https://github.com/X-T-E-R/kiki/discussions) · [Report a bug](https://github.com/X-T-E-R/kiki/issues/new?template=1-bug-report.yml)
