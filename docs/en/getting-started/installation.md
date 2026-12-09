# Installation

Kiki ships as three forms — the **Kiki desktop app** for Windows, Linux, and macOS, the **CLI/TUI** (TUI — the text interface you type into inside a terminal), and a local **server** for browser and API clients. They share one background daemon (the process Kiki keeps running so every form sees the same session data) and one session store, so you can start a task in the terminal and pick it up in the desktop app.

This page covers installing and updating each form. [First launch](./first-launch.md) covers what to do next.

::: tip Before you install
Kiki's terminal form runs in any modern terminal. Windows Terminal and your system's built-in terminal need no changes.

A terminal with true-color and font ligatures renders the interface more crisply — [Kitty](https://sw.kovidgoyal.net/kitty/) and [Ghostty](https://ghostty.org/) are two good choices. Any terminal works if you skip this.
:::

## Install the desktop app

The desktop app bundles the Kiki server and CLI/TUI. On Windows and with the Linux deb, installation makes `kiki` available in a new terminal; an AppImage or dmg does not modify your shell's `PATH` (the list of directories searched for executables).

| Platform | Desktop bundle | CLI on `PATH` after installation |
| --- | --- | --- |
| Windows x64 | `Kiki_*_x64-setup.exe` | Yes, in a new terminal |
| Linux x64 | `Kiki_*_amd64.deb` / `Kiki_*_amd64.AppImage` | deb: yes unless `/usr/local/bin/kiki` already belongs to another tool; AppImage: no |
| macOS Apple Silicon | `Kiki_*_aarch64.dmg` | No, link the bundled CLI manually |
| macOS Intel | `Kiki_*_x64.dmg` | No, link the bundled CLI manually |

macOS needs **13.5 or later**; that floor comes from the bundled runtime, so it applies however you install. Intel and Apple Silicon are separate downloads — pick the one matching your Mac. Linux desktop bundles are x64 only (deb or AppImage); the Linux CLI/TUI additionally builds for arm64.

On Windows, Kiki's Bash tools need [Git for Windows](https://gitforwindows.org/) and .NET Framework 4.x, which is included with Windows 10 and 11. Enable or repair .NET Framework if it is missing or disabled. The process helper ships with Kiki; the computer running Kiki needs no compiler.

1. Open the [Kiki Releases page](https://github.com/X-T-E-R/kiki/releases) and select the required stable or beta `kiki-v<version>` tag.
2. Download the desktop bundle for your system and its adjacent `.sha256` file. Compare the published hash with your downloaded file (`shasum -a 256 <file>` on macOS, `sha256sum <file>` on Linux, or `Get-FileHash <file> -Algorithm SHA256` in Windows PowerShell).
3. Install it: run the Windows installer or `sudo apt install ./Kiki_*.deb`; on Linux AppImage, run `chmod +x Kiki_*.AppImage` then `./Kiki_*.AppImage`; on macOS, mount the dmg and drag Kiki to Applications.

Official `0.7+` macOS dmg releases are **signed with an Apple Developer ID certificate and notarized**, so they launch directly after dragging Kiki to Applications. For `0.6.2` or unsigned local builds, verify the hash, Control-click the app in Applications, choose **Open** on first launch, and confirm **Open**; if macOS still blocks it, remove the quarantine flag from that copy with `xattr -dr com.apple.quarantine /Applications/Kiki.app`.

The dmg puts no `kiki` command on your `PATH`. To use the bundled CLI from a terminal, first check that `/usr/local/bin/kiki` does not already exist, then run:

```sh
sudo mkdir -p /usr/local/bin
sudo ln -s /Applications/Kiki.app/Contents/MacOS/kiki-server /usr/local/bin/kiki
```

For the Windows SmartScreen prompt and updater details, see [Kiki desktop](./desktop-app.md).

## Install the Android app

The Android app connects to Kiki on your computer and opens that server's GUI. It needs Android 7.0 or later; it does not run the Kiki server on your phone.

1. On the [Releases page](https://github.com/X-T-E-R/kiki/releases), choose a product release that includes `Kiki_<version>_android-release.apk`. Download the APK, its `.sha256` companion, and `android-receipt.json`. The receipt records the source commit, GUI version, and signing certificate fingerprint. Older releases without an APK have no Android download.
2. Check the APK hash as described [above](#install-the-desktop-app), then open the APK on your phone. Allow installation from that browser or file manager when Android asks.
3. On your computer, enable [Web access](../server/local-server.md#use-kiki-in-a-browser) and generate an entry link. Paste the link into the app's **Server address or entry link** field. Keep the computer running and reachable from the phone.

For a branch or PR test build, sign in to GitHub, open a successful [Kiki Android CI run](https://github.com/X-T-E-R/kiki/actions/workflows/kiki-android-ci.yml), and download `kiki-android-debug-<run>-<attempt>` from **Artifacts**. Extract it before opening the `android-debug.apk` file; the same archive contains its checksum and source receipt. These APKs use a debug certificate that may differ between runs. Android can replace an installed copy only when its certificate matches; otherwise uninstall it first, which clears the app's saved server and sign-in cookies. Switching from debug to a signed release also requires uninstalling first.

To update a signed release, open a newer release APK signed with the same persistent certificate. Android retains the app's saved server and sign-in state. To uninstall, remove Kiki in Android Settings; your conversations remain on the computer. iOS has source support but no distributed signed app or App Store release.

## Install the CLI

On Linux and macOS, the fastest terminal-only install is the bootstrap script — it needs no Node.js, Python, or `sudo`, downloads the standalone executable for your platform, verifies its `.sha256` checksum, and places `kiki` in `~/.local/bin`:

```sh
curl -fsSL https://github.com/X-T-E-R/kiki/releases/latest/download/install.sh | sh
```

To install the newest beta build or pin a specific release tag, pass flags after `sh -s --`:

```sh
curl -fsSL https://github.com/X-T-E-R/kiki/releases/latest/download/install.sh | sh -s -- --channel beta
curl -fsSL https://github.com/X-T-E-R/kiki/releases/latest/download/install.sh | sh -s -- --version 0.6.0
```

You can also download and verify the standalone executable manually from any `kiki-v<version>` tag on [GitHub Releases](https://github.com/X-T-E-R/kiki/releases). Windows has no standalone CLI file; the desktop installer provides `kiki` there.

| Platform | Standalone file |
| --- | --- |
| Linux x64 / ARM64 | `kiki-linux-x64` / `kiki-linux-arm64` |
| macOS Intel / Apple Silicon | `kiki-darwin-x64` / `kiki-darwin-arm64` |

Download the file together with its `<filename>.sha256` companion, compare the two hashes, rename the executable to `kiki`, run `chmod +x kiki`, and put it somewhere on your `PATH`. A standalone executable needs no Node.js. Once the desktop app is installed, `kiki desktop` opens it; without an installation it prints a download link.

With Node.js 24.22.1 or later, or Node.js 26.12.1 or later, you can install from npm instead:

```sh
npm install -g kiki-agent       # CLI/TUI and the matching desktop build
npm install -g kiki-agent-lite  # CLI/TUI only
kiki --version
```

To follow the beta channel via npm instead of stable, append `@beta` (`npm install -g kiki-agent@beta` or `npm install -g kiki-agent-lite@beta`).

Install one of the two, not both — each one provides the same `kiki` command. `kiki-agent` also downloads the desktop build for your platform and verifies its SHA-256, so it needs network access during install and covers Windows and Linux x64 plus macOS Intel and Apple Silicon. `kiki-agent-lite` ships the CLI only.

Both npm packages use the [Windows Bash requirements above](#install-the-desktop-app). If you installed Git Bash somewhere other than the default location, set `KIKI_SHELL_PATH` to the absolute path of `bash.exe`.

### Quick clone and cloud notebooks (Colab / SSH)

When you move to a fresh Linux server, an SSH host, or an ephemeral cloud notebook such as Google Colab, you can pack your Kiki [space](../features/spaces.md#spaces-the-kikis-you-open) (settings, skills, agents, memory, and optionally credentials) and bring it up alongside the CLI in one command.

1. On your primary machine, export your space either as a plaintext directory (ready for Git) or as a `.kiki.age` (an age-encrypted portable archive safe for shared drives such as Google Drive). Pass `--passphrase` so a fresh remote machine can decrypt the archive without your primary machine's local key (set `KIKI_AGE_PASSPHRASE` to supply it non-interactively, or pass `-r <age1...>` when encrypting for a known device key):

```sh
# Export as a plaintext Git repository
kiki space export ./my-space --git-init

# Export as a passphrase-encrypted portable archive (for fresh VMs / Colab)
kiki space export ./main.kiki.age --passphrase
```

2. On the fresh Linux machine or Google Colab runtime, export `KIKI_AGE_PASSPHRASE` (for example from Colab Secrets) and chain `--apply` onto `install.sh` to install `kiki` and immediately hydrate the space. Repeat `--apply` to stack an overlay (a small patch layer that overrides only host-specific settings) on top of your base archive, pass `--override` so later sources win on conflicts, or pass `--home <dir>` to target a custom Kiki home directory:

```sh
export KIKI_AGE_PASSPHRASE="<your-passphrase>"
curl -fsSL https://github.com/X-T-E-R/kiki/releases/latest/download/install.sh | sh -s -- \
  --apply /content/drive/MyDrive/kiki/main.kiki.age \
  --apply /content/drive/MyDrive/kiki/colab.kiki.age \
  --override
```

`--apply` also accepts a Git repository reference such as `github:owner/repo#colab`.

3. When you finish working on the remote machine, carry your changes back with `kiki space delta` (writes a small incremental patch containing only what changed since your baseline snapshot) or synchronize bidirectionally against a shared directory or Git repository with `kiki space sync`. Pass `--passphrase` (or `-r <age1...>` for your primary machine's recipient key) on `kiki space delta` so the return archive can be decrypted back on your primary machine instead of sealing only to the ephemeral runtime's key:

```sh
# Export only what changed since the starting snapshot
kiki space delta --since /content/drive/MyDrive/kiki/main.kiki.age /content/drive/MyDrive/kiki/colab-return.kiki.age --passphrase

# Or run two-way sync with a shared directory or Git repository
kiki space sync ./my-space
```

### Development from source

Working on the CLI itself needs Node.js `24.22.1` or later on the 24 line, or Node.js `26.12.1` or later, and pnpm `10.33.0`. Node.js 25 and Node.js 26 releases before `26.12.1` are not supported. The repository is a pnpm (Node.js package manager) workspace; from its root:

```sh
node --version
pnpm --version
pnpm install
pnpm dev:cli -- --help
```

`dev:cli` starts the local development build and forwards `--help` to the CLI entry point, so nothing needs to be published or installed globally.

## Update and uninstall

For a release build, verify the installed version before upgrading:

```sh
kiki --version
```

**Update**: re-run the `install.sh` command above (passing `--channel beta` for beta builds) or replace a standalone `kiki` executable with the newer file from the matching Release asset, or run `npm install -g kiki-agent@latest` / `npm install -g kiki-agent-lite@latest` for stable (or `@beta` for the beta channel). On Windows the desktop app can also check for and install signed NSIS updates from **Settings → About**; see [Kiki desktop](./desktop-app.md#update). Linux and macOS desktop bundles have no in-app updater, so download the newer bundle yourself.

**Uninstall**: delete a standalone `kiki` executable from your `PATH`, or run `npm uninstall -g kiki-agent` / `npm uninstall -g kiki-agent-lite`. That removes the CLI only — remove the desktop app through the system: **Installed apps** in Windows Settings, your package manager for a Linux deb, or dragging Kiki.app out of Applications on macOS. To stop working on the source, delete your checkout.

None of these steps touch your data. Session history and configuration live under `~/.kiki/` and are still there after you reinstall; [Data locations](../configuration/data-locations.md) explains how to remove them deliberately.

## Next steps

- [First launch](./first-launch.md) — start the daemon-backed UI, log in, and run your first conversation
- [Kiki desktop](./desktop-app.md) — desktop install channels, updates, rollback, and SmartScreen details
