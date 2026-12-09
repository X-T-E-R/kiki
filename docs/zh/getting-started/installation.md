# 安装

Kiki 有三种形态：支持 Windows、Linux 和 macOS 的 **Kiki 桌面版**、面向终端的 **CLI/TUI**（TUI 即终端里的文字交互界面），以及面向浏览器与 API 客户端的本地**服务器**。三种形态共享同一个 daemon（Kiki 在后台持续运行的常驻进程，因此各端看到的是同一份会话数据）和同一份会话存储，你可以在终端里开始一个任务，再在桌面版里接着看。

本页介绍如何安装与更新各形态。安装完成后请看[首次启动](./first-launch.md)。

::: tip 安装之前
Kiki 的终端形态在任何现代终端里都能正常运行，Windows Terminal、系统自带终端等无需任何调整。

支持真彩色和字体连字的终端渲染效果更细腻，[Kitty](https://sw.kovidgoyal.net/kitty/) 和 [Ghostty](https://ghostty.org/) 都是不错的选择。不换终端也不影响使用。
:::

## 安装桌面版

桌面版内含 Kiki 服务器和 CLI/TUI。Windows 安装包和 Linux deb 会让新终端能运行 `kiki`；AppImage 与 dmg 不会修改终端 `PATH`（系统查找可执行文件的目录列表）。

| 平台 | 桌面构建 | 安装后 `kiki` 命令是否可用 |
| --- | --- | --- |
| Windows x64 | `Kiki_*_x64-setup.exe` | 是，新开终端后可用 |
| Linux x64 | `Kiki_*_amd64.deb` / `Kiki_*_amd64.AppImage` | deb：是，但不会覆盖已有的 `/usr/local/bin/kiki`；AppImage：否 |
| macOS Apple Silicon | `Kiki_*_aarch64.dmg` | 否，需手动链接内置 CLI |
| macOS Intel | `Kiki_*_x64.dmg` | 否，需手动链接内置 CLI |

macOS 需要 **13.5 或更高版本**；这个下限来自内置运行时，因此无论用哪种方式安装都适用。Intel 与 Apple Silicon 是分开下载的，按你的 Mac 选对应的一个。Linux 桌面构建只有 x64（deb 或 AppImage）；Linux 的 CLI/TUI 另外提供 arm64。

Windows 上，Kiki 的 Bash 工具需要 [Git for Windows](https://gitforwindows.org/) 和 .NET Framework 4.x；Windows 10、11 已包含该运行时。若 .NET Framework 缺失或被禁用，请启用或修复它。进程辅助程序随 Kiki 发行包提供，运行 Kiki 的电脑无需安装编译器。

1. 打开 [Kiki Releases 页面](https://github.com/X-T-E-R/kiki/releases)，选择所需的 stable 或 beta 版 `kiki-v<version>` 标签。
2. 下载对应桌面构建和同名的 `.sha256` 文件，比较发布哈希与下载文件的哈希。macOS 用 `shasum -a 256 <文件>`，Linux 用 `sha256sum <文件>`，Windows PowerShell 用 `Get-FileHash <文件> -Algorithm SHA256`。
3. Windows 运行安装包；Linux deb 运行 `sudo apt install ./Kiki_*.deb`；Linux AppImage 先运行 `chmod +x Kiki_*.AppImage`，再运行 `./Kiki_*.AppImage`；macOS 挂载 dmg 并把 Kiki 拖入「应用程序」。

官方 `0.7+` 正式版 macOS dmg 已通过 **Apple Developer ID 签名与公证**，拖入「应用程序」后可直接启动。若安装 `0.6.2` 等旧版本或未签名的本地构建，校验哈希后首次启动时在「应用程序」里按住 Control 键点按 Kiki，选择 **打开** 并确认；若系统仍然阻拦，可运行 `xattr -dr com.apple.quarantine /Applications/Kiki.app` 清除该副本的隔离标记。

dmg 不会把 `kiki` 命令加入 `PATH`。若要在终端使用内置 CLI，先确认 `/usr/local/bin/kiki` 不存在，再依次运行：

```sh
sudo mkdir -p /usr/local/bin
sudo ln -s /Applications/Kiki.app/Contents/MacOS/kiki-server /usr/local/bin/kiki
```

Windows 的 SmartScreen 提示与更新细节见 [Kiki 桌面版](./desktop-app.md)。

## 安装 Android 应用

Android 应用连接电脑上的 Kiki，打开那台服务器提供的 GUI。需要 Android 7.0 或更高版本；Kiki 服务器仍在电脑上运行。

1. 在 [Releases 页面](https://github.com/X-T-E-R/kiki/releases)选择含 `Kiki_<version>_android-release.apk` 的产品版本，下载 APK、同名 `.sha256` 文件及 `android-receipt.json`。来源记录包含源码提交、GUI 版本和签名证书指纹。没有 APK 资产的旧版本不提供 Android 下载。
2. 按[上面的方法](#安装桌面版)核对 APK 哈希，然后在手机上打开 APK。Android 提示时，允许当前浏览器或文件管理器安装应用。
3. 在电脑上开启 [Web 访问](../server/local-server.md#在浏览器里使用-kiki)并生成进入链接，粘贴到应用的 **服务器地址或访问链接** 中。使用期间，电脑需保持运行，且手机能够连接到它。

要测试分支或 PR，登录 GitHub，打开一次成功的 [Kiki Android CI 运行](https://github.com/X-T-E-R/kiki/actions/workflows/kiki-android-ci.yml)，从 **Artifacts** 下载 `kiki-android-debug-<run>-<attempt>`。解压后打开其中以 `android-debug.apk` 结尾的文件；同一压缩包内还有校验和与来源记录。这些 APK 使用 debug 证书，不同运行的证书可能不同。只有证书相同，Android 才允许覆盖安装；否则需先卸载，这会清除应用保存的服务器地址与登录 cookie。从 debug 切换到正式签名包，也需先卸载。

更新正式签名包时，打开由同一持久证书签名的新版 Release APK，Android 会保留应用的服务器地址与登录状态。卸载可在 Android 设置中移除 Kiki；会话仍保存在电脑上。iOS 已有源码支持，目前没有分发已签名应用或 App Store 版本。

## 安装 CLI

在 Linux 和 macOS 上，最快的纯终端安装方式是运行一键安装脚本。它不依赖 Node.js、Python 或 `sudo`，会自动下载对应平台的独立可执行文件、校验 `.sha256` 哈希，并将 `kiki` 安装到 `~/.local/bin`：

```sh
curl -fsSL https://github.com/X-T-E-R/kiki/releases/latest/download/install.sh | sh
```

如需安装最新 Beta 测试渠道或指定版本标签，可在 `sh -s --` 后追加参数：

```sh
curl -fsSL https://github.com/X-T-E-R/kiki/releases/latest/download/install.sh | sh -s -- --channel beta
curl -fsSL https://github.com/X-T-E-R/kiki/releases/latest/download/install.sh | sh -s -- --version 0.6.0
```

你也可以在 [GitHub Releases](https://github.com/X-T-E-R/kiki/releases) 的 `kiki-v<version>` 版本中手动下载并核对独立可执行文件。Windows 不单独分发 CLI 文件，Windows 上的 `kiki` 由桌面安装包提供。

| 平台 | 独立文件 |
| --- | --- |
| Linux x64 / ARM64 | `kiki-linux-x64` / `kiki-linux-arm64` |
| macOS Intel / Apple Silicon | `kiki-darwin-x64` / `kiki-darwin-arm64` |

把可执行文件和同名的 `<文件名>.sha256` 一起下载并比较哈希，然后改名为 `kiki`，执行 `chmod +x kiki`，放到 `PATH` 下的任意目录即可。独立可执行文件不需要 Node.js。桌面版安装之后，`kiki desktop` 会直接打开它；未安装时则会打印下载链接。

有 Node.js 24.22.1 或该 24 线的更新版本，或者 Node.js 26.12.1 及更新版本时，也可以从 npm 安装：

```sh
npm install -g kiki-agent       # CLI/TUI + 对应平台的桌面版
npm install -g kiki-agent-lite  # 仅 CLI/TUI
kiki --version
```

如需通过 npm 安装 Beta 测试渠道版本，在包名后追加 `@beta`（`npm install -g kiki-agent@beta` 或 `npm install -g kiki-agent-lite@beta`）。

两个包只选一个安装，它们提供的是同一个 `kiki` 命令。`kiki-agent` 会在安装时下载并校验对应平台的桌面构建，因此需要联网，覆盖 Windows 与 Linux x64 以及 macOS Intel 和 Apple Silicon；`kiki-agent-lite` 只包含 CLI。

两个 npm 包都遵循[上面的 Windows Bash 要求](#安装桌面版)。Git Bash 装在非默认位置时，把 `KIKI_SHELL_PATH` 设置为 `bash.exe` 的绝对路径。

### 快速迁移与云端环境（Colab / SSH）

切换到全新的 Linux 服务器、SSH 主机或 Google Colab 等临时云端环境时，你可以导出当前的 Kiki [空间](../features/spaces.md#空间-你打开的那些个-kiki)（包含配置、Skill、Agent、记忆以及可选凭据），再用一条命令同时安装 CLI 并还原环境。

1. 在主力机器上导出空间，可选明文目录（适合 Git 管理）或 `.kiki.age`（使用 age 加密的便携空间归档，适合存入 Google Drive 等网盘）。导出给全新远端机器使用时，请传入 `--passphrase` 以口令加密，避免只加密给主力机器的本地密钥（可用环境变量 `KIKI_AGE_PASSPHRASE` 非交互提供口令，或针对已知目标设备密钥传入 `-r <age1...>`）：

```sh
# 导出为明文目录并初始化 Git 仓库
kiki space export ./my-space --git-init

# 导出为口令加密的便携归档（适合全新虚拟机或 Colab）
kiki space export ./main.kiki.age --passphrase
```

2. 在新 Linux 主机或 Google Colab 运行时中，先设置 `KIKI_AGE_PASSPHRASE`（例如从 Colab Secrets 注入），再通过 `install.sh` 的 `--apply` 参数一键安装 `kiki` 并立即还原空间。重复传入 `--apply` 可在基础归档之上叠加 overlay（仅覆盖特定主机差异的小型补丁层），搭配 `--override` 让后传入的源优先覆盖冲突项，或用 `--home <dir>` 指定自定义 Kiki 目录：

```sh
export KIKI_AGE_PASSPHRASE="<your-passphrase>"
curl -fsSL https://github.com/X-T-E-R/kiki/releases/latest/download/install.sh | sh -s -- \
  --apply /content/drive/MyDrive/kiki/main.kiki.age \
  --apply /content/drive/MyDrive/kiki/colab.kiki.age \
  --override
```

`--apply` 也支持 Git 仓库引用，例如 `github:owner/repo#colab`。

3. 在远端完成工作后，使用 `kiki space delta`（导出增量补丁，只包含自基线快照以来发生变更的内容）或 `kiki space sync`（与共享目录或 Git 仓库双向同步）把改动带回主力机器。执行 `kiki space delta` 时同样加上 `--passphrase`（或指定主力机器公钥 `-r <age1...>`），确保回传归档可在主力机器上解密，而不只是加密给临时运行时的本地密钥：

```sh
# 仅导出在远端相对基线新增或修改的内容
kiki space delta --since /content/drive/MyDrive/kiki/main.kiki.age /content/drive/MyDrive/kiki/colab-return.kiki.age --passphrase

# 或与共享目录 / Git 仓库双向同步
kiki space sync ./my-space
```

### 从源码开发

需要 24 线上的 Node.js `24.22.1` 或更高版本，或者 Node.js `26.12.1` 或更高版本，以及 pnpm `10.33.0`。Node.js 25，以及 `26.12.1` 之前的 Node.js 26，不受支持。仓库是 pnpm（Node.js 的包管理器）工作区，在仓库根目录执行：

```sh
node --version
pnpm --version
pnpm install
pnpm dev:cli -- --help
```

`dev:cli` 会启动本地开发构建，并把 `--help` 转发给 CLI 入口，不需要发布任何包或做全局安装。

## 更新与卸载

发行构建在升级前先确认当前版本：

```sh
kiki --version
```

**更新**：重新运行上面的 `install.sh` 命令（Beta 测试渠道加 `--channel beta`），或手动用新版 Release 文件替换独立 CLI；npm 安装稳定版运行 `npm install -g kiki-agent@latest` 或 `npm install -g kiki-agent-lite@latest`（Beta 测试渠道使用 `@beta`）。Windows 桌面版还可以在 **设置 → 关于** 中检查并安装已签名的 NSIS 更新，见 [Kiki 桌面版](./desktop-app.md#更新)。Linux 和 macOS 桌面版没有应用内更新器，需要自己下载新版构建。

**卸载**：独立 CLI 从 `PATH` 中删除；npm 包运行 `npm uninstall -g kiki-agent` 或 `npm uninstall -g kiki-agent-lite`。这两条只卸载 CLI，桌面应用请通过系统卸载：Windows 在「已安装的应用」中操作，Linux deb 用系统包管理器，macOS 把「应用程序」里的 Kiki.app 拖到废纸篓。源码开发直接删除仓库检出即可。

以上操作都不会动你的数据。会话历史与配置位于 `~/.kiki/`，重装后依然可用；[数据路径](../configuration/data-locations.md)说明了如何一并清理。

## 下一步

- [首次启动](./first-launch.md) —— 启动 daemon 支持的界面、登录并完成第一次对话
- [Kiki 桌面版](./desktop-app.md) —— 桌面版安装通道、更新、回滚与 SmartScreen 细节
