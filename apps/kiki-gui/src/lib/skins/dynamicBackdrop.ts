import type { DynamicBackgroundConfig } from '@kiki/protocol';

import { spaceStorage } from '../spaceStorage';
import { isSafeAppearanceMode } from './safeMode';

const STORAGE_KEY = 'kiki.dynamicBackdrop.v1';

let cached: DynamicBackgroundConfig | null | undefined;
const listeners = new Set<() => void>();

export interface DynamicBackdropRuntime {
  readonly config: DynamicBackgroundConfig;
  readonly iframeUrl?: string;
}

let pluginDynamicBackdrop: DynamicBackdropRuntime | null = null;
let dynamicHost: HTMLDivElement | null = null;
let dynamicStyle: HTMLStyleElement | null = null;
let rafId: number | null = null;
let particlesResumeFn: (() => void) | null = null;
let visibilityAttached = false;
let mountedKey = '';
let pausedState = false;

const PRESET_CSS = `
@keyframes kikiAuroraDrift {
  0% { transform: translate3d(-8%, -6%, 0) scale(1.06) rotate(0deg); }
  50% { transform: translate3d(8%, 6%, 0) scale(1.14) rotate(8deg); }
  100% { transform: translate3d(-8%, -6%, 0) scale(1.06) rotate(0deg); }
}
@keyframes kikiGridPulse {
  0%, 100% { opacity: 0.45; background-position: 0 0, 0 0; }
  50% { opacity: 0.85; background-position: 24px 24px, 24px 24px; }
}
@keyframes kikiWaveSlide {
  0% { background-position: 0% 50%; }
  50% { background-position: 100% 50%; }
  100% { background-position: 0% 50%; }
}
[data-kiki-dynamic-backdrop] {
  position: fixed;
  inset: 0;
  z-index: 0;
  pointer-events: none;
  overflow: hidden;
}
[data-kiki-dynamic-backdrop][data-paused="1"] * {
  animation-play-state: paused !important;
}
.kiki-dyn-aurora {
  position: absolute;
  inset: -18%;
  background:
    radial-gradient(45% 40% at 22% 28%, color-mix(in oklab, var(--kiki-dyn-c1, var(--color-accent)) 52%, transparent), transparent 72%),
    radial-gradient(50% 45% at 78% 24%, color-mix(in oklab, var(--kiki-dyn-c2, var(--color-attention)) 44%, transparent), transparent 74%),
    radial-gradient(55% 48% at 52% 82%, color-mix(in oklab, var(--kiki-dyn-c3, var(--color-success)) 38%, transparent), transparent 76%);
  filter: blur(42px);
  animation: kikiAuroraDrift calc(22s / var(--kiki-dyn-speed, 1)) ease-in-out infinite;
}
.kiki-dyn-grid {
  position: absolute;
  inset: 0;
  background-image:
    linear-gradient(to right, color-mix(in oklab, var(--kiki-dyn-c1, var(--color-accent)) 22%, transparent) 1px, transparent 1px),
    linear-gradient(to bottom, color-mix(in oklab, var(--kiki-dyn-c2, var(--color-hairline-strong)) 22%, transparent) 1px, transparent 1px);
  background-size: 48px 48px;
  mask-image: radial-gradient(ellipse 80% 70% at 50% 45%, #000 35%, transparent 100%);
  animation: kikiGridPulse calc(14s / var(--kiki-dyn-speed, 1)) ease-in-out infinite;
}
.kiki-dyn-waves {
  position: absolute;
  inset: 0;
  background: linear-gradient(
    125deg,
    color-mix(in oklab, var(--kiki-dyn-c1, var(--color-accent)) 28%, var(--color-canvas)),
    color-mix(in oklab, var(--kiki-dyn-c2, var(--color-paper)) 60%, var(--color-canvas)),
    color-mix(in oklab, var(--kiki-dyn-c3, var(--color-attention)) 24%, var(--color-canvas))
  );
  background-size: 260% 260%;
  animation: kikiWaveSlide calc(18s / var(--kiki-dyn-speed, 1)) ease-in-out infinite;
}
`;

