<script setup lang="ts">
import { useData, withBase } from 'vitepress'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
  HOME_E4_COPY,
  KIKI_COMMANDS,
  KIKI_DOWNLOAD_URLS,
  KIKI_LINKS,
  KIKI_LOGO_PATHS,
  type DownloadPlatform,
  type HarnessHeroMode,
  type HomeLocale,
} from '../lib/homeE4Data'
import {
  mountOpticalFieldEngine,
  type OpticalFieldEngine,
  type OpticalPointerState,
} from '../lib/opticalFieldEngine'
import HomeE4Chapters from './HomeE4Chapters.vue'
import HomeE4Icon from './HomeE4Icon.vue'

type CliFlavor = 'npm' | 'curl'
type CopyState = 'idle' | 'copied' | 'failed'

interface NavigatorUADataLike {
  platform?: string
  mobile?: boolean
  getHighEntropyValues?: (hints: string[]) => Promise<{ architecture?: string }>
}

const { lang } = useData()

const locale = computed<HomeLocale>(() => (lang.value.startsWith('zh') ? 'zh' : 'en'))
const copy = computed(() => HOME_E4_COPY[locale.value])

const mode = ref<HarnessHeroMode>(0)
const cliFlavor = ref<CliFlavor>('npm')
const footerCliFlavor = ref<CliFlavor>('npm')
const copyState = ref<CopyState>('idle')
const footerCopyState = ref<CopyState>('idle')
const scrolled = ref(false)
const reducedMotion = ref(false)
const webglFailed = ref(false)
const detectedPlatform = ref<DownloadPlatform>('default')

const stageRef = ref<HTMLDivElement | null>(null)
const canvasHostRef = ref<HTMLDivElement | null>(null)
const canvasRef = ref<HTMLCanvasElement | null>(null)
const cliCodeRef = ref<HTMLElement | null>(null)
const footerCliCodeRef = ref<HTMLElement | null>(null)
const tabRefs = ref<(HTMLButtonElement | null)[]>([])

const pointer: OpticalPointerState = { x: 0.54, y: 0.52, active: false }
let engine: OpticalFieldEngine | null = null
let copyTimer: number | null = null
let footerCopyTimer: number | null = null
let motionMedia: MediaQueryList | null = null

const activeModeSpec = computed(() => copy.value.hero.modes[mode.value])
const activeCommand = computed(() => KIKI_COMMANDS[cliFlavor.value])
const footerActiveCommand = computed(() => KIKI_COMMANDS[footerCliFlavor.value])
const docsHref = computed(() => withBase(`/${locale.value}/getting-started/installation`))
const changelogHref = computed(() => withBase(`/${locale.value}/release-notes/changelog`))
const altLocaleHref = computed(() => withBase(locale.value === 'zh' ? '/en/' : '/zh/'))

const primaryDownloadHref = computed(() => KIKI_DOWNLOAD_URLS[detectedPlatform.value])
const primaryDownloadLabel = computed(() => copy.value.downloads.labels[detectedPlatform.value])
const allPlatformsLabel = computed(() =>
  detectedPlatform.value === 'macos-arm64'
    ? copy.value.downloads.macosIntelAlt
    : copy.value.downloads.allPlatforms,
)

const headlineParts = computed(() => {
  const headline = copy.value.hero.headline
  if (locale.value === 'zh' && headline.includes('，')) {
    const idx = headline.indexOf('，')
    return [headline.slice(0, idx + 1), headline.slice(idx + 1)] as const
  }
  return null
})

const copyStatusLabel = computed(() => {
  if (copyState.value === 'copied') return copy.value.hero.copyDone
  if (copyState.value === 'failed') return copy.value.hero.copyFail
  return copy.value.hero.copyIdle
})

const footerCopyLabel = computed(() => {
  if (footerCopyState.value === 'copied') return copy.value.hero.copyDone
  if (footerCopyState.value === 'failed') return copy.value.hero.copyFail
  return copy.value.hero.copyIdle
})

// 21 cylindrical borosilicate flutes for the static no-WebGL SVG fallback
const fallbackFlutes = Array.from({ length: 21 }, (_, idx) => ({
  idx,
  x: 242 + idx * 34,
}))

