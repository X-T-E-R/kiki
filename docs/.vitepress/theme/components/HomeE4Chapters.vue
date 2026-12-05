<script setup lang="ts">
import { computed, ref } from 'vue'
import type {
  ActuatorSurfaceId,
  HomeE4LocaleCopy,
  HomeLocale,
  KikiFileId,
  LoopScenarioId,
} from '../lib/homeE4Data'
import HomeE4Icon, { type HomeE4IconName } from './HomeE4Icon.vue'

const props = defineProps<{
  locale: HomeLocale
  copy: HomeE4LocaleCopy
}>()

const loopScenario = ref<LoopScenarioId>(0)
const activeSurface = ref<ActuatorSurfaceId>(0)
const activeFile = ref<KikiFileId>('config')

const loopTabRefs = ref<(HTMLButtonElement | null)[]>([])
const surfaceTabRefs = ref<(HTMLButtonElement | null)[]>([])
const fileTabRefs = ref<(HTMLButtonElement | null)[]>([])

const surfaceIcons: readonly HomeE4IconName[] = ['terminal', 'monitor', 'smartphone', 'radio']

const currentScenario = computed(() => props.copy.loop.scenarios[loopScenario.value])
const currentSurface = computed(() => props.copy.surfaces.items[activeSurface.value])
const currentSurfaceIcon = computed(() => surfaceIcons[activeSurface.value])
const currentFile = computed(
  () => props.copy.kikiDir.files.find((f) => f.id === activeFile.value) ?? props.copy.kikiDir.files[0],
)

const loopHeadingParts = computed(() => {
  const heading = props.copy.loop.heading
  if (props.locale === 'zh' && heading.includes('，')) {
    const idx = heading.indexOf('，')
    return [heading.slice(0, idx + 1), heading.slice(idx + 1)] as const
  }
  return null
})

const kikiHeadingParts = computed(() => {
  const heading = props.copy.kikiDir.heading
  if (props.locale === 'zh' && heading.includes('。')) {
    const idx = heading.indexOf('。')
    return [heading.slice(0, idx + 1), heading.slice(idx + 1)] as const
  }
  return null
})

function setLoopTabRef(el: unknown, idx: number) {
  loopTabRefs.value[idx] = el instanceof HTMLButtonElement ? el : null
}

function setSurfaceTabRef(el: unknown, idx: number) {
  surfaceTabRefs.value[idx] = el instanceof HTMLButtonElement ? el : null
}

function setFileTabRef(el: unknown, idx: number) {
  fileTabRefs.value[idx] = el instanceof HTMLButtonElement ? el : null
}

function handleRovingKeyDown<T>(
  e: KeyboardEvent,
  items: readonly T[],
  currentIndex: number,
  onSelect: (item: T) => void,
  refs: (HTMLButtonElement | null)[],
  vertical = false,
) {
  const nextKey = vertical ? 'ArrowDown' : 'ArrowRight'
  const prevKey = vertical ? 'ArrowUp' : 'ArrowLeft'
  let nextIdx: number | null = null
  if (e.key === nextKey || (!vertical && e.key === 'ArrowDown')) {
    nextIdx = (currentIndex + 1) % items.length
  } else if (e.key === prevKey || (!vertical && e.key === 'ArrowUp')) {
    nextIdx = (currentIndex + items.length - 1) % items.length
  } else if (e.key === 'Home') {
    nextIdx = 0
  } else if (e.key === 'End') {
    nextIdx = items.length - 1
  }
  if (nextIdx === null) return
  e.preventDefault()
  onSelect(items[nextIdx])
  refs[nextIdx]?.focus()
}
</script>

