# Kiki Desktop Agent Guide (`apps/kiki-desktop`)

Electron 44 desktop shell (`@kiki/desktop`, `0.7.0`) supervising a detached uncaged bundled Node 24 (`24.22.1`, ABI `137`, pointer-compression disabled) `kiki-server` daemon (`resources/runtime/node/node.exe` on Windows, `resources/runtime/node/bin/node` on macOS/Linux) and exposing `window.__KIKI_ELECTRON__` (`src/preload/index.ts`) to the shared React UI (`apps/kiki-gui`).

## Hard Invariants & Platform Pitfalls

1. **Fixed `kiki-app://localhost` renderer origin (`src/main/appProtocol.ts`)**:
   - Packaged renderer windows always load `kiki-app://localhost` via Electron 44 `protocol.handle('kiki-app', ...)` + `net.fetch(pathToFileURL(...))`, with pathname-only traversal rejection, `realpath` root containment, HTTP `206`/`416` `Range` slicing, `.woff2` `font/woff2` typing, HTML `Content-Security-Policy`, and SPA `index.html` fallback for non-asset routes (including dotted session paths).
   - Never serve the packaged UI from `http://127.0.0.1:<ephemeral_port>` (which wipes `localStorage` across daemon restarts) and never enable the `GrantFileProtocolExtraPrivileges` fuse.
   - `packages/kap-server/src/middleware/origin.ts` admits `kiki-app://localhost` against loopback `Host` headers via shared `@kiki/protocol` `isLoopbackHost`.

2. **Packaged fuses, uncaged bundled Node 24 runtime & single-PID daemon heap (`scripts/after-pack.mjs`, `scripts/verify-fuses.mjs`, `src/main/daemonSupervisor.ts`)**:
   - `after-pack.mjs` invokes `@electron/fuses` `flipFuses` with `RunAsNode: false`, `GrantFileProtocolExtraPrivileges: false`, and `OnlyLoadAppFromAsar: true` (verified by `verify-fuses.mjs --packaged`), while `@electron/fuses` V1 wire defaults set `EnableNodeOptionsEnvironmentVariable: false` and `EnableNodeCliInspectArguments: false` on the packaged Electron shell executable.
   - The backend daemon and CLI shims execute the bundled official Node 24 binary (`resources/runtime/node/node.exe` or `resources/runtime/node/bin/node`) with `--use-system-ca` and `--max-old-space-size=<mb>` passed directly on CLI `argv` before `server-entry.mjs` (never `ELECTRON_RUN_AS_NODE=1`). Main heap sizing comes from the single-source `computeMainHeapMb(totalMemoryBytes, false)` helper (`@kiki/node-sdk/worker-heap-policy`), giving uncaged `min(8192, max(2048, floor(totalmem / MiB / 4)))` MiB without clamping explicit user `NODE_OPTIONS` heap overrides.

3. **Unpacked server staging, bundled Node 24 staging & Windows embedded toolchain (`scripts/stage-node-runtime.mjs`, `scripts/stage-server.mjs`, `apps/kimi-code/src/native/module-hook.ts`)**:
   - `stage-node-runtime.mjs` downloads and SHA-256-verifies the official `.nvmrc`-pinned Node 24 archive (`win32-x64`, `darwin-x64`, `darwin-arm64`, `linux-x64`) into `dist/runtime/node/` (`extraResources` -> `resources/runtime/node/`), verifies PE/Mach-O/ELF target arch, and probes uncaged 8 GiB heap + `--use-system-ca`.
   - `stage-server.mjs` bundles `server-entry.mjs` (ESM), `sqlite-indexer.mjs`, and all 9 worker entries into `dist/server/` (`asarUnpack: ["dist/server/**"]`), atomically stages and verifies `apps/kiki-gui/dist` -> `dist/server/web` via `apps/kiki-gui/scripts/web-bundle-integrity.mjs`, stages upstream Node-ABI-137 `node-pty` (with the staged `unixTerminal.js` `app.asar(?!\.unpacked)` patch — zero `@electron/rebuild`), `@kiki/auth-native`, `@napi-rs/keyring`, `@mariozechner/clipboard`, and `@kiki/pi-tui` under `dist/server/native/node_modules/`, writes `dist/server/native-addons.json`, and on `win32-*` stages the self-contained Windows `toolchain/` (Git Bash, `git`, `rg`, and bundled-Node `node` shims) into `dist/toolchain/` (`win.extraFiles` -> `win-unpacked/toolchain/`).
   - `module-hook.ts` hooks both CommonJS `Module._load` and Node 24 synchronous `module.registerHooks({ resolve })` so dynamic `await import('node-pty')` in ESM bundles resolves the staged Node-ABI-137 addon with `{ useConptyDll: true }` on Windows.
   - `tsdown.config.ts` bundles all JS dependencies into `dist/main/index.js` and `dist/preload/index.cjs`; `package.json` `build.files` excludes `!node_modules/**`, `!dist/toolchain/**`, and `!dist/runtime/**` to keep `resources/app.asar` compact (~10 MiB).
   - Custom domain-neutral update feeds pass `KIKI_DESKTOP_DISTRIBUTION=custom` + `KIKI_UPDATER_FEED_BASE_URL=https://example.com/updater` at build time (`scripts/write-build-receipt.mjs` + `tsdown.config.ts`), writing `schemaVersion: 3` (`runtimeKind: 'bundled-node'`, `nodeRelativePath`, `distribution`, `updaterFeedBaseUrl`) into `desktop-build-receipt.json`.