async function detectVisitorPlatform(): Promise<DownloadPlatform> {
  if (typeof navigator === 'undefined') return 'default'
  const nav = navigator as Navigator & { userAgentData?: NavigatorUADataLike }
  const ua = (navigator.userAgent || '').toLowerCase()
  const platformHint = (nav.userAgentData?.platform || navigator.platform || '').toLowerCase()

  if (ua.includes('android') || platformHint.includes('android')) {
    return 'android'
  }
  if (ua.includes('windows') || platformHint.includes('win')) {
    return 'windows'
  }
  if (ua.includes('mac os') || ua.includes('macintosh') || platformHint.includes('mac')) {
    if (nav.userAgentData?.getHighEntropyValues) {
      try {
        const high = await nav.userAgentData.getHighEntropyValues(['architecture'])
        if (high.architecture?.toLowerCase() === 'x86') {
          return 'macos-x64'
        }
      } catch {
        // Fall through to Apple Silicon default with Intel / All platforms link beside it.
      }
    }
    return 'macos-arm64'
  }
  if (ua.includes('linux') || platformHint.includes('linux')) {
    return 'linux'
  }
  return 'default'
}

function setTabRef(el: unknown, id: HarnessHeroMode) {
  tabRefs.value[id] = el instanceof HTMLButtonElement ? el : null
}

function handleAnchorScroll(e: MouseEvent, targetId: string) {
  if (typeof document === 'undefined') return
  const el = document.getElementById(targetId)
  if (!el) return
  e.preventDefault()
  el.scrollIntoView({ behavior: reducedMotion.value ? 'auto' : 'smooth', block: 'start' })
}

function handleStagePointerMove(e: PointerEvent) {
  if (e.pointerType === 'touch') return
  const rect = stageRef.value?.getBoundingClientRect()
  if (!rect || rect.width === 0 || rect.height === 0) return
  pointer.x = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width))
  pointer.y = Math.min(1, Math.max(0, 1 - (e.clientY - rect.top) / rect.height))
  pointer.active = true
}

function handleStagePointerLeave() {
  pointer.active = false
}

function execFallbackCopy(value: string): boolean {
  if (typeof document === 'undefined') return false
  const ta = document.createElement('textarea')
  ta.value = value
  ta.setAttribute('readonly', '')
  ta.style.position = 'fixed'
  ta.style.opacity = '0'
  ta.style.pointerEvents = 'none'
  document.body.appendChild(ta)
  ta.focus()
  ta.select()
  let copied = false
  try {
    copied = document.execCommand('copy')
  } catch {
    copied = false
  } finally {
    document.body.removeChild(ta)
  }
  return copied
}

async function copyCommandValue(value: string, target: 'hero' | 'footer') {
  if (typeof window === 'undefined') return
  let ok = false
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(value)
      ok = true
    } catch {
      ok = execFallbackCopy(value)
    }
  } else {
    ok = execFallbackCopy(value)
  }

  const nextState: CopyState = ok ? 'copied' : 'failed'
  if (!ok) {
    const fallbackNode = target === 'hero' ? cliCodeRef.value : footerCliCodeRef.value
    if (fallbackNode) {
      const sel = window.getSelection()
      const range = document.createRange()
      range.selectNodeContents(fallbackNode)
      sel?.removeAllRanges()
      sel?.addRange(range)
    }
  }

  if (target === 'hero') {
    copyState.value = nextState
    if (copyTimer !== null) window.clearTimeout(copyTimer)
    copyTimer = window.setTimeout(() => {
      copyState.value = 'idle'
      copyTimer = null
    }, 1900)
  } else {
    footerCopyState.value = nextState
    if (footerCopyTimer !== null) window.clearTimeout(footerCopyTimer)
    footerCopyTimer = window.setTimeout(() => {
      footerCopyState.value = 'idle'
      footerCopyTimer = null
    }, 1900)
  }
}

function selectFlavor(flavor: CliFlavor) {
  cliFlavor.value = flavor
  copyState.value = 'idle'
}

function selectFooterFlavor(flavor: CliFlavor) {
  footerCliFlavor.value = flavor
  footerCopyState.value = 'idle'
}

function handleTabKeyDown(e: KeyboardEvent, current: HarnessHeroMode) {
  let next: HarnessHeroMode | null = null
  if (e.key === 'ArrowRight') next = ((current + 1) % 3) as HarnessHeroMode
  else if (e.key === 'ArrowLeft') next = ((current + 2) % 3) as HarnessHeroMode
  else if (e.key === 'Home') next = 0
  else if (e.key === 'End') next = 2
  if (next === null) return
  e.preventDefault()
  mode.value = next
  tabRefs.value[next]?.focus()
}