<template>
  <!-- Chapter 1: Multi-Model Harness Loop (#EFECE3 warm limestone band) -->
  <section id="loop" class="e4-band e4-band-limestone" aria-labelledby="e4-loop-heading">
    <div class="e4-container">
      <div class="e4-split e4-split-loop">
        <div class="e4-editorial-col">
          <p class="e4-eyebrow">{{ copy.loop.eyebrow }}</p>
          <h2 id="e4-loop-heading" :class="['e4-h2', `is-${locale}`]">
            <template v-if="loopHeadingParts">
              <span>{{ loopHeadingParts[0] }}</span>
              <br class="e4-desktop-br" />
              <span>{{ loopHeadingParts[1] }}</span>
            </template>
            <template v-else>{{ copy.loop.heading }}</template>
          </h2>
          <p :class="['e4-lead', `is-${locale}`]">{{ copy.loop.lead }}</p>

          <div
            class="e4-selector-stack"
            role="tablist"
            :aria-label="locale === 'zh' ? '执行回路场景' : 'Harness loop scenarios'"
          >
            <button
              v-for="(item, idx) in copy.loop.scenarios"
              :key="item.id"
              :ref="(el) => setLoopTabRef(el, idx)"
              type="button"
              role="tab"
              :tabindex="loopScenario === item.id ? 0 : -1"
              :aria-selected="loopScenario === item.id"
              :class="['e4-selector-item', { 'is-active': loopScenario === item.id }]"
              @click="loopScenario = item.id"
              @keydown="
                handleRovingKeyDown(
                  $event,
                  copy.loop.scenarios,
                  idx,
                  (picked) => {
                    loopScenario = picked.id
                  },
                  loopTabRefs,
                  true,
                )
              "
            >
              <span class="e4-selector-dot" aria-hidden="true" />
              <span class="e4-selector-body">
                <span class="e4-selector-title">{{ item.title }}</span>
                <span class="e4-selector-summary">{{ item.summary }}</span>
              </span>
            </button>
          </div>
        </div>

        <div class="e4-stage-sheet" role="tabpanel" :aria-label="currentScenario.title">
          <div class="e4-stage-header">
            <span class="e4-stage-route">{{ currentScenario.sessionTag }}</span>
            <span :class="['e4-stage-status', { 'is-accent': currentScenario.badgeTone === 'accent' }]">
              <span class="e4-status-dot" aria-hidden="true" />
              {{ currentScenario.badge }}
            </span>
          </div>

          <div v-if="loopScenario === 0" class="e4-dag">
            <div class="e4-dag-node e4-dag-root">
              <div class="e4-dag-node-top">
                <span class="e4-dag-role">{{ copy.loop.stageCopy.coordinatorRole }}</span>
                <span class="e4-dag-model">Claude Sonnet</span>
              </div>
              <code class="e4-dag-cmd">{{ copy.loop.stageCopy.coordinatorCmd }}</code>
            </div>

            <svg
              class="e4-dag-connectors"
              viewBox="0 0 560 36"
              fill="none"
              preserveAspectRatio="none"
              aria-hidden="true"
            >
              <path
                d="M280 0 V14 C280 18 276 18 270 18 H144 C138 18 136 20 136 26 V36"
                stroke="rgba(20,20,19,0.22)"
                stroke-width="1.5"
              />
              <path
                d="M280 0 V14 C280 18 284 18 290 18 H416 C422 18 424 20 424 26 V36"
                stroke="rgba(20,20,19,0.22)"
                stroke-width="1.5"
              />
            </svg>

            <div class="e4-dag-branches">
              <div class="e4-dag-node">
                <div class="e4-dag-node-top">
                  <span class="e4-dag-role">
                    <HomeE4Icon name="git-branch" :size="13" :stroke-width="2" />
                    implementer
                  </span>
                  <span class="e4-dag-model">Codex</span>
                </div>
                <p class="e4-dag-meta">{{ copy.loop.stageCopy.laneAFile }}</p>
                <p class="e4-dag-check">
                  <HomeE4Icon name="check-circle-2" :size="13" :stroke-width="2" />
                  <span>{{ copy.loop.stageCopy.laneACheck }}</span>
                </p>
              </div>

              <div class="e4-dag-node">
                <div class="e4-dag-node-top">
                  <span class="e4-dag-role">
                    <HomeE4Icon name="git-branch" :size="13" :stroke-width="2" />
                    frontend
                  </span>
                  <span class="e4-dag-model">Gemini</span>
                </div>
                <p class="e4-dag-meta">{{ copy.loop.stageCopy.laneBFile }}</p>
                <p class="e4-dag-check">
                  <HomeE4Icon name="check-circle-2" :size="13" :stroke-width="2" />
                  <span>{{ copy.loop.stageCopy.laneBCheck }}</span>
                </p>
              </div>
            </div>

            <svg
              class="e4-dag-connectors"
              viewBox="0 0 560 36"
              fill="none"
              preserveAspectRatio="none"
              aria-hidden="true"
            >
              <path
                d="M136 0 V10 C136 16 140 18 146 18 H272 C278 18 280 20 280 24 V36"
                stroke="rgba(20,20,19,0.22)"
                stroke-width="1.5"
              />
              <path
                d="M424 0 V10 C424 16 420 18 414 18 H288 C282 18 280 20 280 24 V36"
                stroke="rgba(20,20,19,0.22)"
                stroke-width="1.5"
              />
            </svg>

            <div class="e4-dag-node e4-dag-gate">
              <div class="e4-dag-node-top">
                <span class="e4-dag-role e4-dag-role-accent">
                  <HomeE4Icon name="shield-check" :size="14" :stroke-width="2" />
                  {{ copy.loop.stageCopy.gateTitle }}
                </span>
                <span class="e4-dag-model">read-only</span>
              </div>
              <p class="e4-dag-note">{{ copy.loop.stageCopy.gateNote }}</p>
              <p class="e4-dag-outcome">{{ copy.loop.stageCopy.gateOutcome }}</p>
            </div>
          </div>

          <div v-else-if="loopScenario === 1" class="e4-cache-view">
            <div class="e4-cache-bar-block">
              <div class="e4-cache-bar-head">
                <span class="e4-cache-title">{{ copy.loop.stageCopy.cacheTitle }}</span>
                <span class="e4-cache-ratio">99.2% locked · 0.8% tail</span>
              </div>
              <div class="e4-cache-track" aria-hidden="true">
                <div class="e4-cache-prefix" style="width: 91%" />
                <div class="e4-cache-tail" style="width: 9%" />
              </div>
              <div class="e4-cache-legend">
                <span>system + tools + sealed prefix</span>
                <span>append-only summary</span>
              </div>
            </div>

            <div class="e4-metric-list">
              <div class="e4-metric-row">
                <span class="e4-metric-val">380 ms</span>
                <span class="e4-metric-copy">
                  <span class="e4-metric-label">{{ copy.loop.stageCopy.cacheColdStartLabel }}</span>
                  <span class="e4-metric-sub">{{ copy.loop.stageCopy.cacheColdStartSub }}</span>
                </span>
              </div>
              <div class="e4-metric-row">
                <span class="e4-metric-val">99.2%</span>
                <span class="e4-metric-copy">
                  <span class="e4-metric-label">{{ copy.loop.stageCopy.cachePrefixLabel }}</span>
                  <span class="e4-metric-sub">{{ copy.loop.stageCopy.cachePrefixSub }}</span>
                </span>
              </div>
              <div class="e4-metric-row">
                <span class="e4-metric-val">256k</span>
                <span class="e4-metric-copy">
                  <span class="e4-metric-label">{{ copy.loop.stageCopy.cacheDeltaLabel }}</span>
                  <span class="e4-metric-sub">{{ copy.loop.stageCopy.cacheDeltaSub }}</span>
                </span>
              </div>
            </div>

            <p class="e4-cache-footnote">{{ copy.loop.stageCopy.cacheCostNote }}</p>
          </div>

          <div v-else class="e4-timeline">
            <div class="e4-timeline-step">
              <span class="e4-timeline-marker" aria-hidden="true" />
              <div class="e4-timeline-content">
                <p class="e4-timeline-label">{{ copy.loop.stageCopy.roomTriggerLabel }}</p>
                <p class="e4-timeline-detail">{{ copy.loop.stageCopy.roomTriggerDetail }}</p>
              </div>
            </div>

            <div class="e4-timeline-step is-accent">
              <span class="e4-timeline-marker" aria-hidden="true" />
              <div class="e4-timeline-content">
                <p class="e4-timeline-label">{{ copy.loop.stageCopy.roomWakeLabel }}</p>
                <p class="e4-timeline-detail">{{ copy.loop.stageCopy.roomWakeDetail }}</p>
              </div>
            </div>

            <div class="e4-timeline-step is-ok">
              <span class="e4-timeline-marker" aria-hidden="true" />
              <div class="e4-timeline-content">
                <p class="e4-timeline-label">{{ copy.loop.stageCopy.roomMergeLabel }}</p>
                <p class="e4-timeline-detail">{{ copy.loop.stageCopy.roomMergeDetail }}</p>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </section>

  <!-- Chapter 2: Real-World Actuators & Frame-Diff Verification (#F6F5F0 open paper) -->
  <section id="surfaces" class="e4-band e4-band-paper" aria-labelledby="e4-surfaces-heading">
    <div class="e4-container">
      <div class="e4-section-intro">
        <p class="e4-eyebrow">{{ copy.surfaces.eyebrow }}</p>
        <h2 id="e4-surfaces-heading" :class="['e4-h2', `is-${locale}`]">
          {{ copy.surfaces.heading }}
        </h2>
        <p :class="['e4-lead', `is-${locale}`]">{{ copy.surfaces.lead }}</p>
      </div>

      <div
        class="e4-pill-tabs"
        role="tablist"
        :aria-label="locale === 'zh' ? '实机执行通道' : 'Actuator surfaces'"
      >
        <button
          v-for="(item, idx) in copy.surfaces.items"
          :key="item.id"
          :ref="(el) => setSurfaceTabRef(el, idx)"
          type="button"
          role="tab"
          :tabindex="activeSurface === item.id ? 0 : -1"
          :aria-selected="activeSurface === item.id"
          :class="['e4-pill-tab', { 'is-active': activeSurface === item.id }]"
          @click="activeSurface = item.id"
          @keydown="
            handleRovingKeyDown(
              $event,
              copy.surfaces.items,
              idx,
              (picked) => {
                activeSurface = picked.id
              },
              surfaceTabRefs,
            )
          "
        >
          <span class="e4-pill-index">{{ item.index }}</span>
          <span>{{ item.label }}</span>
        </button>
      </div>

      <div class="e4-stage-sheet e4-surface-stage" role="tabpanel" :aria-label="currentSurface.title">
        <div class="e4-surface-left">
          <div class="e4-surface-badge-row">
            <HomeE4Icon :name="currentSurfaceIcon" :size="16" :stroke-width="1.9" />
            <span class="e4-surface-index">{{ currentSurface.index }} / 04</span>
          </div>
          <h3 :class="['e4-h3', `is-${locale}`]">{{ currentSurface.title }}</h3>
          <p :class="['e4-surface-lead', `is-${locale}`]">{{ currentSurface.lead }}</p>

          <ol class="e4-loop-steps">
            <li v-for="(step, idx) in currentSurface.steps" :key="step.kind" class="e4-loop-step">
              <span class="e4-step-tag">0{{ idx + 1 }} · {{ step.kind }}</span>
              <span class="e4-step-text">{{ step.text }}</span>
            </li>
          </ol>
        </div>

        <div class="e4-surface-right">
          <div class="e4-instrument-head">
            <span class="e4-instrument-title">{{ currentSurface.telemetryTitle }}</span>
            <span class="e4-instrument-status">{{ currentSurface.telemetryStatus }}</span>
          </div>

          <div class="e4-instrument-diagram" aria-hidden="true">
            <div v-if="activeSurface === 0" class="e4-diag-pty">
              <div class="e4-diag-line">
                <span class="e4-diag-prompt">$</span> git worktree add ../wt-api -b feat/retry
              </div>
              <div class="e4-diag-line is-muted">
                Preparing worktree (new branch 'feat/retry')
              </div>
              <div class="e4-diag-line">
                <span class="e4-diag-prompt">$</span> pnpm --dir ../wt-api test --run
              </div>
              <div class="e4-diag-line is-ok">
                PASS src/retry.test.ts · 24 passed (1.3s)
              </div>
            </div>

            <div v-else-if="activeSurface === 1" class="e4-diag-cua">
              <div class="e4-diag-viewport">
                <div class="e4-diag-reticle">
                  <span class="e4-diag-coord">1:1 zoom · (620, 310)</span>
                </div>
                <div class="e4-diag-guard">
                  <HomeE4Icon name="lock" :size="12" :stroke-width="2" />
                  <span>Human Takeover Lock · 409 safe</span>
                </div>
              </div>
            </div>

            <div v-else-if="activeSurface === 2" class="e4-diag-phone">
              <div class="e4-phone-silhouette">
                <div class="e4-phone-bar" />
                <div class="e4-phone-pulse" />
                <span class="e4-phone-coord">540, 1820</span>
              </div>
              <div class="e4-phone-diff">
                <span class="e4-diff-label">FRAME DIFF</span>
                <span class="e4-diff-val">Δ 18.4%</span>
                <span class="e4-diff-sub">before → settled</span>
              </div>
            </div>

            <div v-else class="e4-diag-relay">
              <div class="e4-relay-node">
                <span class="e4-relay-title">Android</span>
                <span class="e4-relay-sub">SPKI pinned</span>
              </div>
              <div class="e4-relay-link">
                <span class="e4-relay-cipher">TLS 1.3</span>
                <span class="e4-relay-line" />
              </div>
              <div class="e4-relay-node is-center">
                <span class="e4-relay-title">kiki-relay</span>
                <span class="e4-relay-sub">0 B plaintext</span>
              </div>
              <div class="e4-relay-link">
                <span class="e4-relay-cipher">24 ms RTT</span>
                <span class="e4-relay-line" />
              </div>
              <div class="e4-relay-node">
                <span class="e4-relay-title">kiki-server</span>
                <span class="e4-relay-sub">home NAT</span>
              </div>
            </div>
          </div>

          <dl class="e4-telemetry-list">
            <div v-for="row in currentSurface.telemetryRows" :key="row.label" class="e4-telemetry-row">
              <dt>{{ row.label }}</dt>
              <dd :class="{ 'is-emphasis': row.emphasis }">{{ row.value }}</dd>
            </div>
          </dl>
        </div>
      </div>
    </div>
  </section>

  <!-- Chapter 3: Plain-Text Local Ownership (~/.kiki · #EFECE3 warm limestone band) -->
  <section id="kiki-dir" class="e4-band e4-band-limestone" aria-labelledby="e4-kiki-heading">
    <div class="e4-container">
      <div class="e4-split e4-split-kiki">
        <div class="e4-editorial-col">
          <p class="e4-eyebrow">{{ copy.kikiDir.eyebrow }}</p>
          <h2 id="e4-kiki-heading" :class="['e4-h2', `is-${locale}`]">
            <template v-if="kikiHeadingParts">
              <span>{{ kikiHeadingParts[0] }}</span>
              <br class="e4-desktop-br" />
              <span>{{ kikiHeadingParts[1] }}</span>
            </template>
            <template v-else>{{ copy.kikiDir.heading }}</template>
          </h2>
          <p :class="['e4-lead', `is-${locale}`]">{{ copy.kikiDir.lead }}</p>

          <dl class="e4-fact-grid">
            <div v-for="fact in copy.kikiDir.facts" :key="fact.title" class="e4-fact-item">
              <dt>{{ fact.title }}</dt>
              <dd>{{ fact.detail }}</dd>
            </div>
          </dl>
        </div>

        <div class="e4-stage-sheet e4-files-stage">
          <div class="e4-files-rail" role="tablist" aria-label="~/.kiki files">
            <p class="e4-files-root">~/.kiki/</p>
            <button
              v-for="(file, idx) in copy.kikiDir.files"
              :key="file.id"
              :ref="(el) => setFileTabRef(el, idx)"
              type="button"
              role="tab"
              :tabindex="currentFile.id === file.id ? 0 : -1"
              :aria-selected="currentFile.id === file.id"
              :class="['e4-file-btn', { 'is-active': currentFile.id === file.id }]"
              @click="activeFile = file.id"
              @keydown="
                handleRovingKeyDown(
                  $event,
                  copy.kikiDir.files,
                  idx,
                  (picked) => {
                    activeFile = picked.id
                  },
                  fileTabRefs,
                  true,
                )
              "
            >
              <HomeE4Icon name="file-code-2" :size="14" :stroke-width="1.8" />
              <span>{{ file.path }}</span>
            </button>
          </div>

          <div class="e4-code-pane" role="tabpanel" :aria-label="currentFile.path">
            <div class="e4-code-head">
              <span class="e4-code-path">
                {{ currentFile.id === 'agents' ? `kiki ${currentFile.path}` : `~/.kiki/${currentFile.path}` }}
              </span>
              <span class="e4-code-note">{{ currentFile.note }}</span>
            </div>
            <pre class="e4-code-pre"><code><span
              v-for="line in currentFile.lines"
              :key="line.num"
              :class="['e4-code-line', line.kind ? `is-${line.kind}` : '']"
            ><span class="e4-code-num" aria-hidden="true">{{ line.num }}</span><span class="e4-code-text">{{ line.text || ' ' }}</span></span></code></pre>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>