function normalizeConfig(raw: unknown): DynamicBackgroundConfig | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const kind = record['kind'] === 'css' || record['kind'] === 'iframe' ? record['kind'] : 'preset';
  const preset = record['preset'];
  const validPreset =
    preset === 'aurora'
    || preset === 'particles'
    || preset === 'grid-pulse'
    || preset === 'waves'
    || preset === 'none'
      ? preset
      : undefined;
  if (kind === 'preset' && (validPreset === undefined || validPreset === 'none')) {
    return null;
  }
  const speed = typeof record['speed'] === 'number' && Number.isFinite(record['speed'])
    ? Math.max(0.2, Math.min(3, record['speed']))
    : undefined;
  const intensity = typeof record['intensity'] === 'number' && Number.isFinite(record['intensity'])
    ? Math.max(0.1, Math.min(1, record['intensity']))
    : undefined;
  const colors = Array.isArray(record['colors'])
    ? record['colors'].filter((c): c is string => typeof c === 'string' && c.trim().length > 0).slice(0, 6)
    : undefined;
  const cssClass = typeof record['cssClass'] === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(record['cssClass'])
    ? record['cssClass']
    : undefined;
  const entry = typeof record['entry'] === 'string' && record['entry'].startsWith('./')
    ? record['entry']
    : undefined;
  return {
    kind,
    ...(validPreset !== undefined ? { preset: validPreset } : {}),
    ...(speed !== undefined ? { speed } : {}),
    ...(intensity !== undefined ? { intensity } : {}),
    ...(colors !== undefined && colors.length > 0 ? { colors } : {}),
    ...(cssClass !== undefined ? { cssClass } : {}),
    ...(entry !== undefined ? { entry } : {}),
  };
}

export function dynamicBackdropSnapshot(): DynamicBackgroundConfig | null {
  if (cached === undefined) {
    try {
      const raw = spaceStorage.getItem(STORAGE_KEY);
      cached = raw === null ? null : normalizeConfig(JSON.parse(raw));
    } catch {
      cached = null;
    }
  }
  return cached;
}

