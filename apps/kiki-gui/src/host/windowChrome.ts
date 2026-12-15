import type { KikiElectronBridge } from './electron';

interface WindowControlsOverlay extends EventTarget {
  readonly visible: boolean;
  getTitlebarAreaRect(): DOMRect;
}

function readElectronBridge(): KikiElectronBridge | null {
  return globalThis.__KIKI_ELECTRON__ ?? null;
}

export function installWindowChrome(): () => void {
  const bridge = readElectronBridge();
  if (bridge?.platform !== 'win32' && bridge?.platform !== 'linux') return () => {};

  const overlay = (navigator as Navigator & { windowControlsOverlay?: WindowControlsOverlay }).windowControlsOverlay;
  if (overlay === undefined) return () => {};

  const root = document.documentElement;
  let nativeFullScreen = false;
  const sync = () => {
    // Windows can still report a titlebar rectangle in native fullscreen.
    const visible = overlay.visible && !nativeFullScreen && (document.fullscreenElement ?? null) === null;
    root.dataset['windowChrome'] = visible ? 'overlay' : 'inactive';
    // Linux desktops can place some or all caption buttons on the left.
    root.toggleAttribute('data-window-chrome-leading', visible && overlay.getTitlebarAreaRect().x > 0);
  };
  overlay.addEventListener('geometrychange', sync);
  document.addEventListener('fullscreenchange', sync);
  const unsubscribeFullScreen = bridge.window.onFullScreenChanged?.((fullScreen) => {
    nativeFullScreen = fullScreen;
    sync();
  });
  sync();

  return () => {
    overlay.removeEventListener('geometrychange', sync);
    document.removeEventListener('fullscreenchange', sync);
    unsubscribeFullScreen?.();
    delete root.dataset['windowChrome'];
    root.removeAttribute('data-window-chrome-leading');
  };
}
