import { spawn, type SpawnOptions } from 'node:child_process';
import { existsSync } from 'node:fs';
import { isLoopbackHost } from '@kiki/protocol';
import type { TitleBarOverlay } from 'electron';
import { join, resolve } from 'pathe';
import { KIKI_APP_ORIGIN } from '#/main/appProtocol';
import { validateExternalUrl } from '#/main/fileAndClipboardService';
import { filterGuiChildEnv, resolveChildWorkingDir } from '#/main/releaseRedirect';
import type { DesktopWindowMode, SpaceWindowMode } from '#/shared/types';

export const WINDOW_BG_LIGHT = '#fbfaf6';
export const WINDOW_BG_DARK = '#1b2226';

export function resolveWindowBackgroundColor(isDark: boolean): string {
  return isDark ? WINDOW_BG_DARK : WINDOW_BG_LIGHT;
}

export function resolveWindowIconPath(input: {
  readonly platform: NodeJS.Platform;
  readonly resourcesPath: string;
  readonly mainDir: string;
  readonly exists?: (candidatePath: string) => boolean;
}): string | undefined {
  if (input.platform === 'darwin') return undefined;
  const filename = input.platform === 'win32' ? 'icon.ico' : 'icon.png';
  const exists = input.exists ?? existsSync;
  const candidates = [
    join(input.resourcesPath, 'icons', filename),
    resolve(input.mainDir, '../../icons', filename),
  ];
  return candidates.find((candidate) => exists(candidate));
}

export function resolveWindowChrome(
  platform: NodeJS.Platform,
  isDark: boolean,
): { titleBarStyle?: 'hidden'; titleBarOverlay?: TitleBarOverlay } {
  if (platform !== 'win32' && platform !== 'linux') return {};
  // Compact 32px transparent overlay gives Windows/Linux a dedicated top chrome
  // strip above the rounded workspace cards while keeping custom skins and
  // wallpapers intact behind the native caption buttons.
  return {
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      height: 32,
      color: '#00000000',
      symbolColor: isDark ? '#eeeae2' : '#1b1a17',
    },
  };
}

export interface WindowCloseEventLike {
  preventDefault(): void;
}

export interface ManagedWindowLike {
  isDestroyed(): boolean;
  isVisible(): boolean;
  isFocused(): boolean;
  isMinimized(): boolean;
  isFullScreen(): boolean;
  restore(): void;
  minimize?(): void;
  show(): void;
  moveTop?(): void;
  focus(): void;
  hide(): void;
  blurWebView?(): void;
  focusOnWebView?(): void;
  setBackgroundColor?(backgroundColor: string): void;
  setFullScreen(flag: boolean): void;
  once(event: 'leave-full-screen', listener: () => void): unknown;
  reload(): void;
  loadURL(url: string): Promise<void>;
  getURL?(): string;
  setZoomFactor(factor: number): void;
  close(): void;
  destroy?(): void;
}

export interface WindowServiceDeps {
  readonly platform?: NodeJS.Platform;
  readonly windowMode: DesktopWindowMode;
  readonly spaceWindowMode: SpaceWindowMode;
  readonly startWindowless: boolean;
  readonly getCloseToTray: () => boolean;
  readonly isTrayActive: () => boolean;
  readonly createBrowserWindow: (initialUrl: string) => Promise<ManagedWindowLike>;
  readonly rendererOrigin?: string;
  readonly getDaemonOrigin: () => string | null;
  readonly ensureDaemonOrigin: () => Promise<string>;
  readonly detachDesktop: () => void;
  readonly releaseAppQuit: () => void;
  readonly setDockVisible?: (visible: boolean) => void;
  readonly setNativeTheme?: (theme: 'light' | 'dark' | 'system') => void;
  readonly isDarkTheme?: () => boolean;
  readonly onMacImeResync?: (reason: 'zoom') => void;
  readonly resolveLaunchExecutable: () => string;
  readonly currentExe?: string;
  readonly currentDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly spawnSibling?: (
    command: string,
    args: readonly string[],
    options: SpawnOptions,
  ) => { unref?: () => void };
}

