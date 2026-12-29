# Kiki 0.7.8

**Recommended release — native Rust Tantivy history search, in-process Rust ripgrep Grep/Glob, bundled Node.js 26.15.1 LTS, built-in `--build-sea` packaging for Linux Node 26, major GUI & server load speedups, plus local usage accounting, composer drop, SSH, and OpenAI cache-key fixes:**

1. **Native Rust Tantivy history & desktop search.** Replaced the primary SQLite FTS5 history/desktop search index with `@kiki/tantivy-native` (Rust N-API), slashing index bloat and latency on large multi-gigabyte session archives with atomic promotion, crash-safe rollback, and authoritative reconcile on pre-clear failure.
2. **In-process multi-threaded Rust ripgrep for `Grep` & `Glob`.** Introduced `@kiki/search-native` (built on `ignore`, `grep-matcher`, `grep-searcher`, and `grep-regex`), removing per-call subprocess spawning and single-threaded mtime bottlenecks while preserving `.gitignore`, multiline, and output-limit parity.
3. **Bundled Node.js 26.15.1 LTS & Linux arm64 SEA packaging fix.** Upgraded the Electron desktop's uncaged bundled Node runtime to `26.15.1` LTS, and switched Linux standalone SEA builds on Node `>= 25.5` to Node's built-in `--build-sea` so Linux arm64 ELF `.gnu.hash` tables stay intact when loading native `.node` addons.
4. **Your existing `~/.kiki` data stays intact.** Sessions, working notes, memory, spaces, model configs, and installed plugins carry over unchanged. Close running Kiki windows and background daemons using the same home before upgrading.
5. **Verify before running.** Every installer, APK, and standalone CLI asset ships with an adjacent `.sha256` checksum file (Android also includes `android-receipt.json`). After installing, run `kiki --version` to confirm `0.7.8`.

## Highlights

- **Native Rust search engines (`@kiki/tantivy-native` & `@kiki/search-native`).**
  - Replaced the primary history and desktop search backend with `@kiki/tantivy-native` featuring batched flushes, atomic manifest promotion with rollback on failure, takeover coordination, snippet budgeting, and authoritative reconcile retention (`1e2b62d001`, `14e3cb528a`, `3d38641bcc`, `4130a9a5bb`, `eab3474bd5`).
  - Added `@kiki/search-native` for in-process multi-threaded `Grep` and `Glob`, eliminating hot-path clock polls, aligning unlimited output and multiline behavior, and verifying `.gitignore` parity (`2d819b7b19`, `5fd34e9719`, `0c885b3d46`).
- **Desktop Node.js 26.15.1 LTS upgrade, Linux arm64 SEA fix & composer polish.**
  - Upgraded the desktop bundled Node runtime to `26.15.1` LTS, dropped the removed `--experimental-transform-types` flag, and guarded desktop OS registration during isolated runs (`ac95144f2e`, `7e3546207a`).
  - Switched Linux standalone SEA builds on Node `>= 25.5` to built-in `node --build-sea` (avoiding `postject` `.gnu.hash` corruption on Linux arm64) and preserved full `error.cause` chains in native smoke diagnostics (`7cfa48751a`).
  - Fixed dragging and dropping text files into the composer so dropped files attach cleanly instead of inserting raw file contents or duplicating bare filenames (`9d82917cf7`).
- **GUI rendering, server latency & local usage accuracy.**
  - Virtualized streaming Markdown tables with TanStack `scrollToEnd` tail-follow, sliced frame resets, and deferred timeline preloading to keep typing and long-session rendering smooth (`fb9b7c1914`, `00957b93c3`, `2dd12d39fb`, `6f877115b6`).
  - Externalized `dispatchResume`, added an `O(1)` metadata overlay with generation-safe cleanup draining, incremental roster updates, and decoupled first-screen reads (`c5e87fd4c5`, `2439c01154`, `e255e57d89`, `e3d9d4af2c`, `a3fe08dae0`).
  - Hardened local usage accounting by attaching wire sources, recovering checkpoint gaps, tracking title usage, refreshing `/api/usage` immediately after ephemeral retention, and isolating unresolved metadata sessions (`be5145f3d0`, `0f863598db`, `73c9c99703`, `7ef80f20d6`, `c667b388c8`).
- **Protocol & remote SSH reliability.**
  - Restored OpenAI chat `cacheKey` projection and aligned request-identity suppression (`b08e1e9e9a`).
  - Made the SSH POSIX process-tree kill script compatible with Bash 4.2 `/bin/sh` and reaped recorded target tree PIDs on early handshake failure (`fa32559e5b`, `3618095952`).

## Upgrade & Verification

Close any other Kiki processes sharing the same home directory before upgrading.

Download the package for your platform from this release. Every binary ships with an adjacent `.sha256` file:

| Platform | Asset |
| --- | --- |
| Windows x64 (includes Git Bash, `git`, `rg`, and CLI) | `Kiki_0.7.8_x64-setup.exe` |
| Linux x64 | `Kiki_0.7.8_amd64.AppImage` or `Kiki_0.7.8_amd64.deb` |
| macOS Apple Silicon | `Kiki_0.7.8_aarch64.dmg` |
| macOS Intel | `Kiki_0.7.8_x64.dmg` |
| Android 7.0+ (remote pairing shell over LAN or self-hosted E2EE `kiki-relay`) | `Kiki_0.7.8_android-release.apk` (with `android-receipt.json`) |

Standalone CLI executables for Linux and macOS (each with an adjacent `.sha256` file): `kiki-linux-x64`, `kiki-linux-arm64`, `kiki-darwin-x64`, and `kiki-darwin-arm64`, or install via:

```sh
curl -fsSL https://github.com/X-T-E-R/kiki/releases/latest/download/install.sh | sh
```

For npm (requires Node.js 24.22.1+ on the 24 line, or 26.12.1+; Node.js 25 and earlier 26 releases are not supported):

```sh
npm install -g kiki-agent@0.7.8
```

For CLI/TUI only:

```sh
npm install -g kiki-agent-lite@0.7.8
```

**Platform notes:**

- **Windows:** `Kiki_0.7.8_x64-setup.exe` is not Authenticode-signed; Windows SmartScreen may show **Unknown publisher**. Verify the downloaded installer against `Kiki_0.7.8_x64-setup.exe.sha256` before running. Automatic updates use a separate signed release-key manifest.
- **macOS:** Official `0.7.8` `.dmg` downloads are signed with an Apple Developer ID certificate and notarized—mount the `.dmg` and drag Kiki to Applications. See the [installation guide](https://x-t-e-r.github.io/kiki/en/getting-started/installation#install-the-desktop-app) to link the bundled CLI. Linux and macOS desktop updates currently use manual replacement.
- **Android:** `Kiki_0.7.8_android-release.apk` is built from `apps/kiki-gui/mobile` and connects to your desktop Kiki over LAN or a self-hosted E2EE `kiki-relay` (the standalone local Bionic Node Android host source lives in `apps/kiki-android`).

[Installation guide](https://x-t-e-r.github.io/kiki/en/getting-started/installation) · [Desktop update channels](https://x-t-e-r.github.io/kiki/en/getting-started/desktop-app) · [Support & Discussions](https://github.com/X-T-E-R/kiki/discussions) · [Report a bug](https://github.com/X-T-E-R/kiki/issues/new?template=1-bug-report.yml)
