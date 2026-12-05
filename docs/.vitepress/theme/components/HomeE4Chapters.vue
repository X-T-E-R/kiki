<script setup lang="ts">
import { computed, ref } from 'vue'
import type {
  AlwaysOnScenarioId,
  HomeE4LocaleCopy,
  HomeLocale,
  LocalFileId,
  OrchestrateScenarioId,
  SurfaceTabId,
} from '../lib/homeE4Data'
import HomeE4Icon, { type HomeE4IconName } from './HomeE4Icon.vue'

const props = defineProps<{
  locale: HomeLocale
  copy: HomeE4LocaleCopy
}>()

const orchestrateScenario = ref<OrchestrateScenarioId>(0)
const activeSurface = ref<SurfaceTabId>(0)
const alwaysOnScenario = ref<AlwaysOnScenarioId>(0)
const activeFile = ref<LocalFileId>('reviewer')

const orchestrateTabRefs = ref<(HTMLButtonElement | null)[]>([])
const surfaceTabRefs = ref<(HTMLButtonElement | null)[]>([])
const alwaysOnTabRefs = ref<(HTMLButtonElement | null)[]>([])
const fileTabRefs = ref<(HTMLButtonElement | null)[]>([])

const surfaceIcons: readonly HomeE4IconName[] = ['globe', 'monitor', 'smartphone', 'file-text']

const currentOrchestrate = computed(
  () => props.copy.orchestrate.scenarios[orchestrateScenario.value],
)
const currentSurface = computed(() => props.copy.surfaces.items[activeSurface.value])
const currentSurfaceIcon = computed(() => surfaceIcons[activeSurface.value])
const currentAlwaysOn = computed(() => props.copy.alwaysOn.scenarios[alwaysOnScenario.value])
const currentFile = computed(
  () =>
    props.copy.longRuns.files.find((f) => f.id === activeFile.value) ??
    props.copy.longRuns.files[0],
)

function splitZhHeading(heading: string, delimiter: string) {
  if (props.locale === 'zh' && heading.includes(delimiter)) {
    const idx = heading.indexOf(delimiter)
    return [heading.slice(0, idx + 1), heading.slice(idx + 1)] as const
  }
  return null
}

const orchestrateHeadingParts = computed(() => splitZhHeading(props.copy.orchestrate.heading, '，'))
const alwaysOnHeadingParts = computed(() => splitZhHeading(props.copy.alwaysOn.heading, '，'))
const longRunsHeadingParts = computed(() => splitZhHeading(props.copy.longRuns.heading, '，'))