export function isAllowedRendererNavigation(targetUrl: string, daemonOrigin: string | null): boolean {
  const parsedTarget = URL.parse(targetUrl);
  if (parsedTarget === null) return false;
  if (parsedTarget.protocol.toLowerCase() === 'kiki-app:' && parsedTarget.hostname.toLowerCase() === 'localhost') {
    return true;
  }
  if (daemonOrigin === null) return false;
  const parsedOrigin = URL.parse(daemonOrigin);
  if (parsedOrigin === null) return false;
  return parsedTarget.origin === parsedOrigin.origin;
}

export function isAllowedSubframeNavigation(targetUrl: string): boolean {
  if (targetUrl === 'about:blank' || targetUrl === 'about:srcdoc') return true;
  const parsed = URL.parse(targetUrl);
  if (parsed === null) return false;
  const protocol = parsed.protocol.toLowerCase();
  if (protocol === 'http:' || protocol === 'https:' || protocol === 'blob:') {
    return true;
  }
  return protocol === 'kiki-app:' && parsed.hostname.toLowerCase() === 'localhost';
}

const TRUSTED_RENDERER_PERMISSIONS = new Set([
  'clipboard-read',
  'clipboard-sanitized-write',
  'notifications',
  'fullscreen',
]);

const KIKI_DOCUMENT_HOST_RULE = 'MAP *.kiki-document.localhost 127.0.0.1';
const KIKI_LOOPBACK_PROXY_BYPASS_RULES = [
  '<local>',
  'localhost',
  '*.localhost',
  '*.kiki-document.localhost',
  '127.0.0.1',
  '[::1]',
] as const;

export function mergeHostResolverRules(existing: string | undefined): string {
  const parts = (existing ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '');
  if (!parts.some((entry) => entry.toLowerCase() === KIKI_DOCUMENT_HOST_RULE.toLowerCase())) {
    parts.push(KIKI_DOCUMENT_HOST_RULE);
  }
  return parts.join(', ');
}

export function mergeProxyBypassList(existing: string | undefined): string {
  const parts = (existing ?? '')
    .split(/[;,]/u)
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '');
  const seen = new Set(parts.map((entry) => entry.toLowerCase()));
  for (const rule of KIKI_LOOPBACK_PROXY_BYPASS_RULES) {
    if (!seen.has(rule.toLowerCase())) {
      parts.push(rule);
      seen.add(rule.toLowerCase());
    }
  }
  return parts.join(';');
}

export function isTrustedRendererOrigin(
  originOrUrl: string | null | undefined,
  allowedOrigins: readonly (string | null | undefined)[],
): boolean {
  if (typeof originOrUrl !== 'string' || originOrUrl.trim() === '') return false;
  const parsedTarget = URL.parse(originOrUrl);
  if (parsedTarget === null) return false;
  if (
    parsedTarget.protocol.toLowerCase() === 'kiki-app:' &&
    parsedTarget.hostname.toLowerCase() === 'localhost'
  ) {
    return true;
  }
  for (const candidate of allowedOrigins) {
    if (typeof candidate !== 'string' || candidate.trim() === '') continue;
    const parsedCandidate = URL.parse(candidate);
    if (parsedCandidate === null) continue;
    if (
      (parsedCandidate.protocol === 'http:' || parsedCandidate.protocol === 'https:') &&
      isLoopbackHost(parsedCandidate.hostname) &&
      parsedTarget.origin === parsedCandidate.origin
    ) {
      return true;
    }
  }
  return false;
}

export function isAllowedRendererPermission(
  permission: string,
  originOrUrl: string | null | undefined,
  allowedOrigins: readonly (string | null | undefined)[],
  topLevelOriginOrUrl?: string | null,
): boolean {
  if (!TRUSTED_RENDERER_PERMISSIONS.has(permission)) return false;
  if (isTrustedRendererOrigin(originOrUrl, allowedOrigins)) return true;
  if (permission === 'fullscreen') {
    return isTrustedRendererOrigin(topLevelOriginOrUrl, allowedOrigins);
  }
  return false;
}

export function shouldDisableWindowMenuBar(platform: NodeJS.Platform = process.platform): boolean {
  return platform !== 'darwin';
}

export function applyWindowMenuBarPolicy(
  win: {
    setMenuBarVisibility(visible: boolean): void;
    removeMenu(): void;
  },
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!shouldDisableWindowMenuBar(platform)) return false;
  win.setMenuBarVisibility(false);
  win.removeMenu();
  return true;
}

