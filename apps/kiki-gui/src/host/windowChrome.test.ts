// @vitest-environment jsdom

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { KikiElectronBridge } from './electron';
import { installWindowChrome } from './windowChrome';

class FakeWindowControlsOverlay extends EventTarget {
  visible: boolean;
  private rect: { x: number; y: number; width: number; height: number };

  constructor(visible = true, x = 0, width = 1140, height = 48) {
    super();
    this.visible = visible;
    this.rect = { x, y: 0, width, height };
  }

  getTitlebarAreaRect(): DOMRect {
    return {
      ...this.rect,
      top: this.rect.y,
      left: this.rect.x,
      right: this.rect.x + this.rect.width,
      bottom: this.rect.y + this.rect.height,
      toJSON: () => this.rect,
    } as DOMRect;
  }

  setGeometry(visible: boolean, x: number, width = 1140): void {
    this.visible = visible;
    this.rect = { x, y: 0, width, height: 48 };
    this.dispatchEvent(new Event('geometrychange'));
  }
}

const originalOverlayDescriptor = Object.getOwnPropertyDescriptor(navigator, 'windowControlsOverlay');
const originalFullscreenDescriptor = Object.getOwnPropertyDescriptor(document, 'fullscreenElement');

function setNavigatorOverlay(overlay: FakeWindowControlsOverlay | undefined): void {
  if (overlay === undefined) {
    delete (navigator as { windowControlsOverlay?: unknown }).windowControlsOverlay;
    return;
  }
  Object.defineProperty(navigator, 'windowControlsOverlay', {
    configurable: true,
    value: overlay,
  });
}

function setDocumentFullscreenElement(el: Element | null): void {
  Object.defineProperty(document, 'fullscreenElement', {
    configurable: true,
    value: el,
  });
}

function installFakeBridge(
  platform: string,
  onFullScreenChanged?: (cb: (fullScreen: boolean) => void) => () => void,
): void {
  const bridge = {
    platform,
    window: {
      ...(onFullScreenChanged !== undefined ? { onFullScreenChanged } : {}),
    },
  } as unknown as KikiElectronBridge;
  globalThis.__KIKI_ELECTRON__ = bridge;
}