function setRefAt(list: (HTMLButtonElement | null)[], el: unknown, idx: number) {
  list[idx] = el instanceof HTMLButtonElement ? el : null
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
  <!-- Chapter 1: Multi-Model Orchestration (#EFECE3 warm limestone band) -->
  <section id="orchestrate" class="e4-band e4-band-limestone" aria-labelledby="e4-orchestrate-heading">
    <div class="e4-container">
      <div class="e4-split e4-split-loop">
        <div class="e4-editorial-col">
          <p class="e4-eyebrow">{{ copy.orchestrate.eyebrow }}</p>
          <h2 id="e4-orchestrate-heading" :class="['e4-h2', `is-${locale}`]">
            <template v-if="orchestrateHeadingParts">
              <span>{{ orchestrateHeadingParts[0] }}</span>
              <br class="e4-desktop-br" />
              <span>{{ orchestrateHeadingParts[1] }}</span>
            </template>
            <template v-else>{{ copy.orchestrate.heading }}</template>
          </h2>
          <p :class="['e4-lead', `is-${locale}`]">{{ copy.orchestrate.lead }}</p>

          <div
            class="e4-selector-stack"
            role="tablist"
            :aria-label="locale === 'zh' ? '多模型协作场景' : 'Multi-model scenarios'"
          >
            <button
              v-for="(item, idx) in copy.orchestrate.scenarios"
              :key="item.id"
              :ref="(el) => setRefAt(orchestrateTabRefs, el, idx)"
              type="button"
              role="tab"
              :tabindex="orchestrateScenario === item.id ? 0 : -1"
              :aria-selected="orchestrateScenario === item.id"
              :class="['e4-selector-item', { 'is-active': orchestrateScenario === item.id }]"
              @click="orchestrateScenario = item.id"
              @keydown="
                handleRovingKeyDown(
                  $event,
                  copy.orchestrate.scenarios,
                  idx,
                  (picked) => {
                    orchestrateScenario = picked.id
                  },
                  orchestrateTabRefs,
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

        <div class="e4-stage-sheet" role="tabpanel" :aria-label="currentOrchestrate.title">
          <div class="e4-stage-header">
            <span class="e4-stage-route">{{ currentOrchestrate.sessionTag }}</span>
            <span :class="['e4-stage-status', { 'is-accent': currentOrchestrate.badgeTone === 'accent' }]">
              <span class="e4-status-dot" aria-hidden="true" />
              {{ currentOrchestrate.badge }}
            </span>
          </div>

          <!-- Scenario 0: Role-mixed multi-model delegation -->
          <div v-if="orchestrateScenario === 0" class="e4-dag">
            <div class="e4-dag-node e4-dag-root">
              <div class="e4-dag-node-top">
                <span class="e4-dag-role">{{ copy.orchestrate.stage.leadRole }}</span>
                <span class="e4-dag-model">{{ copy.orchestrate.stage.leadModel }}</span>
              </div>
              <p class="e4-dag-note">{{ copy.orchestrate.stage.leadTask }}</p>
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
                    {{ copy.orchestrate.stage.branchAName }}
                  </span>
                  <span class="e4-dag-model">{{ copy.orchestrate.stage.branchAModel }}</span>
                </div>
                <p class="e4-dag-desc">{{ copy.orchestrate.stage.branchAScope }}</p>
                <p class="e4-dag-check">
                  <HomeE4Icon name="check-circle-2" :size="13" :stroke-width="2" />
                  <span>{{ copy.orchestrate.stage.branchAStatus }}</span>
                </p>
              </div>

              <div class="e4-dag-node">
                <div class="e4-dag-node-top">
                  <span class="e4-dag-role">
                    <HomeE4Icon name="git-branch" :size="13" :stroke-width="2" />
                    {{ copy.orchestrate.stage.branchBName }}
                  </span>
                  <span class="e4-dag-model">{{ copy.orchestrate.stage.branchBModel }}</span>
                </div>
                <p class="e4-dag-desc">{{ copy.orchestrate.stage.branchBScope }}</p>
                <p class="e4-dag-check">
                  <HomeE4Icon name="check-circle-2" :size="13" :stroke-width="2" />
                  <span>{{ copy.orchestrate.stage.branchBStatus }}</span>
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
                  {{ copy.orchestrate.stage.checkRole }}
                </span>
                <span class="e4-dag-model">{{ copy.orchestrate.stage.checkModel }}</span>
              </div>
              <p class="e4-dag-note">{{ copy.orchestrate.stage.checkNote }}</p>
              <p class="e4-dag-outcome">{{ copy.orchestrate.stage.checkReturn }}</p>
            </div>
          </div>

          <!-- Scenario 1: Resident Personas & Rooms -->
          <div v-else-if="orchestrateScenario === 1" class="e4-panel-stack">
            <div class="e4-inset-card">
              <div class="e4-inset-head">
                <HomeE4Icon name="users" :size="14" :stroke-width="2" />
                <span>{{ copy.orchestrate.stage.personasTitle }}</span>
              </div>
              <div class="e4-persona-grid">
                <div
                  v-for="persona in copy.orchestrate.stage.personasList"
                  :key="persona.name"
                  class="e4-persona-tile"
                >
                  <p class="e4-tile-title">{{ persona.name }}</p>
                  <p class="e4-tile-desc">{{ persona.role }}</p>
                  <p class="e4-tile-meta">{{ persona.memory }}</p>
                </div>
              </div>
            </div>

            <div class="e4-inset-card">
              <div class="e4-inset-head">
                <span>{{ copy.orchestrate.stage.roomTitle }}</span>
              </div>
              <p class="e4-inset-sub">{{ copy.orchestrate.stage.roomNote }}</p>
              <div class="e4-room-feed">
                <div
                  v-for="(entry, idx) in copy.orchestrate.stage.roomEntries"
                  :key="entry.speaker"
                  :class="['e4-room-row', { 'is-final': idx === copy.orchestrate.stage.roomEntries.length - 1 }]"
                >
                  <span class="e4-room-speaker">{{ entry.speaker }}</span>
                  <span class="e4-room-text">{{ entry.text }}</span>
                </div>
              </div>
            </div>
          </div>

          <!-- Scenario 2: Built-in History Import & External CLIs -->
          <div v-else class="e4-panel-stack">
            <div class="e4-inset-card">
              <div class="e4-inset-head">
                <HomeE4Icon name="arrow-down-left" :size="14" :stroke-width="2" />
                <span>{{ copy.orchestrate.stage.importTitle }}</span>
              </div>
              <div class="e4-timeline">
                <div
                  v-for="src in copy.orchestrate.stage.importSources"
                  :key="src.name"
                  class="e4-import-row"
                >
                  <span class="e4-import-name">{{ src.name }}</span>
                  <span class="e4-import-detail">{{ src.detail }}</span>
                </div>
              </div>
            </div>

            <div class="e4-inset-card e4-inset-card-ok">
              <p class="e4-tile-title">{{ copy.orchestrate.stage.importReuseTitle }}</p>
              <p class="e4-tile-desc">{{ copy.orchestrate.stage.importReuseDetail }}</p>
            </div>
          </div>
        </div>
      </div>
    </div>
  </section>

  <!-- Chapter 2: Beyond the Terminal (#F6F5F0 open paper band) -->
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
        :aria-label="locale === 'zh' ? '全栈实操通道' : 'Execution surfaces'"
      >
        <button
          v-for="(item, idx) in copy.surfaces.items"
          :key="item.id"
          :ref="(el) => setRefAt(surfaceTabRefs, el, idx)"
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
            <span class="e4-instrument-title">{{ currentSurface.stageTitle }}</span>
            <span class="e4-instrument-status">{{ currentSurface.stageStatus }}</span>
          </div>

          <div class="e4-surface-cards">
            <div
              v-for="card in currentSurface.diagramItems"
              :key="card.tag"
              :class="['e4-surface-card', { 'is-emphasis': card.emphasis }]"
            >
              <span class="e4-surface-card-tag">{{ card.tag }}</span>
              <div class="e4-surface-card-body">
                <p class="e4-surface-card-label">{{ card.label }}</p>
                <p class="e4-surface-card-detail">{{ card.detail }}</p>
              </div>
            </div>
          </div>

          <dl class="e4-telemetry-list">
            <div v-for="row in currentSurface.facts" :key="row.label" class="e4-telemetry-row">
              <dt>{{ row.label }}</dt>
              <dd :class="{ 'is-emphasis': row.emphasis }">{{ row.value }}</dd>
            </div>
          </dl>
        </div>
      </div>
    </div>
  </section>

  <!-- Chapter 3: Always-On Background & Mobile Steering (#EFECE3 warm limestone band) -->
  <section id="always-on" class="e4-band e4-band-limestone" aria-labelledby="e4-always-on-heading">
    <div class="e4-container">
      <div class="e4-split e4-split-loop">
        <div class="e4-editorial-col">
          <p class="e4-eyebrow">{{ copy.alwaysOn.eyebrow }}</p>
          <h2 id="e4-always-on-heading" :class="['e4-h2', `is-${locale}`]">
            <template v-if="alwaysOnHeadingParts">
              <span>{{ alwaysOnHeadingParts[0] }}</span>
              <br class="e4-desktop-br" />
              <span>{{ alwaysOnHeadingParts[1] }}</span>
            </template>
            <template v-else>{{ copy.alwaysOn.heading }}</template>
          </h2>
          <p :class="['e4-lead', `is-${locale}`]">{{ copy.alwaysOn.lead }}</p>

          <div
            class="e4-selector-stack"
            role="tablist"
            :aria-label="locale === 'zh' ? '后台与跨端场景' : 'Background and mobile scenarios'"
          >
            <button
              v-for="(item, idx) in copy.alwaysOn.scenarios"
              :key="item.id"
              :ref="(el) => setRefAt(alwaysOnTabRefs, el, idx)"
              type="button"
              role="tab"
              :tabindex="alwaysOnScenario === item.id ? 0 : -1"
              :aria-selected="alwaysOnScenario === item.id"
              :class="['e4-selector-item', { 'is-active': alwaysOnScenario === item.id }]"
              @click="alwaysOnScenario = item.id"
              @keydown="
                handleRovingKeyDown(
                  $event,
                  copy.alwaysOn.scenarios,
                  idx,
                  (picked) => {
                    alwaysOnScenario = picked.id
                  },
                  alwaysOnTabRefs,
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

        <div class="e4-stage-sheet" role="tabpanel" :aria-label="currentAlwaysOn.title">
          <div class="e4-stage-header">
            <span class="e4-stage-route">{{ currentAlwaysOn.sessionTag }}</span>
            <span :class="['e4-stage-status', { 'is-accent': currentAlwaysOn.badgeTone === 'accent' }]">
              <span class="e4-status-dot" aria-hidden="true" />
              {{ currentAlwaysOn.badge }}
            </span>
          </div>

          <!-- Scenario 0: /goal & Message Queue -->
          <div v-if="alwaysOnScenario === 0" class="e4-panel-stack">
            <div class="e4-inset-card">
              <div class="e4-inset-head">
                <HomeE4Icon name="check-circle-2" :size="14" :stroke-width="2" />
                <span>{{ copy.alwaysOn.stage.goalTitle }}</span>
              </div>
              <ul class="e4-criteria-list">
                <li v-for="item in copy.alwaysOn.stage.goalCriteria" :key="item">
                  {{ item }}
                </li>
              </ul>
            </div>

            <div class="e4-inset-card">
              <div class="e4-inset-head">
                <span>{{ copy.alwaysOn.stage.queueTitle }}</span>
              </div>
              <div class="e4-queue-list">
                <div
                  v-for="msg in copy.alwaysOn.stage.queueItems"
                  :key="msg.mode"
                  class="e4-queue-row"
                >
                  <span
                    :class="[
                      'e4-queue-pill',
                      { 'is-ok': msg.tone === 'ok', 'is-accent': msg.tone === 'accent' },
                    ]"
                  >
                    {{ msg.mode }}
                  </span>
                  <span class="e4-queue-text">{{ msg.text }}</span>
                </div>
              </div>
            </div>
          </div>

          <!-- Scenario 1: Shared local server across clients + encrypted relay -->
          <div v-else-if="alwaysOnScenario === 1" class="e4-panel-stack">
            <div class="e4-inset-card">
              <div class="e4-inset-head">
                <HomeE4Icon name="radio" :size="14" :stroke-width="2" />
                <span>{{ copy.alwaysOn.stage.clientsTitle }}</span>
              </div>
              <div class="e4-clients-grid">
                <div
                  v-for="client in copy.alwaysOn.stage.clientsList"
                  :key="client.name"
                  class="e4-client-tile"
                >
                  <p class="e4-tile-title">{{ client.name }}</p>
                  <p class="e4-tile-desc">{{ client.note }}</p>
                </div>
              </div>
            </div>

            <div class="e4-inset-card e4-inset-card-ok">
              <div class="e4-inset-head">
                <HomeE4Icon name="lock" :size="14" :stroke-width="2" />
                <span>{{ copy.alwaysOn.stage.relayTitle }}</span>
              </div>
              <div class="e4-relay-chain">
                <span class="e4-relay-chip">{{ copy.alwaysOn.stage.relayPath[0] }}</span>
                <span class="e4-relay-sep" aria-hidden="true">→</span>
                <span class="e4-relay-chip is-dark">{{ copy.alwaysOn.stage.relayPath[1] }}</span>
                <span class="e4-relay-sep" aria-hidden="true">→</span>
                <span class="e4-relay-chip">{{ copy.alwaysOn.stage.relayPath[2] }}</span>
              </div>
              <p class="e4-tile-desc">{{ copy.alwaysOn.stage.relayDetail }}</p>
            </div>
          </div>

          <!-- Scenario 2: Scheduled Cron & Needs-You Inbox -->
          <div v-else class="e4-panel-stack">
            <div class="e4-inset-card">
              <div class="e4-inset-head">
                <HomeE4Icon name="clock" :size="14" :stroke-width="2" />
                <span>{{ copy.alwaysOn.stage.cronTitle }}</span>
              </div>
              <div class="e4-cron-list">
                <div
                  v-for="job in copy.alwaysOn.stage.cronItems"
                  :key="job.title"
                  class="e4-cron-row"
                >
                  <span class="e4-cron-time">{{ job.time }}</span>
                  <div class="e4-cron-body">
                    <p class="e4-tile-title">{{ job.title }}</p>
                    <p class="e4-tile-desc">{{ job.detail }}</p>
                  </div>
                </div>
              </div>
            </div>

            <div class="e4-inset-card">
              <div class="e4-inset-head">
                <HomeE4Icon name="inbox" :size="14" :stroke-width="2" />
                <span>{{ copy.alwaysOn.stage.inboxTitle }}</span>
              </div>
              <div class="e4-inbox-list">
                <div
                  v-for="entry in copy.alwaysOn.stage.inboxItems"
                  :key="entry.session"
                  :class="['e4-inbox-row', { 'is-needs-you': entry.needsYou }]"
                >
                  <div class="e4-inbox-main">
                    <span class="e4-inbox-session">{{ entry.session }}</span>
                    <span class="e4-inbox-prompt">{{ entry.prompt }}</span>
                  </div>
                  <span :class="['e4-inbox-badge', { 'is-accent': entry.needsYou }]">
                    {{ entry.state }}
                  </span>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </section>

  <!-- Chapter 4: Long Runs & Local Ownership (#F6F5F0 open paper band) -->
  <section id="long-runs" class="e4-band e4-band-paper" aria-labelledby="e4-long-runs-heading">
    <div class="e4-container">
      <div class="e4-split e4-split-kiki">
        <div class="e4-editorial-col">
          <p class="e4-eyebrow">{{ copy.longRuns.eyebrow }}</p>
          <h2 id="e4-long-runs-heading" :class="['e4-h2', `is-${locale}`]">
            <template v-if="longRunsHeadingParts">
              <span>{{ longRunsHeadingParts[0] }}</span>
              <br class="e4-desktop-br" />
              <span>{{ longRunsHeadingParts[1] }}</span>
            </template>
            <template v-else>{{ copy.longRuns.heading }}</template>
          </h2>
          <p :class="['e4-lead', `is-${locale}`]">{{ copy.longRuns.lead }}</p>

          <dl class="e4-fact-grid">
            <div v-for="fact in copy.longRuns.facts" :key="fact.title" class="e4-fact-item">
              <dt>{{ fact.title }}</dt>
              <dd>{{ fact.detail }}</dd>
            </div>
          </dl>
        </div>

        <div class="e4-stage-sheet e4-files-stage">
          <div class="e4-files-rail" role="tablist" :aria-label="locale === 'zh' ? '本地配置与 CLI 诊断' : 'Local files and CLI inspect'">
            <p class="e4-files-root">~/.kiki/</p>
            <template v-for="(file, idx) in copy.longRuns.files" :key="file.id">
              <p v-if="file.id === 'explain'" class="e4-files-subhead">
                {{ locale === 'zh' ? 'CLI 诊断' : 'CLI inspect' }}
              </p>
              <button
                :ref="(el) => setRefAt(fileTabRefs, el, idx)"
                type="button"
                role="tab"
                :tabindex="currentFile.id === file.id ? 0 : -1"
                :aria-selected="currentFile.id === file.id"
                :class="['e4-file-btn', { 'is-active': currentFile.id === file.id }]"
                @click="activeFile = file.id"
                @keydown="
                  handleRovingKeyDown(
                    $event,
                    copy.longRuns.files,
                    idx,
                    (picked) => {
                      activeFile = picked.id
                    },
                    fileTabRefs,
                    true,
                  )
                "
              >
                <HomeE4Icon
                  :name="file.id === 'explain' ? 'terminal' : 'file-code-2'"
                  :size="14"
                  :stroke-width="1.8"
                />
                <span>{{ file.path }}</span>
              </button>
            </template>
          </div>

          <div class="e4-code-pane" role="tabpanel" :aria-label="currentFile.path">
            <div class="e4-code-head">
              <span class="e4-code-path">
                {{
                  currentFile.id === 'explain'
                    ? 'kiki prompt-fields explain system.language'
                    : `~/.kiki/${currentFile.path}`
                }}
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