export function shouldBlockRendererAccelerator(input: {
  readonly type: string;
  readonly key: string;
  readonly control: boolean;
  readonly meta: boolean;
  readonly alt: boolean;
  readonly shift: boolean;
}): boolean {
  if (input.type !== 'keyDown') return false;
  const key = input.key.toLowerCase();
  if (key === 'f5') return true;
  const primary = input.control || input.meta;
  if (primary && !input.alt && (key === 'r' || key === 'p')) return true;
  return false;
}

export function tryValidateExternalForNavigation(rawUrl: string): string | null {
  try {
    return validateExternalUrl(rawUrl);
  } catch {
    return null;
  }
}

export class WindowService {
  private readonly platform: NodeJS.Platform;
  private readonly rendererOrigin: string;
  private mainWindow: ManagedWindowLike | null = null;
  private creatingWindow: Promise<ManagedWindowLike> | null = null;
  private quitting = false;
  private closingKeepTray = false;
  private lastZoomFactor: number | null = null;

  constructor(private readonly deps: WindowServiceDeps) {
    this.platform = deps.platform ?? process.platform;
    this.rendererOrigin = deps.rendererOrigin ?? KIKI_APP_ORIGIN;
  }

  get isQuitting(): boolean {
    return this.quitting;
  }

  get currentWindow(): ManagedWindowLike | null {
    if (this.mainWindow !== null && this.mainWindow.isDestroyed()) {
      this.mainWindow = null;
    }
    return this.mainWindow;
  }

  getWindowMode(): DesktopWindowMode {
    return this.deps.windowMode;
  }

  applyInitialWindowlessPolicy(): void {
    if (this.deps.startWindowless && this.platform === 'darwin') {
      this.deps.setDockVisible?.(false);
    }
  }

  shouldPreventQuitOnAllWindowsClosed(): boolean {
    return !this.quitting && this.deps.isTrayActive();
  }

  private resolveInitialWindowUrl(): string {
    if (this.deps.rendererOrigin !== undefined) {
      return this.deps.rendererOrigin.endsWith('/')
        ? this.deps.rendererOrigin
        : `${this.deps.rendererOrigin}/`;
    }
    const legacyOrigin = this.deps.getDaemonOrigin();
    if (legacyOrigin !== null) {
      return legacyOrigin;
    }
    return `${this.rendererOrigin}/`;
  }

  async showMainWindow(): Promise<ManagedWindowLike | null> {
    if (this.quitting) return null;
    if (this.platform === 'darwin') {
      this.deps.setDockVisible?.(true);
    }
    let win = this.currentWindow;
    if (win === null) {
      if (this.creatingWindow === null) {
        const initialUrl = this.resolveInitialWindowUrl();
        this.creatingWindow = this.deps.createBrowserWindow(initialUrl).finally(() => {
          this.creatingWindow = null;
        });
      }
      win = await this.creatingWindow;
      this.mainWindow = win;
    }
    const wasVisible = win.isVisible() && !win.isMinimized();
    if (this.platform === 'darwin' && !wasVisible) {
      win.blurWebView?.();
    }
    if (win.isMinimized()) win.restore();
    if (!win.isVisible()) win.show();
    if (this.platform === 'win32') {
      win.moveTop?.();
    }
    win.focus();
    if (this.platform === 'darwin' && !wasVisible) {
      win.focusOnWebView?.();
    }
    return win;
  }

  async navigateToDaemonOrigin(origin: string): Promise<void> {
    const parsed = URL.parse(origin);
    if (
      parsed === null ||
      (parsed.protocol !== 'http:' && parsed.protocol !== 'kiki-app:') ||
      !isLoopbackHost(parsed.hostname)
    ) {
      throw new Error(`Refusing non-loopback daemon origin: ${origin}`);
    }
    const win = this.currentWindow;
    if (win === null) return;
    await win.loadURL(`${parsed.origin}/`);
  }

  hideMainWindow(): void {
    const win = this.currentWindow;
    if (win === null) return;
    if (this.platform === 'darwin') {
      win.blurWebView?.();
    }
    if (this.platform === 'darwin' && win.isFullScreen()) {
      win.once('leave-full-screen', () => {
        if (!win.isDestroyed()) win.hide();
      });
      win.setFullScreen(false);
      return;
    }
    win.hide();
  }