describe('installWindowChrome', () => {
  let cleanup: (() => void) | undefined;

  afterEach(() => {
    cleanup?.();
    cleanup = undefined;
    delete globalThis.__KIKI_ELECTRON__;
    delete document.documentElement.dataset['windowChrome'];
    document.documentElement.removeAttribute('data-window-chrome-leading');
    if (originalOverlayDescriptor !== undefined) {
      Object.defineProperty(navigator, 'windowControlsOverlay', originalOverlayDescriptor);
    } else {
      delete (navigator as { windowControlsOverlay?: unknown }).windowControlsOverlay;
    }
    if (originalFullscreenDescriptor !== undefined) {
      Object.defineProperty(document, 'fullscreenElement', originalFullscreenDescriptor);
    } else {
      delete (document as { fullscreenElement?: unknown }).fullscreenElement;
    }
  });

  it('does nothing on macOS or when overlay/bridge is unavailable', () => {
    const overlay = new FakeWindowControlsOverlay(true, 0);
    setNavigatorOverlay(overlay);
    installFakeBridge('darwin');

    cleanup = installWindowChrome();
    expect(document.documentElement.dataset['windowChrome']).toBeUndefined();
    expect(document.documentElement.hasAttribute('data-window-chrome-leading')).toBe(false);
  });

  it('activates overlay on Windows and switches to inactive during native F11 and HTML fullscreen', () => {
    const overlay = new FakeWindowControlsOverlay(true, 0);
    setNavigatorOverlay(overlay);
    let emitFullScreen: ((fullScreen: boolean) => void) | undefined;
    const unsub = vi.fn();
    installFakeBridge('win32', (cb) => {
      emitFullScreen = cb;
      cb(false);
      return unsub;
    });

    cleanup = installWindowChrome();
    expect(document.documentElement.dataset['windowChrome']).toBe('overlay');
    expect(document.documentElement.hasAttribute('data-window-chrome-leading')).toBe(false);

    // Native F11 fullscreen can keep overlay.visible true on Windows.
    emitFullScreen?.(true);
    expect(document.documentElement.dataset['windowChrome']).toBe('inactive');

    emitFullScreen?.(false);
    expect(document.documentElement.dataset['windowChrome']).toBe('overlay');

    // HTML fullscreen toggles via fullscreenchange.
    setDocumentFullscreenElement(document.body);
    document.dispatchEvent(new Event('fullscreenchange'));
    expect(document.documentElement.dataset['windowChrome']).toBe('inactive');

    setDocumentFullscreenElement(null);
    document.dispatchEvent(new Event('fullscreenchange'));
    expect(document.documentElement.dataset['windowChrome']).toBe('overlay');

    cleanup();
    cleanup = undefined;
    expect(unsub).toHaveBeenCalledTimes(1);
    expect(document.documentElement.dataset['windowChrome']).toBeUndefined();
  });

  it('tracks Linux leading controls and clears leading flag when fullscreen or centered back to x=0', () => {
    const overlay = new FakeWindowControlsOverlay(true, 96);
    setNavigatorOverlay(overlay);
    let emitFullScreen: ((fullScreen: boolean) => void) | undefined;
    installFakeBridge('linux', (cb) => {
      emitFullScreen = cb;
      cb(false);
      return () => {};
    });

    cleanup = installWindowChrome();
    expect(document.documentElement.dataset['windowChrome']).toBe('overlay');
    expect(document.documentElement.hasAttribute('data-window-chrome-leading')).toBe(true);

    emitFullScreen?.(true);
    expect(document.documentElement.dataset['windowChrome']).toBe('inactive');
    expect(document.documentElement.hasAttribute('data-window-chrome-leading')).toBe(false);

    emitFullScreen?.(false);
    expect(document.documentElement.dataset['windowChrome']).toBe('overlay');
    expect(document.documentElement.hasAttribute('data-window-chrome-leading')).toBe(true);

    overlay.setGeometry(true, 0);
    expect(document.documentElement.hasAttribute('data-window-chrome-leading')).toBe(false);

    overlay.setGeometry(false, 96);
    expect(document.documentElement.dataset['windowChrome']).toBe('inactive');
    expect(document.documentElement.hasAttribute('data-window-chrome-leading')).toBe(false);
  });

  it('keeps window-chrome.css scoped to overlay mode with a unified 32px top chrome strip', () => {
    const cssPath = resolve(import.meta.dirname, '../styles/window-chrome.css');
    const css = readFileSync(cssPath, 'utf8');
    const indexCssPath = resolve(import.meta.dirname, '../index.css');
    const indexCss = readFileSync(indexCssPath, 'utf8');

    expect(css).not.toMatch(/html\[data-window-chrome\]/);
    expect(css).toContain('--kiki-titlebar-height: env(titlebar-area-height, 32px);');
    expect(css).toContain("html[data-window-chrome='overlay'] #root {");
    expect(css).toContain('padding-top: var(--kiki-titlebar-height);');
    expect(css).toContain("html[data-window-chrome='overlay'] #root::before {");
    expect(css).toContain('-webkit-app-region: drag;');
    expect(css).toContain('& .app-stage {\n      padding-top: 0;\n    }');
    expect(css).toContain('& .conversation-rail-slot > .app-rail-shell {');
    expect(css).not.toContain('[data-window-chrome-leading]');
    expect(css).not.toContain('padding-right: revert-layer');

    // index.css pins the preview-folded sidebar drawer at top: 0 with a
    // :has(...) selector of specificity (0,6,1) at 768px-1359px; the overlay
    // override must include the same :has(...) clause so its (0,7,1)
    // specificity wins and keeps the drawer below the 32px chrome strip.
    const previewFoldClause = ':has(.conversation-row .preview-workspace:not([hidden]):not([data-preview-fullscreen])) .app-sidebar.open';
    expect(indexCss).toContain(`html${previewFoldClause}`);
    expect(css).toContain(`&${previewFoldClause}`);
  });
});