export function subscribeDynamicBackdrop(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function emit(): void {
  for (const listener of listeners) listener();
}

export function writeDynamicBackdrop(config: DynamicBackgroundConfig | null): void {
  const normalized = config === null ? null : normalizeConfig(config);
  cached = normalized;
  try {
    if (normalized === null) spaceStorage.removeItem(STORAGE_KEY);
    else spaceStorage.setItem(STORAGE_KEY, JSON.stringify(normalized));
  } catch {
    // Ignore storage errors.
  }
  emit();
}

export function setPluginDynamicBackdrop(runtime: DynamicBackdropRuntime | null): void {
  if (JSON.stringify(runtime) === JSON.stringify(pluginDynamicBackdrop)) return;
  pluginDynamicBackdrop = runtime;
  emit();
}

export function effectiveDynamicBackdrop(): DynamicBackdropRuntime | null {
  const local = dynamicBackdropSnapshot();
  if (local !== null) return { config: local };
  return pluginDynamicBackdrop;
}

function handleVisibilityChange(): void {
  if (typeof document === 'undefined') return;
  pausedState = shouldPauseAnimation();
  if (dynamicHost !== null) {
    dynamicHost.dataset['paused'] = pausedState ? '1' : '0';
  }
  if (!pausedState && particlesResumeFn !== null && rafId === null) {
    particlesResumeFn();
  } else if (pausedState && rafId !== null) {
    cancelAnimationFrame(rafId);
    rafId = null;
  }
}

function attachVisibilityWatcher(): void {
  if (visibilityAttached || typeof document === 'undefined') return;
  visibilityAttached = true;
  document.addEventListener('visibilitychange', handleVisibilityChange);
}

function detachVisibilityWatcher(): void {
  if (!visibilityAttached || typeof document === 'undefined') return;
  visibilityAttached = false;
  document.removeEventListener('visibilitychange', handleVisibilityChange);
}

function stopParticlesLoop(): void {
  if (rafId !== null) {
    cancelAnimationFrame(rafId);
    rafId = null;
  }
  particlesResumeFn = null;
}

function shouldPauseAnimation(): boolean {
  if (typeof document === 'undefined') return true;
  if (document.hidden) return true;
  const motion = document.documentElement.dataset['kikiMotion'];
  if (motion === 'reduce') return true;
  if (motion !== 'full' && typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return true;
  }
  return false;
}

function mountParticlesCanvas(host: HTMLDivElement, config: DynamicBackgroundConfig): void {
  const canvas = document.createElement('canvas');
  canvas.style.width = '100%';
  canvas.style.height = '100%';
  canvas.style.display = 'block';
  canvas.style.opacity = String(config.intensity ?? 0.65);
  host.append(canvas);

  const ctx = canvas.getContext('2d');
  if (ctx === null) return;

  const speed = config.speed ?? 1;
  const count = 34;
  const particles = Array.from({ length: count }, (_, idx) => ({
    x: ((idx * 97) % 100) / 100,
    y: ((idx * 53) % 100) / 100,
    r: 1.5 + (idx % 4) * 0.9,
    vx: (((idx % 7) - 3) * 0.00018) * speed,
    vy: (((idx % 5) - 2) * 0.00016) * speed,
  }));

  const drawFrame = () => {
    rafId = null;
    const width = Math.max(1, window.innerWidth || 1280);
    const height = Math.max(1, window.innerHeight || 720);
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    ctx.clearRect(0, 0, width, height);
    const accent = config.colors?.[0]
      ?? (getComputedStyle(document.documentElement).getPropertyValue('--color-accent').trim() || '#5b8def');
    ctx.fillStyle = accent;
    for (const p of particles) {
      if (!pausedState) {
        p.x = (p.x + p.vx + 1) % 1;
        p.y = (p.y + p.vy + 1) % 1;
      }
      ctx.beginPath();
      ctx.arc(p.x * width, p.y * height, p.r, 0, Math.PI * 2);
      ctx.fill();
    }
    if (!pausedState) {
      rafId = requestAnimationFrame(drawFrame);
    }
  };
  particlesResumeFn = drawFrame;
  attachVisibilityWatcher();
  drawFrame();
}

export function clearDynamicBackdropDom(): void {
  stopParticlesLoop();
  detachVisibilityWatcher();
  mountedKey = '';
  if (dynamicHost !== null) {
    dynamicHost.remove();
    dynamicHost = null;
  }
  if (typeof document !== 'undefined') {
    delete document.documentElement.dataset['kikiDynamicBg'];
  }
}

export function applyDynamicBackdropDom(runtime: DynamicBackdropRuntime | null = effectiveDynamicBackdrop()): void {
  if (typeof document === 'undefined' || document.body === null) return;
  if (isSafeAppearanceMode() || runtime === null) {
    clearDynamicBackdropDom();
    return;
  }
  const { config, iframeUrl } = runtime;
  pausedState = shouldPauseAnimation();
  const key = JSON.stringify({ config, iframeUrl: iframeUrl ?? null });
  if (dynamicStyle === null) {
    dynamicStyle = document.createElement('style');
    dynamicStyle.setAttribute('data-kiki-dynamic-backdrop-css', '1');
    dynamicStyle.textContent = PRESET_CSS;
    document.head.append(dynamicStyle);
  }
  if (dynamicHost === null) {
    dynamicHost = document.createElement('div');
    dynamicHost.setAttribute('data-kiki-dynamic-backdrop', '1');
    dynamicHost.setAttribute('aria-hidden', 'true');
    document.body.prepend(dynamicHost);
  }
  dynamicHost.dataset['paused'] = pausedState ? '1' : '0';
  document.documentElement.dataset['kikiDynamicBg'] = config.kind === 'preset' ? (config.preset ?? 'aurora') : config.kind;

  if (mountedKey === key) {
    if (!pausedState && particlesResumeFn !== null && rafId === null) {
      particlesResumeFn();
    }
    return;
  }
  stopParticlesLoop();
  dynamicHost.replaceChildren();
  mountedKey = key;

  dynamicHost.style.opacity = String(config.intensity ?? 0.65);
  dynamicHost.style.setProperty('--kiki-dyn-speed', String(config.speed ?? 1));
  if (config.colors?.[0]) dynamicHost.style.setProperty('--kiki-dyn-c1', config.colors[0]);
  else dynamicHost.style.removeProperty('--kiki-dyn-c1');
  if (config.colors?.[1]) dynamicHost.style.setProperty('--kiki-dyn-c2', config.colors[1]);
  else dynamicHost.style.removeProperty('--kiki-dyn-c2');
  if (config.colors?.[2]) dynamicHost.style.setProperty('--kiki-dyn-c3', config.colors[2]);
  else dynamicHost.style.removeProperty('--kiki-dyn-c3');

  if (config.kind === 'iframe' && iframeUrl !== undefined) {
    const iframe = document.createElement('iframe');
    iframe.src = iframeUrl;
    iframe.setAttribute('sandbox', 'allow-scripts');
    iframe.setAttribute('referrerpolicy', 'no-referrer');
    iframe.setAttribute('tabindex', '-1');
    iframe.style.width = '100%';
    iframe.style.height = '100%';
    iframe.style.border = '0';
    iframe.style.pointerEvents = 'none';
    dynamicHost.append(iframe);
    return;
  }

  if (config.kind === 'css' && config.cssClass !== undefined) {
    const layer = document.createElement('div');
    layer.className = config.cssClass;
    layer.style.position = 'absolute';
    layer.style.inset = '0';
    dynamicHost.append(layer);
    return;
  }

  if (config.preset === 'particles') {
    mountParticlesCanvas(dynamicHost, config);
    return;
  }

  const layer = document.createElement('div');
  layer.className =
    config.preset === 'grid-pulse'
      ? 'kiki-dyn-grid'
      : config.preset === 'waves'
        ? 'kiki-dyn-waves'
        : 'kiki-dyn-aurora';
  dynamicHost.append(layer);
}

export function resetDynamicBackdropCache(): void {
  cached = undefined;
  pluginDynamicBackdrop = null;
  clearDynamicBackdropDom();
}