function onWindowScroll() {
  scrolled.value = window.scrollY > 24
}

function onMotionChange() {
  if (!motionMedia) return
  reducedMotion.value = motionMedia.matches
}

watch(mode, (nextMode) => {
  engine?.setMode(nextMode)
})

watch(reducedMotion, (nextReduced) => {
  engine?.setReducedMotion(nextReduced)
})

onMounted(() => {
  document.documentElement.classList.add('e4-home-active')

  void detectVisitorPlatform().then((platform) => {
    detectedPlatform.value = platform
  })

  onWindowScroll()
  window.addEventListener('scroll', onWindowScroll, { passive: true })

  motionMedia = window.matchMedia('(prefers-reduced-motion: reduce)')
  reducedMotion.value = motionMedia.matches
  if (typeof motionMedia.addEventListener === 'function') {
    motionMedia.addEventListener('change', onMotionChange)
  } else if (typeof motionMedia.addListener === 'function') {
    motionMedia.addListener(onMotionChange)
  }

  if (canvasRef.value && canvasHostRef.value) {
    engine = mountOpticalFieldEngine(
      canvasRef.value,
      canvasHostRef.value,
      pointer,
      mode.value,
      reducedMotion.value,
      () => {
        webglFailed.value = true
      },
    )
    if (!engine) {
      webglFailed.value = true
    }
  }
})

onBeforeUnmount(() => {
  document.documentElement.classList.remove('e4-home-active')
  engine?.dispose()
  engine = null
  if (typeof window !== 'undefined') {
    window.removeEventListener('scroll', onWindowScroll)
    if (copyTimer !== null) window.clearTimeout(copyTimer)
    if (footerCopyTimer !== null) window.clearTimeout(footerCopyTimer)
  }
  if (motionMedia) {
    if (typeof motionMedia.removeEventListener === 'function') {
      motionMedia.removeEventListener('change', onMotionChange)
    } else if (typeof motionMedia.removeListener === 'function') {
      motionMedia.removeListener(onMotionChange)
    }
  }
})
</script>