  destroyMainWindowKeepTray(): void {
    const win = this.currentWindow;
    if (win === null) return;
    if (!this.deps.isTrayActive()) {
      this.hideMainWindow();
      return;
    }
    this.closingKeepTray = true;
    try {
      if (typeof win.destroy === 'function') {
        win.destroy();
      } else {
        win.close();
      }
      this.mainWindow = null;
      this.lastZoomFactor = null;
    } finally {
      this.closingKeepTray = false;
    }
    if (this.platform === 'darwin') {
      this.deps.setDockVisible?.(false);
    }
  }

  onWindowClose(event: WindowCloseEventLike): void {
    if (this.quitting || this.closingKeepTray) return;
    if (this.deps.getCloseToTray() && (this.platform === 'linux' || this.deps.isTrayActive())) {
      event.preventDefault();
      if (this.platform === 'linux') {
        this.currentWindow?.minimize?.();
      } else {
        this.hideMainWindow();
      }
      return;
    }
    this.quitting = true;
    this.deps.detachDesktop();
    this.deps.releaseAppQuit();
  }

  onWindowClosed(closedWindow: ManagedWindowLike): void {
    if (this.mainWindow === closedWindow) {
      this.mainWindow = null;
      this.lastZoomFactor = null;
    }
  }

  markQuitting(): void {
    this.quitting = true;
  }

  hideAllForQuit(): void {
    this.quitting = true;
    const win = this.currentWindow;
    if (win !== null && !win.isDestroyed()) {
      try {
        win.hide();
      } catch {
        // Ignore already-closing window during quit.
      }
    }
  }

  isVisibleAndFocused(): boolean {
    const win = this.currentWindow;
    if (win === null) return false;
    return win.isVisible() && win.isFocused();
  }

  setTheme(theme: 'light' | 'dark' | 'system'): void {
    this.deps.setNativeTheme?.(theme);
    if (this.deps.isDarkTheme !== undefined) {
      this.currentWindow?.setBackgroundColor?.(resolveWindowBackgroundColor(this.deps.isDarkTheme()));
    }
  }

  setZoom(factor: number): boolean {
    const win = this.currentWindow;
    if (win === null || !Number.isFinite(factor) || factor <= 0) return false;
    win.setZoomFactor(factor);
    const changed = this.lastZoomFactor !== factor;
    this.lastZoomFactor = factor;
    if (this.platform === 'darwin' && changed) {
      this.deps.onMacImeResync?.('zoom');
    }
    return true;
  }

  async reloadForSwitchedSpace(): Promise<void> {
    await this.deps.ensureDaemonOrigin();
    const hadWindow = this.currentWindow !== null;
    const win = await this.showMainWindow();
    if (win === null) return;
    if (!hadWindow) return;

    const currentUrl = win.getURL?.();
    const parsedCurrent = currentUrl !== undefined ? URL.parse(currentUrl) : null;
    if (parsedCurrent !== null && (parsedCurrent.protocol === 'kiki-app:' || parsedCurrent.protocol === 'http:')) {
      win.reload();
      return;
    }
    await win.loadURL(this.resolveInitialWindowUrl());
  }

  spawnSiblingWindow(args: readonly string[], extraEnv?: Readonly<Record<string, string>>): void {
    const executable = this.deps.resolveLaunchExecutable();
    const env = filterGuiChildEnv(this.deps.env ?? process.env, this.platform);
    if (extraEnv !== undefined) {
      Object.assign(env, extraEnv);
    }
    const cwd = resolveChildWorkingDir(
      this.deps.currentExe ?? process.execPath,
      this.deps.currentDir ?? process.cwd(),
      executable,
      this.platform,
    );
    const spawnFn =
      this.deps.spawnSibling ??
      ((command, spawnArgs, opts) => spawn(command, [...spawnArgs], opts));
    const child = spawnFn(executable, args, {
      cwd,
      env,
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    });
    child.unref?.();
  }

  openSpaceWindow(homePath: string): void {
    this.spawnSiblingWindow(['--home', homePath]);
  }

  openRemoteSpaceWindow(sourceHomePath: string, connectionId: string): void {
    this.spawnSiblingWindow(['--remote-connection', connectionId], {
      KIKI_HOME: sourceHomePath,
    });
  }

  openModeWindow(homePath: string, presetId: string): void {
    this.spawnSiblingWindow(['--home', homePath, '--preset', presetId]);
  }
}