4. **Multi-space, Quit, Update Lock-Drain & subprocess hygiene**:
   - Read per-space `<spaceHome>/server.local-owner` tokens when probing or stopping sibling spaces; never reuse the primary space's owner token for another home.
   - `readDesktopSpaceToml` (`src/main/prefsAndUpdateService.ts`) delegates to single-source `@kiki/kaos/space-home` (`readSpaceHome`, `[inherit] credentials = "isolated"`), and `resolveDesktopOauthHome` isolates child OAuth homes (`space.path`) while honoring `compatibility` (`kimi` / `kiki` / `custom`) on shared spaces.
   - Confirmed Quit probes managed spaces once (`600ms` timeout), hides windows and destroys Tray immediately (`< 50ms`), sets sticky `shuttingDown`, drains shell-managed spaces in parallel (`1.2s` quit grace vs `3s` restart/update grace) + verified PID process-tree kill, and exits cleanly.
   - Auto-update (`prepareDaemonForUpdate`) and NSIS `customInit`/`customUnInstall` (`build/installer.nsh`) drain ALL live processes executing the exact install-root `resources/runtime/node/node.exe` (never touching system `node.exe`) so Windows installer overwrite never hits file-in-use locks.
   - `window-state.json` (`src/main/windowState.ts`) lives under each instance's `app.getPath('userData')` and rescues off-screen coordinates onto visible `screen.getAllDisplays()` `workArea`s before showing the window.
   - Windows release/hot-switch scripts (`apps/kiki-gui/scripts/desktop-release.ps1` and `desktop-hot-switch.ps1`) support v3 (`bundled-node`) with rollback compatibility to v1/v2, fail closed on unknown `schemaVersion`, mirror the full unpacked directory tree including `resources\runtime\node\`, publish `cli\kiki.cmd` + `cli\kiki` invoking bundled `node.exe --use-system-ca`, and identify v3 servers strictly by normalized image path `resources\runtime\node\node.exe` + `server-entry.mjs` + `serve`.

## Verification Lanes

- Fast unit suite: `pnpm --filter @kiki/desktop test:fast`
- Build unpacked release + verify fuses (`RunAsNode=DISABLE`) + emit v3 `desktop-build-receipt.json`: `pnpm --filter @kiki/desktop run package:dir`
- Layer 1 (bundled Node 24 native addons, real `node-pty` spawn, uncaged 8 GiB heap, `--use-system-ca`, SQLite WAL+FTS5, workers, live `serve`, real-binary v3 `Promote` + `Invoke-HeadlessLaunch`): `pnpm --filter @kiki/desktop run smoke:node`
- Layer 2 (Playwright `_electron.launch` cold-boot `< 5s`, `kiki-app://localhost`, `restartServer` `localStorage`, security guards, `closeToTray`, `window-state.json` rescue, sibling `restartSpace`, startup failure diagnostics): `pnpm --filter @kiki/desktop run test:e2e`
- Layer 3 (Isolated sanitized `KIKI_HOME` `@2x` route traversal): `pnpm --filter @kiki/desktop run smoke:home`
- Layer 4 (Windows v1/v2/v3 `Promote` / `Rollback` / fail-closed unknown schema / v3 process identity): `powershell.exe -NoProfile -ExecutionPolicy Bypass -File apps/kiki-gui/scripts/desktop-release.test.ps1`
