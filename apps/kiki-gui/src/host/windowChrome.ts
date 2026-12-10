import { getElectronBridge } from './electron';

interface WindowControlsOverlay extends EventTarget {
  readonly visible: boolean;
  getTitlebarAreaRect(): DOMRect;
}

export function installWindowChrome(): void {
  const bridge = getElectronBridge();
  if (bridge?.platform !== 'win32' && bridge?.platform !== 'linux') return;

  const overlay = (navigator as Navigator & { windowControlsOverlay?: WindowControlsOverlay }).windowControlsOverlay;
  if (overlay === undefined) return;

  const root = document.documentElement;
  let nativeFullScreen = false;
  const sync = () => {
    // Windows can still report a titlebar rectangle in native fullscreen.
    const visible = overlay.visible && !nativeFullScreen && document.fullscreenElement === null;
    root.dataset['windowChrome'] = visible ? 'overlay' : 'inactive';
    // Linux desktops can place some or all caption buttons on the left.
    root.toggleAttribute('data-window-chrome-leading', visible && overlay.getTitlebarAreaRect().x > 0);
  };
  overlay.addEventListener('geometrychange', sync);
  document.addEventListener('fullscreenchange', sync);
  bridge.window.onFullScreenChanged?.((fullScreen) => {
    nativeFullScreen = fullScreen;
    sync();
  });
  sync();
}