<template>
  <div id="top" class="e4-root" data-pitch="e4">
    <header :class="['e4-header', { 'is-scrolled': scrolled }]">
      <div class="e4-container e4-header-inner">
        <a class="e4-brand" href="#top" @click="handleAnchorScroll($event, 'top')">
          <svg
            class="e4-brand-mark"
            :viewBox="KIKI_LOGO_PATHS.viewBox"
            fill="none"
            aria-hidden="true"
          >
            <path :d="KIKI_LOGO_PATHS.kPath" fill="#141413" />
            <circle
              :cx="KIKI_LOGO_PATHS.dot.cx"
              :cy="KIKI_LOGO_PATHS.dot.cy"
              :r="KIKI_LOGO_PATHS.dot.r"
              fill="#DF3416"
            />
          </svg>
          <span class="e4-brand-name">Kiki</span>
        </a>

        <nav class="e4-nav" aria-label="Primary navigation">
          <a
            class="e4-nav-link is-desktop-only"
            href="#orchestrate"
            @click="handleAnchorScroll($event, 'orchestrate')"
          >
            {{ copy.nav.orchestrate }}
          </a>
          <a
            class="e4-nav-link is-desktop-only"
            href="#surfaces"
            @click="handleAnchorScroll($event, 'surfaces')"
          >
            {{ copy.nav.surfaces }}
          </a>
          <a
            class="e4-nav-link is-desktop-only"
            href="#always-on"
            @click="handleAnchorScroll($event, 'always-on')"
          >
            {{ copy.nav.alwaysOn }}
          </a>
          <a
            class="e4-nav-link is-desktop-only"
            href="#long-runs"
            @click="handleAnchorScroll($event, 'long-runs')"
          >
            {{ copy.nav.longRuns }}
          </a>
          <a class="e4-nav-link" :href="docsHref">
            {{ copy.nav.docs }}
          </a>
          <a class="e4-nav-link" :href="KIKI_LINKS.github" target="_blank" rel="noreferrer">
            {{ copy.nav.github }}
          </a>
          <a
            class="e4-locale-btn"
            :href="altLocaleHref"
            :aria-label="locale === 'zh' ? 'Switch to English' : '切换到中文'"
          >
            {{ locale === 'zh' ? 'EN' : '中文' }}
          </a>
        </nav>
      </div>
    </header>

    <main>
      <!-- Fold 1: Borderless Open-Air Hero + Panoramic Borosilicate Optical Field -->
      <section class="e4-hero" :aria-label="locale === 'zh' ? '主视觉' : 'Hero'">
        <div class="e4-container">
          <div class="e4-hero-editorial">
            <h1 :class="['e4-headline', `is-${locale}`]">
              <template v-if="headlineParts">
                <span>{{ headlineParts[0] }}</span>
                <span class="e4-clause">{{ headlineParts[1] }}</span>
              </template>
              <template v-else>{{ copy.hero.headline }}</template>
            </h1>

            <p :class="['e4-subhead', `is-${locale}`]">{{ copy.hero.subhead }}</p>

            <div class="e4-action-row">
              <div class="e4-download-group">
                <a
                  class="e4-cta-primary"
                  :href="primaryDownloadHref"
                  target="_blank"
                  rel="noreferrer"
                >
                  <HomeE4Icon name="arrow-down-to-line" :size="14" :stroke-width="2" />
                  <span>{{ primaryDownloadLabel }}</span>
                </a>

                <a
                  class="e4-all-platforms-link"
                  :href="KIKI_LINKS.releases"
                  target="_blank"
                  rel="noreferrer"
                >
                  {{ allPlatformsLabel }}
                </a>
              </div>

              <div class="e4-cli-pill" role="group" aria-label="Install command">
                <div class="e4-cli-modes">
                  <button
                    type="button"
                    :class="['e4-cli-mode-btn', { 'is-active': cliFlavor === 'npm' }]"
                    :aria-pressed="cliFlavor === 'npm'"
                    @click="selectFlavor('npm')"
                  >
                    npm
                  </button>
                  <button
                    type="button"
                    :class="['e4-cli-mode-btn', { 'is-active': cliFlavor === 'curl' }]"
                    :aria-pressed="cliFlavor === 'curl'"
                    @click="selectFlavor('curl')"
                  >
                    curl
                  </button>
                </div>

                <span class="e4-cli-prompt" aria-hidden="true">$</span>
                <code ref="cliCodeRef" class="e4-cli-code" :title="activeCommand">
                  {{ activeCommand }}
                </code>

                <button
                  type="button"
                  :class="[
                    'e4-cli-copy',
                    { 'is-copied': copyState === 'copied', 'is-failed': copyState === 'failed' },
                  ]"
                  :aria-label="copyStatusLabel"
                  @click="copyCommandValue(activeCommand, 'hero')"
                >
                  <HomeE4Icon
                    v-if="copyState === 'copied'"
                    name="check"
                    :size="13"
                    :stroke-width="2.2"
                  />
                  <HomeE4Icon
                    v-else-if="copyState === 'failed'"
                    name="alert-circle"
                    :size="13"
                    :stroke-width="2"
                  />
                  <HomeE4Icon v-else name="copy" :size="13" :stroke-width="1.9" />
                  <span class="e4-cli-copy-text">{{ copyStatusLabel }}</span>
                </button>
              </div>

              <a class="e4-docs-link" :href="docsHref">
                <span>{{ copy.hero.docsLink }}</span>
                <span class="e4-docs-arrow" aria-hidden="true">→</span>
              </a>
            </div>
          </div>
        </div>

        <!-- Open-Air Panoramic Optical Harness Canvas — zero frame, zero border -->
        <div
          ref="stageRef"
          class="e4-optical-field"
          @pointermove="handleStagePointerMove"
          @pointerleave="handleStagePointerLeave"
        >
          <div v-if="webglFailed" class="e4-optical-fallback" aria-hidden="true">
            <svg
              class="e4-fallback-svg"
              viewBox="0 0 1200 360"
              fill="none"
              preserveAspectRatio="xMidYMid meet"
            >
              <defs>
                <radialGradient id="e4-fb-fade" cx="50%" cy="50%" r="58%">
                  <stop offset="0%" stop-color="#FFFFFF" stop-opacity="1" />
                  <stop offset="78%" stop-color="#FFFFFF" stop-opacity="0.92" />
                  <stop offset="100%" stop-color="#FFFFFF" stop-opacity="0" />
                </radialGradient>
                <linearGradient id="e4-fb-glass" x1="0%" y1="0%" x2="0%" y2="100%">
                  <stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.54" />
                  <stop offset="50%" stop-color="#FAF9F5" stop-opacity="0.24" />
                  <stop offset="100%" stop-color="#EFECE3" stop-opacity="0.42" />
                </linearGradient>
                <linearGradient id="e4-fb-flute" x1="0%" y1="0%" x2="100%" y2="0%">
                  <stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.62" />
                  <stop offset="38%" stop-color="#F6F5F0" stop-opacity="0.08" />
                  <stop offset="72%" stop-color="#141413" stop-opacity="0.055" />
                  <stop offset="100%" stop-color="#FFFFFF" stop-opacity="0.58" />
                </linearGradient>
                <filter id="e4-fb-shadow" x="-10%" y="-14%" width="120%" height="140%">
                  <feDropShadow dx="10" dy="18" stdDeviation="16" flood-color="#141413" flood-opacity="0.12" />
                </filter>
                <mask id="e4-fb-mask">
                  <rect width="1200" height="360" fill="url(#e4-fb-fade)" />
                </mask>
                <clipPath id="e4-fb-slab-clip">
                  <rect x="240" y="68" width="718" height="224" rx="16" />
                </clipPath>
              </defs>

              <rect width="1200" height="360" fill="#F6F5F0" />

              <!-- Background signal rails & matrix cells -->
              <g mask="url(#e4-fb-mask)">
                <line x1="88" y1="112" x2="1112" y2="112" stroke="#141413" stroke-opacity="0.16" stroke-width="1.2" />
                <line x1="88" y1="180" x2="1112" y2="180" stroke="#141413" stroke-opacity="0.2" stroke-width="1.2" />
                <line x1="88" y1="248" x2="1112" y2="248" stroke="#141413" stroke-opacity="0.16" stroke-width="1.2" />
                <line x1="712" y1="112" x2="712" y2="248" stroke="#141413" stroke-opacity="0.24" stroke-width="1.4" />

                <!-- Matrix nodes across the three rails -->
                <g fill="#E5E1D6" stroke="#6A655D" stroke-opacity="0.28" stroke-width="1">
                  <rect x="114" y="106" width="12" height="12" rx="3" />
                  <rect x="160" y="106" width="12" height="12" rx="3" />
                  <rect x="206" y="106" width="12" height="12" rx="3" />
                  <rect x="252" y="106" width="12" height="12" rx="3" />
                  <rect x="850" y="106" width="12" height="12" rx="3" />
                  <rect x="896" y="106" width="12" height="12" rx="3" />
                  <rect x="942" y="106" width="12" height="12" rx="3" />
                  <rect x="988" y="106" width="12" height="12" rx="3" />

                  <rect x="114" y="174" width="12" height="12" rx="3" />
                  <rect x="160" y="174" width="12" height="12" rx="3" />
                  <rect x="206" y="174" width="12" height="12" rx="3" />
                  <rect x="896" y="174" width="12" height="12" rx="3" />
                  <rect x="942" y="174" width="12" height="12" rx="3" />
                  <rect x="988" y="174" width="12" height="12" rx="3" />
                  <rect x="1034" y="174" width="12" height="12" rx="3" />

                  <rect x="114" y="242" width="12" height="12" rx="3" />
                  <rect x="160" y="242" width="12" height="12" rx="3" />
                  <rect x="206" y="242" width="12" height="12" rx="3" />
                  <rect x="252" y="242" width="12" height="12" rx="3" />
                  <rect x="850" y="242" width="12" height="12" rx="3" />
                  <rect x="896" y="242" width="12" height="12" rx="3" />
                  <rect x="942" y="242" width="12" height="12" rx="3" />
                </g>

                <!-- Active charcoal trail nodes (flanks + under lens) -->
                <g fill="#141413">
                  <rect x="160" y="105" width="14" height="14" rx="3" fill-opacity="0.78" />
                  <rect x="206" y="105" width="14" height="14" rx="3" fill-opacity="0.52" />
                  <rect x="298" y="105" width="14" height="14" rx="3" fill-opacity="0.46" />
                  <rect x="344" y="105" width="14" height="14" rx="3" fill-opacity="0.74" />
                  <rect x="390" y="105" width="14" height="14" rx="3" fill-opacity="0.92" />
                  <rect x="528" y="173" width="14" height="14" rx="3" fill-opacity="0.48" />
                  <rect x="574" y="173" width="14" height="14" rx="3" fill-opacity="0.76" />
                  <rect x="620" y="173" width="14" height="14" rx="3" fill-opacity="0.94" />
                  <rect x="705" y="105" width="14" height="14" rx="3" fill-opacity="0.82" />
                  <rect x="705" y="241" width="14" height="14" rx="3" fill-opacity="0.82" />
                  <rect x="436" y="241" width="14" height="14" rx="3" fill-opacity="0.58" />
                  <rect x="482" y="241" width="14" height="14" rx="3" fill-opacity="0.88" />
                  <rect x="988" y="173" width="14" height="14" rx="3" fill-opacity="0.72" />
                  <rect x="1034" y="173" width="14" height="14" rx="3" fill-opacity="0.46" />
                </g>

                <!-- Vermilion signal pulses -->
                <g fill="#DF3416">
                  <rect x="436" y="104" width="16" height="16" rx="4" />
                  <rect x="704" y="172" width="16" height="16" rx="4" />
                  <rect x="528" y="240" width="16" height="16" rx="4" />
                  <rect x="988" y="241" width="14" height="14" rx="3.5" fill-opacity="0.92" />
                </g>
              </g>

              <!-- Floating 21-flute borosilicate optical glass slab -->
              <g transform="rotate(-1.8 600 180)">
                <rect
                  x="240"
                  y="68"
                  width="718"
                  height="224"
                  rx="16"
                  fill="url(#e4-fb-glass)"
                  filter="url(#e4-fb-shadow)"
                />

                <!-- 21 cylindrical flutes -->
                <g clip-path="url(#e4-fb-slab-clip)">
                  <rect
                    v-for="flute in fallbackFlutes"
                    :key="flute.idx"
                    :x="flute.x"
                    y="70"
                    width="34"
                    height="220"
                    fill="url(#e4-fb-flute)"
                  />
                </g>

                <!-- Outer specular rim & inner bevel -->
                <rect
                  x="240.75"
                  y="68.75"
                  width="716.5"
                  height="222.5"
                  rx="15.5"
                  stroke="#FFFFFF"
                  stroke-opacity="0.9"
                  stroke-width="1.5"
                />
                <rect
                  x="246"
                  y="74"
                  width="706"
                  height="212"
                  rx="11"
                  stroke="#141413"
                  stroke-opacity="0.09"
                  stroke-width="1"
                />

                <!-- Top Vernier ticks + center vermilion zero-tick -->
                <g stroke="#141413" stroke-opacity="0.22" stroke-width="1.1">
                  <line
                    v-for="flute in fallbackFlutes"
                    :key="`tick-${flute.idx}`"
                    :x1="flute.x + 17"
                    y1="80"
                    :x2="flute.x + 17"
                    y2="89"
                  />
                </g>
                <line x1="599" y1="78" x2="599" y2="93" stroke="#DF3416" stroke-width="2" stroke-linecap="round" />
              </g>
            </svg>
          </div>
          <div v-else ref="canvasHostRef" class="e4-canvas-host" aria-hidden="true">
            <canvas ref="canvasRef" />
          </div>
        </div>

        <!-- Borderless Mode Bar & Live Status Line -->
        <div class="e4-container">
          <div class="e4-mode-bar">
            <div
              class="e4-mode-tabs"
              role="tablist"
              :aria-label="locale === 'zh' ? '核心能力模式' : 'Core capability modes'"
            >
              <button
                v-for="item in copy.hero.modes"
                :key="item.id"
                :ref="(el) => setTabRef(el, item.id)"
                type="button"
                role="tab"
                :tabindex="mode === item.id ? 0 : -1"
                :aria-selected="mode === item.id"
                :data-hero-trigger="String(item.id)"
                :class="['e4-mode-tab', { 'is-active': mode === item.id }]"
                @click="mode = item.id"
                @keydown="handleTabKeyDown($event, item.id)"
              >
                <span class="e4-mode-num">{{ item.index }}</span>
                <span>{{ item.label }}</span>
              </button>
            </div>

            <div class="e4-live-trace" aria-live="polite">
              <span class="e4-trace-lead">{{ activeModeSpec.traceLead }}</span>
              <span class="e4-trace-arrow" aria-hidden="true">→</span>
              <span class="e4-trace-result">{{ activeModeSpec.traceResult }}</span>
            </div>
          </div>
        </div>
      </section>

      <!-- Below-the-Fold 4 Interactive Chapters -->
      <HomeE4Chapters :locale="locale" :copy="copy" />

      <!-- Closing Install Plinth (#EFECE3 alternating after Chapter 4 #F6F5F0) -->
      <section class="e4-closing" aria-labelledby="e4-closing-heading">
        <div class="e4-container">
          <div class="e4-closing-inner">
            <div class="e4-closing-copy">
              <h2 id="e4-closing-heading" :class="['e4-closing-h2', `is-${locale}`]">
                {{ copy.closing.heading }}
              </h2>
              <p class="e4-closing-meta">{{ copy.closing.meta }}</p>
            </div>

            <div class="e4-closing-actions">
              <div class="e4-download-group">
                <a
                  class="e4-cta-primary"
                  :href="primaryDownloadHref"
                  target="_blank"
                  rel="noreferrer"
                >
                  <HomeE4Icon name="arrow-down-to-line" :size="14" :stroke-width="2" />
                  <span>{{ primaryDownloadLabel }}</span>
                </a>

                <a
                  class="e4-all-platforms-link"
                  :href="KIKI_LINKS.releases"
                  target="_blank"
                  rel="noreferrer"
                >
                  {{ allPlatformsLabel }}
                </a>
              </div>

              <div class="e4-cli-pill e4-cli-pill-ivory" role="group" aria-label="Install command">
                <div class="e4-cli-modes">
                  <button
                    type="button"
                    :class="['e4-cli-mode-btn', { 'is-active': footerCliFlavor === 'npm' }]"
                    :aria-pressed="footerCliFlavor === 'npm'"
                    @click="selectFooterFlavor('npm')"
                  >
                    npm
                  </button>
                  <button
                    type="button"
                    :class="['e4-cli-mode-btn', { 'is-active': footerCliFlavor === 'curl' }]"
                    :aria-pressed="footerCliFlavor === 'curl'"
                    @click="selectFooterFlavor('curl')"
                  >
                    curl
                  </button>
                </div>

                <span class="e4-cli-prompt" aria-hidden="true">$</span>
                <code ref="footerCliCodeRef" class="e4-cli-code" :title="footerActiveCommand">
                  {{ footerActiveCommand }}
                </code>
                <button
                  type="button"
                  :class="[
                    'e4-cli-copy',
                    {
                      'is-copied': footerCopyState === 'copied',
                      'is-failed': footerCopyState === 'failed',
                    },
                  ]"
                  :aria-label="footerCopyLabel"
                  @click="copyCommandValue(footerActiveCommand, 'footer')"
                >
                  <HomeE4Icon
                    v-if="footerCopyState === 'copied'"
                    name="check"
                    :size="13"
                    :stroke-width="2.2"
                  />
                  <HomeE4Icon
                    v-else-if="footerCopyState === 'failed'"
                    name="alert-circle"
                    :size="13"
                    :stroke-width="2"
                  />
                  <HomeE4Icon v-else name="copy" :size="13" :stroke-width="1.9" />
                  <span class="e4-cli-copy-text">{{ footerCopyLabel }}</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      </section>
    </main>

    <footer class="e4-footer">
      <div class="e4-container e4-footer-inner">
        <div class="e4-footer-brand">
          <svg
            class="e4-brand-mark e4-brand-mark-sm"
            :viewBox="KIKI_LOGO_PATHS.viewBox"
            fill="none"
            aria-hidden="true"
          >
            <path :d="KIKI_LOGO_PATHS.kPath" fill="#141413" />
            <circle
              :cx="KIKI_LOGO_PATHS.dot.cx"
              :cy="KIKI_LOGO_PATHS.dot.cy"
              :r="KIKI_LOGO_PATHS.dot.r"
              fill="#DF3416"
            />
          </svg>
          <span>{{ copy.closing.footerNote }}</span>
        </div>

        <nav class="e4-footer-links" aria-label="Footer navigation">
          <a :href="docsHref">{{ copy.nav.docs }}</a>
          <a :href="KIKI_LINKS.plugins" target="_blank" rel="noreferrer">{{ copy.nav.plugins }}</a>
          <a :href="KIKI_LINKS.recipes" target="_blank" rel="noreferrer">{{ copy.nav.recipes }}</a>
          <a :href="changelogHref">{{ copy.nav.changelog }}</a>
          <a :href="KIKI_LINKS.github" target="_blank" rel="noreferrer">{{ copy.nav.github }}</a>
        </nav>
      </div>
    </footer>
  </div>
</template>
