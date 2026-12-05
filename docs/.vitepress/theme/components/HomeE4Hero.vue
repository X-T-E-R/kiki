<script setup lang="ts">
import { useData, withBase } from 'vitepress'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
  HOME_E4_COPY,
  KIKI_COMMANDS,
  KIKI_LINKS,
  KIKI_LOGO_PATHS,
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

const { lang } = useData()

const locale = computed<HomeLocale>(() => (lang.value.startsWith('zh') ? 'zh' : 'en'))
const copy = computed(() => HOME_E4_COPY[locale.value])

const mode = ref<HarnessHeroMode>(0)
const cliFlavor = ref<CliFlavor>('npm')
const copyState = ref<CopyState>('idle')
const footerCopyState = ref<CopyState>('idle')
const scrolled = ref(false)
const reducedMotion = ref(false)
const webglFailed = ref(false)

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
const docsHref = computed(() => withBase(`/${locale.value}/getting-started/installation`))
const changelogHref = computed(() => withBase(`/${locale.value}/release-notes/changelog`))
const altLocaleHref = computed(() => withBase(locale.value === 'zh' ? '/en/' : '/zh/'))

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
  onWindowScroll()
  window.addEventListener('scroll', onWindowScroll, { passive: true })

  motionMedia = window.matchMedia('(prefers-reduced-motion: reduce)')
  reducedMotion.value = motionMedia.matches
  motionMedia.addEventListener('change', onMotionChange)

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
  engine?.dispose()
  engine = null
  if (typeof window !== 'undefined') {
    window.removeEventListener('scroll', onWindowScroll)
    if (copyTimer !== null) window.clearTimeout(copyTimer)
    if (footerCopyTimer !== null) window.clearTimeout(footerCopyTimer)
  }
  motionMedia?.removeEventListener('change', onMotionChange)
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
            href="#loop"
            @click="handleAnchorScroll($event, 'loop')"
          >
            {{ copy.nav.loop }}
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
            href="#kiki-dir"
            @click="handleAnchorScroll($event, 'kiki-dir')"
          >
            {{ copy.nav.kikiDir }}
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
      <!-- Fold 1: Borderless Open-Air Hero + Panoramic Borosilicate Optical Harness Field -->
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
              <a
                class="e4-cta-primary"
                :href="KIKI_LINKS.releases"
                target="_blank"
                rel="noreferrer"
              >
                <HomeE4Icon name="arrow-down-to-line" :size="14" :stroke-width="2" />
                <span>{{ copy.primaryCta }}</span>
              </a>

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
            <div class="e4-optical-fallback-slab" />
          </div>
          <div v-else ref="canvasHostRef" class="e4-canvas-host" aria-hidden="true">
            <canvas ref="canvasRef" />
          </div>
        </div>

        <!-- Borderless Mode Bar & Live Harness Execution Trace -->
        <div class="e4-container">
          <div class="e4-mode-bar">
            <div
              class="e4-mode-tabs"
              role="tablist"
              :aria-label="locale === 'zh' ? 'Harness 核心模式' : 'Harness core modes'"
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

      <!-- Below-the-Fold Interactive Chapters -->
      <HomeE4Chapters :locale="locale" :copy="copy" />

      <!-- Closing Install Plinth -->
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
              <a
                class="e4-cta-primary"
                :href="KIKI_LINKS.releases"
                target="_blank"
                rel="noreferrer"
              >
                <HomeE4Icon name="arrow-down-to-line" :size="14" :stroke-width="2" />
                <span>{{ copy.primaryCta }}</span>
              </a>

              <div class="e4-cli-pill e4-cli-pill-compact">
                <span class="e4-cli-prompt" aria-hidden="true">$</span>
                <code ref="footerCliCodeRef" class="e4-cli-code">
                  {{ KIKI_COMMANDS.npm }}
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
                  @click="copyCommandValue(KIKI_COMMANDS.npm, 'footer')"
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
