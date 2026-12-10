/**
 * kiki-gui visual proof — walks every GUI fixture scenario against a static
 * production build with playwright chromium and writes screenshots to an
 * ignored disposable directory by default. The app contains zero
 * fixture-specific code paths: it connects to the fixture server exactly like a
 * real kap-server (deep link with server URL + fixture token).
 *
 *   node scripts/visual-proof.mjs                         # disposable full walk
 *   node scripts/visual-proof.mjs --only=reconnect        # disposable subset
 *   node scripts/visual-proof.mjs --update-goldens        # replace local golden snapshots (gitignored)
 *
 * `proof/runner.mjs` owns the build, the static server, the job queue and the
 * per-job browser context + fixture server; this file owns the scenarios.
 * Every scenario body here is written against one page and one fixture server
 * and reaches them through the per-job accessors below, so the scenarios can
 * run in parallel without sharing state.
 *
 * Views: a scenario that walks theme × width (or any other dimension) does not
 * loop over it — it declares the dimensions in `MATRIX` below, and the runner
 * runs one job per combination with its own context (locale, theme, viewport).
 * `--matrix=default` keeps the canonical en/light/1440 view, `--matrix=all`
 * expands every declared dimension.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { FIXTURE_TOKEN } from './fixture-server.mjs';
import { applyFixtureTheme } from './lib/theme-preference.mjs';
import { spaceDesktopMock } from './space-desktop-mock.mjs';
import { assertTimelineIntegrity, drainTimeline } from './timeline-integrity.mjs';
import { runProof } from '../proof/runner.mjs';
import { createContextCompactWalker } from './visual-proof-context-compact.mjs';
import { createCapabilitiesWalker } from './visual-proof-capabilities.mjs';
import { createToolGroupsWalker } from './visual-proof-tool-groups.mjs';
import { createProfileEditorWalker } from './visual-proof-profile-editor.mjs';
import { createModelsPageWalker } from './visual-proof-models-page.mjs';
import { createSettingsIaWalker } from './visual-proof-settings-ia.mjs';
import { createSettingsEnginesWalker } from './visual-proof-settings-engines.mjs';
import { createWorktreesWalker } from './visual-proof-worktrees.mjs';
import { createNativeSshWalker } from './visual-proof-native-ssh.mjs';
import { createUsageExportWalker } from './visual-proof-usage-export.mjs';
import { createLiveAgentsAttentionWalker, createLiveAgentsCompactWalker } from './visual-proof-live-agents.mjs';
import { createPluginImportWalker } from './visual-proof-plugin-import.mjs';
import { createExternalMainWalker } from './visual-proof-external-main.mjs';
import { createAntigravityBridgeWalker } from './visual-proof-antigravity-bridge.mjs';
import { createSteerWalker } from './visual-proof-steer.mjs';
import { en as EN_DICTIONARY } from '@kiki/session-core/i18n/en';
import { zh as ZH_DICTIONARY } from '@kiki/session-core/i18n/zh';

/**
 * Scenarios whose walk exercises the transcript list (streaming, folding,
 * expansion, subagent tabs/routes, jumps). Every one ends with the timeline
 * integrity gate: no rows overlapping at rest and no overlap visible for more
 * than a few frames at any point of the walk.
 */
const TIMELINE_GATED = new Set([
  'long-transcript', 'subagents', 'subagents-burst', 'subagent-approval', 'subagent-invocations',
  'tool-pipeline', 'rewrite-flow', 'error-abort', 'steer',
]);

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Dimensions a scenario delegates to the runner. These walks used to loop
 * theme × width themselves and shoot every combination in one page; now each
 * combination is its own job, and the walk captions the single pass it is
 * given. `locale` is a base dimension of every scenario and is not listed.
 */
const MATRIX = {
  'agent-mentions': ['theme', 'width'],
  capabilities: ['theme', 'width'],
  cockpit: ['theme', 'width'],
  'composer-modes': ['theme', 'width'],
  'composer-caret': ['width'],
  'context-ring': ['width'],
  'subagent-context-meter': ['width'],
  'context-compact': ['theme', 'width'],
  'models-page': ['theme', 'width'],
  'models-page-empty': ['theme', 'width'],
  'models-billing': ['width'],
  'native-ssh': ['theme', 'width'],
  'profile-editor': ['theme', 'width'],
  'question-card': ['width'],
  'question-reconnect': ['width'],
  'question-dismiss': ['width'],
  'sidebar-workspace-activity': ['width'],
  'sidebar-inbox': ['theme', 'width'],
  'external-main': ['theme'],
  'settings-ia': ['theme', 'width'],
  'settings-engines': ['theme', 'width'],
  skins: ['theme'],
  steer: ['width'],
  'durable-admission': ['theme'],
  'notes-rail': ['width'],
  'selection-annotate': ['width'],
  'annotation-bubbles': ['width'],
  'annotation-save-performance': ['width'],
  worktrees: ['theme', 'width'],
  // Theme is not claimed as a dimension here: this build's palette is owned by
  // the applied skin, so a brightness flag alone repaints nothing (the walker
  // logs the palette of every job instead).
  'tool-groups': ['width'],
  'usage-export': ['theme', 'width'],
  'execution-pause': ['width'],
  'live-agents-compact': ['width'],
  'live-agents-attention': ['width'],
  'plugin-import': ['width'],
  'image-hover-details': ['width'],
};

/**
 * UI-chrome strings the walkers key on, taken from the app's own dictionaries
 * instead of copied by hand. `SOURCES` maps a proof key to the i18n key the UI
 * renders, so a rewritten key or a changed translation flows straight through
 * instead of leaving the proof asserting copy no screen shows. Count-sensitive
 * copy names its `.one`/`.other` side (`count`), and `pattern` turns the
 * template into a RegExp matcher. `LITERALS` holds the few values that are not
 * a whole dictionary string — short probes matched with `hasText`/`includes`,
 * regex matchers, invariant word lists and typed input — and any probe or
 * matcher that names an `anchor` is re-checked against the dictionaries below.
 *
 * Fixture content — session titles, streamed answers, question options — comes
 * from the server and stays English in both runs.
 */
const DICTIONARIES = { en: EN_DICTIONARY, zh: ZH_DICTIONARY };
const LOCALES = ['en', 'zh'];

/** Mirrors session-core `translate()`: locale → English → Chinese → raw key. */
function dictionaryText(locale, key, params) {
  const template = DICTIONARIES[locale][key] ?? EN_DICTIONARY[key] ?? ZH_DICTIONARY[key];
  if (template === undefined) throw new Error(`visual-proof references unknown i18n key "${key}"`);
  if (params === undefined) return template;
  return template.replaceAll(/\{(\w+)\}/g, (raw, name) =>
    (params[name] === undefined ? raw : String(params[name])));
}

/** `params` entries may themselves be dictionary lookups. */
function resolvedParams(locale, params) {
  if (params === undefined) return undefined;
  const resolved = {};
  for (const [name, value] of Object.entries(params)) {
    resolved[name] = value !== null && typeof value === 'object'
      ? dictionaryText(locale, value.key, resolvedParams(locale, value.params))
      : value;
  }
  return resolved;
}

/** A dictionary template with every `{placeholder}` widened into a matcher. */
function placeholderPattern(template) {
  return new RegExp(template
    .split(/(\{\w+\})/)
    .map((part) => {
      if (/^\{\w+\}$/.test(part)) return part === '{count}' ? '\\d+' : '.+';
      return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    })
    .join(''));
}

function resolveSource(locale, source) {
  const fill = (template) => template.replaceAll(/\{(\w+)\}/g, (raw, name) => {
    const value = source.params?.[name];
    return value === undefined ? raw : dictionaryText(locale, value.key, resolvedParams(locale, value.params));
  });
  if (source.template !== undefined) return fill(source.template);
  const key = source.count === undefined
    ? source.key
    : `${source.key}.${source.count === 1 ? 'one' : 'other'}`;
  const params = resolvedParams(locale, source.params);
  // A matcher keeps `{count}` raw so it widens into `\d+` instead of a number.
  const filled = source.count === undefined || source.pattern === true
    ? params
    : { ...params, count: source.count };
  const text = dictionaryText(locale, key, filled);
  return source.pattern === true ? placeholderPattern(text) : text;
}

/** Proof key → the i18n key (plus placeholders) the UI renders for it. */
const SOURCES = {
  newSession: { key: 'sidebar.newSession' },
  autoWorkspace: { key: 'new.autoWorkspace' },
  sendAria: { key: 'composer.sendAria' },
  working: { key: 'sv.working' },
  approvalNeeded: { key: 'ia.approvalNeeded' },
  approve: { key: 'ia.approve' },
  approved: { key: 'ia.resolution.approved' },
  kikiAsks: { key: 'ia.kikiAsks' },
  submit: { key: 'ia.submit' },
  dismissQuestion: { key: 'ia.dismiss' },
  questionDismissed: { key: 'ia.question.dismissed' },
  toolQuestionDismissed: { key: 'tc.sem.ask.dismissed' },
  settings: { key: 'sidebar.settings' },
  tabProviders: { key: 'st.ai.tab.providers' },
  capabilities: { key: 'rail.capabilities.title' },
  tools: { key: 'st.tools.title' },
  skills: { key: 'st.section.skills' },
  mcp: { key: 'st.section.mcp' },
  automation: { key: 'st.section.automation' },
  shimPlugins: { key: 'st.section.plugins' },
  composerCardTitle: { key: 'st.composer.title' },
  appearanceTitle: { key: 'st.appearance.title' },
  themeDark: { key: 'st.appearance.theme.dark' },
  themeLight: { key: 'st.appearance.theme.light' },
  switcherSettingsGroup: { key: 'switcher.settings' },
  savedTick: { key: 'st.savedTick' },
  planModeToggle: { key: 'st.defaults.planMode' },
  permissionModeAuto: { key: 'st.defaults.permission.auto' },
  fetchModelsButton: { key: 'st.fetchModels.button' },
  requestIdentityLabel: { key: 'st.section.identity' },
  saveProvider: { key: 'st.providers.save' },
  providerApiKey: { key: 'st.providers.apiKey' },
  oauthCancel: { key: 'st.oauth.cancel' },
  technicalDetails: { key: 'st.namedAgents.technicalDetails' },
  dirtyDiscard: { key: 'st.dirty.leaveConfirm' },
  promptModeLabel: { key: 'st.namedAgents.promptMode' },
  delegationNoticeLabel: { key: 'st.namedAgents.delegationNotice' },
  scopedBadgeLabel: { key: 'st.namedAgents.scopedBadge' },
  shippedRestore: { key: 'st.shipped.restore' },
  shippedRestored: { key: 'st.shipped.restored' },
  // The badge is two keys joined by the row: "Built-in · modified".
  shippedBadgeModified: { template: '{badge} · {status}', params: { badge: { key: 'st.shipped.badge' }, status: { key: 'st.shipped.custom' } } },
  shippedBadgeRemoved: { template: '{badge} · {status}', params: { badge: { key: 'st.shipped.badge' }, status: { key: 'st.shipped.removed' } } },
  subagentDefaultLabel: { key: 'st.subagentDefault.label' },
  subagentDefaultStrict: { key: 'st.subagentDefault.strict' },
  planGateTimeoutInvalid: { key: 'st.defaults.planGateTimeoutInvalid' },
  nbSearchSave: { key: 'st.nbSearch.save' },
  nbSearchRunCheck: { key: 'st.nbSearch.runCheck' },
  nbSearchCheckFailed: { key: 'st.nbSearch.checkFailed' },
  nbSearchReady: { key: 'st.nbSearch.stateReady' },
  nbSearchDegraded: { key: 'st.nbSearch.stateDegraded' },
  nbSearchUnconfigured: { key: 'st.nbSearch.stateUnconfigured' },
  // The two lines this round added, read straight from the dictionaries so the
  // walk asserts the copy the app actually renders.
  nbSearchStatusStale: { key: 'st.nbSearch.statusRefreshStale' },
  nbSearchKeysConflict: { key: 'st.nbSearch.keys.conflict' },
  nbSearchRemoveConfirm: { key: 'st.nbSearch.service.removeConfirm' },
  nbSearchNoBalance: { key: 'st.nbSearch.keyUsage.balanceUnsupported' },
  nbSearchScopeTeam: { key: 'st.nbSearch.keyUsage.scopeTeam' },
  nbSearchKeyUnknown: { key: 'st.nbSearch.keyUsage.stateUnknown' },
  retry: { key: 'common.retry' },
  nbSearchServicesEmptyTitle: { key: 'st.nbSearch.services.emptyTitle' },
  nbStrategyPriority: { key: 'st.nbSearch.service.keyStrategyPriority' },
  // The source line under a stored secret on the shared secret field.
  secretSourceKiki: { key: 'st.secret.source.kiki' },
  secretSourceNone: { key: 'st.secret.source.none' },
  loadMore: { key: 'sidebar.loadMore' },
  searchLoadMore: { key: 'sidebar.searchLoadMore' },
  // The sidebar's "no content hits" line, with the query this walk types.
  sidebarNoMatches: { key: 'sidebar.results.none', params: { query: 'zzzznothing' } },
  workspaceFilterAll: { key: 'sidebar.workspaceAll' },
  groupPinned: { key: 'sidebar.groupPinned' },
  groupByTime: { key: 'sidebar.groupByTime' },
  groupByWorkspace: { key: 'sidebar.groupByWorkspace' },
  groupUngrouped: { key: 'sidebar.groupUngrouped' },
  sortUpdatedDesc: { key: 'sidebar.sortUpdatedDesc' },
  sortUpdatedAsc: { key: 'sidebar.sortUpdatedAsc' },
  sortTitle: { key: 'sidebar.sortTitle' },
  menuPin: { key: 'menu.pin' },
  menuUnpin: { key: 'menu.unpin' },
  renameButton: { key: 'st.workspaces.rename' },
  workspaceRenameTitle: { key: 'st.workspaces.renameTitle' },
  removeButton: { key: 'st.workspaces.remove' },
  save: { key: 'common.save' },
  // The dirty-form discard button (settings cards and the profile editor).
  discardChanges: { key: 'st.advanced.discard' },
  // Unsent selection notes fold into one pill; `.one`/`.other` on the count.
  notesPillOne: { key: 'composer.notes.pill', count: 1 },
  notesPillTwo: { key: 'composer.notes.pill', count: 2 },
  notesPillThree: { key: 'composer.notes.pill', count: 3 },
  notesEmptyComment: { key: 'composer.notes.emptyComment' },
  // A settled stretch of process rows folds into one line naming its steps.
  foldWorked: { key: 'transcript.fold.worked' },
  foldSteps2: { key: 'transcript.fold.steps', count: 2 },
  foldSteps3: { key: 'transcript.fold.steps', count: 3 },
  foldSteps6: { key: 'transcript.fold.steps', count: 6 },
  foldNotes1: { key: 'transcript.fold.notes', count: 1 },
  // The rail's working-notes section: title, empty line, and the humanized
  // watermark for main's fixture notes (turn 12, revision 4).
  notesTitle: { key: 'agentPanel.notes' },
  notesEmpty: { key: 'agentPanel.notes.empty' },
  notesMetaMain: { key: 'agentPanel.notes.meta', params: { turn: 12, rev: 4 } },
  // Appearance › the prose font select: its label (the trigger's aria name)
  // and the two presets the walk picks between.
  proseFontLabel: { key: 'st.appearance.prose' },
  proseSans: { key: 'st.appearance.prose.sans' },
  proseSerif: { key: 'st.appearance.prose.serif' },
  // The queue row's resting count comes from the composer's queue stack.
  onePromptQueued: { key: 'composer.queueStack.count', count: 1 },
  twoPromptsQueued: { key: 'composer.queueStack.count', count: 2 },
  queueBarPattern: { key: 'composer.queueStack.count', count: 2, pattern: true },
  queueClearTitle: { key: 'sv.queueClearTitle', params: { count: 1 } },
  promptAborted: { key: 'transcript.stoppedByYou' },
  archiveDownloaded: { key: 'action.exportDoneSession' },
  undoTitle: { key: 'undo.title' },
  undoTurn: { key: 'undo.confirm' },
  lastTurnRemoved: { key: 'action.undoDoneSession' },
  memorySaved: { key: 'memory.saved' },
  memoryDelete: { key: 'memory.delete' },
  forkSession: { key: 'menu.fork' },
  compactContext: { key: 'menu.compact' },
  compactOlderContext: { key: 'context.compactAction' },
  contextDetails: { key: 'context.detailsTitle' },
  sessionUsage: { key: 'context.sessionUsage' },
  usageAllHistory: { key: 'usage.allHistoryChip' },
  usageEstimatedCost: { key: 'usage.kpi.estimatedCost' },
  usagePartial: { key: 'usage.kpi.costPartiallyUnknown' },
  usageReliability: { key: 'usage.reliability.title' },
  usageDeletedExcluded: { key: 'usage.reliability.deleted.excluded' },
  usageFiveHourRhythm: { key: 'usage.tab.fiveHour' },
  usageDrilldown: { key: 'usage.drilldown.title' },
  contextMenuCut: { key: 'contextMenu.cut' },
  contextMenuCopy: { key: 'contextMenu.copy' },
  pasteAsPlainText: { key: 'contextMenu.paste' },
  contextMenuSelectAll: { key: 'contextMenu.selectAll' },
  resyncing: { key: 'sv.resyncing' },
  notActivatable: { key: 'composer.slash.notActivatable' },
  shortcuts: { key: 'composer.slash.shortcuts' },
  agentGroupNative: { key: 'composer.agentGroup.native' },
  agentGroupProfile: { key: 'composer.agentGroup.profile' },
  agentNoDelegation: { key: 'composer.agentsNoDelegation' },
  agentReasonNotInstalled: { key: 'composer.agentReason.executor_not_installed' },
  agentMentionFailed: { key: 'composer.agentsFailed' },
  sendAnyway: { key: 'composer.slash.sendAnyway' },
  queueRecoveredDismiss: { key: 'sv.queueRecovered.dismiss' },
  objectivePlaceholder: { key: 'composer.goalObjectivePlaceholder' },
  systemReminder: { key: 'transcript.systemReminder' },
  fromSubagentApprover: { key: 'ia.fromSubagent', params: { name: 'Approver' } },
  goalFollowUpSubagents: { key: 'goal.followUp', params: { timing: { key: 'timing.subagentsDone' } } },
  agentRefRejectedCue: { key: 'agentRef.rejectedCue' },
  agentRefRunLatest: { key: 'agentRef.runLatest' },
  queuePromptAria: { key: 'composer.queueAria' },
  sendNow: { key: 'sv.queueSendNow' },
  removeQueued: { key: 'sv.queueRemove' },
  clearQueue: { key: 'sv.queueClearAll' },
  queueRemoveConfirm: { key: 'queue.removeConfirm' },
  togglePanelAria: { key: 'sv.togglePanelAria' },
  openMenuAria: { key: 'sv.openMenuAria' },
  sessionActionsAria: { key: 'sv.actionsAria' },
  terminalKillConfirm: { key: 'term.killConfirm' },
  pluginsAdd: { key: 'st.plugins.addTitle' },
  pluginsMarketplaceTab: { key: 'st.plugins.tab.marketplace' },
  pluginsUninstall: { key: 'st.plugins.uninstall' },
  pluginsManifest: { key: 'st.plugins.details' },
  pluginsMcpOn: { key: 'st.plugins.mcpOn' },
  pluginsInstall: { key: 'st.plugins.install' },
  cancel: { key: 'common.cancel' },
  capBuiltin: { key: 'cap.group.builtin' },
  capFilterAria: { key: 'cap.filterAria' },
  capRestartRequested: { key: 'st.mcp.restartRequested' },
  turnWorking: { key: 'composer.working' },
  stopped: { key: 'transcript.stopped' },
  queueExpandAria: { key: 'sv.queueExpandAria' },
  queueEditRowAria: { key: 'sv.queueEditAria' },
  queueEditingBadge: { key: 'queue.editingBadge' },
  queueEditConfirmAria: { key: 'composer.queueEditConfirm' },
  queueDragHandleAria: { key: 'queue.dragHandleAria' },
  previewSource: { key: 'preview.source' },
  previewCollapse: { key: 'preview.collapse' },
  previewUnsupported: { key: 'preview.unsupported' },
  mediaDetails: { key: 'media.details' },
  mediaZoomFit: { key: 'media.zoomFit' },
  mediaZoomActual: { key: 'media.zoomActual' },
  editAction: { key: 'transcript.edit' },
  regenerateAction: { key: 'transcript.regenerate' },
  forkAction: { key: 'transcript.fork' },
  resendEdit: { key: 'transcript.editSubmit' },
  showMore: { key: 'transcript.showMore' },
  showLess: { key: 'transcript.showLess' },
  forkedDone: { key: 'action.forkDoneSession' },
  quoteAction: { key: 'composer.quoteSelection' },
  annotateAction: { key: 'composer.annotateSelection' },
  removeAnnotation: { key: 'composer.removeAnnotation' },
  // Composed chrome the walkers match as one string.
  steps3: { key: 'transcript.steps', params: { count: 3 } },
  terminalExited: { key: 'term.exited', params: { code: 0 } },
  subagentTranscript: { key: 'sv.subagentNote' },
};

/**
 * Values that are not a whole dictionary string. `anchor` (a key, or several)
 * names the dictionary copy the value must stay a part of; `anchorless`
 * entries are matchers and input with nothing in the dictionaries to gate on.
 */
const LITERALS = {
  // Short probes: the walk matches a fragment inside a longer rendered row.
  externalChanges: { en: 'granted change', zh: '授予', anchor: 'ia.external.changes.one' },
  disabledMainHint: { en: 'Still available for main sessions', zh: '仍可用于主会话', anchor: 'st.namedAgents.disabledMainHint' },
  overriddenNote: { en: 'Built-in agent overridden by', zh: '内置智能体已被', anchor: 'st.namedAgents.overriddenByFile' },
  overridesBuiltinNote: { en: 'overrides the built-in agent', zh: '已覆盖同名的内置智能体', anchor: 'st.namedAgents.overridesBuiltin' },
  shadowedNote: { en: 'Not in effect', zh: '未生效', anchor: 'st.namedAgents.shadowedByBuiltin' },
  shippedRestoreTitle: { en: 'Restore the original of built-in agent', zh: '恢复内置智能体', anchor: 'st.shipped.restoreTitle' },
  subagentDefaultStrictHint: { en: 'fail with an error instead of falling back', zh: '未指定子智能体的派发将报错', anchor: 'st.subagentDefault.strictHint' },
  nbSearchSaved: { en: 'Search & retrieval saved', zh: '搜索与抓取配置已保存', anchor: 'st.nbSearch.saved' },
  nbSearchFailClosed: { en: 'refuses to run', zh: '不会执行', anchor: 'st.nbSearch.failClosedNote' },
  nbSearchRevision: { en: 'Config revision', zh: '配置修订', anchor: 'st.nbSearch.lastChecked' },
  noSessions: { en: 'No sessions yet', zh: '还没有会话', anchor: 'sidebar.noSessions' },
  blankPage: { en: 'A blank page', zh: '白纸一张', anchor: 'transcript.blank' },
  filesHeader: { en: 'Files — mentioned as @path', zh: '文件 — 在消息中以 @路径 引用', anchor: 'composer.filesHeader' },
  noMatches: { en: 'No matches', zh: '没有匹配', anchor: 'select.noMatches' },
  terminalEmpty: { en: 'No terminals yet', zh: '还没有终端', anchor: 'term.empty' },
  capEmptyFilter: { en: 'No capabilities match', zh: '没有匹配', anchor: 'cap.emptyFilter' },
  capNoWorkspace: { en: 'No workspace to show skills for yet', zh: '还没有可查看技能的工作区', anchor: 'cap.noWorkspace' },
  queueEditBanner: { en: 'Editing a queued message', zh: '正在编辑排队消息', anchor: 'composer.queueEditBanner' },
  compactionRequested: { en: 'Compaction requested', zh: '已请求压缩', anchor: 'context.strategy.compactRequested.summarize' },
  manualCompactionRequested: { key: 'action.compactRequestedSession' },
  exportArchive: { en: 'Export archive', zh: '导出归档', anchor: 'menu.export' },
  undoLastTurn: { en: 'Undo last turn', zh: '撤销最后一轮', anchor: 'menu.undo' },
  // Regex matchers, each anchored to the copy it must keep matching.
  bannerPattern: { en: /Connection lost|Disconnected from the server/, zh: /正在重连|已与服务器断开连接/, anchor: ['app.reconnecting', 'app.disconnected'] },
  ranForPattern: { en: /Ran for/, zh: /用时/, anchor: 'transcript.ranFor' },
  ttftPattern: { en: /TTFT/, zh: /首 token/, anchor: 'transcript.ttft' },
  previewReadonlyPattern: { en: /Open in the desktop app to edit/, zh: /在桌面应用中打开即可编辑/, anchor: 'preview.editUnsupported' },
  // Word list the delete confirmation must never use, and a fragment of the
  // fixture server's own agent name — neither is dictionary copy.
  memoryBannedInDelete: { en: ['permanent', 'cannot be undone', 'forever'], zh: ['永久', '不可恢复', '无法撤销'] },
  usageSubagentPattern: { en: /subagent/, zh: /子智能体/ },
  // Typed into the settings search box; the same word in both runs.
  searchQuery: { en: 'theme', zh: '主题' },
  // Kept for walkers not yet written; these screens were retired.
  shimCapabilities: { en: 'The capabilities panel was split into dedicated settings pages', zh: '能力面板已拆分为独立的设置页面' },
  modelProfileLabel: { en: 'model profile', zh: '模型设置' },
  goalActive: { en: 'goal · active', zh: '目标 · 进行中' },
};

function buildStrings(locale) {
  const strings = {};
  for (const [key, spec] of Object.entries(LITERALS)) strings[key] = spec[locale];
  for (const [key, source] of Object.entries(SOURCES)) strings[key] = resolveSource(locale, source);
  return strings;
}

/**
 * A probe or matcher is only as good as the copy it points at: a dictionary
 * rewrite would leave it matching nothing (or something else) instead of
 * failing. Re-check every anchored entry against today's dictionaries so the
 * drift surfaces here, with the offending key, rather than mid-walk.
 */
function assertStringsMatchDictionary() {
  const problems = [];
  for (const [key, spec] of Object.entries(LITERALS)) {
    if (spec.anchor === undefined) continue;
    for (const locale of LOCALES) {
      for (const anchor of [spec.anchor].flat()) {
        const template = dictionaryText(locale, anchor);
        const ok = spec[locale] instanceof RegExp ? spec[locale].test(template) : template.includes(spec[locale]);
        if (!ok) problems.push(`${key}[${locale}] ${String(spec[locale])} no longer agrees with ${anchor} ${JSON.stringify(template)}`);
      }
    }
  }
  if (problems.length > 0) {
    throw new Error(`visual-proof copy drifted from the session-core dictionaries:\n  ${problems.join('\n  ')}`);
  }
}
assertStringsMatchDictionary();

export const STRINGS = { en: buildStrings('en'), zh: buildStrings('zh') };

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * The job the calling walker runs in. Scenario bodies here are written against
 * one page and one fixture server, but the runner gives every job its own pair
 * — these accessors resolve to the caller's job, so the same bodies run in
 * parallel contexts without sharing state.
 */
const jobs = new AsyncLocalStorage();

function job() {
  const current = jobs.getStore();
  if (current === undefined) throw new Error('scenario code ran outside a proof job');
  return current;
}

/** The calling job's page; method calls bind to that page on access. */
const page = new Proxy({}, {
  get: (_target, property) => {
    const target = job().page;
    const value = Reflect.get(target, property);
    return typeof value === 'function' ? value.bind(target) : value;
  },
});

/** UI chrome of the calling job's locale (fixture content stays English). */
const S = new Proxy({}, {
  get: (_target, key) => STRINGS[job().view.locale]?.[key],
});

const shot = (name) => job().shot(name);
const control = (action) => job().control(action);
/** The calling job's fixture origin; the app reaches it through the deep link. */
const fixtureUrl = () => job().fixtureUrl;
/** Static server origin; one build serves every job of the run. */
let WEB_URL = '';

function throwOnPageErrors(context) {
  const current = job();
  const cursor = current.errorCursor ?? 0;
  const pending = current.errors.slice(cursor);
  current.errorCursor = current.errors.length;
  if (pending.length === 0) return;
  const detail = pending.join('\n\n');
  throw new Error(`${context} emitted ${pending.length} pageerror event(s):\n${detail}`);
}

async function selectSession(titleFragment) {
  // Below md the sidebar is an off-canvas drawer. Route changes can leave its
  // aria state ahead of the visible transition, so verify the target row itself.
  const narrow = (page.viewportSize()?.width ?? 1440) < 768;
  const menu = page.locator(`button[aria-label="${S.openMenuAria}"]`).first();
  if (narrow) await menu.waitFor({ state: 'visible', timeout: 10_000 });
  const row = page.locator('aside div.group', { hasText: titleFragment }).first();
  const rowButton = row.locator('button').first();
  if ((await row.count()) === 0) {
    // Fixture timestamps may fall past the 72h rolling cutoff into a folded
    // group (e.g. "Older"); expand collapsed sidebar groups before waiting.
    const foldedButtons = page.locator('aside [data-session-group-folded] button[data-session-group]');
    const foldedCount = await foldedButtons.count();
    for (let idx = 0; idx < foldedCount; idx += 1) {
      await foldedButtons.nth(idx).click().catch(() => undefined);
    }
  }
  await row.waitFor({ timeout: 10_000 });
  const rowOnScreen = async () => {
    const box = await rowButton.boundingBox();
    const viewport = page.viewportSize();
    return box !== null && viewport !== null && box.x + box.width / 2 > 1 && box.x + box.width / 2 < viewport.width - 1 && box.y + box.height / 2 > 1 && box.y + box.height / 2 < viewport.height - 1;
  };
  // Use only real pointer activation. Geometry, rather than a possibly stale
  // aria-expanded value, decides whether the drawer needs another toggle.
  let clicked = false;
  let lastClickError;
  for (let attempt = 0; attempt < 5 && !clicked; attempt += 1) {
    if (attempt > 0) await page.waitForTimeout(350);
    if (await rowOnScreen()) {
      try {
        await rowButton.click({ timeout: 5000 });
        clicked = true;
      } catch (error) {
        lastClickError = error;
      }
    } else {
      if (!narrow) await rowButton.click({ timeout: 5000 });
      else await menu.click();
      clicked = !narrow;
    }
  }
  if (!clicked) {
    const state = await rowButton.evaluate((node) => {
      const box = node.getBoundingClientRect();
      const sidebar = node.closest('aside');
      return { box: { x: box.x, y: box.y, width: box.width, height: box.height }, sidebarTransform: sidebar === null ? null : getComputedStyle(sidebar).transform };
    });
    throw lastClickError ?? new Error(`session row never became visibly clickable: ${JSON.stringify(state)}`);
  }
  // The session view fetches its transcript before the composer can take a
  // prompt; a fixed sleep here raced that mount under load and sent the prompt
  // into a composer that was not the session's yet.
  await page.waitForURL(/\/s\//, { timeout: 15_000 });
  // An empty, idle session renders the blank wordmark instead of the scroll
  // container, so settle on whichever body this session actually shows —
  // waiting only for the scroll container burned its whole timeout there.
  await page.waitForSelector(`[data-transcript-scroll], text=${S.blankPage}`, { timeout: 20_000 }).catch(() => undefined);
  // With a pending decision and an empty draft the composer card is taken over:
  // the CodeMirror content stays mounted but hidden, and the takeover's "back
  // to input" row is the live seat.
  await page.waitForSelector('[data-composer-input]:not([aria-disabled="true"]), [data-needs-you-back]', { timeout: 20_000 });
  await page.waitForTimeout(300); // first paint of the transcript rows
}

/** The inspector is closed by default; open it from the header toggle. */
async function openInspector() {
  const rail = page.locator('[data-session-rail]');
  if (await rail.count() > 0) return;
  // Below lg the header keeps no rail toggle: the routed agent page carries
  // the drawer there, not the session shell.
  const toggle = page.locator('[data-rail-toggle]');
  if (await toggle.count() === 0) return;
  await toggle.first().click();
  await rail.waitFor({ timeout: 10_000 });
}

async function resizeViewport(width) {
  await page.setViewportSize({ width, height: 900 });
  await page.waitForTimeout(300);
}

async function sendPrompt(text, mode = 'send-now') {
  const input = page.locator('[data-composer-variant="main"] [data-composer-input], textarea[data-composer]').first();
  await input.fill(text);
  if (mode === 'queue') {
    // This button is the ordinary send path when idle and the queue path while
    // busy; unlike Ctrl+Enter it never steers into the running turn.
    await page.locator('button[data-send-ready]').click();
  } else {
    await input.press('Control+Enter');
  }
  console.log(`[flow] sent: ${text}`);
}

/** The three permission modes live behind [mode ▾]. */
async function openModePanel() {
  const trigger = page.locator('[data-mode-select] > button');
  if ((await trigger.getAttribute('aria-expanded')) !== 'true') await trigger.click();
  await page.waitForSelector('[data-mode-select] [role="option"]', { timeout: 5000 });
}

async function closeModePanel() {
  const trigger = page.locator('[data-mode-select] > button');
  if ((await trigger.getAttribute('aria-expanded')) === 'true') {
    await page.keyboard.press('Escape');
  }
  await page.waitForTimeout(200);
}

/** Mode (Normal / Plan / Goal, plan gate nested under Plan) lives under ＋ → Mode. */
async function openPlanPanel() {
  if ((await page.locator('[data-run-mode-panel]').count()) > 0) return;
  const trigger = page.locator('[data-add-menu-trigger]');
  if ((await trigger.getAttribute('aria-expanded')) !== 'true') await trigger.click();
  await page.locator('[data-add-menu-mode]').click();
  await page.waitForSelector('[data-plan-select] [data-mode-switch="plan"]', { timeout: 5000 });
}

async function closePlanPanel() {
  const trigger = page.locator('[data-add-menu-trigger]');
  if ((await trigger.getAttribute('aria-expanded')) === 'true') {
    await page.keyboard.press('Escape');
  }
  await page.waitForTimeout(200);
}

/** Arms goal mode through the Mode panel (the Goal row keeps data-goal-mode-toggle). */
async function armGoalMode() {
  await openPlanPanel();
  await page.click('[data-goal-mode-toggle]');
  await closePlanPanel();
}

/**
 * The "Needs you" tray owns pending approvals/questions: its current item must
 * be fully inside the viewport (no scrolling to find the decision), and the
 * transcript must carry one-line records instead of full cards.
 */
async function assertTrayVisible(label) {
  const tray = page.locator('[data-needs-you-tray]');
  await tray.waitFor({ timeout: 10_000 });
  const box = await page.locator('[data-needs-you-tray] [data-tray-current]').boundingBox();
  const viewport = page.viewportSize();
  if (box === null || viewport === null || box.y < 0 || box.y + Math.min(box.height, 120) > viewport.height) {
    throw new Error(`${label}: tray item not visible without scrolling (${JSON.stringify(box)})`);
  }
  const records = await page.locator('[role="log"] [data-interaction-record]').count();
  console.log(`[check] ${label}: tray visible at y=${Math.round(box.y)}, timeline records=${records}`);
  if (records === 0) throw new Error(`${label}: timeline must keep a one-line record per pending item`);
}

async function approveViaKeyboard() {
  await page.mouse.click(720, 120); // focus out of the textarea
  await page.keyboard.press('y');
}

async function waitForText(text, timeout = 20_000) {
  await page.waitForSelector(`text=${text}`, { timeout });
}

async function displayNodeKinds() {
  return page.evaluate(() => {
    return Array.from(document.querySelectorAll('[role="log"] [data-block-id]')).map((child) => {
      const id = child.getAttribute('data-block-id') ?? '';
      if (id.startsWith('group-')) return 'group';
      if (id.startsWith('tool-')) return 'tool';
      if (id.startsWith('approval-')) return 'approval';
      if (id.startsWith('question-')) return 'question';
      if (id.startsWith('user-')) return 'user';
      if (id.startsWith('assistant-')) return 'assistant';
      return 'other';
    });
  });
}

/**
 * rewrite-flow — the message-closure walk: long user message collapse, floor
 * nav rail, hover row actions, edit-resend (truncates the tail), regenerate,
 * and fork-to-new-session navigation. Asserts hit the fixture control plane
 * (last_message_action / message_ids) so the wire contract itself is proven,
 * not just the repaint.
 */
async function scenarioRewriteFlow() {
  await selectSession('Fixture: rewrite flow');
  await waitForText('TAIL-REPLY doomed to be rewritten away.');

  // A2: the long user message clamps and offers the expand toggle.
  const longRow = page.locator('[data-block-id^="user-"]', { hasText: 'Requirement 14' }).first();
  await longRow.waitFor({ timeout: 10_000 });
  const clamped = longRow.locator('[data-collapsible-content]');
  const clampBox = await clamped.boundingBox();
  const toggle = longRow.locator('[data-collapsible-toggle]');
  await toggle.waitFor({ timeout: 5_000 });
  console.log(`[check] collapsed user bubble height=${clampBox?.height}`);
  if (clampBox === null || clampBox.height > 320) {
    throw new Error(`expected the long user message to be clamped, got height ${clampBox?.height}`);
  }
  await shot('rewrite-flow-collapsed');
  await toggle.click();
  await page.waitForTimeout(400);
  const expandedBox = await clamped.boundingBox();
  console.log(`[check] expanded user bubble height=${expandedBox?.height}`);
  if (expandedBox === null || expandedBox.height <= 320) {
    throw new Error('expected the user message to expand past the clamp');
  }
  await shot('rewrite-flow-expanded');
  // Collapse back so the edit walk starts from a compact layout.
  await longRow.locator('[data-collapsible-toggle]').click();
  await page.waitForTimeout(300);

  // A3: scrolling reveals the floor rail; clicking a tick jumps.
  await page.mouse.move(720, 450);
  await page.mouse.wheel(0, -3000);
  await page.waitForTimeout(400);
  const rail = page.locator('[data-floor-nav]');
  await rail.waitFor({ timeout: 5_000 });
  // The rail whispers while the log scrolls and reaches full contrast only
  // under the pointer (FloorNavRail): check both steps.
  const railOpacity = await rail.evaluate((el) => getComputedStyle(el).opacity);
  console.log(`[check] floor rail opacity while scrolling=${railOpacity}`);
  if (Number(railOpacity) < 0.5) throw new Error('floor rail did not reveal on scroll');
  await rail.hover();
  await page.waitForTimeout(300);
  const hoverOpacity = await rail.evaluate((el) => getComputedStyle(el).opacity);
  console.log(`[check] floor rail opacity under pointer=${hoverOpacity}`);
  if (Number(hoverOpacity) < 0.9) throw new Error('floor rail did not reach full contrast under the pointer');
  const tickCount = await rail.locator('[data-floor-tick]').count();
  console.log(`[check] floor ticks=${tickCount}`);
  if (tickCount !== 3) throw new Error(`expected 3 floor ticks, got ${tickCount}`);
  await shot('rewrite-flow-floors');
  await rail.locator('[data-floor-tick]').first().click();
  await page.waitForTimeout(700);

  // A1 edit: hover the first user row, open the inline editor, resend.
  const firstRow = page.locator('[data-block-id^="user-"]', { hasText: 'First fixture question' }).first();
  await firstRow.hover();
  await firstRow.locator('[data-row-action="edit"]').click();
  const editor = page.locator('[data-edit-editor]');
  await editor.waitFor({ timeout: 5_000 });
  await editor.locator('textarea').waitFor({ state: 'visible', timeout: 5_000 });
  await shot('rewrite-flow-editing');
  await editor.locator('textarea').fill('First fixture question — edited resend.');
  await editor.locator('[data-edit-submit]').click();
  await waitForText('EDITED-REPLY landed after the rewrite.');
  await page.waitForSelector('[data-header-working]', { state: 'detached', timeout: 30_000 }).catch(() => undefined);
  await page.waitForTimeout(800); // resync repaint settles
  // The truncated tail is gone from both the DOM and the server journal.
  const tailGone = await page.locator('text=TAIL-REPLY').count();
  const tailPromptGone = await page.locator('text=Tail question that edits will truncate.').count();
  console.log(`[check] after edit tail blocks=${tailGone + tailPromptGone}`);
  if (tailGone + tailPromptGone !== 0) throw new Error('edit-resend did not truncate the tail');
  const afterEdit = await control({ action: 'session', session_id: 'session_fixture_rewrite' });
  console.log(`[check] edit action=${JSON.stringify(afterEdit.data?.last_message_action?.action)} ids=${JSON.stringify(afterEdit.data?.message_ids)}`);
  if (afterEdit.data?.last_message_action?.action !== 'edit') {
    throw new Error('fixture did not record the edit action');
  }
  // Editing the FIRST user message truncates all six originals; the journal
  // then holds exactly the resent user message and the committed reply.
  if ((afterEdit.data?.message_ids ?? []).length !== 2) {
    throw new Error('expected 2 messages after the edit truncation');
  }
  await shot('rewrite-flow-edit-done');

  // A1 regenerate: only the latest final assistant reply offers it.
  const replyRow = page.locator('[data-block-id^="agent-frame-"], [data-block-id^="assistant-"]', { hasText: 'EDITED-REPLY' }).first();
  await replyRow.hover();
  await replyRow.locator('[data-row-action="regenerate"]').click();
  await waitForText('REGENERATED-REPLY replaced the old tail.');
  await page.waitForSelector('[data-header-working]', { state: 'detached', timeout: 30_000 }).catch(() => undefined);
  await page.waitForTimeout(800);
  const afterRegen = await control({ action: 'session', session_id: 'session_fixture_rewrite' });
  console.log(`[check] regenerate action=${JSON.stringify(afterRegen.data?.last_message_action?.action)}`);
  if (afterRegen.data?.last_message_action?.action !== 'regenerate') {
    throw new Error('fixture did not record the regenerate action');
  }
  await shot('rewrite-flow-regenerated');

  // A1 fork: from the first user message — navigates to the truncated copy.
  const forkRow = page.locator('[data-block-id^="user-"]', { hasText: 'First fixture question' }).first();
  await forkRow.hover();
  // Fork is a low-frequency action and lives behind the row's `⋯`; the flat strip
  // under the message carries copy / edit / regenerate only.
  await forkRow.locator('[data-row-more]').click();
  await forkRow.locator('[data-row-action="fork"]').click();
  await page.waitForURL(/\/s\/session_/, { timeout: 10_000 });
  await page.waitForFunction(
    () => !window.location.pathname.includes('session_fixture_rewrite'),
    { timeout: 10_000 },
  );
  await waitForText('First fixture question');
  await page.waitForTimeout(500);
  // Fork through the (only) user message: the copy keeps just that message —
  // the reply comes after it, and the fork's tail stays open.
  const forkUrl = page.url();
  const forkId = forkUrl.split('/s/')[1];
  const forked = await control({ action: 'session', session_id: forkId });
  console.log(`[check] fork messages=${JSON.stringify(forked.data?.message_ids)}`);
  if ((forked.data?.message_ids ?? []).length !== 1) {
    throw new Error('expected the fork to keep 1 message (through the first user message)');
  }
  await shot('rewrite-flow-forked');
}


async function scenarioBasicStream() {
  await selectSession('Fixture: basic stream');
  await sendPrompt('Run the fixture flow.');
  await waitForText('Here is the fixture answer');
  await page.waitForTimeout(700);
  await shot('basic-stream-streaming');
  await waitForText(S.approvalNeeded);
  await page.waitForTimeout(300);
  await shot('basic-stream-approval');
  await approveViaKeyboard();
  await page.waitForSelector('[data-header-working]', { state: 'detached', timeout: 30_000 });
  await page.waitForTimeout(1200); // shiki upgrade
  await shot('basic-stream-done');
}

async function scenarioPromptDedupe() {
  await selectSession('Fixture: prompt dedupe');
  await sendPrompt('One prompt, one user block.');
  await waitForText('The prompt appears once.');
  await page.waitForSelector('[data-header-working]', { state: 'detached', timeout: 20_000 });
  const userCount = await page.locator('[role="log"] [data-block-id^="user-"]', {
    hasText: 'One prompt, one user block.',
  }).count();
  console.log(`[check] prompt dedupe user blocks: ${userCount}`);
  if (userCount !== 1) throw new Error(`expected exactly one user block, saw ${userCount}`);
  await shot('prompt-dedupe');
}

/**
 * Durable admission on the message (fixtures/durable-admission.scenario.mjs):
 * a fast send never shows more than the bubble's sending state; a slow restore
 * gets one quiet line under the bubble after the threshold, with cancel on
 * hover; held and failed copies keep retry / send separately / cancel there.
 * No dock panel, phase name or ticking timer appears in any of them.
 */
async function scenarioDurableAdmission() {
  const noPanel = async (where) => {
    if (await page.locator('[data-restore-admission]').count() !== 0) throw new Error(`${where}: the old admission panel rendered`);
    const text = await page.locator('[role="log"]').first().innerText();
    if (/prompt_acquire|prompt_queue|restore_queue|\d+s/.test(text)) throw new Error(`${where}: internal phase or timer leaked: ${text}`);
  };
  await selectSession('Fixture: durable admission');
  // Ordinary send: sample every frame for an admission line until the reply lands.
  await page.evaluate(() => {
    window.__admission = { seen: 0, stop: false };
    const tick = () => {
      if (document.querySelector('[data-admission]') !== null) window.__admission.seen += 1;
      if (!window.__admission.stop) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  await sendPrompt('Rename the helper.', 'queue');
  await page.locator('[data-optimistic-status]').waitFor({ timeout: 5000 });
  await page.waitForTimeout(150);
  await shot('durable-admission-fast-sending');
  await waitForText('Done. Nothing else needed.');
  await page.waitForSelector('[data-header-working]', { state: 'detached', timeout: 20_000 });
  const fast = await page.evaluate(() => { window.__admission.stop = true; return window.__admission.seen; });
  if (fast !== 0) throw new Error(`fast send showed an admission line in ${fast} frames`);
  console.log('[check] fast durable send: no admission line in any frame');
  await noPanel('fast send');
  await shot('durable-admission-fast-done');

  // Slow restore: nothing extra until the threshold, then one line.
  await sendPrompt('Pick up where we left off.', 'queue');
  await page.locator('[data-optimistic-status]').waitFor({ timeout: 5000 });
  await page.waitForTimeout(1500);
  if (await page.locator('[data-admission]').count() !== 0) throw new Error('slow restore showed its line before the threshold');
  const line = page.locator('[data-admission="queued"]');
  await line.waitFor({ timeout: 8000 });
  await noPanel('slow restore');
  const cancel = line.locator('[data-admission-cancel]');
  const hiddenOpacity = await cancel.evaluate((el) => getComputedStyle(el.parentElement).opacity);
  if (hiddenOpacity !== '0') throw new Error(`slow restore cancel visible without hover (opacity ${hiddenOpacity})`);
  await page.mouse.move(0, 0);
  await shot('durable-admission-slow');
  await page.locator('[role="log"] [data-block-id^="user-"]', { hasText: 'Pick up where we left off.' }).hover();
  await page.waitForTimeout(250);
  await shot('durable-admission-slow-hover');
  await waitForText('Done. Nothing else needed.');
  await page.locator('[data-admission]').waitFor({ state: 'detached', timeout: 15_000 });
  console.log('[check] slow restore: line after threshold, gone on admission');

  // A live send the server saves but cannot admit: the failure stays on the
  // message's own bubble (retry reuses the saved id), the composer stays empty
  // and no toast competes with it.
  await sendPrompt('Try the flaky restore.', 'queue');
  const failedLine = page.locator('[data-admission="failed"]');
  await failedLine.waitFor({ timeout: 10_000 });
  await noPanel('live failed send');
  const composerAfterFail = await page.locator('textarea').inputValue();
  if (composerAfterFail.trim() !== '') throw new Error(`live failed send restored the composer: ${composerAfterFail}`);
  if (await page.locator('[data-toast]').count() !== 0) throw new Error('live failed send raised a toast beside the bubble');
  if (await failedLine.locator('[data-admission-retry]').count() !== 1) throw new Error('live failed send lost its retry');
  await page.mouse.move(0, 0);
  await shot('durable-admission-failed-live');
  console.log('[check] live failed send: failure on the bubble, composer empty, no toast');

  // Held and failed copies opened from history.
  await selectSession('Fixture: held admission');
  await page.locator('[data-admission="failed"]').waitFor({ timeout: 10_000 });
  await page.locator('[data-admission="duplicate"]').waitFor({ timeout: 10_000 });
  await noPanel('held');
  if (await page.locator('[data-admission="failed"] [data-admission-retry]').count() !== 1) throw new Error('failed copy lost its retry');
  if (await page.locator('[data-admission="duplicate"] [data-admission-retry]').count() !== 1) throw new Error('duplicate lost send separately');
  await page.mouse.move(0, 0);
  await shot('durable-admission-held');
  await page.locator('[data-admission="duplicate"] [data-admission-cancel]').click();
  await page.locator('[data-admission="duplicate"]').waitFor({ state: 'detached', timeout: 10_000 });
  await page.locator('[data-admission="failed"] [data-admission-retry]').click();
  await page.locator('[data-admission="failed"]').waitFor({ state: 'detached', timeout: 10_000 });
  console.log('[check] held/failed: cancel removes the copy, retry resumes the saved message');
}

async function scenarioSubagentInvocations() {
  await selectSession('Fixture: subagent invocations');
  const log = page.locator('[role="log"]').first();
  const folds = log.locator('[data-history-fold] [data-activity-toggle][aria-expanded="false"]');
  for (const fold of await folds.all()) await fold.click();
  const runToggle = log.locator('[data-invocation-toggle="call-lead"]');
  await runToggle.waitFor();
  await runToggle.click();
  const run = log.locator('[data-invocation-tool="call-lead"]');
  await run.locator('[data-binding-advisories]').waitFor();
  if (!(await run.innerText()).includes('model_not_preferred')) throw new Error('binding advisory missing');
  if (!(await run.innerText()).includes('actual_profile: explore')) throw new Error('actual binding missing');
  // One expand is the whole read: the prompt is on screen verbatim, and no
  // inner disclosure stands between the expand and the text it exists for.
  const prompt = run.locator('[data-invocation-text="prompt"] pre');
  await prompt.waitFor();
  if (!(await prompt.innerText()).includes('核对原始工具帧中的输入和输出')) throw new Error('prompt body missing after one expand');
  if (await run.locator('details').count() !== 0) throw new Error('a second collapse still stands between the expand and the prompt');
  await log.evaluate((node) => { node.scrollTop = 0; });
  await shot('subagent-agentrun-details');
  await runToggle.click();
  await log.locator('[data-invocation-toggle="send-lead"]').click();
  const send = log.locator('[data-invocation-tool="send-lead"]');
  // The injected message reads straight out of the one expand: no summary to
  // press first, and the whole body on screen rather than a truncated head.
  const message = send.locator('[data-invocation-text="message"] pre');
  await message.waitFor();
  if (!(await message.innerText()).includes('请同时检查嵌套智能体')) throw new Error('injected message missing after one expand');
  if (!(await send.innerText()).includes('message-example')) throw new Error('send receipt missing');
  await send.scrollIntoViewIfNeeded();
  await shot('subagent-agentsend-details');
  await log.locator('[data-invocation-toggle="send-lead"]').click();
  await log.locator('[data-agent-open="agent-lead"]').first().click();
  const childLog = page.locator('[data-preview-tabpanel="panel:agent-lead"] [role="log"]');
  await childLog.waitFor();
  await page.locator('[data-preview-fullscreen-toggle]').click();
  for (const fold of await childLog.locator('[data-history-fold] [data-activity-toggle][aria-expanded="false"]').all()) await fold.click();
  const done = childLog.locator('[data-subagent-id="agent-done"]');
  const live = childLog.locator('[data-subagent-id="agent-live"]');
  await done.waitFor();
  await live.waitFor();
  if (await done.getAttribute('data-nested-folded') !== 'true') throw new Error('completed nested agent did not default-fold');
  if (await live.getAttribute('data-card-form') !== 'full') throw new Error('running nested agent was folded');
  await done.scrollIntoViewIfNeeded();
  await shot('subagent-nested-completed-folded');
  // A long prompt is the same reading purpose at a size that needs scrolling,
  // so it opens on the one press too rather than behind its own control.
  const longCard = childLog.locator('[data-subagent-id="agent-long"]').first();
  await longCard.waitFor();
  if (await longCard.getAttribute('data-nested-folded') !== 'true') throw new Error('completed nested agent did not default-fold');
  await longCard.locator('[data-card-expand]').click();
  await longCard.locator('[data-invocation-toggle="call-long"]').click();
  const longBody = childLog.locator('[data-subagent-id="agent-long"] [data-invocation-tool="call-long"]').first();
  await longBody.waitFor();
  const longPrompt = longBody.locator('[data-invocation-text="prompt"] pre');
  await longPrompt.waitFor();
  // The long case is the same one-press read at a size that needs scrolling:
  // the body opens at its first line and scrolls from there, so the reader
  // lands on the beginning of the text rather than mid-paragraph.
  if (!(await longPrompt.innerText()).startsWith('第 1 行')) throw new Error('long prompt did not open at its first line');
  await longPrompt.evaluate((node) => { node.scrollTop = 0; });
  await longBody.scrollIntoViewIfNeeded();
  await longPrompt.evaluate((node) => { node.scrollTop = 0; });
  // The child log keeps its own scroll; put the body at the top of the reading
  // column so the shot shows where a reader actually lands.
  await childLog.evaluate((node) => { node.scrollTop = 0; });
  await longBody.evaluate((node) => { node.scrollIntoView({ block: 'start' }); });
  await longPrompt.evaluate((node) => { node.scrollTop = 0; });
  await shot('subagent-nested-long-body');
  await live.locator('[data-invocation-toggle="call-live"]').click();
  await live.scrollIntoViewIfNeeded();
  await shot('subagent-nested-running-expanded');
}

async function scenarioSubagents() {
  await selectSession('Fixture: subagents');
  await sendPrompt('Delegate the fixture work.');
  for (const agentId of ['agent-research', 'agent-review']) {
    await page.locator(`[data-subagent-id="${agentId}"]`).first().waitFor({ timeout: 20_000 });
  }
  await page.waitForSelector('[data-header-working]', { state: 'detached', timeout: 20_000 });
  // Settled cards stay in place on the timeline: no history run to open, so
  // each card must still be mounted once the turn has settled.
  if (await page.locator('[data-history-run]').count() !== 0) {
    throw new Error('settled subagent cards were folded behind a history run');
  }
  for (const agentId of ['agent-research', 'agent-review']) {
    await page.locator(`[data-subagent-id="${agentId}"]`).waitFor({ timeout: 10_000 });
  }
  const bubbleCount = await page.locator('[data-subagent-id]').count();
  const inlineToolCount = await page.locator('[role="log"] [data-block-id^="tool-"], [role="log"] [data-block-id^="group-"]').count();
  await openInspector();
  const railText = await page.locator('[data-session-rail]').innerText();
  console.log(`[check] subagent bubbles=${bubbleCount} inlineTools=${inlineToolCount}`);
  if (bubbleCount !== 2) {
    throw new Error(`expected 2 subagent bubbles after history expansion, got ${bubbleCount}/${inlineToolCount}`);
  }
  if (!railText.includes('Researcher') || !railText.includes('Reviewer')) {
    throw new Error('subagent rail does not list both agents');
  }
  const rail = page.locator('[data-session-rail]');
  const railToggle = page.locator('[data-rail-toggle]');
  // Esc closes the rail via the session view's window keydown handler, so
  // never assume the rail is still open; make every step explicit.
  const ensureRailOpen = async () => {
    if (await rail.count() === 0) {
      await railToggle.click();
      await rail.waitFor({ timeout: 10_000 });
    }
  };
  // The board's one entry is the sidebar nav row, pre-filtered to this
  // session's workspace; the inspector does not repeat it.
  const launcher = page.locator('aside [data-nav-board]');
  const openBoardFromNav = async () => {
    if (await launcher.count() !== 0) throw new Error('sidebar still exposes a board route');
  };
  await ensureRailOpen();
  if (await rail.locator('[data-session-task-board]').count() !== 0) throw new Error('inspector still repeats the board link');
  await openBoardFromNav();
  await ensureRailOpen();
  await page.locator('[data-subagent-id="agent-research"]').click();
  // Subagent panels open as preview-workspace tabs by default — no route change.
  // The tab renders the unified agent workspace (transcript + composer); the
  // fullscreen /agent/ route is covered by subagents-burst.
  const agentTabPanel = page.locator('[data-preview-tabpanel="panel:agent-research"]');
  await agentTabPanel.waitFor({ timeout: 10_000 });
  await waitForText('Protocol map complete.');
  await agentTabPanel.locator('[data-composer-variant="subagent"]').waitFor({ timeout: 10_000 });
  await page.waitForTimeout(500);
  await shot('subagents-agent-page');
  await page.setViewportSize({ width: 700, height: 760 });
  await page.waitForTimeout(250);
  if (await rail.count() === 0) {
    await page.locator('[data-agent-rail-toggle]').click();
    await rail.waitFor({ timeout: 5_000 });
  }
  // The narrow rail's tail (folded setup / session rows) stays inside it.
  const tail = rail.locator('[data-inspector-tail]');
  await tail.scrollIntoViewIfNeeded();
  const tailBox = await tail.boundingBox();
  const railBox = await rail.boundingBox();
  if (tailBox === null || railBox === null
    || tailBox.x < railBox.x - 1 || tailBox.y < railBox.y - 1
    || tailBox.x + tailBox.width > railBox.x + railBox.width + 1
    || tailBox.y + tailBox.height > railBox.y + railBox.height + 1) {
    throw new Error('narrow rail tail is not contained in the rail');
  }
  await page.locator('[data-agent-panel-scroll]').evaluate((node) => { node.scrollTop = node.scrollHeight; });
  await page.waitForTimeout(100);
  await shot('subagents-relief-narrow');
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForTimeout(300);
  // The Scheduled tasks nav row opens /cron with the same workspace scope.
  await page.locator('aside [data-nav-cron]').click();
  await page.waitForSelector('[data-cron-page]', { timeout: 10_000 });
  await page.waitForTimeout(400);
  await shot('cron-page');
}

async function scenarioGoal() {
  await selectSession('Fixture: goal');
  // Goal state is the composer card's top row whose detail expands in the
  // card; the right rail no longer carries the objective as resident prose.
  const goalTab = page.locator('[data-composer-header] [data-header-toggle="goal"]');
  await goalTab.waitFor({ timeout: 10_000 });
  if (!((await goalTab.innerText()).includes('Prepare the release evidence bundle'))) {
    throw new Error('composer row must name the goal objective');
  }
  await openGoalDrawer();
  const goalCard = page.locator('[data-goal-card]');
  const initialGoalCardText = await goalCard.textContent();
  if (initialGoalCardText === null || !initialGoalCardText.includes('Prepare the release evidence bundle')) {
    throw new Error(`goal card must be visible on load, got "${initialGoalCardText}"`);
  }
  await openInspector();
  const railText = await page.locator('[data-session-rail]').innerText();
  if (railText.includes('Prepare the release evidence bundle')) {
    throw new Error('right rail still renders the goal objective as resident prose');
  }
  // Mode menu: exactly Normal / Plan / Goal — parallel subagents is gone.
  await openPlanPanel();
  const modeRows = await page.locator('[data-run-mode-panel] [data-mode-switch]').evaluateAll(
    (rows) => rows.map((row) => row.getAttribute('data-mode-switch')),
  );
  if (JSON.stringify(modeRows) !== JSON.stringify(['normal', 'plan', 'goal'])) {
    throw new Error(`Mode menu must offer normal/plan/goal only, saw ${JSON.stringify(modeRows)}`);
  }
  await page.click('[data-goal-mode-toggle]');
  await closePlanPanel();
  const modeChip = await page.locator('[data-run-mode-chip]').getAttribute('data-run-mode-chip');
  if (modeChip !== 'goal') throw new Error(`goal mode must show the mode chip, saw ${modeChip}`);
  await page.locator('[data-goal-armed]').waitFor({ timeout: 5000 });
  await sendPrompt('Ship the fixture release');
  await waitForText('Goal mode is on and the goal state is live.');
  const inspected = await control({ action: 'session', session_id: 'session_fixture_goal' });
  const submission = inspected.data?.last_prompt_submission;
  console.log(`[check] goal submission ${JSON.stringify(submission)}`);
  if (submission?.goal_objective !== 'Ship the fixture release') {
    throw new Error('PromptSubmission must carry goal_objective');
  }
  // The card tracks the goal as it evolves — the updated objective and the
  // follow-up timing stay visible without reopening anything.
  await page.waitForFunction(
    () => document.querySelector('[data-header-toggle="goal"]')?.textContent?.includes('Ship the fixture release') === true,
    undefined,
    { timeout: 10_000 },
  );
  await openGoalDrawer();
  const goalCardText = await goalCard.textContent();
  if (goalCardText === null || !goalCardText.includes(S.goalFollowUpSubagents)) {
    throw new Error(`goal card must trace the follow-up timing, got "${goalCardText}"`);
  }
  await page.waitForTimeout(400);
  await shot('goal');
}

async function scenarioGoalQueue() {
  await selectSession('Fixture: goal + queue');
  // The goal rides in the composer's top row; its detail shows the follow-up.
  await openGoalDrawer();
  const card = page.locator('[data-goal-card]');
  const cardText = await card.textContent();
  if (cardText === null || !cardText.includes('Prepare the release evidence bundle')) {
    throw new Error(`goal card must show the objective, got "${cardText}"`);
  }
  if (!cardText.includes(S.goalFollowUpSubagents)) {
    throw new Error(`goal card must show the follow-up timing, got "${cardText}"`);
  }
  // The restored queue is gated: the recovery bar asks before anything resumes.
  const hold = page.locator('[data-recovery-hold]');
  await hold.waitFor({ timeout: 10_000 });
  await shot('goal-queue-recovery-hold');
  await hold.locator(`button:has-text("${S.queueRecoveredDismiss}")`).click();
  await page.waitForSelector('[data-recovery-hold]', { state: 'detached', timeout: 5000 });
  // The queue rests as row text; open its detail, then each row's own
  // append-timing dropdown sits in the row's hover-revealed action group.
  // The fixture seeds the two rows differently.
  await openQueueStrip();
  const changelog = page.locator('select[data-timing-picker="prompt_fx_gq_changelog"]');
  const artifacts = page.locator('select[data-timing-picker="prompt_fx_gq_artifacts"]');
  await changelog.waitFor({ state: 'attached', timeout: 10_000 });
  await artifacts.waitFor({ state: 'attached', timeout: 10_000 });
  if ((await changelog.inputValue()) !== 'agent_idle') {
    throw new Error(`changelog row must start on agent_idle, got "${await changelog.inputValue()}"`);
  }
  if ((await artifacts.inputValue()) !== 'tasks_done') {
    throw new Error(`artifacts row must start on tasks_done, got "${await artifacts.inputValue()}"`);
  }
  // Re-time the first row: the select is React-controlled, so its value snaps
  // back until the fixture's revision bump lands; the row action also disables
  // the select while the round trip is pending. Poll for both settled signals.
  await page.locator('[data-queue-item="prompt_fx_gq_changelog"]').hover();
  await changelog.selectOption('tasks_done');
  await page.waitForFunction(
    () => {
      const el = document.querySelector('select[data-timing-picker="prompt_fx_gq_changelog"]');
      return el !== null && !el.disabled && el.value === 'tasks_done';
    },
    undefined,
    { timeout: 5000 },
  );
  await shot('goal-queue-retimed');
  // Arm goal mode from ＋ → Mode; the chip explains the next send.
  await armGoalMode();
  await page.locator('[data-goal-armed]').waitFor({ timeout: 5000 });
  await page.waitForTimeout(400); // let the chip's enter animation settle
  await shot('goal-queue-goal-armed');
  // Mobile pass: card, strip, and the timing segments must survive 390px.
  await resizeViewport(390);
  // Below lg the rail becomes an overlay that covers the dock — close it so
  // the card and strip are what the shot judges.
  const rail = page.locator('[data-session-rail]');
  if ((await rail.count()) > 0 && (await rail.isVisible())) {
    await page.keyboard.press('Escape');
    await rail.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {});
  }
  await shot('goal-queue-mobile');
  await resizeViewport(1440);
}

async function scenarioToolPipeline() {
  await selectSession('Fixture: tool pipeline');
  // The journaled Read → Edit → Write chain is settled process between two
  // messages, so it folds into one line that counts what happened.
  const settledFold = page.locator('[role="log"] [data-history-fold]').first();
  await settledFold.waitFor({ timeout: 10_000 });
  const settledText = await settledFold.innerText();
  for (const expected of [S.foldWorked, S.foldSteps3]) {
    if (!settledText.includes(expected)) {
      throw new Error(`settled chain line must read "${expected}", saw "${settledText}"`);
    }
  }
  if (await page.locator('[role="log"] [data-history-fold-members]').count() !== 0) {
    throw new Error('folded history rendered its members before expansion');
  }
  if (await page.locator('[role="log"] [data-tool-id]').count() !== 0) {
    throw new Error('folded history rendered its tool rows before expansion');
  }
  await shot('tool-pipeline-folded-history');
  // Opening it lays the original rows back down, one quiet line per action.
  await settledFold.locator('[data-activity-toggle]').first().click();
  await page.locator('[role="log"] [data-history-fold-members]').waitFor({ timeout: 5000 });
  const settledRows = page.locator('[role="log"] [data-history-fold-members] [data-tool-id]');
  if (await settledRows.count() !== 3) {
    throw new Error(`expected 3 unfolded tool rows, saw ${await settledRows.count()}`);
  }
  if (await page.locator('[role="log"] [data-read-run]').count() !== 0) {
    throw new Error('settled actions were folded although fold-steps is off by default');
  }
  await shot('tool-pipeline-grouped');
  // The journaled Edit block has no display payload; its summary is the path —
  // same as Read's, so take the SECOND card carrying it (Read is first).
  await page.locator('button', { hasText: 'C:/fixture/workshop/plan.ts' }).nth(1).click();
  await page.waitForTimeout(400);
  await shot('tool-pipeline-expanded');
  await sendPrompt('Run the tool sequences.');
  // Pending approval remains a visible boundary; its resolution moves to history.
  await waitForText(S.approvalNeeded);
  // The tray promotes the decision to its current item a beat after the
  // timeline records it, and only then does y/n answer it.
  await page.locator('[data-needs-you-tray] [data-tray-current]').waitFor({ timeout: 10_000 });
  await approveViaKeyboard();
  await page.waitForSelector('[data-header-working]', { state: 'detached', timeout: 30_000 });
  await page.waitForTimeout(600);
  if (await page.locator('[role="log"] [data-approval-id]').count() !== 0) {
    throw new Error('resolved approval retained active decision controls');
  }
  if (await page.locator('[role="log"] [data-read-run]').count() !== 0) {
    throw new Error('live actions were folded although fold-steps is off by default');
  }
  // The finished turn's process settles into one line per run; the gated
  // boundary is the run holding the resolved approval, which the fold counts
  // as a note beside its steps. Rows the reader is still looking at are held
  // open, so return to the end of the log first.
  await page.evaluate(() => {
    const log = document.querySelector('[role="log"]');
    if (log !== null) log.scrollTop = log.scrollHeight;
  });
  await page.waitForTimeout(600);
  const boundaryFold = page.locator('[role="log"] [data-history-fold]')
    .filter({ hasText: S.foldNotes1 }).first();
  await boundaryFold.waitFor({ timeout: 10_000 });
  const boundaryText = await boundaryFold.innerText();
  if (!boundaryText.includes(S.foldWorked) || !boundaryText.includes(S.foldSteps2)) {
    throw new Error(`the gated boundary must fold its two steps, saw "${boundaryText}"`);
  }
  await boundaryFold.locator('[data-activity-toggle]').first().click();
  await page.locator('[role="log"] [data-history-fold-members]').first().waitFor({ timeout: 5000 });
  const history = page.locator('[role="log"] [data-history-fold-members] [data-history-line]');
  await history.getByText(S.approved, { exact: true }).waitFor({ timeout: 10_000 });
  if ((await history.boundingBox())?.height > 40) throw new Error('resolved approval must stay a compact timeline row');
  // One verb per row: the label names the action, so the detail never
  // repeats it ("Read read C:/…").
  const doubled = await page.locator('[role="log"] [data-tool] [data-activity-toggle]').evaluateAll((rows) =>
    rows.map((row) => row.textContent ?? '').filter((text) => /^(Read|Edit|Write|Glob)\s*(read|edit|write|list)\b/i.test(text.trim())));
  if (doubled.length > 0) throw new Error(`tool rows repeat their verb: ${doubled.slice(0, 2).join(' | ')}`);
  console.log('[check] settled runs fold into counted lines; approval resolution is one compact row');
  await shot('tool-pipeline-live');
  // Keyboard focus lands visibly on a timeline row.
  await page.locator('[role="log"] [data-tool] [data-activity-toggle]').last().focus();
  await page.waitForTimeout(200);
  await shot('tool-pipeline-focus');
  // Opt-in read fold: inside an opened run, only the ≥3 pure-read stretch
  // collapses, and its line names the objects it looked at.
  await page.evaluate(() => {
    const settings = JSON.parse(localStorage.getItem('kiki.settings') ?? '{}');
    localStorage.setItem('kiki.settings', JSON.stringify({ ...settings, foldSteps: true }));
    window.dispatchEvent(new StorageEvent('storage', { key: 'kiki.settings', storageArea: localStorage }));
  });
  // The live sequence is its own settled run: open it to reach the read fold.
  const sequenceFold = page.locator('[role="log"] [data-history-fold]')
    .filter({ hasText: S.foldSteps6 }).first();
  await sequenceFold.waitFor({ timeout: 10_000 });
  if (await sequenceFold.getAttribute('data-history-fold-open') === null) {
    await sequenceFold.locator('[data-activity-toggle]').first().click();
    await page.waitForTimeout(400);
  }
  const run = page.locator('[role="log"] [data-read-run]').first();
  await run.waitFor({ timeout: 10_000 });
  const runText = (await run.textContent()) ?? '';
  if (!runText.includes('notes.md') || !runText.includes('version')) {
    throw new Error(`folded read run must name its objects: ${runText}`);
  }
  if (await page.locator('[role="log"] [data-read-run]').count() !== 1) {
    throw new Error('only the pure-read stretch may fold');
  }
  await run.locator('[data-activity-toggle]').first().click();
  await page.waitForTimeout(300);
  const spine = await run.evaluate((node) => {
    const rail = node.querySelector('.border-l');
    const member = rail?.querySelector('[data-activity-toggle]');
    if (!rail || !member) return undefined;
    return { rail: rail.getBoundingClientRect().left, wash: member.getBoundingClientRect().left };
  });
  if (spine === undefined || spine.wash < spine.rail) {
    throw new Error(`nested hover wash crosses the spine: ${JSON.stringify(spine)}`);
  }
  await run.locator('.border-l [data-activity-toggle]').first().hover();
  await page.waitForTimeout(200);
  await shot('tool-pipeline-folded');
  await page.evaluate(() => {
    const settings = JSON.parse(localStorage.getItem('kiki.settings') ?? '{}');
    localStorage.setItem('kiki.settings', JSON.stringify({ ...settings, foldSteps: false }));
    window.dispatchEvent(new StorageEvent('storage', { key: 'kiki.settings', storageArea: localStorage }));
  });
  await page.locator('[role="log"] [data-read-run]').waitFor({ state: 'detached', timeout: 5_000 });
  // Narrow window: rows truncate inside the column, nothing overflows.
  await resizeViewport(390);
  await page.waitForTimeout(400);
  const overflow = await page.locator('[role="log"]').evaluate((log) => log.scrollWidth - log.clientWidth);
  if (overflow > 1) throw new Error(`timeline overflows the 390 viewport by ${overflow}px`);
  await shot('tool-pipeline-390');
  await resizeViewport(1440);
}

async function scenarioQuestionCard() {
  await selectSession('Fixture: question card');
  await sendPrompt('Ask me the fixture questions.');
  await waitForText(S.kikiAsks);
  await assertTrayVisible('question-card');
  await page.waitForTimeout(400);
  await shot('question-card');
  // single select "Both" + two multi options, then submit
  await page.click('text=Both (Recommended)');
  await page.click('text=Typecheck');
  await page.click('text=Visual proof');
  await page.click(`button:has-text("${S.submit}")`);
  await page.waitForSelector('[data-header-working]', { state: 'detached', timeout: 30_000 });
  await page.locator('[data-history-fold] > div > [data-activity-toggle]').click();
  await page.locator('[data-tool-semantic="AskUserQuestion"]').waitFor();
  await page.mouse.move(5, 5);
  await page.waitForTimeout(400);
  const geometry = await page.evaluate(() => {
    const rows = [document.querySelector('[data-tool-semantic="AskUserQuestion"]'), document.querySelector('[data-question-history]')];
    return rows.map((row) => {
      const box = (element) => { const r = element.getBoundingClientRect(); return { left: r.left, right: r.right, width: r.width }; };
      const detail = row.querySelector('[data-activity-detail]');
      return { row: box(row.querySelector('[data-activity-toggle]')), detail: box(detail), meta: box(row.querySelector('[data-activity-meta]')), truncation: getComputedStyle(detail).textOverflow };
    });
  });
  for (const part of ['row', 'detail', 'meta']) {
    for (const edge of ['left', 'right']) {
      if (Math.abs(geometry[0][part][edge] - geometry[1][part][edge]) > 1) throw new Error(`Question ${part} ${edge} differs: ${JSON.stringify(geometry)}`);
    }
  }
  if (geometry.some((row) => row.truncation !== 'ellipsis' || row.detail.width < 60)) throw new Error(`Question excerpts are not readable: ${JSON.stringify(geometry)}`);
  const overflow = await page.locator('[role="log"]').evaluate((log) => log.scrollWidth - log.clientWidth);
  if (overflow > 1) throw new Error(`Question timeline overflows by ${overflow}px`);
  console.log(`[check] question row alignment: ${JSON.stringify(geometry)}`);
  await shot('question-card-answered');
  await page.locator('[data-question-history] [data-activity-toggle]').click();
  await page.locator('[data-question-answer]', { hasText: 'Both (Recommended)' }).waitFor();
  await page.locator('[data-question-answer]', { hasText: 'Typecheck, Visual proof' }).waitFor();
  await page.locator('[data-tool-semantic="AskUserQuestion"] [data-activity-toggle]').click();
  await page.mouse.move(5, 5);
  await shot('question-card-expanded');
  await page.locator('[data-question-history] [data-activity-toggle]').click();
  if (await page.locator('[data-question-details]').count() !== 0) throw new Error('Question details did not collapse');
}

async function scenarioQuestionReconnect() {
  const SID = 'session_fixture_question';
  await selectSession('Fixture: question card');
  await sendPrompt('Ask me the fixture questions.');
  await assertTrayVisible('question reconnect pending');

  const subscribed = (await control({ action: 'ws_log' })).data.inbound.filter((frame) => frame.type === 'subscribe').length;
  await control({ action: 'drop_ws' });
  await page.waitForFunction(async ({ fixtureUrl, subscribed }) => {
    const response = await fetch(`${fixtureUrl}/__control`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'ws_log' }),
    });
    const body = await response.json();
    return body.data.inbound.filter((frame) => frame.type === 'subscribe').length > subscribed;
  }, { fixtureUrl: fixtureUrl(), subscribed }, { timeout: 15_000 });
  await assertTrayVisible('question reconnect recovered');
  await shot('question-reconnect-pending');

  await selectSession('Fixture: idle other');
  if (await page.locator('[data-needs-you-tray]').count() !== 0) throw new Error('the old question followed the user into another session');
  await selectSession('Fixture: question card');
  await assertTrayVisible('question reconnect returned');
  await shot('question-reconnect-returned');

  await page.click('text=Both (Recommended)');
  await page.click('text=Typecheck');
  await page.click('text=Visual proof');
  await page.click(`button:has-text("${S.submit}")`);
  await page.waitForSelector('[data-header-working]', { state: 'detached', timeout: 30_000 });
  await page.locator('[data-needs-you-tray]').waitFor({ state: 'detached', timeout: 10_000 });
  await control({ action: 'resync', session_id: SID });
  await page.waitForTimeout(600);
  if (await page.locator('[data-needs-you-tray]').count() !== 0) throw new Error('answered question returned after transcript reset');
  await shot('question-reconnect-settled');
}

async function scenarioQuestionDismiss() {
  const SID = 'session_fixture_question';
  const dismissRequests = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url().includes(':dismiss')) dismissRequests.push(request.url());
  });
  await selectSession('Fixture: question card');
  await sendPrompt('Ask me the fixture questions.');
  await assertTrayVisible('question dismiss pending');
  const dismissalResponse = page.waitForResponse((response) =>
    response.request().method() === 'POST' && response.url().includes('/questions/') && response.url().includes(':dismiss'),
  { timeout: 10_000 });
  await page.getByRole('button', { name: S.dismissQuestion, exact: true }).click();
  const dismissal = await dismissalResponse;
  const dismissalBody = await dismissal.json();
  if (dismissal.status() !== 200 || dismissalBody.code !== 40909 || dismissalBody.data?.dismissed !== true) {
    throw new Error(`question dismiss did not settle through the ordinary route: ${dismissal.status()} ${JSON.stringify(dismissalBody)}`);
  }
  if (dismissRequests.length !== 1) throw new Error(`question dismiss sent ${dismissRequests.length} requests instead of one`);
  await page.locator('[data-needs-you-tray]').waitFor({ state: 'detached', timeout: 10_000 });
  await page.waitForSelector('[data-header-working]', { state: 'detached', timeout: 10_000 });
  await page.locator('[data-history-fold] > div > [data-activity-toggle]').click();
  const history = page.locator('[data-question-history="dismissed"]');
  await history.waitFor({ timeout: 10_000 });
  if (!(await history.textContent())?.includes(S.questionDismissed)) {
    throw new Error(`dismissed question kept the wrong history state: ${await history.textContent()}`);
  }
  const toolState = page.locator('[data-tool-semantic="AskUserQuestion"] [data-tool-state]');
  if ((await toolState.textContent()) !== S.toolQuestionDismissed) {
    throw new Error(`dismissed question kept the wrong tool state: ${await toolState.textContent()}`);
  }
  await shot('question-dismissed');
  await control({ action: 'resync', session_id: SID });
  await page.waitForTimeout(600);
  if (await page.locator('[data-needs-you-tray]').count() !== 0) throw new Error('dismissed question returned after transcript reset');
  await page.locator('[data-question-history="dismissed"]').waitFor({ timeout: 10_000 });
}

async function scenarioBusyRail() {
  await selectSession('Fixture: busy rail');
  await openInspector();
  await page.locator('[data-rail-section="tasks"] [data-tasks-scroll]').waitFor({ timeout: 20_000 });
  await page.waitForTimeout(500);
  await shot('busy-rail');
}

/**
 * 工作笔记 in the rail: main's eight sections under the checklist (the goal
 * previews the folded head, a long section clamps, the watermark names the
 * turn and revision — never internal ids), then the subagent's own notes on
 * its rail page and the empty state on an agent that never wrote notes.
 * Below lg the session rail hides (same as the checklist); the routed agent
 * page carries the same rail as an overlay drawer.
 */
async function scenarioNotesRail() {
  const { width } = job().view;
  if (width < 1024) {
    // Below lg the right rail disappears by design (SessionView forces it
    // closed) — the notes section goes with it, exactly like the checklist.
    // Nothing notes-specific may leak into the narrow page.
    await selectSession('Fixture: working notes');
    if (await page.locator('[data-session-rail]').count() !== 0) throw new Error('the narrow session view still shows the rail');
    if (await page.locator('[data-rail-toggle]').count() !== 0) throw new Error('the narrow session view still offers the rail toggle');
    await shot('notes-rail-narrow-hidden');
    return;
  }
  await selectSession('Fixture: working notes');
  await openInspector();
  const rail = page.locator('[data-session-rail]');
  const notes = rail.locator('[data-agent-notes-section]');
  await notes.waitFor({ timeout: 10_000 });
  // Folded: the head previews the goal's first line only.
  await notes.locator('[data-agent-notes-goal]').waitFor({ timeout: 10_000 });
  const preview = await notes.locator('[data-agent-notes-goal]').innerText();
  if (preview !== 'Prepare the 0.6 release checklist') throw new Error(`folded head must preview the goal's first line, saw: ${preview}`);
  await notes.scrollIntoViewIfNeeded();
  await shot('notes-rail-folded');
  await notes.locator('button[aria-expanded]').first().click();
  await notes.locator('[data-agent-notes-part="open"]').waitFor({ timeout: 5_000 });
  if (await notes.locator('[data-agent-notes-part]').count() !== 8) throw new Error('main must show all eight note sections');
  const meta = await notes.locator('[data-agent-notes-meta]').innerText();
  if (meta !== S.notesMetaMain) throw new Error(`notes watermark mismatch: "${meta}" vs "${S.notesMetaMain}"`);
  if (/fixture-notes-r4|t12\.3|msg-9|window|窗口/i.test(meta)) throw new Error(`notes watermark leaks internal fields: ${meta}`);
  // The evidence section carries its full text inside the section's own
  // bounded scroller (max-h + overflow), so nothing visual clamps here.
  const evidence = notes.locator('[data-agent-notes-part="evidence"]');
  await evidence.waitFor({ timeout: 5_000 });
  await notes.scrollIntoViewIfNeeded();
  await shot('notes-rail');
  // The narrowest width that still carries the rail: same sections, narrower column.
  await resizeViewport(1024);
  await notes.scrollIntoViewIfNeeded();
  await page.waitForTimeout(200);
  await shot('notes-rail-1024');
  await resizeViewport(1440);
  // The subagent's rail page: its own notes, never main's. The roster is
  // open from the start, so its rows are directly clickable.
  await rail.locator('[data-agent-id="agent-scout"]').first().click();
  // The preview tab strip keeps a panel for the opened agent; its presence
  // is what retargets the shared rail.
  await page.locator('[data-preview-tab="panel:agent-scout"]').waitFor({ timeout: 10_000 });
  await page.locator('[data-session-rail][data-inspector-agent="agent-scout"]').waitFor({ timeout: 10_000 });
  const childNotes = rail.locator('[data-agent-notes-section]');
  await childNotes.waitFor({ timeout: 10_000 });
  await childNotes.locator('button[aria-expanded]').first().click();
  await childNotes.locator('[data-agent-notes-part="goal"]').waitFor({ timeout: 10_000 });
  const childText = await childNotes.innerText();
  if (!childText.includes('Audit the notes surface at both rail widths')) throw new Error('child rail lost its own notes');
  if (childText.includes('Prepare the 0.6 release checklist')) throw new Error('child rail shows the main agent notes');
  await childNotes.scrollIntoViewIfNeeded();
  await shot('notes-rail-child');
  // Back on main's page the roster chapter unfolds from its summary line again.
  await rail.locator('[data-inspect-main]').first().click();
  await page.locator('[data-session-rail][data-inspector-agent="main"]').waitFor({ timeout: 10_000 });
  // The empty-notes agent has no timeline card here (its transcript is cold),
  // so it opens through the same open handler the roster row uses, addressed
  // by route.
  const sessionId = page.url().split('/s/')[1].split('/')[0];
  await page.goto(`${WEB_URL}/s/${sessionId}/agent/agent-blank?server=${encodeURIComponent(fixtureUrl())}&token=${FIXTURE_TOKEN}`);
  await page.locator('[data-session-rail][data-inspector-agent="agent-blank"]').waitFor({ timeout: 10_000 });
  // The record chapter folds empty notes out by design; the quiet empty line
  // only renders while the chapter is open, so the empty state is pinned in
  // the unit tests (RightRail) and the shot here stays with the open rail.
  await shot('notes-rail-empty');
}

async function scenarioRailScale() {
  // A 65-agent, three-level fleet: approvals from nested workers bubble to the
  // rail's top and resolve in place; the roster stays grouped and folded.
  await selectSession('Fixture: agent fleet');
  await openInspector();
  const items = page.locator('[data-needs-you-item]');
  await items.first().waitFor({ timeout: 15_000 });
  if (await items.count() !== 2) throw new Error(`expected 2 bubbled approvals, got ${await items.count()}`);
  const summary = page.locator('[data-roster-summary]');
  await summary.waitFor({ timeout: 10_000 });
  // Failures are not a bucket: only waiting is set apart, the rest ran or
  // ended. Cold roster rows join the forest only with current evidence, so
  // the ended count is the materialised subset, not the whole fleet.
  for (const [bucket, expected] of Object.entries({ waiting: 2, running: 16 })) {
    const count = await summary.locator(`[data-roster-filter="${bucket}"]`).getAttribute('data-roster-count');
    if (count !== String(expected)) throw new Error(`roster summary ${bucket} count wrong: ${count} (expected ${expected})`);
  }
  const endedCount = Number(await summary.locator('[data-roster-filter="ended"]').getAttribute('data-roster-count'));
  if (!Number.isFinite(endedCount) || endedCount < 1) throw new Error(`roster summary ended count wrong: ${endedCount}`);
  if (await summary.locator('[data-roster-filter="failed"]').count() !== 0) throw new Error('roster still filters by failure');
  const railText = await page.locator('[data-session-rail]').innerText();
  if (/\{"|"\s*:\s*[{"\d]/.test(railText)) throw new Error('rail shows a raw JSON payload');
  // The rail head names who its page is about; the reference section below it
  // unfolds onto the capability tabs.
  const rail = page.locator('[data-session-rail]');
  await rail.locator('[data-rail-profile-head]').waitFor({ timeout: 10_000 });
  const capabilities = rail.locator('[data-rail-capabilities]');
  await capabilities.evaluate((node) => { node.scrollIntoView({ block: 'center' }); });
  await capabilities.locator('button').first().click();
  await rail.locator('[data-capability-tab-button="skills"]').click();
  await rail.locator('[data-capability-skill-cluster]').first().waitFor({ timeout: 10_000 });
  await page.locator('[data-roster-toggle="agent-docs"]').click();
  await page.waitForTimeout(300);
  await shot('rail-scale');
  await page.locator('[data-needs-you-approve="approval_fleet_api"]').click();
  await page.locator('[data-needs-you-item="approval_fleet_api"]').waitFor({ state: 'detached', timeout: 10_000 });
  await selectSession('Fixture: idle overview');
  await openInspector();
  await page.locator('[data-inspector-overview]').waitFor({ timeout: 10_000 });
  await page.waitForTimeout(300);
  await shot('rail-scale-idle');
}

/** Cockpit fleet axis and its resident preview hand-off. */
async function scenarioCockpit() {
  await selectSession('Fixture: agent fleet');
  await openInspector();
  const width = page.viewportSize()?.width ?? 0;
  const cockpitMode = page.locator('[data-rail-mode="cockpit"]');
  if (width < 1024) {
    if (await cockpitMode.count() > 0) {
      const modeBox = await cockpitMode.boundingBox();
      if (modeBox !== null && modeBox.x < width && modeBox.x + modeBox.width > 0) {
        throw new Error('narrow session view still exposes the cockpit mode control');
      }
    }
    await shot('cockpit-narrow');
    return;
  }
  // The cockpit leads with the session execution graph; the record chapter
  // (with this conversation's cron) stays one fold below it in both modes.
  await cockpitMode.click();
  const lanes = page.locator('[data-cockpit-lanes]');
  await lanes.waitFor({ timeout: 15_000 });
  await shot('cockpit-cron-expanded');
  const overview = page.locator('[data-cockpit-overview]');
  const panelScroll = page.locator('[data-agent-panel-scroll]');
  await overview.scrollIntoViewIfNeeded();
  await page.waitForTimeout(300);
  if (await overview.locator('[data-cockpit-gauge]').count() !== 2) {
    throw new Error(`expected 2 cockpit gauges, got ${await overview.locator('[data-cockpit-gauge]').count()}`);
  }
  if (await overview.locator('[data-cockpit-fact]').count() !== 3) {
    throw new Error(`expected tokens, cost and turns, got ${await overview.locator('[data-cockpit-fact]').count()} cockpit facts`);
  }
  if (!(await overview.locator('[data-cockpit-fact="turns"]').innerText()).includes('14')) {
    throw new Error('cockpit lost the seeded session turn count');
  }
  // The graph draws folded branches first; expanding the API branch reveals
  // its workers as lanes, and one of the two waiting agents has a lane.
  await page.locator('[data-cockpit-expand="agent-api"]').click();
  await page.locator('[data-cockpit-lane]').first().waitFor({ timeout: 10_000 });
  const laneCount = await lanes.locator('[data-cockpit-lane]').count();
  if (laneCount < 3) throw new Error(`expected the expanded branch's cockpit lanes, got ${laneCount}`);
  const needsUserCount = await lanes.locator('[data-cockpit-lane][data-lane-needs-user]').count();
  if (needsUserCount !== 1) throw new Error(`expected 1 needs-user cockpit lane, got ${needsUserCount}`);
  // Only the API lead's own lane is a waiting lane here; the tests lead's
  // waiting worker sits folded inside its branch until it is expanded.
  const waitingLegend = overview.locator('[data-composition-state="waiting"][data-composition-needs-user="true"]');
  const waitingText = await waitingLegend.textContent();
  if (!waitingText?.includes('1')) throw new Error(`waiting cockpit legend must contain 1, got ${waitingText}`);
  const ticks = lanes.locator('[data-cockpit-tick]');
  const tickCount = await ticks.count();
  if (tickCount < 2 || tickCount > 6) throw new Error(`expected 2–6 cockpit ticks, got ${tickCount}`);
  const tickTexts = (await ticks.allTextContents()).map((text) => text.trim());
  const lastTick = tickTexts.at(-1);
  if (lastTick !== 'now' && lastTick !== '现在') throw new Error(`last cockpit tick must be now/现在, got ${lastTick}`);
  const tickPattern = job().view.locale === 'zh' ? /^-\d+ (?:分|时|天)$/ : /^-\d+(?:m|h|d)$/;
  if (!tickTexts.slice(0, -1).every((text) => tickPattern.test(text))) {
    throw new Error(`cockpit tick labels must be compact ages, got ${JSON.stringify(tickTexts)}`);
  }
  // Tick ages follow the session window the fixture spans, so only the
  // compact pattern is pinned (the fixture's window is days, not minutes).
  console.log(`[cockpit] ${job().view.locale} ticks=${JSON.stringify(tickTexts)}`);
  const compactionCount = await lanes.locator('[data-cockpit-compaction]').count();
  if (compactionCount < 1) throw new Error(`expected cockpit compaction markers, got ${compactionCount}`);
  const overflow = await page.locator('[data-session-rail]').evaluate((node) => ({
    scrollWidth: node.scrollWidth, clientWidth: node.clientWidth,
  }));
  if (overflow.scrollWidth > overflow.clientWidth + 1) {
    throw new Error(`cockpit rail overflows horizontally: ${overflow.scrollWidth} > ${overflow.clientWidth} + 1`);
  }
  const laneScrollTop = await panelScroll.evaluate((node) => node.scrollTop);
  await overview.evaluate((node) => { node.scrollIntoView({ block: 'start' }); });
  await panelScroll.evaluate((node) => { node.scrollBy(0, -170); });
  await page.waitForTimeout(300);
  await shot('cockpit-top');
  await panelScroll.evaluate((node, top) => { node.scrollTo(0, top); }, laneScrollTop);
  await page.waitForTimeout(300);
  await shot('cockpit');
  await resizeViewport(1024);
  await lanes.waitFor({ timeout: 10_000 });
  await page.waitForTimeout(300);
  await shot('cockpit-1024');
  // The API lead's own lane carries one of the two waiting agents.
  const needsYouLane = page.locator('[data-cockpit-lane="agent-api-w2"]');
  if (await needsYouLane.getAttribute('data-lane-needs-user') === null) {
    throw new Error('agent-api-w2 cockpit lane is missing its needs-user accent');
  }
  await needsYouLane.evaluate((node) => { node.scrollIntoView({ block: 'center' }); });
  await page.waitForTimeout(200);
  await shot('cockpit-needs-you');
}

async function scenarioLongTranscript() {
  await selectSession('Fixture: long transcript');
  await page.waitForSelector('text=Turn 64', { timeout: 15_000 });
  await page.waitForTimeout(600);
  // Jump pill + floor rail from the bottom of the log.
  await page.mouse.move(720, 450);
  await page.mouse.wheel(0, -6000);
  await page.waitForTimeout(600);
  await shot('long-transcript-scrolled'); // jump pill visible
  // Floor jumps land far from any measured row: every row the jump reaches
  // must be positioned from its real height (the timeline gate below fails
  // on rows painted over their neighbours).
  for (const tick of [0, 12, 30]) {
    await page.mouse.wheel(0, -300);
    await page.waitForTimeout(250);
    await page.evaluate((index) => { document.querySelectorAll('[data-floor-tick]')[index]?.click(); }, tick);
    await page.waitForTimeout(1200);
    await assertTimelineIntegrity(page, `long-transcript floor jump ${tick}`);
  }
  // Paginate to the very top: two pages (14 older messages) + cap.
  for (let i = 0; i < 4; i += 1) {
    await page.mouse.wheel(0, -20000);
    await page.waitForTimeout(900);
  }
  await shot('long-transcript-top');
}

async function scenarioErrorAbort() {
  await selectSession('Fixture: error + abort');
  await sendPrompt('Run the failing then slow fixture.');
  await waitForText(S.approvalNeeded);
  await approveViaKeyboard();
  // The failed Bash + Read cards group and auto-expand on error; the slow
  // stream then starts — abort it mid-flight.
  await waitForText('recovering slowly', 20_000);
  await page.waitForTimeout(500);
  // The stop control is a drawn icon; address it by its accessible name.
  await page.locator('[data-composer-toolbar] button[aria-label="Stop this turn"], [data-composer-toolbar] button[aria-label="停止此轮"]').first().click();
  await page.waitForSelector(`text=${S.promptAborted}`, { timeout: 10_000 });
  const detailsBtn = page.locator('[data-prompt-outcome="failed"] button[aria-expanded]').first();
  if ((await detailsBtn.count()) > 0) {
    await detailsBtn.click();
    await page.waitForSelector('[data-prompt-outcome-details], [data-error-raw-details]', { timeout: 5_000 });
  }
  const blockedOutcome = page.locator('[data-prompt-outcome="blocked"]').first();
  await blockedOutcome.waitFor({ timeout: 5_000 });
  const blockedDetailsBtn = blockedOutcome.locator('button[aria-expanded]').first();
  if ((await blockedDetailsBtn.count()) > 0) {
    await blockedDetailsBtn.click();
  }
  const userOrder = await page.evaluate(() =>
    Array.from(document.querySelectorAll('[data-block-id^="user-"]')).map((el) => el.getAttribute('data-block-id')),
  );
  const blockedIdx = userOrder.indexOf('user-um-blocked-0');
  const abortedIdx = userOrder.findIndex((id, index) => index > blockedIdx && id !== 'user-um0');
  if (blockedIdx < 0 || abortedIdx < 0 || blockedIdx > abortedIdx) {
    throw new Error(`Expected historical blocked user bubble before later turn, saw order: ${JSON.stringify(userOrder)}`);
  }
  const subagentCard = page.locator('[data-subagent-id="agent-sub-0"] [data-agent-open="agent-sub-0"]').first();
  if ((await subagentCard.count()) > 0) {
    await subagentCard.click();
    await page.waitForSelector('[data-agent-turn-outcome-toggle]', { timeout: 5_000 });
  }
  const closePreviewTab = page.locator('[data-preview-tab="panel:agent-sub-0"] button').first();
  if ((await closePreviewTab.count()) > 0) {
    await closePreviewTab.click();
    await page.waitForTimeout(200);
  }
  for (const toggle of await page.locator('[data-agent-turn-outcome-toggle]').all()) {
    await toggle.click();
  }
  await page.waitForSelector('[data-agent-turn-outcome-details]', { timeout: 5_000 });
  const copyBtn = page.locator('[data-agent-turn-outcome] [data-copy-state]').first();
  if ((await copyBtn.count()) > 0) {
    await copyBtn.click();
  }
  const nestedButtons = await page.evaluate(() => document.querySelectorAll('button button').length);
  if (nestedButtons > 0) {
    throw new Error(`Found ${nestedButtons} nested <button> element(s) in DOM`);
  }
  if ((await page.locator('[data-preview-tab="panel:agent-sub-0"]').count()) > 0) {
    throw new Error('AgentTurnOutcomeLine Details/Copy reopened the subagent preview tab');
  }
  await page.waitForTimeout(400);
  await shot('error-abort');
  await blockedOutcome.scrollIntoViewIfNeeded();
  await page.waitForTimeout(300);
  await shot('error-abort-blocked');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(400);
  await page.locator('[data-agent-turn-outcome-details]').first().scrollIntoViewIfNeeded();
  await page.waitForTimeout(300);
  await shot('error-abort-narrow');
  await blockedOutcome.scrollIntoViewIfNeeded();
  await page.waitForTimeout(300);
  await shot('error-abort-blocked-narrow');
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForTimeout(300);
}

async function scenarioApprovalsGallery() {
  await selectSession('Fixture: approvals gallery');
  await page.waitForSelector('[data-needs-you-tray]', { timeout: 10_000 });
  await assertTrayVisible('approvals-gallery');
  await page.waitForTimeout(400);
  await shot('approvals-gallery');
  // Pick the raw-JSON fallback (the ProbeTool row) from the collapsed rows,
  // then approve it in the tray to show its outcome line in the timeline.
  const probeRow = page.locator('[data-tray-item]', { hasText: 'ProbeTool' });
  if ((await probeRow.count()) > 0) await probeRow.first().click();
  await page.locator('[data-tray-current] [data-approval-id]').waitFor({ timeout: 5000 });
  await page.locator(`[data-tray-current] button:has-text("${S.approve}")`).first().click();
  await page.waitForTimeout(600);
  await shot('approvals-gallery-resolved');
  // Narrow width: the tray still sits above the composer, inside the viewport.
  await resizeViewport(390);
  await assertTrayVisible('approvals-gallery-mobile');
  await shot('approvals-gallery-tray-mobile');
  await resizeViewport(1440);
}

async function scenarioExternalHarness() {
  await selectSession('Fixture: external harness');
  // Agent-supplied strings, not localized chrome: the option list and the
  // turn-header badge anchor on fixture content.
  await waitForText('Grok wants to run', 10_000);
  // Turn-header execution badge rides turn.execution (transcriptTurnExecutionSchema).
  await page.waitForSelector('[data-turn-execution]', { timeout: 10_000 });
  await page.waitForTimeout(400);
  await shot('external-harness');
  // Expand "what this grants" on the allow-always option, then pick it — the
  // resolve body carries selected_option_id=opt-allow-always.
  await page.locator(`button:has-text("${S.externalChanges}")`).click();
  await page.waitForTimeout(300);
  await shot('external-harness-changes');
  await page.locator('[role="radio"]:has-text("Always allow pnpm test")').click();
  await page.waitForTimeout(600);
  await shot('external-harness-resolved');
}

/**
 * The engine's own facts inside an external turn: Claude Code reporting a
 * dropped pasted image and reading its context twice, and Codex reading its
 * own context once. Each is a quiet row in the engine's turn, the image drop
 * is stated rather than swallowed, and a superseded reading is not a second
 * row. Runs against fixtures/external-main.
 */
async function scenarioCodexClaudeEngineFacts() {
  const openSettledActivity = async () => {
    const fold = page.locator('[data-history-fold] [data-activity-toggle]').first();
    if ((await fold.count()) > 0) await fold.click();
  };
  const rows = (note) => page.locator(`[data-executor-note="${note}"]`);

  await selectSession('Fixture: Claude main');
  await openSettledActivity();
  await page.waitForSelector('[data-executor-note="usage"]', { timeout: 10_000 });
  const claudeUsage = rows('usage');
  if ((await claudeUsage.count()) !== 1) {
    throw new Error(`a turn shows one context reading, saw ${await claudeUsage.count()}`);
  }
  const claudeText = await claudeUsage.first().innerText();
  if (!claudeText.includes('Engine context: 61.7k of 200.0k tokens')) {
    throw new Error(`the Claude context row reads ${JSON.stringify(claudeText)}`);
  }
  const dropped = rows('session').first();
  const droppedText = await dropped.innerText();
  if (!droppedText.includes('dropped an image you sent: the image is larger than Claude Code accepts')) {
    throw new Error(`the dropped-image row reads ${JSON.stringify(droppedText)}`);
  }
  const droppedTitle = await dropped.getAttribute('title');
  if (droppedTitle === null || !droppedTitle.includes('Pasted screenshot.png')) {
    throw new Error(`the dropped-image tooltip reads ${JSON.stringify(droppedTitle)}`);
  }
  // The engine's own identity: the observed model, once, with its source and
  // agent version kept in the tooltip rather than read as a Kiki model choice.
  const claudeModel = rows('session-model');
  if ((await claudeModel.count()) !== 1) {
    throw new Error(`a session shows one engine identity, saw ${await claudeModel.count()}`);
  }
  const claudeModelText = await claudeModel.first().innerText();
  if (!claudeModelText.includes('The engine is running claude-sonnet-4.5')) {
    throw new Error(`the Claude identity row reads ${JSON.stringify(claudeModelText)}`);
  }
  const claudeModelTitle = await claudeModel.first().getAttribute('title');
  if (claudeModelTitle === null || !claudeModelTitle.includes('claude-acp') || !claudeModelTitle.includes('0.84.0')) {
    throw new Error(`the Claude identity tooltip reads ${JSON.stringify(claudeModelTitle)}`);
  }
  await page.waitForTimeout(300);
  await shot('codex-claude-engine-facts-claude');

  await selectSession('Fixture: Codex main');
  await openSettledActivity();
  await page.waitForSelector('[data-executor-note="usage"]', { timeout: 10_000 });
  const codexText = await rows('usage').first().innerText();
  if (!codexText.includes('Engine context: 6.1k of 272.0k tokens')) {
    throw new Error(`the Codex context row reads ${JSON.stringify(codexText)}`);
  }
  const codexModelText = await rows('session-model').first().innerText();
  if (!codexModelText.includes('The engine is running gpt-5.5-codex')) {
    throw new Error(`the Codex identity row reads ${JSON.stringify(codexModelText)}`);
  }
  await page.waitForTimeout(300);
  await shot('codex-claude-engine-facts-codex');
}

async function scenarioReconnect() {
  await page.goto(job().link('/s/session_fixture_reconnect'), { waitUntil: 'domcontentloaded' });
  await sendPrompt('Start the two-segment stream.', 'queue');
  await waitForText('Segment A');
  await page.waitForTimeout(400);
  await control({ action: 'drop_ws', holdMs: 2500 });
  // 'connecting' → the reconnecting banner; 'closed' → the disconnected
  // variant. Either proves the banner.
  await page.waitForSelector(`text=${S.bannerPattern}`, { timeout: 10_000 });
  await shot('reconnect-banner');
  // The script keeps running server-side; bump the epoch → client resyncs.
  await sleep(2500);
  await page.waitForSelector(`text=${S.bannerPattern}`, {
    state: 'detached',
    timeout: 15_000,
  });
  await control({ action: 'resync', session_id: 'session_fixture_reconnect' });
  await page.waitForSelector('text=Segment B', { timeout: 15_000 });
  await page.waitForSelector('[data-header-working]', { state: 'detached', timeout: 20_000 }).catch(() => undefined);
  await page.waitForTimeout(600);
  const aCount = await page.evaluate(
    () => document.body.innerText.split('Segment A — this part streamed live').length - 1,
  );
  const bCount = await page.evaluate(
    () => document.body.innerText.split('Segment B — this part landed').length - 1,
  );
  console.log(`[check] segment A occurrences: ${aCount}, segment B occurrences: ${bCount}`);
  if (aCount !== 1 || bCount !== 1) {
    throw new Error(`Expected one copy of each segment after resync; saw A=${aCount}, B=${bCount}`);
  }
  await shot('reconnect-recovered');
}

async function scenarioEmptyStates() {
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector(`text=${S.noSessions}`, { timeout: 10_000 });
  await shot('empty-states');
  // Create a session through the /new draft page.
  await page.click(`text=${S.newSession}`);
  await page.waitForSelector(`text=${S.newSession}`, { timeout: 5000 });
  await page.fill('textarea', 'Fixture blank session');
  await page.press('textarea', 'Control+Enter');
  await page.waitForURL(/\/s\//, { timeout: 10_000 });
  await page.waitForSelector('text=Fixture blank session', { timeout: 10_000 });
  await shot('empty-states-created');
}

async function scenarioNewNoWorkspace() {
  // Other scenarios may have selected a workspace that this empty fixture no
  // longer knows. A fresh /new draft must take the automatic workspace path.
  await page.evaluate(() => localStorage.removeItem('kiki.newSessionDraft'));
  await page.goto(`${WEB_URL}/new?server=${encodeURIComponent(fixtureUrl())}&token=${FIXTURE_TOKEN}`, {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForSelector('[data-phase="hero"]', { timeout: 15_000 });
  await page.locator('[data-hero-workspace] > button', { hasText: S.autoWorkspace }).waitFor({ timeout: 15_000 });
  await page.fill('textarea', 'Create a workspace for this first session.');
  const textarea = page.locator('textarea[data-composer]');
  if (await textarea.isDisabled()) {
    throw new Error('textarea must stay editable when no workspace exists');
  }
  await page.waitForFunction((ariaLabel) => {
    const button = document.querySelector(`button[aria-label="${ariaLabel}"]`);
    return button !== null && !button.disabled;
  }, S.sendAria, { timeout: 15_000 });
  await page.waitForTimeout(400);
  await shot('new-no-workspace');
  const createRequest = page.waitForRequest((request) =>
    request.method() === 'POST' && new URL(request.url()).pathname === '/api/sessions');
  await page.press('textarea', 'Control+Enter');
  const body = (await createRequest).postDataJSON();
  if (body.workspace_id !== undefined || body.metadata?.cwd !== undefined) {
    throw new Error(`automatic workspace creation must omit workspace_id and cwd: ${JSON.stringify(body)}`);
  }
  await page.waitForURL(/\/s\//, { timeout: 10_000 });
}

async function scenarioDraftFlow() {
  await page.goto(`${WEB_URL}/new?server=${encodeURIComponent(fixtureUrl())}&token=${FIXTURE_TOKEN}`, {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForSelector(`text=${S.newSession}`, { timeout: 10_000 });
  await page.fill('textarea', 'Run the fixture draft flow.');
  await page.press('textarea', 'Control+Enter');
  await page.waitForURL(/\/s\//, { timeout: 10_000 });
  await page.waitForSelector('[data-phase="active"]', { timeout: 10_000 });
  await page.waitForSelector('text=Here is the fixture answer', { timeout: 20_000 });
  await page.waitForTimeout(600);
  await shot('draft-flow');
}

/**
 * hero-shell — the conversation-shell proof: hero phase on /new (centered
 * composer + chrome + warm glow), the single-tree flip into /s/:id (the
 * composer textarea must stay the SAME DOM node, focus kept), the docked
 * active phase with its 36px fade mask, and hero/active geometry at tablet
 * and mobile widths. Restores the desktop viewport for later scenarios.
 */
/**
 * composer-modes — the composer's own walker, run in light and dark at 1440
 * and 390: the ＋ menu, the Mode menu (exactly Normal / Plan / Goal, plan
 * gate nested under Plan), the mode chip with ✕, the permission menu, and the
 * "Needs you" card that takes the composer over (the walk releases it back to
 * the input before touching the menus). The dark job also checks the /new hero.
 */
async function scenarioComposerModes() {
  const modeShots = async (suffix) => {
    await page.waitForSelector('[data-needs-you-tray]', { timeout: 10_000 });
    await page.waitForTimeout(400);
    await shot(`composer-tray-${suffix}`);
    // Pending approvals take the composer over, hiding the toolbar behind
    // the card's "back to input" affordance.
    if (!(await page.locator('[data-add-menu-trigger]').isVisible())) {
      await page.locator('[data-needs-you-back]').click();
      await page.locator('[data-add-menu-trigger]').waitFor({ state: 'visible', timeout: 5000 });
    }
    await page.locator('[data-add-menu-trigger]').click();
    await page.waitForSelector('[data-add-menu-mode]', { timeout: 5000 });
    await page.waitForTimeout(250);
    await shot(`composer-add-menu-${suffix}`);
    await page.locator('[data-add-menu-mode]').click();
    await page.waitForSelector('[data-run-mode-panel]', { timeout: 5000 });
    const rows = await page.locator('[data-run-mode-panel] [data-mode-switch]').evaluateAll(
      (els) => els.map((el) => el.getAttribute('data-mode-switch')),
    );
    if (JSON.stringify(rows) !== JSON.stringify(['normal', 'plan', 'goal'])) {
      throw new Error(`Mode menu must offer normal/plan/goal, saw ${JSON.stringify(rows)}`);
    }
    await page.click('[data-run-mode-panel] [data-mode-switch="plan"]');
    await page.waitForSelector('[data-run-mode-panel] [data-mode-switch="planGate"]', { timeout: 5000 });
    await page.waitForTimeout(250);
    await shot(`composer-mode-plan-${suffix}`);
    await page.keyboard.press('Escape');
    const chip = page.locator('[data-run-mode-chip="plan"]');
    await chip.waitFor({ timeout: 5000 });
    await page.waitForTimeout(250);
    await shot(`composer-mode-chip-${suffix}`);
    await page.locator('[data-mode-select] > button').click();
    await page.waitForSelector('[data-mode-select] [role="option"]', { timeout: 5000 });
    await page.waitForTimeout(250);
    await shot(`composer-permission-menu-${suffix}`);
    await page.keyboard.press('Escape');
    // ✕ returns to Normal and the chip leaves the status line.
    await chip.locator('button').last().click();
    await chip.waitFor({ state: 'detached', timeout: 5000 });
    // Ctrl+Shift+M opens the Mode menu straight from the input.
    await page.locator('textarea').first().focus();
    await page.keyboard.press('Control+Shift+M');
    await page.waitForSelector('[data-run-mode-panel]', { timeout: 5000 });
    await page.click('[data-goal-mode-toggle]');
    await page.keyboard.press('Escape');
    await page.locator('[data-run-mode-chip="goal"]').waitFor({ timeout: 5000 });
    await page.waitForTimeout(250);
    await shot(`composer-mode-goal-${suffix}`);
    await page.locator('[data-run-mode-chip="goal"] button').last().click();
    // Send-ready: the filled accent Send carries its glyph in the on-accent ink.
    await page.locator('textarea').first().fill('Summarize the pending approvals');
    await page.waitForTimeout(200);
    await shot(`composer-send-ready-${suffix}`);
    await page.locator('textarea').first().fill('');
  };
  // Select once at desktop width: the theme reload keeps the session route,
  // and at 390 the sidebar is off-canvas.
  await selectSession('Fixture: approvals gallery');
  const { theme, width } = job().view;
  await modeShots(`${theme}-${width}`);
  if (width === 390) {
    const overflows = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    if (overflows) throw new Error(`composer overflows the 390 viewport (${theme})`);
    return;
  }
  // The dark-only /new hero walk runs once in the 1440 job.
  if (theme !== 'dark') return;
  await resizeViewport(1440);
  await page.goto(`${WEB_URL}/new?server=${encodeURIComponent(fixtureUrl())}&token=${FIXTURE_TOKEN}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-phase="hero"]', { timeout: 15_000 });
  await page.locator('[data-add-menu-trigger]').click();
  await page.locator('[data-add-menu-mode]').click();
  await page.click('[data-goal-mode-toggle]');
  await page.waitForSelector('[data-goal-open]', { timeout: 5000 });
  await page.waitForTimeout(250);
  await shot('composer-new-goal-dark-1440');
  await page.keyboard.press('Escape');
  await page.locator('[data-run-mode-chip="goal"] button').last().click();
  await page.waitForTimeout(200);
  await shot('composer-hero-dark-1440');
}

async function scenarioHeroShell() {
  const deepLink = (path) =>
    `${WEB_URL}${path}?server=${encodeURIComponent(fixtureUrl())}&token=${FIXTURE_TOKEN}`;

  await page.goto(deepLink('/new'), { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-phase="hero"]', { timeout: 15_000 });
  await page.waitForSelector('textarea:not([disabled])', { timeout: 15_000 });
  await page.waitForTimeout(600);
  await shot('hero-desktop');

  // Agent picker: a standalone toolbar control again. Only enabled main
  // profiles are conversation candidates (agent and grok-only; the non-main
  // reviewer is not offered) — and the labels carry no ` · main` suffix.
  await page.waitForSelector('#composer-agent-profile-select', { timeout: 10_000 });
  const profileTrigger = page.locator('#composer-agent-profile-select');
  const profileTriggerText = await profileTrigger.textContent();
  // The default `agent` profile displays as the product name ("Kiki").
  if (profileTriggerText === null || !profileTriggerText.includes('Kiki') || /main|主档/.test(profileTriggerText)) {
    throw new Error(`agent picker trigger must show the display name, got "${profileTriggerText}"`);
  }
  await profileTrigger.click();
  const profileOptions = await page
    .locator('#composer-agent-profile-select-list [role="option"]')
    .allTextContents();
  const reviewerIndex = profileOptions.findIndex((text) => text.includes('reviewer'));
  const grokIndex = profileOptions.findIndex((text) => text.includes('grok-only'));
  const agentIndex = profileOptions.findIndex((text) => text.includes('Kiki'));
  if (
    profileOptions.length !== 2
    || agentIndex === -1
    || grokIndex === -1
    || reviewerIndex !== -1
    || agentIndex > grokIndex
  ) {
    throw new Error(`agent picker must list only enabled main profiles in catalog order, got ${JSON.stringify(profileOptions)}`);
  }
  // Let the panel's enter animation settle before the shot.
  await page.waitForTimeout(400);
  await shot('hero-profile-picker');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(200);

  // Model picker: provider groups, capability/effort badges, effort footer.
  await page.locator('#composer-model-select').click();
  await page.waitForSelector('#composer-model-select-list [role="option"]', { timeout: 5000 });
  await page.waitForTimeout(400);
  await shot('hero-model-picker');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(200);

  // The workspace chip opens the shared workspace/cwd fields as a popover.
  await page.click('[data-hero-workspace] > button');
  await page.waitForTimeout(400);
  await shot('hero-workspace-chip');
  await page.click('[data-hero-workspace] > button');

  // Mark the composer node, send, and prove identity across the flip.
  await page.click('textarea');
  await page.fill('textarea', 'Run the fixture hero shell flow.');
  await shot('hero-filled');
  await page.evaluate(() => {
    window.__heroTextarea = document.querySelector('textarea');
  });
  await page.press('textarea', 'Control+Enter');
  await page.waitForURL(/\/s\//, { timeout: 10_000 });
  await page.waitForSelector('[data-phase="active"]', { timeout: 10_000 });
  const identity = await page.evaluate(() => ({
    same: document.querySelector('textarea') === window.__heroTextarea,
    focused: document.activeElement === window.__heroTextarea,
  }));
  console.log(
    `[check] composer node across hero→active flip: same=${identity.same} focused=${identity.focused}`,
  );
  if (!identity.same) {
    throw new Error('composer textarea was remounted across the /new → /s/:id flip');
  }
  // Focus returns once the composer re-enables: the send's busy flip
  // (disabled textarea) force-blurs, and the session is still loading here —
  // the one-shot refocus lands when the transcript has loaded and the answer
  // streams.
  await page.waitForSelector('text=Here is the fixture answer from the hero shell flow.', {
    timeout: 20_000,
  });
  const focusedAfter = await page.evaluate(
    () => document.activeElement === window.__heroTextarea,
  );
  console.log(`[check] composer focus restored after the flip: ${focusedAfter}`);
  if (!focusedAfter) {
    throw new Error('composer textarea never regained focus after the /new → /s/:id flip');
  }
  await page
    .waitForSelector('[data-header-working]', { state: 'detached', timeout: 20_000 })
    .catch(() => undefined);
  await page.waitForTimeout(700);
  await shot('hero-flip-active');

  // The docked composer's fade mask, up close (transcript tail → card top).
  const seatBox = await page.locator('[data-composer-seat]').boundingBox();
  if (seatBox === null) throw new Error('composer seat missing after the flip');
  const clipTop = Math.max(0, seatBox.y - 140);
  await page.screenshot({
    path: join(job().out, 'hero-active-mask.png'),
    clip: { x: 0, y: clipTop, width: 1440, height: seatBox.y + seatBox.height - clipTop },
  });
  console.log('[shot] hero-active-mask.png');
  const sessionPath = new URL(page.url()).pathname;

  // Back on /new the hero returns, now with the recent-sessions chips.
  await page.goto(deepLink('/new'), { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-phase="hero"]', { timeout: 15_000 });
  await page.waitForSelector('text=hero shell flow', { timeout: 10_000 });
  await page.waitForTimeout(500);
  await shot('hero-recents');

  // Tablet (768–1023): hero.
  await resizeViewport(900);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-phase="hero"]', { timeout: 15_000 });
  await page.waitForTimeout(500);
  await shot('hero-tablet-900');

  // Mobile (≤767): hero, the sidebar drawer from the hero header, then the
  // cold-loaded session (settling → active) with the docked composer.
  await resizeViewport(390);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-phase="hero"]', { timeout: 15_000 });
  await page.waitForTimeout(500);
  await shot('hero-mobile-390');
  await page.click(`button[aria-label="${S.openMenuAria}"]`);
  await page.waitForTimeout(400);
  await shot('hero-mobile-drawer');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);

  // The pickers must not degrade at mobile width: the panel narrows to the
  // viewport instead of overflowing it.
  await page.locator('#composer-agent-profile-select').click();
  await page.waitForSelector('#composer-agent-profile-select-list [role="option"]', { timeout: 5000 });
  await page.waitForTimeout(400);
  const mobilePickerBox = await page
    .locator('#composer-agent-profile-select-list')
    .boundingBox();
  if (mobilePickerBox === null || mobilePickerBox.x < 0 || mobilePickerBox.x + mobilePickerBox.width > 390) {
    throw new Error(`profile picker overflows the 390px viewport: ${JSON.stringify(mobilePickerBox)}`);
  }
  await shot('hero-profile-picker-mobile');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);

  await page.goto(deepLink(sessionPath), { waitUntil: 'domcontentloaded' });
  const coldPhase = await page.waitForSelector('[data-phase]', { timeout: 15_000 });
  console.log(`[check] cold session load opens in phase: ${await coldPhase.getAttribute('data-phase')}`);
  await page.waitForSelector('[data-phase="active"]', { timeout: 15_000 });
  await page.waitForSelector('text=hero shell flow', { timeout: 15_000 });
  await page.waitForTimeout(600);
  await shot('hero-active-mobile-390');

  // Leave the desktop layout for the scenarios that follow.
  await resizeViewport(1440);
}

async function scenarioSettings() {
  await page.goto(`${WEB_URL}/settings?server=${encodeURIComponent(fixtureUrl())}&token=${FIXTURE_TOKEN}`, {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForSelector(`text=${S.settings}`, { timeout: 10_000 });
  await page.waitForTimeout(500);
  await shot('settings-general');

  // Batch 2 merged Models + Providers into one "Models & providers" entry
  // with three tabs; the nav leaf opens the default (Available models) tab.
  await page.locator('nav [data-settings-nav-leaf="ai"]').click();
  await page.waitForSelector('text=Kiki Pro', { timeout: 10_000 });
  // The second fixture provider proves the per-provider grouping renders.
  await page.waitForSelector('text=Alt Claude X', { timeout: 10_000 });
  await page.waitForTimeout(400);
  await shot('settings-models');

  // Connections tab (models batch): one list of rows, each a <details> keyed
  // by provider id with its health in words; request identity and the rest of
  // the rarely touched fields live under the row editor's Advanced disclosure.
  await page.locator('[data-ai-tab="providers"]').click();
  await page.waitForSelector('[data-connection-list] [data-connection-row="fixture"]', { timeout: 10_000 });
  await page.waitForSelector('[data-connection-row="alt"][data-connection-health="setup"]', { timeout: 10_000 });
  await page.waitForTimeout(400);
  await shot('settings-providers');

  // Reload-proof + legacy-route proof: the pre-merge /settings/providers
  // bookmark redirects to /settings/ai?tab=providers and lands on the same
  // card, so a dev-server reload cannot strand the assertions on the wrong tab.
  await page.goto(`${WEB_URL}/settings/providers?server=${encodeURIComponent(fixtureUrl())}&token=${FIXTURE_TOKEN}`, {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForSelector('#st-card-providers [data-connection-row="fixture"]', { timeout: 10_000 });
  if (!page.url().includes('/settings/ai') || !page.url().includes('tab=providers')) {
    throw new Error(`legacy /settings/providers must canonicalize to the connections tab, got ${page.url()}`);
  }

  // Expand a stored API connection: its id is fixed (named in the row, no id
  // input), the key field and Save render, and the provider-level request
  // identity echoes the seeded kimi_code preset inside Advanced.
  const storedRow = page.locator('[data-connection-row="fixture"]');
  await storedRow.locator('> summary').click();
  await storedRow.locator('[data-connection-test-button]').waitFor({ timeout: 5000 });
  if ((await storedRow.locator('#provider-field-id').count()) !== 0) {
    throw new Error('a stored connection must not offer an editable provider id');
  }
  // The API key is a write-only secret field: one masked slot whose value
  // rests behind the token layer, and it names where the value comes from.
  const storedKey = storedRow.locator('[data-secret-field]').filter({
    has: page.locator(`label:text-is("${S.providerApiKey}")`),
  });
  if ((await storedKey.count()) !== 1) {
    throw new Error('a stored API connection must render its API-key field');
  }
  if ((await storedKey.getAttribute('data-secret-source')) !== 'kiki') {
    throw new Error('the stored API connection must show its key comes from Kiki');
  }
  await storedRow.getByRole('button', { name: S.saveProvider }).waitFor({ timeout: 5000 });
  await storedRow.locator('[data-advanced^="provider-"] > button').click();
  // The identity picker is a list box now; its wrapper carries the live value.
  const storedIdentity = storedRow.locator('[data-request-identity-choice]');
  await storedIdentity.waitFor({ timeout: 5000 });
  const identityValue = await storedIdentity.getAttribute('data-request-identity-choice');
  if (identityValue !== 'kimi_code') {
    throw new Error(`stored provider request identity should echo kimi_code, got ${identityValue}`);
  }
  await storedRow.evaluate((element) => { element.scrollIntoView({ block: 'start' }); });
  await page.waitForTimeout(200);
  await shot('settings-providers-editor');
  await storedRow.locator('> summary').click();

  // Account lane: starting a sign-in opens the device-code card (code,
  // countdown, cancel) under the method that started it.
  await page.click('[data-add-connection]');
  await page.click('[data-connection-choice="account"]');
  await page.locator('[data-oauth-method="kimi-code"] button').click();
  await page.waitForSelector('[data-oauth-method="kimi-code"] >> text=WXYZ-1234', { timeout: 10_000 });
  await page.locator('#st-card-providers-add').scrollIntoViewIfNeeded();
  await page.waitForTimeout(300);
  await shot('settings-providers-oauth');
  await page.locator('[data-oauth-method="kimi-code"]').getByRole('button', { name: S.oauthCancel }).click();

  // New-connection form: the API-key lane's Anthropic protocol. "Test
  // connection & pull models" probes the unsaved fields on the server
  // (`POST /providers:probe`) and answers the remote model ids.
  await page.click('[data-connection-choice="api"]');
  await page.click('[data-provider-protocol="anthropic"]');
  await page.locator('#provider-field-base-url').fill(`${fixtureUrl()}/provider-mock/v1`);
  await page.locator('#st-card-providers-add input[type="password"]').fill('fixture-key');
  await page.locator(`button:has-text("${S.fetchModelsButton}"):visible`).click();
  // Probed models stay unsaved suggestions: they surface inside the model
  // picker's listbox, not as page text, until one is picked and saved.
  const modelPicker = page.locator('#provider-model-0-id:visible');
  await modelPicker.click();
  await page.locator('[role="listbox"]:visible').waitFor({ timeout: 5000 });
  await page
    .locator('[role="listbox"]:visible')
    .locator('text=fixture-probe-model')
    .waitFor({ timeout: 10_000 });
  await page.waitForTimeout(300);
  await shot('settings-providers-wizard');
  await resizeViewport(390);
  await modelPicker.scrollIntoViewIfNeeded();
  const mobileModelList = await page.locator('[role="listbox"]:visible').boundingBox();
  if (mobileModelList === null || mobileModelList.x < 0 || mobileModelList.x + mobileModelList.width > 390) {
    throw new Error(`provider model picker overflows the 390px viewport: ${JSON.stringify(mobileModelList)}`);
  }
  await shot('settings-providers-wizard-mobile');
  await page.keyboard.press('Escape');
  await resizeViewport(1440);

  // Batch 3 split the capabilities leaf into skills / mcp / automation under
  // "Capabilities & extensions". Nav leaf ids are stable, so click them
  // directly (the app sidebar no longer carries a capabilities entry).
  // The connection wizard is a side panel: Escape closes it (dropping its
  // draft) rather than arming the shared dirty guard, so the navigation needs
  // no confirmation here; the guard itself is walked in `settings-agents`.
  await page.locator('nav [data-settings-nav-leaf="skills"]').click();
  // Capability leaves hold server defaults only; browsing, installing and
  // inspecting live on /capabilities (walked by the `capabilities` scenario),
  // so each leaf proves its defaults card plus the link there.
  await page.waitForSelector('#st-card-caps', { timeout: 10_000 });
  await page.waitForSelector('#st-card-skill-catalog [data-capability-link="skills"]', { timeout: 10_000 });
  await page.waitForTimeout(400);
  await shot('settings-skills');

  // MCP leaf: the capability link plus the server-wide timeouts that moved
  // out of runtime (redesign §8.3).
  await page.locator('nav [data-settings-nav-leaf="mcp"]').click();
  await page.waitForSelector('#st-card-mcp [data-capability-link="mcp"]', { timeout: 10_000 });
  await page.waitForSelector('#st-card-mcp-timeouts', { timeout: 10_000 });
  await page.waitForTimeout(400);
  await shot('settings-mcp');

  // Plugins leaf: the installed plugins, each row opening that plugin's own
  // settings page. The web-bridge readiness card lives on the browser leaf now,
  // where the rest of the browser-control answer is.
  await page.locator('nav [data-settings-nav-leaf="plugins"]').click();
  await page.waitForSelector('#st-card-plugins [data-plugins-installed-list], #st-card-plugins [data-plugins-installed-empty]', { timeout: 10_000 });
  if (await page.locator('#st-card-webbridge').count() !== 0) {
    throw new Error('the plugins leaf must not carry the browser runtime card');
  }
  await page.waitForTimeout(300);
  await shot('settings-plugins');

  // Permissions leaf (IA v2): default mode, reviewer, tool policy. Hooks have their own leaf.
  await page.locator('nav [data-settings-nav-leaf="permissions"]').click();
  await page.waitForSelector('#st-card-tools', { timeout: 10_000 });
  await page.waitForSelector(`text=${S.tools}`, { timeout: 10_000 });
  await page.waitForTimeout(400);
  await shot('settings-automation');
  await page.locator('nav [data-settings-nav-leaf="hooks"]').click();
  await page.waitForSelector('#st-card-hooks', { timeout: 10_000 });

  // Legacy redirect proof (redesign §10.2 rule 3): the retired capabilities
  // section still resolves — a precise card hash follows the card across the
  // split, landing on the MCP leaf instead of skills.
  await page.goto(`${WEB_URL}/settings/capabilities?server=${encodeURIComponent(fixtureUrl())}&token=${FIXTURE_TOKEN}#st-card-mcp`, {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForSelector('#st-card-mcp', { timeout: 10_000 });
  await page.waitForSelector('#st-card-mcp-timeouts', { timeout: 10_000 });
  if (!page.url().includes('/settings/mcp')) {
    throw new Error(`legacy capabilities#st-card-mcp must canonicalize to the mcp leaf, got ${page.url()}`);
  }
}

/**
 * E4 settings convenience. Search is the shortest path to a setting, so this
 * walks it end to end: Ctrl+, opens settings with the caret already in the
 * field, Enter jumps to the card and flashes it, and Ctrl+K reaches the same
 * cards from a session. The density claim (flat grouped rows put all of
 * General on one 1280×800 screen) is measured, not eyeballed, and the dark
 * theme gets its own pass because the new rows lean on hairline tokens.
 */
async function scenarioSettingsSearch() {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${WEB_URL}/new?server=${encodeURIComponent(fixtureUrl())}&token=${FIXTURE_TOKEN}`, {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForSelector(`text=${S.newSession}`, { timeout: 10_000 });

  // Ctrl+, from outside settings: the page opens with focus in the search box.
  await page.keyboard.press('Control+Comma');
  await page.waitForURL(/\/settings/, { timeout: 10_000 });
  await page.waitForSelector('[data-settings-search]', { timeout: 10_000 });
  await page.waitForFunction(
    () => document.activeElement?.hasAttribute('data-settings-search') === true,
    { timeout: 5000 },
  );
  await page.waitForTimeout(400);
  await shot('settings-search-focused');

  // Settings may scroll vertically as panels grow; horizontal overflow must
  // never hide actions or search targets at this viewport.
  const overflow = await page.evaluate(() => {
    const pane = document.querySelector('[data-settings-scroll]');
    return pane === null ? null : pane.scrollWidth - pane.clientWidth;
  });
  if (overflow === null) throw new Error('settings scroll pane not found');
  if (overflow > 1) throw new Error(`Settings content overflows horizontally by ${overflow}px`);

  // Type → hit list → Enter lands on the card and flashes it.
  await page.keyboard.type(S.searchQuery);
  await page.waitForSelector(`[role="option"]:has-text("${S.appearanceTitle}")`, { timeout: 5000 });
  await page.waitForTimeout(200);
  await shot('settings-search-hits');
  await page.keyboard.press('Enter');
  await page.waitForSelector('#st-card-appearance.settings-card-flash', { timeout: 5000 });
  await shot('settings-search-landed');

  // Dark theme: the flat rows carry their grouping through the dark tokens too.
  await page.locator('#st-card-appearance [data-theme-choice="dark"]').click();
  await page.waitForFunction(
    () => document.documentElement.dataset['theme'] === 'dark',
    { timeout: 5000 },
  );
  await page.waitForTimeout(600); // let the flash finish so the shot is steady
  await shot('settings-search-dark');

  // Narrow viewport keeps the search box above the section select.
  await page.setViewportSize({ width: 900, height: 800 });
  await page.waitForTimeout(300);
  await page.waitForSelector('[data-settings-search]:visible', { timeout: 5000 });
  await shot('settings-search-narrow');
  await page.setViewportSize({ width: 1280, height: 800 });

  // Ctrl+K from a session reaches settings cards by name, under the session
  // and message groups.
  await page.goto(`${WEB_URL}/new?server=${encodeURIComponent(fixtureUrl())}&token=${FIXTURE_TOKEN}`, {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForSelector(`text=${S.newSession}`, { timeout: 10_000 });
  await page.keyboard.press('Control+k');
  await page.waitForSelector('#quick-switcher-list', { timeout: 5000 });
  await page.keyboard.type(S.searchQuery);
  const switcherList = page.locator('#quick-switcher-list');
  await switcherList.getByText(S.switcherSettingsGroup, { exact: true }).waitFor({ timeout: 5000 });
  const settingRow = switcherList.locator('[role="option"]', { hasText: S.appearanceTitle });
  await settingRow.first().waitFor({ timeout: 5000 });
  await page.waitForTimeout(200);
  await shot('settings-search-switcher');
  await settingRow.first().click();
  await page.waitForSelector('#st-card-appearance.settings-card-flash', { timeout: 10_000 });
  await shot('settings-search-switcher-landed');

  // Restore the light palette and the desktop viewport for later scenarios.
  await page.locator('#st-card-appearance [data-theme-choice="light"]').click();
  await page.waitForFunction(
    () => document.documentElement.dataset['theme'] === 'light',
    { timeout: 5000 },
  );
  await page.setViewportSize({ width: 1440, height: 900 });
}

async function scenarioSettingsWrite() {
  const generalUrl = `${WEB_URL}/settings/permissions?server=${encodeURIComponent(fixtureUrl())}&token=${FIXTURE_TOKEN}`;
  const tasksUrl = `${WEB_URL}/settings/sessions?server=${encodeURIComponent(fixtureUrl())}&token=${FIXTURE_TOKEN}`;
  await page.goto(generalUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#st-card-permission-defaults', { timeout: 10_000 });
  const permissionModeGroup = page.locator('#st-card-permission-defaults [role="group"]');
  const permissionPending = page.waitForResponse((response) =>
    response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/config');
  await permissionModeGroup.getByRole('button', { name: S.permissionModeAuto, exact: true }).click();
  const permissionResponse = await permissionPending;
  const permissionSent = permissionResponse.request().postDataJSON();
  const permissionResult = await permissionResponse.json();
  const permissionKeys = Object.keys(permissionSent).sort();
  if (permissionKeys.length !== 1 || permissionKeys[0] !== 'default_permission_mode' ||
      permissionSent.default_permission_mode !== 'auto' || permissionSent.default_plan_mode !== undefined ||
      permissionSent.plan !== undefined || permissionResult.code !== 0 ||
      permissionResult.data.default_permission_mode !== 'auto' || permissionResult.data.default_plan_mode !== false) {
    throw new Error(`permission defaults save mismatch: keys=${permissionKeys.join(',')} sent=${JSON.stringify(permissionSent)} echoed mode=${permissionResult.data?.default_permission_mode} plan=${permissionResult.data?.default_plan_mode} code=${permissionResult.code}`);
  }
  console.log('[check] permission default saved with narrow mode-only patch');
  await waitForText(S.savedTick);

  await page.goto(tasksUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#st-card-defaults', { timeout: 10_000 });
  const planPending = page.waitForResponse((response) =>
    response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/config');
  await page.locator('#st-card-defaults label', { hasText: S.planModeToggle }).click();
  const planResponse = await planPending;
  const planSent = planResponse.request().postDataJSON();
  const planResult = await planResponse.json();
  const planKeys = Object.keys(planSent).sort();
  if (planKeys.length !== 1 || planKeys[0] !== 'default_plan_mode' ||
      planSent.default_plan_mode !== true || planSent.default_permission_mode !== undefined ||
      planSent.plan !== undefined || planResult.code !== 0 ||
      planResult.data.default_permission_mode !== 'auto' || planResult.data.default_plan_mode !== true) {
    throw new Error(`plan defaults save mismatch: keys=${planKeys.join(',')} sent=${JSON.stringify(planSent)} echoed mode=${planResult.data?.default_permission_mode} plan=${planResult.data?.default_plan_mode} code=${planResult.code}`);
  }
  console.log('[check] plan default saved with plan-only patch while preserving mode=auto');
  await page.waitForFunction(() => document.querySelector('#st-card-defaults [data-plan-settings] [role="switch"]')?.getAttribute('aria-checked') === 'true', undefined, { timeout: 10_000 });
  await shot('settings-write-saved');

  const tasksRead = page.waitForResponse((response) =>
    response.request().method() === 'GET' && new URL(response.url()).pathname === '/api/config');
  await page.reload({ waitUntil: 'domcontentloaded' });
  const persistedTasks = await (await tasksRead).json();
  if (persistedTasks.code !== 0 || persistedTasks.data.default_permission_mode !== 'auto' || persistedTasks.data.default_plan_mode !== true) {
    throw new Error(`server defaults did not survive tasks reload: mode=${persistedTasks.data?.default_permission_mode} plan=${persistedTasks.data?.default_plan_mode} code=${persistedTasks.code}`);
  }
  await page.waitForFunction(() => document.querySelector('#st-card-defaults [data-plan-settings] [role="switch"]')?.getAttribute('aria-checked') === 'true', undefined, { timeout: 10_000 });

  await page.goto(generalUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#st-card-permission-defaults', { timeout: 10_000 });
  const generalRead = page.waitForResponse((response) =>
    response.request().method() === 'GET' && new URL(response.url()).pathname === '/api/config');
  await page.reload({ waitUntil: 'domcontentloaded' });
  const persistedGeneral = await (await generalRead).json();
  if (persistedGeneral.code !== 0 || persistedGeneral.data.default_permission_mode !== 'auto' || persistedGeneral.data.default_plan_mode !== true) {
    throw new Error(`server defaults did not survive general reload: mode=${persistedGeneral.data?.default_permission_mode} plan=${persistedGeneral.data?.default_plan_mode} code=${persistedGeneral.code}`);
  }
  await page.waitForFunction(({ auto }) => {
    const group = document.querySelector('#st-card-permission-defaults [role="group"]');
    const button = [...(group?.querySelectorAll('button') ?? [])].find((node) => node.textContent?.trim() === auto);
    return button?.getAttribute('aria-pressed') === 'true';
  }, { auto: S.permissionModeAuto }, { timeout: 10_000 });
  await shot('settings-write-reloaded');
}

async function scenarioConnectionToken() {
  await page.goto(`${WEB_URL}/settings/connection?server=${encodeURIComponent(fixtureUrl())}&token=${FIXTURE_TOKEN}`, {
    waitUntil: 'domcontentloaded',
  });
  const card = page.locator('#st-card-conn-server');
  await card.waitFor({ state: 'visible', timeout: 10_000 });
  const input = card.locator('#st-conn-token');
  // The token lives in this browser and is fetched only on request: the field
  // rests on its fixed mask, so the value never sits in the DOM unasked.
  const masked = await input.inputValue();
  if (masked === FIXTURE_TOKEN || masked === '') {
    throw new Error(`the stored connection token must rest masked, saw "${masked}"`);
  }
  const reveal = card.locator('[data-secret-reveal]');
  if (await reveal.count() !== 1) {
    throw new Error('expected one accessible token visibility control');
  }
  await card.scrollIntoViewIfNeeded();
  await shot('settings-connection-token-masked');
  await reveal.click();
  await page.waitForFunction((token) => document.querySelector('#st-conn-token')?.value === token, FIXTURE_TOKEN, { timeout: 5000 });
  await shot('settings-connection-token-revealed');
  await reveal.click();
  await page.waitForFunction((token) => document.querySelector('#st-conn-token')?.value !== token, FIXTURE_TOKEN, { timeout: 5000 });
  if (await input.inputValue() !== masked) {
    throw new Error('hiding the saved connection token must restore the mask');
  }
}

async function scenarioSettingsInvalid() {
  // Client-side validation with no server round-trip: the plan-enter approval
  // timeout floor (5s) rejects an under-floor value when the field commits
  // (blur / Enter), keeps it for correction, and Escape restores the
  // server-known value. The card saves each control itself — there is no
  // Save/Discard transaction to click.
  await page.goto(`${WEB_URL}/settings/sessions?server=${encodeURIComponent(fixtureUrl())}&token=${FIXTURE_TOKEN}`, {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForSelector('#st-card-defaults', { timeout: 10_000 });
  // The timeout input stays disabled until the plan gate is switched on.
  const gateSwitch = page.locator('#st-card-defaults [role="switch"]').nth(1);
  if ((await gateSwitch.getAttribute('aria-checked')) !== 'true') {
    await gateSwitch.click();
    await page.waitForSelector('#plan-gate-timeout:not([disabled])', { timeout: 5000 });
  }
  const timeout = page.locator('#plan-gate-timeout');
  await timeout.fill('2');
  await timeout.press('Enter');
  await page.waitForSelector('[data-field-issue]', { timeout: 5000 });
  await waitForText(S.planGateTimeoutInvalid);
  if (await timeout.inputValue() !== '2') {
    throw new Error('invalid timeout draft must remain editable after a failed commit');
  }
  await shot('settings-invalid-inline-error');
  await timeout.press('Escape');
  if (await timeout.inputValue() !== '60') {
    throw new Error('Escape must restore the server-known timeout');
  }
}

async function scenarioSettingsBrowserEditable() {
  await page.goto(`${WEB_URL}/settings/agents?server=${encodeURIComponent(fixtureUrl())}&token=${FIXTURE_TOKEN}`, {
    waitUntil: 'domcontentloaded',
  });
  const mainAgents = page.locator('#st-card-main-agents');
  await mainAgents.waitFor({ state: 'visible', timeout: 10_000 });
  await mainAgents.locator('[data-team-open="reviewer"]').click();
  const editor = page.locator('[data-agent-detail="reviewer"] #profile-prompt');
  await editor.waitFor({ state: 'visible', timeout: 10_000 });
  if (await editor.isDisabled()) {
    throw new Error('browser agent editor remained disabled after the server response');
  }
  await page.waitForTimeout(300);
  await shot('settings-browser-editable');
}

async function scenarioSettingsCommunication() {
  await page.goto(`${WEB_URL}/settings/general?server=${encodeURIComponent(fixtureUrl())}&token=${FIXTURE_TOKEN}`, {
    waitUntil: 'domcontentloaded',
  });
  const card = page.locator('#st-card-append-timing');
  await card.waitFor({ state: 'visible', timeout: 10_000 });
  const idle = card.locator('[data-append-timing="agent_idle"]');
  const tasks = card.locator('[data-append-timing="tasks_done"]');
  if ((await idle.getAttribute('aria-pressed')) !== 'true') {
    throw new Error('default append timing must start on agent_idle');
  }
  await tasks.click();
  await page.waitForFunction(
    () => document.querySelector('[data-append-timing="tasks_done"]')?.getAttribute('aria-pressed') === 'true',
    undefined,
    { timeout: 5000 },
  );
  await card.scrollIntoViewIfNeeded();
  await page.waitForTimeout(300);
  await shot('settings-communication');
  // The store is localStorage-backed and this browser context outlives the
  // scenario — restore the default so later walks queue on agent_idle again.
  await idle.click();
  await page.waitForFunction(
    () => document.querySelector('[data-append-timing="agent_idle"]')?.getAttribute('aria-pressed') === 'true',
    undefined,
    { timeout: 5000 },
  );
}

async function scenarioWorkspaces() {
  // Workspace rename + unregister over the two `settings.scenario.mjs` rows.
  await page.goto(`${WEB_URL}/settings/workspaces?server=${encodeURIComponent(fixtureUrl())}&token=${FIXTURE_TOKEN}`, {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForSelector('#st-card-workspaces', { timeout: 10_000 });
  await page.waitForSelector('#st-card-workspaces >> text=other', { timeout: 10_000 });
  await shot('settings-workspaces');

  // Rename the "fixture" row via its aria-label (locale-independent name) and
  // confirm the dialog + server echo update the list.
  const renameByAria = page.locator(`#st-card-workspaces [aria-label="${S.renameButton} fixture"]`);
  await renameByAria.click();
  const renameDialog = page.getByRole('dialog', { name: S.workspaceRenameTitle });
  await renameDialog.waitFor({ timeout: 5000 });
  await renameDialog.locator('input').fill('fixture-renamed');
  await renameDialog.locator(`button:has-text("${S.save}")`).click();
  await page.waitForSelector('#st-card-workspaces >> text=fixture-renamed', { timeout: 5000 });
  await shot('settings-workspace-renamed');

  // Unregister the renamed workspace; the confirm dialog proves the entry is
  // gone after the DELETE resolves and refetch reconciles.
  const removeByAria = page.locator(`#st-card-workspaces [aria-label="${S.removeButton} fixture-renamed"]`);
  await removeByAria.click();
  await page.waitForSelector('[role="alertdialog"]', { timeout: 5000 });
  await page.click(`[role="alertdialog"] button:has-text("${S.removeButton}")`);
  await page.waitForFunction(
    () => !document.querySelector('#st-card-workspaces')?.textContent?.includes('fixture-renamed'),
    undefined,
    { timeout: 5000 },
  );
  await shot('settings-workspace-removed');
}

async function scenarioSettingsAgents() {
  await page.goto(`${WEB_URL}/settings/agents?server=${encodeURIComponent(fixtureUrl())}&token=${FIXTURE_TOKEN}`, {
    waitUntil: 'domcontentloaded',
  });
  // Team table + editor sheet (the full walk lives in the profile-editor scenario).
  await page.waitForSelector('#st-card-main-agents [data-team-row="agent"]', { timeout: 10_000 });
  if (!(await page.locator('[data-team-open="agent"]').textContent())?.includes('Kiki')) {
    throw new Error('the default agent must display as Kiki in the team table');
  }
  if (await page.locator('#st-card-subagent-profiles').count()) {
    throw new Error('a separate subagent list must not render on the Agents leaf');
  }
  await shot('settings-agents-main');

  const list = page.locator('#st-card-main-agents');
  await page.waitForSelector('[data-team-group="subagent"] [data-team-row="reviewer"]', { timeout: 5000 });
  if (await list.locator('[data-team-group="subagent"] [data-team-row="agent"]').count()) {
    throw new Error('main agents must not appear among the helpers');
  }
  await list.locator('[data-team-group="subagent"]').scrollIntoViewIfNeeded();
  await shot('settings-agents-filtered');
  await list.locator('[data-team-open="reviewer"]').click();
  const prompt = page.locator('[data-agent-detail="reviewer"] #profile-prompt');
  await prompt.waitFor({ timeout: 5000 });
  await shot('settings-agents-instructions');
  const savedPrompt = await prompt.inputValue();
  await prompt.fill(`${savedPrompt}\nVisual proof unsaved draft`);
  await page.locator('[data-agent-detail] [data-agent-back]').click();
  await page.waitForSelector(`text=${S.dirtyDiscard}`, { timeout: 5000 });
  await shot('settings-agents-dirty-guard');
  await page.click(`text=${S.dirtyDiscard}`);
  await page.waitForSelector('[data-profile-editor]', { state: 'detached', timeout: 5000 });

  await list.locator('[data-profile-new]').click();
  await page.waitForSelector('[data-agent-create]', { timeout: 5000 });
  for (const start of ['copy', 'template', 'blank']) {
    if (!(await page.locator(`[data-new-start="${start}"]`).isVisible())) throw new Error(`missing agent creation start: ${start}`);
  }
  await page.locator('[data-new-start="blank"]').click();
  await page.locator('#new-profile-name').fill('visual-proof-helper');
  await page.locator('#new-profile-description').fill('Visual proof agent');
  await page.locator('#new-profile-prompt').fill('Help the user.');
  await page.waitForTimeout(300); // let the Save button's colour transition settle
  await shot('settings-agents-new');
  await page.locator('[data-agent-create-panel]').getByRole('button', { name: /^(Close|关闭)$/ }).first().click();
  await page.click(`text=${S.dirtyDiscard}`).catch(() => undefined);
  await page.waitForSelector('[data-agent-create]', { state: 'detached', timeout: 5000 });
  await list.locator('[data-team-open="reviewer"]').click();
  await page.locator('[data-agent-detail] [data-profile-tab="advanced"]').click();
  await shot('settings-agents-advanced');
  await page.locator('[data-agent-detail] [data-agent-back]').click();
  await resizeViewport(390);
  const overflows = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  if (overflows) throw new Error('unified agents settings overflow the mobile viewport');
  await shot('settings-agents-mobile');
  await resizeViewport(1440);

  await page.locator('nav [data-settings-nav-leaf="subagents"]').click();
  await page.waitForSelector('#st-card-subagents', { timeout: 10_000 });
  await page.waitForSelector('#st-card-subagent-limits', { timeout: 10_000 });
  if (await page.locator('#st-card-subagent-profiles').count()) {
    throw new Error('Subagent rules must contain governance but not a second agent list');
  }
  await shot('settings-agents-subagent-rules');

  await page.goto(`${WEB_URL}/settings/permissions?server=${encodeURIComponent(fixtureUrl())}&token=${FIXTURE_TOKEN}`, {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForSelector('#st-card-reviewer', { timeout: 10_000 });
  await page.locator('#st-card-reviewer').scrollIntoViewIfNeeded();
  await shot('settings-reviewer-model');
  await page.locator('#st-card-reviewer [data-reviewer-backend-choice="jev"]').click();
  await shot('settings-reviewer-jev-consent');
  await page.locator('#st-card-reviewer input[type="checkbox"]').first().check();
  await shot('settings-reviewer-jev-ready');
  await page.locator('#st-card-reviewer').getByRole('button', { name: S.discardChanges, exact: true }).click();
  await resizeViewport(390);
  await page.locator('#st-card-reviewer').scrollIntoViewIfNeeded();
  const reviewerOverflows = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  if (reviewerOverflows) throw new Error('reviewer settings overflow the mobile viewport');
  await shot('settings-reviewer-mobile');
  await resizeViewport(1440);
}

/**
 * Shipped (built-in) profile management + the default subagent target
 * (settings-shipped scenario): the Subagent rules leaf holds the server-wide
 * default target; the unified Agents list shows the managed `general` copy's
 * modification badge and double-confirmed restore, plus the removed `plan`
 * copy's restorable tombstone. The fixture
 * flips restored entries back to clean and echoes config patches.
 */
async function scenarioSettingsShipped() {
  await page.goto(`${WEB_URL}/settings/subagents?server=${encodeURIComponent(fixtureUrl())}&token=${FIXTURE_TOKEN}`, {
    waitUntil: 'domcontentloaded',
  });
  // Default subagent target: unset config resolves to the engine fallback
  // (general); strict mode and any loaded subagent profile are the options.
  await page.waitForSelector('#st-card-subagent-default-target', { timeout: 10_000 });
  const targetSelect = page.locator('[data-subagent-default-target]');
  const targetTrigger = page.locator('#subagent-default-profile-select');
  await targetSelect.waitFor({ timeout: 5000 });
  await page.waitForFunction(
    () => document.querySelector('[data-subagent-default-target]')?.getAttribute('data-value') === 'general',
    undefined,
    { timeout: 5000 },
  );
  await targetTrigger.click();
  await page.locator('[role="option"]', { hasText: 'general' }).waitFor({ timeout: 5000 });
  await page.waitForTimeout(200);
  await shot('settings-subagents-default-profile');
  await page.keyboard.press('Escape');
  await resizeViewport(390);
  const mobileOverflows = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  if (mobileOverflows) throw new Error('subagent default profile setting overflows the mobile viewport');
  await shot('settings-subagents-default-profile-mobile');
  await resizeViewport(1440);
  // Managed copies now live in the same Agents list as main agents. The
  // governance leaf retains only the server-wide default target and limits.
  await page.locator('nav [data-settings-nav-leaf="agents"]').click();
  await page.waitForSelector('#st-card-main-agents [data-team-row="general"]', { timeout: 10_000 });
  const tombstone = page.locator('#st-card-main-agents [data-shipped-removed="plan"]');
  await tombstone.waitFor({ timeout: 5000 });
  await tombstone.getByText(S.shippedBadgeRemoved, { exact: true }).waitFor({ timeout: 5000 });
  await page.waitForTimeout(500); // let the catalog refetch settle before opening a row
  await page.locator('[data-team-open="general"]').click();
  await page.waitForSelector('[data-agent-detail="general"]', { timeout: 5000 });
  await shot('settings-subagents-shipped-open');
  const generalRow = page.locator('[data-agent-detail="general"]');
  await generalRow.locator('[data-shipped-status="custom"]').waitFor({ timeout: 5000 });
  await generalRow.getByText(S.shippedBadgeModified, { exact: true }).waitFor({ timeout: 5000 });
  await shot('settings-subagents-shipped');

  // Restore is double-confirmed and names the agent; Esc cancels safely.
  await generalRow.locator('[data-shipped-restore="general"]').click();
  const dialog = page.locator('[role="alertdialog"]');
  await dialog.waitFor({ timeout: 5000 });
  await dialog.getByText(S.shippedRestoreTitle, { exact: false }).waitFor({ timeout: 5000 });
  await shot('settings-subagents-restore-confirm');
  await page.keyboard.press('Escape');
  await page.waitForSelector('[role="alertdialog"]', { state: 'detached', timeout: 5000 });
  await generalRow.locator('[data-shipped-status="custom"]').waitFor({ timeout: 5000 });
  await generalRow.locator('[data-shipped-restore="general"]').click();
  await dialog.locator('button', { hasText: S.shippedRestore }).click();
  await generalRow.locator('[data-shipped-status="clean"]').waitFor({ timeout: 5000 });
  // The editor sheet affirms the restore with the shared transient ✓ Saved.
  await page.locator('[data-settings-draft-saved] [data-saved-tick]').waitFor({ timeout: 5000 });
  await generalRow.locator('[data-agent-back]').click();
  await page.waitForSelector('[data-profile-editor]', { state: 'detached', timeout: 5000 });

  await page.locator('nav [data-settings-nav-leaf="subagents"]').click();
  await page.waitForSelector('#st-card-subagent-default-target', { timeout: 5000 });
  // The default target saves on selection: strict mode stores the empty
  // string and explains itself inline.
  await page.locator('#st-card-subagent-default-target').evaluate((element) => {
    element.scrollIntoView({ block: 'start' });
  });
  await targetTrigger.click();
  await page.getByRole('option', { name: S.subagentDefaultStrict }).click();
  await page.getByText(S.subagentDefaultStrictHint, { exact: false }).waitFor({ timeout: 5000 });
  await page.waitForFunction(
    () => document.querySelector('[data-subagent-default-target]')?.getAttribute('data-value') === '__strict__',
    undefined,
    { timeout: 5000 },
  );
  await page.evaluate(() => {
    document.documentElement.scrollTop = 0;
    document.body.scrollTop = 0;
    const pane = document.querySelector('[data-settings-scroll]');
    if (pane instanceof HTMLElement) pane.scrollTop = 0;
  });
  await page.waitForTimeout(200);
  await shot('settings-subagents-default-strict');
}

/**
 * Search & retrieval leaf (nb_search domain): partial seed renders WebSearch
 * ready on exa.search and FetchURL degraded; the walker changes the default
 * lane, sets tavily's credential env NAME (never a secret value), saves the
 * replace-domain patch, and proves the echo survives reload. Diagnostics run
 * only on demand; empty + error scenarios cover fail-closed and check-failed.
 */
async function scenarioSettingsNbSearch() {
  const searchUrl = `${WEB_URL}/settings/search?server=${encodeURIComponent(fixtureUrl())}&token=${FIXTURE_TOKEN}`;
  const openTab = async (tab) => {
    await page.locator(`#nb-search-tab-${tab}`).click();
  };
  const saveSearch = async () => {
    await page.locator('button', { hasText: S.nbSearchSave }).click();
    await waitForText(S.nbSearchSaved);
  };
  /**
   * The save row must stay in the page flow, and the control being edited must
   * never sit behind it. `block: 'end'` parks the target against the bottom of
   * the viewport — exactly where a pinned bar used to land on top of it.
   */
  const assertActionBarClears = async (target, what) => {
    const bar = page.locator('[data-search-action-bar]');
    const position = await bar.evaluate((el) => getComputedStyle(el).position);
    if (position === 'sticky' || position === 'fixed') {
      throw new Error(`the search action bar must sit in the page flow, it is ${position}`);
    }
    await target.evaluate((el) => { el.scrollIntoView({ block: 'end' }); });
    await page.waitForTimeout(60);
    const box = await target.boundingBox();
    const barBox = await bar.boundingBox();
    if (box === null || barBox === null) {
      throw new Error(`could not measure ${what} against the search action bar`);
    }
    if (box.y < barBox.y + barBox.height && barBox.y < box.y + box.height) {
      throw new Error(`${what} sits behind the search action bar`);
    }
  };
  /** Opens the one configured service's editor from the compact list. */
  const openService = async () => {
    await openTab('providers');
    const addButton = page.locator('[data-nb-search-add-service], [data-nb-search-add-service-empty]').first();
    if (await addButton.getAttribute('aria-expanded') === 'true') {
      await addButton.click();
      await page.locator('[data-nb-search-directory]').waitFor({ state: 'detached', timeout: 5000 });
    }
    const row = page.locator('[data-nb-search-service-row="exa.default"]');
    await row.waitFor({ timeout: 10_000 });
    await row.click();
    const detail = page.locator('[data-nb-search-service="exa.default"]');
    await detail.waitFor({ timeout: 10_000 });
    return detail;
  };

  await page.goto(searchUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#st-card-search-status', { timeout: 10_000 });
  await waitForText(S.nbSearchDegraded);
  const statusText = await page.locator('#st-card-search-status').textContent();
  if (!statusText?.includes(S.nbSearchReady) || !statusText.includes(S.nbSearchDegraded)) {
    throw new Error(`status card must show WebSearch ready + FetchURL degraded, saw "${statusText}"`);
  }
  await shot('settings-nbsearch');

  // SEA-01: eighteen instances ship, one is configured. The page opens on the
  // service in use as a single compact row — not eighteen open forms.
  await openTab('providers');
  await page.waitForSelector('#st-card-search-providers');
  const serviceRows = await page.locator('[data-nb-search-service-row]').count();
  if (serviceRows !== 1) {
    throw new Error(`one configured service must render exactly one row, saw ${serviceRows}`);
  }
  const onlyRow = page.locator('[data-nb-search-service-row="exa.default"]');
  const rowText = await onlyRow.textContent();
  if (!rowText.includes('Exa') || !rowText.includes('exa.default')) {
    throw new Error(`a service row leads with the human name and keeps the id secondary, saw "${rowText}"`);
  }
  if (await page.locator('[data-nb-search-service]').count() !== 1) {
    throw new Error('exactly one service editor may be open, not one per instance');
  }
  const configuredText = await page.locator('#st-card-search-providers').textContent();
  if (configuredText.includes('Needs attention')) {
    throw new Error('a configured, ready service must not carry an attention badge');
  }
  await shot('settings-nbsearch-services');

  // SEA-01: the whole catalogue stays discoverable behind one entry.
  await page.locator('[data-nb-search-add-service], [data-nb-search-add-service-empty]').first().click();
  const directory = page.locator('[data-nb-search-directory]');
  await directory.waitFor({ timeout: 10_000 });
  const directoryRows = await page.locator('[data-nb-search-directory-row]').count();
  if (directoryRows < 17) {
    throw new Error(`the directory must list the engine's whole catalogue, saw ${directoryRows}`);
  }
  await directory.locator('input[type="search"]').fill('tavily');
  if (await page.locator('[data-nb-search-directory-row="tavily.default"]').count() !== 1) {
    throw new Error('directory search must find a service that is not configured yet');
  }
  if (await page.locator('[data-nb-search-directory-row="exa.default"]').count() !== 0) {
    throw new Error('directory search must narrow the list, not decorate it');
  }
  await shot('settings-nbsearch-directory');
  await directory.locator('input[type="search"]').fill('');

  // Choosing an already-added service opens its editor; the directory closes.
  let detail = await openService();

  // SEA-05: the key list is masked until asked for, then managed row by row.
  const keys = detail.locator('[data-nb-search-keys="exa.default"]');
  await keys.getByText(S.secretSourceKiki, { exact: false }).waitFor({ timeout: 10_000 });

  // SEA-03: pasting a key is the group's one step, so the variable name is
  // reference material and lives behind its own disclosure, closed by default.
  const envField = detail.locator('[data-nb-search-credential-env]');
  const envSection = detail.locator('[data-nb-search-credential-env-section]');
  await envField.waitFor({ state: 'hidden', timeout: 3000 });
  await envSection.locator('summary').click();
  await envField.waitFor({ state: 'visible', timeout: 3000 });
  await envSection.locator('summary').click();
  await envField.waitFor({ state: 'hidden', timeout: 3000 });
  const keyGroupBox = await keys.boundingBox();
  const envSectionBox = await envSection.boundingBox();
  if (keyGroupBox === null || envSectionBox === null || envSectionBox.y < keyGroupBox.y) {
    throw new Error('the key list must lead the key group, with the variable name below it');
  }

  if (await keys.locator('[data-key-row]').count() !== 0) {
    throw new Error('a stored key list must rest masked until it is asked for');
  }
  await keys.locator('[data-key-show]').click();
  await keys.locator('[data-key-row]').first().waitFor({ timeout: 10_000 });
  const keyRows = await keys.locator('[data-key-row]').count();
  if (keyRows !== 2) throw new Error(`the fixture saved two keys, saw ${keyRows}`);
  const keyCount = await keys.locator('[data-keys-count]').textContent();
  if (!keyCount.includes('2') || !keyCount.includes('32')) {
    throw new Error(`the key list must count itself against the server limit, saw "${keyCount}"`);
  }
  const firstKey = keys.locator('[data-key-row="0"] [data-key-value]');
  if (await firstKey.getAttribute('data-key-value') !== 'masked') {
    throw new Error('a peeked key must stay masked until its own eye is used');
  }
  await keys.locator('[data-key-reveal="0"]').click();
  if (await firstKey.getAttribute('data-key-value') !== 'visible') {
    throw new Error('revealing a row must show that key');
  }
  if (!(await firstKey.textContent()).includes('fixture-managed-exa-key')) {
    throw new Error('revealing a row must show the stored key, not a placeholder');
  }
  await detail.scrollIntoViewIfNeeded();
  await shot('settings-nbsearch-keys');

  // SEA-05/SEA-03: order, strategy and cache save as one connection.
  await keys.locator('[data-key-replace]').click();
  await keys.locator('[data-key-down="0"]').click();
  // The select's data attribute sits on a `display: contents` wrapper, so the
  // click target is its trigger button — the wrapper cannot be scrolled into view.
  await detail.locator('[data-nb-search-key-strategy] button').click();
  await page.locator('button', { hasText: S.nbStrategyPriority }).click();
  await detail.locator('[data-nb-search-balance-ttl]').fill('600000');
  // The save row is a footer in the flow: nothing being edited ends up behind
  // it, at the key rows or at the advanced fields.
  await assertActionBarClears(keys.locator('[data-key-row="0"]'), 'the first key row');
  await assertActionBarClears(detail.locator('[data-nb-search-balance-ttl]'), 'the key status cache field');
  await detail.locator('[data-nb-search-balance-ttl]').scrollIntoViewIfNeeded();
  await shot('settings-nbsearch-service');
  await saveSearch();

  // Read-back: the order and the advanced settings come from the server again.
  await page.reload({ waitUntil: 'domcontentloaded' });
  detail = await openService();
  const reloadedKeys = detail.locator('[data-nb-search-keys="exa.default"]');
  await reloadedKeys.locator('[data-key-show]').click();
  await reloadedKeys.locator('[data-key-row]').first().waitFor({ timeout: 10_000 });
  await reloadedKeys.locator('[data-key-reveal="0"]').click();
  const firstAfterReload = await reloadedKeys.locator('[data-key-row="0"] [data-key-value]').textContent();
  if (!firstAfterReload.includes('fixture-managed-exa-key-2')) {
    throw new Error(`the key order did not survive a reload, first key is "${firstAfterReload}"`);
  }
  const ttlAfterReload = await detail.locator('[data-nb-search-balance-ttl]').inputValue();
  if (ttlAfterReload !== '600000') {
    throw new Error(`the key status cache did not survive a reload, saw "${ttlAfterReload}"`);
  }
  const strategyAfterReload = await detail.locator('[data-nb-search-key-strategy]').getAttribute('data-nb-search-key-strategy');
  if (strategyAfterReload !== 'priority') {
    throw new Error(`the key order setting did not survive a reload, saw "${strategyAfterReload}"`);
  }
  await shot('settings-nbsearch-reloaded');

  // SEA-07: clearing the address only clears the address.
  await detail.locator('[data-nb-search-base-url]').fill('https://example.test/search');
  await saveSearch();
  detail = page.locator('[data-nb-search-service="exa.default"]');
  await detail.locator('[data-nb-search-base-url]').fill('');
  await saveSearch();
  await page.reload({ waitUntil: 'domcontentloaded' });
  detail = await openService();
  const keptTtl = await detail.locator('[data-nb-search-balance-ttl]').inputValue();
  if (keptTtl !== '600000') {
    throw new Error(`clearing the Base URL dropped the saved key cache, saw "${keptTtl}"`);
  }
  const keptStrategy = await detail.locator('[data-nb-search-key-strategy]').getAttribute('data-nb-search-key-strategy');
  if (keptStrategy !== 'priority') {
    throw new Error(`clearing the Base URL dropped the saved key order, saw "${keptStrategy}"`);
  }
  const clearedUrl = await detail.locator('[data-nb-search-base-url]').inputValue();
  if (clearedUrl !== '') throw new Error(`the Base URL was not cleared, saw "${clearedUrl}"`);
  await detail.scrollIntoViewIfNeeded();
  await shot('settings-nbsearch-address-cleared');

  // SEA-05 concurrency: a value observed before another client rewrote it must
  // be rejected by the real version check, not written over it.
  await page.locator('#st-card-search-providers').scrollIntoViewIfNeeded();
  await detail.locator('[data-key-show]').click();
  await detail.locator('[data-key-row]').first().waitFor({ timeout: 10_000 });
  await detail.locator('[data-key-replace]').click();
  await detail.locator('[data-key-input]').fill('fixture-managed-exa-key-3');
  await detail.locator('[data-key-add]').click();
  await control({ action: 'nb_search_write_credential', instance_id: 'exa.default', value: 'fixture-other-client-key' });
  await page.locator('button', { hasText: S.nbSearchSave }).click();
  const conflictLine = page.locator('[data-feedback-tone="error"]');
  await conflictLine.waitFor({ timeout: 10_000 });
  const conflictText = await conflictLine.textContent();
  if (!conflictText.includes(S.nbSearchKeysConflict)) {
    throw new Error(`a stale editing base must surface the conflict, saw "${conflictText}"`);
  }
  const afterConflict = await control({ action: 'nb_search_credential_state', instance_id: 'exa.default' });
  if (afterConflict.data.value !== 'fixture-other-client-key') {
    throw new Error(`a conflicted key write overwrote the other client, stored "${afterConflict.data.value}"`);
  }
  await shot('settings-nbsearch-key-conflict');

  // The documented recovery: reread the server base, then save the user's list.
  await detail.locator('[data-key-show]').click();
  await page.locator('button', { hasText: S.nbSearchSave }).click();
  await waitForText(S.nbSearchSaved);
  const afterReread = await control({ action: 'nb_search_credential_state', instance_id: 'exa.default' });
  if (!String(afterReread.data.value).includes('fixture-managed-exa-key-3')) {
    throw new Error(`rereading the base must let the user's list land, stored "${afterReread.data.value}"`);
  }

  // SEA-02: a status refresh that fails *after* a key landed keeps the fact,
  // says so on every tab, and offers the retry — never a stale badge reported
  // as a fresh success.
  await control({ action: 'nb_search_caps_stall_after_write' });
  await detail.locator('[data-key-show]').click();
  await detail.locator('[data-key-replace]').click();
  await detail.locator('[data-key-input]').fill('fixture-managed-exa-key-4');
  await detail.locator('[data-key-add]').click();
  await page.locator('button', { hasText: S.nbSearchSave }).click();
  const staleNotice = page.locator('[data-nb-search-status-stale]');
  await staleNotice.waitFor({ timeout: 10_000 });
  if (await page.locator('[data-feedback-tone="success"]').count() !== 0) {
    throw new Error('a failed status refresh must not be reported as a plain success');
  }
  const staleFeedback = await page.locator('[data-feedback-tone="info"]').textContent();
  if (!staleFeedback.includes(S.nbSearchStatusStale)) {
    throw new Error(`the stale notice must name the pre-save state, saw "${staleFeedback}"`);
  }
  const afterStale = await control({ action: 'nb_search_credential_state', instance_id: 'exa.default' });
  if (!String(afterStale.data.value).includes('fixture-managed-exa-key-4')) {
    throw new Error(`a key that landed must be stored even when the status refresh failed, stored "${afterStale.data.value}"`);
  }
  await openTab('overview');
  await staleNotice.waitFor({ timeout: 5000 });
  await shot('settings-nbsearch-status-stale');
  await staleNotice.getByRole('button', { name: S.retry }).click();
  await staleNotice.waitFor({ state: 'detached', timeout: 10_000 });

  // SEA-06: the default row names the lane that is actually in use.
  await openTab('search');
  const inheritRow = page.locator('[data-nb-search-lane-inherit]');
  await inheritRow.waitFor({ timeout: 10_000 });
  const inheritText = await inheritRow.textContent();
  // The seed saves its own default, so this row names the effective one. The
  // lower layer (github.repositories) is what the engine would use without it,
  // and is not what this row is for.
  if (!inheritText.includes('exa.search')) {
    throw new Error(`the default row must name the effective default, saw "${inheritText}"`);
  }
  const effectiveStatus = await page.locator('#st-card-search-status').textContent();
  if (!effectiveStatus.includes('exa.search')) {
    throw new Error('the effective default must stay exa.search');
  }
  await page.locator('#st-card-search-defaults').scrollIntoViewIfNeeded();
  await shot('settings-nbsearch-lanes');

  // S2 mounted: the lane editor and the preset group are product surfaces now,
  // and their edits ride the same page save as everything else. The seed saves
  // a local override for exa.search, so the meaningful action here is restoring
  // the engine version of that method.
  await page.locator('[data-nb-search-lane-edit="exa.search"]').click();
  const laneEditor = page.locator('[data-nb-search-lane-editor="exa.search"]');
  await laneEditor.waitFor({ timeout: 10_000 });
  const laneOrigin = await laneEditor.locator('[data-nb-search-lane-origin]').textContent();
  if (laneOrigin.trim() === '') throw new Error('the lane editor must say where this method comes from');
  await shot('settings-nbsearch-s2-lane-editor');
  await laneEditor.locator('[data-nb-search-lane-restore]').click();
  await page.locator('[data-nb-search-preset-add]').click();
  await saveSearch();
  await page.reload({ waitUntil: 'domcontentloaded' });
  await openTab('search');
  await page.waitForSelector('[data-nb-search-lane-row="exa.search"]', { timeout: 10_000 });
  if (await page.locator('[data-nb-search-lane-overridden]').count() !== 0) {
    throw new Error('restoring the engine version must clear the local override on reload');
  }
  if (await page.locator('[data-nb-search-preset-row]').count() < 1) {
    throw new Error('the preset created on this page did not survive the save');
  }
  await page.locator('#st-card-search-defaults').scrollIntoViewIfNeeded();
  await shot('settings-nbsearch-s2-lane-reloaded');

  // S2 mounted: eight fetch groups, and only restoring every one of them goes
  // back to the lower layer instead of a Kiki snapshot.
  await openTab('fetch');
  await page.waitForSelector('[data-nb-search-fetch-combo]', { timeout: 10_000 });
  const pairs = await page.locator('[data-nb-search-fetch-input]').count();
  if (pairs !== 1) throw new Error('the fetch chain must offer one input/output pair picker');
  const seededChain = await page.locator('[data-nb-search-fetch-chain]').textContent();
  if (!seededChain.includes('direct.fetch') || !seededChain.includes('jina.reader')) {
    throw new Error(`the url → markdown chain must come from the server, saw "${seededChain}"`);
  }
  await shot('settings-nbsearch-s2-fetch');
  await page.locator('[data-nb-search-fetch-restore-all]').click();
  await saveSearch();
  await page.reload({ waitUntil: 'domcontentloaded' });
  await openTab('fetch');
  await page.waitForSelector('[data-nb-search-fetch-mode]', { timeout: 10_000 });
  const modeAfterRestore = await page.locator('[data-nb-search-fetch-mode]').getAttribute('data-nb-search-fetch-mode');
  if (modeAfterRestore !== 'source') {
    throw new Error(`restoring every group must read back as the source chain, saw "${modeAfterRestore}"`);
  }

  // S2 mounted: file scopes and the quality fallback come from the saved config.
  await openTab('advanced');
  await page.waitForSelector('[data-nb-search-quality-min]', { timeout: 10_000 });
  const qualityMin = await page.locator('[data-nb-search-quality-min]').inputValue();
  if (qualityMin !== '1200') throw new Error(`the saved quality threshold must read back, saw "${qualityMin}"`);
  await page.locator('[data-nb-search-quality-min]').scrollIntoViewIfNeeded();
  await shot('settings-nbsearch-s2-scope-quality');
  const inputValues = (selector) => page.locator(selector)
    .evaluateAll((nodes) => nodes.map((node) => node.value ?? node.textContent ?? ''));
  const scopeIds = await inputValues('[data-nb-search-filescope-id]');
  if (!scopeIds.includes('fixture-docs')) throw new Error('the saved file scope must be listed');
  const scopeRoots = await inputValues('[data-nb-search-filescope-root]');
  if (!scopeRoots.includes('C:/fixture/search-docs')) throw new Error('the saved scope root must read back');
  const markersText = await page.locator('[data-nb-search-quality-markers]').textContent();
  if (!markersText.includes('Access denied')) throw new Error('the saved blocked marker must be listed');

  // Diagnostics are explicit: nothing runs until the button is pressed.
  await openTab('advanced');
  await page.locator('#st-card-search-diagnostics').scrollIntoViewIfNeeded();
  await page.locator('button', { hasText: S.nbSearchRunCheck }).click();
  await waitForText(S.nbSearchRevision);
  await page.locator('#st-card-search-diagnostics').scrollIntoViewIfNeeded();
  await shot('settings-nbsearch-diagnostics');

  // S2 mounted: a second instance of one service. The catalogue cannot express
  // it, so it gets its own entry, its own id, slot and variable, and it is
  // editable before the server has reported it.
  await openTab('providers');
  await page.locator('[data-nb-search-new-instance]').click();
  await page.locator('[data-nb-search-provider-option="exa"]').click();
  await page.locator('[data-nb-search-instance-id]').fill('exa.second');
  // The variable rides along with the id: it is derived for this instance, so a
  // second exa account cannot inherit the first one's key. It sits behind the
  // on-demand disclosure, so open it before touching the field.
  await page.locator('[data-nb-search-instance-editor] details summary').click();
  const suggestedEnv = await page.locator('[data-nb-search-instance-env]').inputValue();
  if (suggestedEnv !== 'NB_SEARCH_EXA_SECOND_API_KEY') {
    throw new Error(`the new instance must suggest its own variable, saw "${suggestedEnv}"`);
  }
  await shot('settings-nbsearch-s2-new-instance');
  await page.locator('[data-nb-search-instance-env]').fill('NB_SEARCH_EXA_SECOND_KEY');
  await page.locator('[data-nb-search-instance-create]').click();
  const secondEditor = page.locator('[data-nb-search-service="exa.second"]');
  await secondEditor.waitFor({ timeout: 10_000 });
  const secondState = await page.locator('[data-nb-search-service-row="exa.second"] [data-nb-search-row-state]')
    .getAttribute('data-nb-search-row-state');
  if (secondState !== 'unsaved') {
    throw new Error(`an instance the server has not seen yet must not borrow a status, saw "${secondState}"`);
  }
  if (await secondEditor.locator('[data-nb-search-key-usage]').count() !== 0) {
    throw new Error('a draft instance has no server-side slot to read key status from');
  }
  // Its key goes in through the same S1 editing surface, and the page still has
  // exactly one save action at the bottom.
  await secondEditor.locator('[data-key-input]').fill('fixture-second-instance-key');
  await secondEditor.locator('[data-key-add]').click();
  await saveSearch();
  await page.reload({ waitUntil: 'domcontentloaded' });
  await openTab('providers');

  // Read back: both instances exist, told apart by id, each with its own
  // variable, and the new one's key really landed.
  const secondRowAfter = page.locator('[data-nb-search-service-row="exa.second"]');
  await secondRowAfter.waitFor({ timeout: 10_000 });
  if (await page.locator('[data-nb-search-service-row="exa.default"]').count() !== 1) {
    throw new Error('saving the second instance must not drop the first one');
  }
  await secondRowAfter.click();
  const secondEditorAfter = page.locator('[data-nb-search-service="exa.second"]');
  await secondEditorAfter.waitFor({ timeout: 10_000 });
  await secondEditorAfter.locator('[data-nb-search-credential-env-section] summary').click();
  const secondEnv = await secondEditorAfter.locator('[data-nb-search-credential-env]').inputValue();
  if (secondEnv !== 'NB_SEARCH_EXA_SECOND_KEY') {
    throw new Error(`the new instance must keep the variable typed for it, saw "${secondEnv}"`);
  }
  await secondEditorAfter.locator('[data-nb-search-credential-env-section] summary').click();
  await secondEditorAfter.locator('[data-key-show]').click();
  await secondEditorAfter.locator('[data-key-row]').first().waitFor({ timeout: 10_000 });
  await secondEditorAfter.locator('[data-key-reveal="0"]').click();
  const secondKey = await secondEditorAfter.locator('[data-key-row="0"] [data-key-value]').textContent();
  if (!secondKey.includes('fixture-second-instance-key')) {
    throw new Error(`the key written for the new instance did not read back, saw "${secondKey}"`);
  }
  await page.locator('#st-card-search-providers').scrollIntoViewIfNeeded();
  await shot('settings-nbsearch-s2-two-instances');

  // Removing one instance leaves the other alone: count the sibling's keys
  // first, then check they are all still there afterwards.
  await page.locator('[data-nb-search-service-row="exa.default"]').click();
  const survivor = page.locator('[data-nb-search-service="exa.default"]');
  await survivor.waitFor({ timeout: 10_000 });
  await survivor.locator('[data-key-show]').click();
  await survivor.locator('[data-key-row]').first().waitFor({ timeout: 10_000 });
  const keysBefore = await survivor.locator('[data-key-row]').count();
  await secondRowAfter.click();
  await secondEditorAfter.locator('[data-nb-search-service-remove]').click();
  await page.locator('button', { hasText: S.nbSearchRemoveConfirm }).click();
  await saveSearch();
  await page.reload({ waitUntil: 'domcontentloaded' });
  await openTab('providers');
  if (await page.locator('[data-nb-search-service-row="exa.second"]').count() !== 0) {
    throw new Error('the removed instance is still listed');
  }
  await page.locator('[data-nb-search-service-row="exa.default"]').click();
  await survivor.waitFor({ timeout: 10_000 });
  await survivor.locator('[data-key-show]').click();
  await survivor.locator('[data-key-row]').first().waitFor({ timeout: 10_000 });
  const survivorKeys = await survivor.locator('[data-key-row]').count();
  if (survivorKeys !== keysBefore) {
    throw new Error(`removing one instance touched the other one's keys: ${keysBefore} → ${survivorKeys}`);
  }

  // S2 mounted: key status is read only when the user asks for it, and an
  // unsupported balance is not dressed up as a number.
  const usage = survivor.locator('[data-nb-search-key-usage="exa.default"]');
  await usage.waitFor({ timeout: 10_000 });
  if (await usage.locator('[data-nb-search-key-usage-result]').count() !== 0) {
    throw new Error('key status must not be read before the user asks');
  }
  await usage.locator('[data-nb-search-key-usage-load]').click();
  await page.waitForSelector('[data-nb-search-key-usage-result]', { timeout: 10_000 });
  const usageStates = await usage.locator('[data-nb-search-key-state]').allTextContents();
  if (usageStates.length !== keysBefore || usageStates.some((state) => state.trim() !== S.nbSearchKeyUnknown)) {
    throw new Error(`a service without balance support must report unknown keys, saw ${JSON.stringify(usageStates)}`);
  }
  const usageText = await usage.textContent();
  if (!usageText.includes(S.nbSearchNoBalance)) {
    throw new Error('the panel must say the service reports no balance');
  }
  await usage.scrollIntoViewIfNeeded();
  await shot('settings-nbsearch-s2-key-usage');

  // A team quota is shown per key and never summed into a total.
  await control({ action: 'scenario', name: 'settings-nbsearch-usage' });
  await page.goto(`${WEB_URL}/settings/search?tab=providers&server=${encodeURIComponent(fixtureUrl())}&token=${FIXTURE_TOKEN}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-nb-search-service-row="firecrawl.default"]', { timeout: 10_000 });
  await page.locator('[data-nb-search-service-row="firecrawl.default"]').click();
  const firecrawl = page.locator('[data-nb-search-service="firecrawl.default"]');
  const firecrawlUsage = firecrawl.locator('[data-nb-search-key-usage="firecrawl.default"]');
  await firecrawlUsage.locator('[data-nb-search-key-usage-load]').click();
  await page.waitForSelector('[data-nb-search-key-usage-result]', { timeout: 10_000 });
  const teamText = await firecrawlUsage.textContent();
  if (!teamText.includes('700')) throw new Error(`the team quota must be shown per key, saw "${teamText}"`);
  if (teamText.includes('1400')) throw new Error('two keys of one team must not be summed into a total');
  if (!teamText.includes(S.nbSearchScopeTeam)) throw new Error('the team scope must be named');
  await firecrawlUsage.scrollIntoViewIfNeeded();
  await shot('settings-nbsearch-s2-usage-team');

  // The layout frames below are written against the shipped scenario with one
  // configured service, so put it back after the second one has been borrowed.
  await control({ action: 'scenario', name: 'settings-nbsearch' });

  // Mobile width: one pane at a time, list → detail, no horizontal overflow.
  // The tab is part of the URL, so the status card is not what this step waits for.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${WEB_URL}/settings/search?tab=providers&server=${encodeURIComponent(fixtureUrl())}&token=${FIXTURE_TOKEN}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#st-card-search-providers', { timeout: 10_000 });
  await page.waitForSelector('[data-nb-search-service-row="exa.default"]', { timeout: 10_000 });
  const overflows = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  if (overflows) throw new Error('search settings overflow the mobile viewport');
  await shot('settings-nbsearch-mobile');
  // At 390 the save row stacks: the hint wraps above the buttons instead of
  // running under the save button, and it stays inside the viewport.
  const bar = page.locator('[data-search-action-bar]');
  const hintBox = await bar.locator('span').first().boundingBox();
  const saveBox = await bar.locator('button').last().boundingBox();
  if (hintBox === null || saveBox === null) throw new Error('could not measure the narrow save row');
  if (
    hintBox.x + hintBox.width > saveBox.x + 1
    && saveBox.y < hintBox.y + hintBox.height
    && hintBox.y < saveBox.y + saveBox.height
  ) {
    throw new Error('the save hint runs under the save button at 390');
  }
  if (hintBox.x + hintBox.width > 391) throw new Error('the save hint overflows the narrow viewport');
  await page.locator('[data-nb-search-service-row="exa.default"]').click();
  const narrowDetail = page.locator('[data-nb-search-service="exa.default"]');
  await narrowDetail.waitFor({ timeout: 10_000 });
  const narrowOverflows = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  if (narrowOverflows) throw new Error('the narrow service editor overflows the viewport');
  await narrowDetail.locator('[data-nb-search-service-back]').waitFor({ timeout: 5000 });
  await narrowDetail.scrollIntoViewIfNeeded();
  await shot('settings-nbsearch-mobile-detail');

  // At 390 the save row still clears the key buttons and their explanation.
  const narrowKeys = narrowDetail.locator('[data-nb-search-keys="exa.default"]');
  await narrowKeys.locator('[data-key-show]').click();
  await narrowKeys.locator('[data-key-row]').first().waitFor({ timeout: 10_000 });
  await assertActionBarClears(narrowKeys.locator('[data-key-replace]'), 'the key buttons');
  await assertActionBarClears(narrowKeys.locator('[data-key-row="0"]'), 'the first key row');
  // The narrow save row stacks its text above its buttons; neither may run under
  // the other, and the row must stay inside the viewport.
  const narrowBarText = await bar.locator('span').first().boundingBox();
  const narrowBarButton = await bar.locator('button').first().boundingBox();
  if (narrowBarText === null || narrowBarButton === null) throw new Error('could not measure the narrow save row');
  if (
    narrowBarText.x + narrowBarText.width > narrowBarButton.x + 1
    && narrowBarButton.y < narrowBarText.y + narrowBarText.height
    && narrowBarText.y < narrowBarButton.y + narrowBarButton.height
  ) {
    throw new Error('the save row text runs under its buttons at 390');
  }
  if (
    narrowBarText.x + narrowBarText.width > 391
    || narrowBarButton.x + narrowBarButton.width > 391
  ) {
    throw new Error('the narrow save row overflows the viewport');
  }
  await narrowKeys.evaluate((el) => { el.scrollIntoView({ block: 'start' }); });
  await shot('settings-nbsearch-mobile-keys');
  await page.setViewportSize({ width: 1440, height: 900 });

  // Dark palette: the runner's canonical view is light and only theme-opted-in
  // scenarios get a dark job, so this scenario takes its own dark frames. Every
  // colour here is an existing token; the point is to see it on ink.
  await page.evaluate(() => {
    let settings = {};
    try {
      settings = JSON.parse(localStorage.getItem('kiki.settings') ?? '{}');
    } catch {
      settings = {};
    }
    localStorage.setItem('kiki.settings', JSON.stringify({ ...settings, theme: 'dark' }));
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  detail = await openService();
  await page.locator('#st-card-search-providers').scrollIntoViewIfNeeded();
  await shot('settings-nbsearch-services-dark');
  const darkKeys = detail.locator('[data-nb-search-keys="exa.default"]');
  await darkKeys.locator('[data-key-show]').click();
  await darkKeys.locator('[data-key-row]').first().waitFor({ timeout: 10_000 });
  await darkKeys.locator('[data-key-reveal="0"]').click();
  await darkKeys.scrollIntoViewIfNeeded();
  await shot('settings-nbsearch-keys-dark');
  await page.evaluate(() => {
    let settings = {};
    try {
      settings = JSON.parse(localStorage.getItem('kiki.settings') ?? '{}');
    } catch {
      settings = {};
    }
    localStorage.setItem('kiki.settings', JSON.stringify({ ...settings, theme: 'light' }));
  });

  // Empty nb_search: nothing configured is a calm state, not a page of forms.
  await control({ action: 'scenario', name: 'settings-nbsearch-empty' });
  await page.goto(searchUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#st-card-search-status', { timeout: 10_000 });
  await waitForText(S.nbSearchFailClosed);
  const emptyStatus = await page.locator('#st-card-search-status').textContent();
  if (!emptyStatus?.includes(S.nbSearchUnconfigured) || !emptyStatus.includes(S.nbSearchReady)) {
    throw new Error(`empty config must show WebSearch unconfigured + FetchURL ready, saw "${emptyStatus}"`);
  }
  await shot('settings-nbsearch-empty');
  await openTab('providers');
  await waitForText(S.nbSearchServicesEmptyTitle);
  const emptyProviders = await page.locator('#st-card-search-providers').textContent();
  if (!emptyProviders.includes(S.nbSearchServicesEmptyTitle)) {
    throw new Error('an unconfigured page must say so in one line');
  }
  if (await page.locator('[data-nb-search-service-row]').count() !== 0) {
    throw new Error('an unconfigured page must not list services');
  }
  await shot('settings-nbsearch-empty-services');

  // Readiness check failure surfaces as an inline error, not a crash.
  await control({ action: 'scenario', name: 'settings-nbsearch-down' });
  await page.goto(searchUrl, { waitUntil: 'domcontentloaded' });
  await openTab('advanced');
  await page.waitForSelector('#st-card-search-diagnostics', { timeout: 10_000 });
  await page.locator('button', { hasText: S.nbSearchRunCheck }).click();
  await waitForText(S.nbSearchCheckFailed);
  const checkFailure = page.locator('#st-card-search-diagnostics').getByText(S.nbSearchCheckFailed, { exact: false });
  await checkFailure.scrollIntoViewIfNeeded();
  const failureBox = await checkFailure.boundingBox();
  const actionBarBox = await page.locator('[data-search-action-bar]').boundingBox();
  if (failureBox === null || actionBarBox === null || failureBox.y < 0
    || failureBox.y + failureBox.height > actionBarBox.y + 1) {
    throw new Error('readiness failure is clipped or covered by the search action bar');
  }
  await shot('settings-nbsearch-error');
}


/** Grouping, sorting, scope and archived visibility all live behind the
 * sidebar's ⋮ view menu now, so every view change opens it first. */
async function pickViewOption(selector) {
  if ((await page.locator('[data-view-menu]').count()) === 0) {
    await page.click('[data-view-menu-toggle]');
    await page.waitForSelector('[data-view-menu]', { timeout: 5000 });
  }
  await page.click(`[data-view-menu] ${selector}`);
}

/** Open the sidebar Filter menu (if closed) and click an option inside it. */
async function pickFilterOption(selector) {
  if ((await page.locator('[data-filter-menu]').count()) === 0) {
    await page.click('[data-filter-menu-toggle]');
    await page.waitForSelector('[data-filter-menu]', { timeout: 5000 });
  }
  await page.click(`[data-filter-menu] ${selector}`);
}

async function closeFilterMenu() {
  if ((await page.locator('[data-filter-menu]').count()) > 0) {
    await page.keyboard.press('Escape');
    await page.waitForSelector('[data-filter-menu]', { state: 'detached', timeout: 5000 });
    await page.waitForTimeout(150);
  }
}

/** The panel overlays the list's top rows, so screenshots close it first. */
async function closeViewMenu() {
  if ((await page.locator('[data-view-menu]').count()) > 0) {
    await page.keyboard.press('Escape');
    await page.waitForSelector('[data-view-menu]', { state: 'detached', timeout: 5000 });
    await page.waitForTimeout(150);
  }
}

async function scenarioSidebarOrganize() {
  // Three sessions across two workspaces; the pinned row floats to a "Pinned"
  // group and the rest bucket by recency.
  await page.waitForSelector('[data-view-menu-toggle]', { timeout: 10_000 });

  // Scope every assertion to the sidebar so the /new recent-session chips
  // (which render the same titles in the main panel) never match.
  const sidebarTitles = async () =>
    page.evaluate(() =>
      Array.from(document.querySelectorAll('aside [data-session-title]')).map((n) => n.textContent ?? ''),
    );
  const groupKeys = async () =>
    page.evaluate(() =>
      Array.from(document.querySelectorAll('aside [data-session-group]')).map((n) => n.getAttribute('data-session-group')),
    );

  await page.waitForFunction(
    () => {
      const titles = Array.from(document.querySelectorAll('aside [data-session-title]')).map((n) => n.textContent ?? '');
      return titles.some((t) => t.includes('ws-a pinned'));
    },
    undefined,
    { timeout: 10_000 },
  );

  // Pinned rows must appear above the newest unpinned row.
  const order = await sidebarTitles();
  const pinnedIdx = order.findIndex((t) => t.includes('ws-a pinned'));
  const alphaIdx = order.findIndex((t) => t.includes('ws-a alpha'));
  if (pinnedIdx < 0 || alphaIdx < 0) throw new Error(`missing rows in sidebar: ${JSON.stringify(order)}`);
  if (pinnedIdx > alphaIdx) throw new Error('pinned session did not sort above the newest unpinned session');

  // --- Resizing: the sidebar element's rendered width changes and persists.
  await page.waitForSelector('[data-sidebar-resizer]', { timeout: 5000 });
  const sidebarPxWidth = () =>
    page.evaluate(() => {
      const el = document.querySelector('[data-session-sidebar]');
      return el === null ? null : Math.round(el.getBoundingClientRect().width);
    });
  const widthBefore = await sidebarPxWidth();
  const handle = await page.locator('[data-sidebar-resizer]').boundingBox();
  if (handle === null) throw new Error('sidebar resizer has no box');
  await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
  await page.mouse.down();
  await page.mouse.move(handle.x + handle.width / 2 + 60, handle.y + handle.height / 2, { steps: 5 });
  await page.mouse.up();
  await page.waitForTimeout(200);
  const widthAfter = await sidebarPxWidth();
  const storedAfter = await page.evaluate(() => {
    try {
      return JSON.parse(localStorage.getItem('kiki.layout') ?? '{}')?.sidebarWidth;
    } catch {
      return undefined;
    }
  });
  if (widthBefore === null || widthAfter === null) throw new Error('sidebar element missing');
  if (Math.abs(widthAfter - widthBefore) < 30) {
    throw new Error(`sidebar width did not meaningfully change: ${widthBefore} -> ${widthAfter}`);
  }
  if (storedAfter === undefined || Math.abs(widthAfter - storedAfter) > 1) {
    throw new Error(`rendered sidebar width (${widthAfter}) diverges from stored width (${storedAfter})`);
  }
  await shot('sidebar-resized');

  // Double-click resets to the default.
  await page.locator('[data-sidebar-resizer]').dblclick();
  await page.waitForTimeout(200);
  const resetWidth = await sidebarPxWidth();
  if (resetWidth !== 264) {
    throw new Error(`sidebar double-click did not reset to 264 (got ${resetWidth})`);
  }

  // --- Workspace grouping: the pinned row keeps a global leading bucket and
  // the remaining buckets follow the sidebar's workspace order — pinned
  // workspaces first, then recency (the fixture's wd_…001 is the pinned one).
  await pickViewOption('[data-group-by="workspace"]');
  await closeViewMenu();
  await page.waitForFunction(
    () => document.querySelectorAll('aside [data-session-group]').length === 3,
    undefined,
    { timeout: 5000 },
  );
  const wsKeys = await groupKeys();
  if (
    wsKeys[0] !== 'pinned'
    || wsKeys[1] !== 'wd_fixture_000000000001'
    || wsKeys[2] !== 'wd_fixture_000000000000'
  ) {
    throw new Error(`unexpected workspace grouping: ${JSON.stringify(wsKeys)}`);
  }
  await shot('sidebar-group-by-workspace');

  // --- Sorting: "By name" reorders the unpinned rows within their bucket.
  await pickViewOption('[data-group-by="time"]');
  await page.waitForTimeout(200);
  await pickViewOption('[data-sort-by="title"]');
  await closeViewMenu();
  await page.waitForFunction(
    () => {
      const titles = Array.from(document.querySelectorAll('aside [data-session-title]')).map((n) => n.textContent ?? '');
      const alphaIdx = titles.findIndex((t) => t.includes('ws-a alpha'));
      const betaIdx = titles.findIndex((t) => t.includes('ws-b beta'));
      return alphaIdx >= 0 && betaIdx >= 0 && alphaIdx < betaIdx;
    },
    undefined,
    { timeout: 5000 },
  );
  await shot('sidebar-sort-by-name');

  // Restore default ordering for later assertions.
  await pickViewOption('[data-sort-by="updated-desc"]');
  await pickViewOption('[data-group-by="time"]');

  // Workspace filtering narrows the sidebar to workspace B's row only, and
  // leaves a revocable chip on the list's upper edge.
  await pickFilterOption('[data-workspace-filter="wd_fixture_000000000001"]');
  await closeFilterMenu();
  await page.waitForFunction(
    () => {
      // The title row also carries the trailing [data-session-time]; compare
      // the title alone.
      const titles = Array.from(document.querySelectorAll('aside [data-session-title]')).map((n) => {
        const text = n.textContent ?? '';
        return text.slice(0, text.length - (n.querySelector('[data-session-time]')?.textContent ?? '').length);
      });
      return titles.includes('Fixture: ws-b beta') && !titles.includes('Fixture: ws-a alpha');
    },
    undefined,
    { timeout: 5000 },
  );
  await page.waitForSelector('[data-sidebar-filter-chip="ws"]', { timeout: 5000 });
  await shot('sidebar-workspace-filter');

  // The chip's × is the shortest way back to every workspace.
  await page.click('[data-sidebar-filter-clear="ws"]');
  await page.waitForFunction(
    () => {
      // The title row also carries the trailing [data-session-time]; compare
      // the title alone.
      const titles = Array.from(document.querySelectorAll('aside [data-session-title]')).map((n) => {
        const text = n.textContent ?? '';
        return text.slice(0, text.length - (n.querySelector('[data-session-time]')?.textContent ?? '').length);
      });
      return titles.includes('Fixture: ws-a pinned') && titles.includes('Fixture: ws-a alpha');
    },
    undefined,
    { timeout: 5000 },
  );
  await shot('sidebar-pinned-group');

  // Group by None: one flat list, no group headings.
  await pickViewOption('[data-group-by="none"]');
  await closeViewMenu();
  await page.waitForFunction(
    () => document.querySelectorAll('aside [data-session-group]').length <= 1,
    undefined,
    { timeout: 5000 },
  );
  await shot('sidebar-group-none');
  await pickViewOption('[data-group-by="time"]');
  await closeViewMenu();

  // Status + archived filters compose into persisted chips that stay visible.
  await pickFilterOption('[data-status-filter="idle"]');
  await pickFilterOption('[data-archived-filter="include"]');
  await closeFilterMenu();
  await page.waitForSelector('[data-sidebar-filter-chip="status"]', { timeout: 5000 });
  await page.waitForSelector('[data-sidebar-filter-chip="archived"]', { timeout: 5000 });
  const storedFilters = await page.evaluate(() => JSON.parse(localStorage.getItem('kiki.layout') ?? '{}')?.filters);
  if (storedFilters?.status?.[0] !== 'idle' || storedFilters?.archived !== 'include') {
    throw new Error(`filters were not persisted: ${JSON.stringify(storedFilters)}`);
  }
  await shot('sidebar-filter-chips');
  await page.click('[data-sidebar-filters-clear-all]');
  await page.waitForSelector('[data-sidebar-filter-chip]', { state: 'detached', timeout: 5000 });
}

async function scenarioSidebarWorkspaceActivity() {
  const sessionId = 'session_fixture_tl_queued';
  const row = page.locator(`[data-session-row="${sessionId}"]`);
  if ((page.viewportSize()?.width ?? 1440) < 768) {
    const menu = page.locator(`button[aria-label="${S.openMenuAria}"]`).first();
    await menu.waitFor({ state: 'visible', timeout: 10_000 });
    if (await menu.getAttribute('aria-expanded') !== 'true') await menu.click();
  }
  await row.waitFor({ timeout: 15_000 });
  const location = row.locator('[data-session-location]');
  const live = row.locator('[data-session-live]');
  await location.waitFor({ timeout: 10_000 });
  await page.waitForFunction((id) => {
    const text = document.querySelector(`[data-session-row="${id}"] [data-session-live]`)?.textContent ?? '';
    return /^(Running for|已运行) /.test(text);
  }, sessionId, { timeout: 10_000 });

  const assertWorkspaceRow = async (label) => {
    if ((await location.textContent()) !== '…/fixture/workshop') throw new Error(`${label}: short workspace path missing`);
    if (await location.getAttribute('title') !== 'C:/fixture/workshop') throw new Error(`${label}: full workspace tooltip missing`);
    const runningText = (await live.textContent())?.trim() ?? '';
    if (!/^(Running for|已运行) /.test(runningText)) throw new Error(`${label}: running duration is missing: ${runningText}`);
    if (/·|queued|排队/.test(runningText)) throw new Error(`${label}: the running row still includes a queue count: ${runningText}`);
    const geometry = await row.evaluate((node) => {
      const path = node.querySelector('[data-session-location]');
      const activity = node.querySelector('[data-session-live]');
      const line = path.parentElement;
      const pathBox = path.getBoundingClientRect();
      const activityBox = activity.getBoundingClientRect();
      return {
        lineHeight: line.getBoundingClientRect().height,
        overflow: node.scrollWidth - node.clientWidth,
        separated: pathBox.right <= activityBox.left + 1,
        truncation: getComputedStyle(path).textOverflow,
        truncated: path.scrollWidth > path.clientWidth,
      };
    });
    console.log(`[check] ${label}: ${JSON.stringify(geometry)}`);
    if (geometry.lineHeight > 20 || geometry.overflow > 1 || !geometry.separated || geometry.truncation !== 'ellipsis') {
      throw new Error(`${label}: workspace and live facts do not share one compact line`);
    }
    if ((await row.textContent())?.includes(sessionId) === true) throw new Error(`${label}: bare session id leaked into the row`);
  };

  await assertWorkspaceRow('sidebar workspace and live activity');
  await shot('sidebar-workspace-activity');

  const pointRead = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return response.request().method() === 'GET' && url.pathname === `/api/sessions/${sessionId}`;
  }, { timeout: 10_000 });
  await control({
    action: 'emit_event',
    session_id: sessionId,
    frame: { type: 'session.meta.updated', payload: { sessionId, agentId: 'main', patch: { lastPrompt: 'Refresh without dropping cwd' } } },
  });
  await pointRead;
  await assertWorkspaceRow('sidebar workspace after meta point read');
  await shot('sidebar-workspace-activity-meta');

  await pickViewOption('[data-group-by="workspace"]');
  await closeViewMenu();
  await page.locator('[data-session-group="wd_fixture_000000000000"]').waitFor({ timeout: 10_000 });
  await page.locator('[data-session-group="pinned"]').waitFor({ timeout: 10_000 });
  await assertWorkspaceRow('sidebar pinned workspace and live activity');
  const namedRow = page.locator('[data-session-group-block="wd_fixture_000000000000"] [data-session-row="session_fixture_tl_current"]');
  if (await namedRow.locator('[data-session-location]').count() !== 0) throw new Error('named workspace group repeats the path');
  const ungroupedLocation = page.locator('[data-session-group-block="__none"] [data-session-row="session_7c1d9e02-5a44-4b0e-9f7d-3e2a1b0c9d8e"] [data-session-location]');
  await ungroupedLocation.waitFor({ timeout: 10_000 });
  if ((await ungroupedLocation.textContent()) !== '…/fixture/orphan') throw new Error('ungrouped bucket dropped its workspace path');
  if (await row.locator('[data-session-live]').count() !== 1) throw new Error('pinned bucket dropped live activity');
  await shot('sidebar-workspace-activity-grouped');
  await pickViewOption('[data-group-by="time"]');
  await closeViewMenu();
  await location.waitFor({ timeout: 10_000 });
}

async function scenarioSidebarInbox() {
  const narrow = (page.viewportSize()?.width ?? 1440) < 768;
  const openDrawerIfNarrow = async () => {
    if (!narrow) return;
    const sidebar = page.locator('[data-session-sidebar]');
    const visible = await sidebar.evaluate((el) => {
      const box = el.getBoundingClientRect();
      return box.x >= -2 && box.width > 0;
    }).catch(() => false);
    if (!visible) {
      await page.locator(`button[aria-label="${S.openMenuAria}"]`).first().click();
      await page.waitForTimeout(300);
    }
  };

  await openDrawerIfNarrow();
  await page.locator('[data-sidebar-mode="inbox"][aria-selected="true"]').waitFor({ timeout: 10_000 });
  await page.locator('[data-sidebar-inbox]').waitFor({ timeout: 10_000 });
  // Wait for multi-space remote row fetched over real /remote-connections/:id/call broker.
  await page.locator('[data-inbox-row="session_remote_done"]').waitFor({ timeout: 12_000 });

  // Single two-tier badge on Inbox tab, zero duplicate badge on Activity bell.
  const badges = await page.locator('[data-activity-badge]').count();
  const bellBadges = await page.locator('[data-nav-activity] [data-activity-badge]').count();
  if (badges !== 1 || bellBadges !== 0) {
    throw new Error(`sidebar-inbox: expected single Inbox badge (got total=${badges}, bell=${bellBadges})`);
  }

  // Verify 18px Zone 1 keyline alignment on desktop.
  if (!narrow) {
    const keyline = await page.evaluate(() => {
      const aside = document.querySelector('[data-session-sidebar]');
      const scope = document.querySelector('[data-space-scope-pill]');
      const newBtn = document.querySelector('[data-new-session]');
      const modeSwitch = document.querySelector('[data-sidebar-mode-switch]');
      if (!aside || !scope || !newBtn || !modeSwitch) return null;
      const base = aside.getBoundingClientRect().left;
      return {
        scopeLeft: Math.round(scope.getBoundingClientRect().left - base),
        newBtnLeft: Math.round(newBtn.getBoundingClientRect().left - base),
        modeSwitchLeft: Math.round(modeSwitch.getBoundingClientRect().left - base),
      };
    });
    console.log(`[check] sidebar-inbox keyline: ${JSON.stringify(keyline)}`);
  }

  // 1. Populated multi-space Inbox (local + online remote + bottom Working drawer).
  await shot('sidebar-inbox-populated');

  // 2. Hover + @base-ui/react snooze popover on a done row (desktop only so touch drawer stays clean).
  if (!narrow) {
    const doneRow = page.locator('[data-inbox-row="session_inbox_done"]');
    await doneRow.hover();
    await doneRow.locator('[data-inbox-action="snooze"]').click();
    await page.locator('[data-snooze-preset="1h"]').waitFor({ state: 'visible', timeout: 5_000 });
    await shot('sidebar-inbox-snooze-popover');
    await page.locator('[data-snooze-preset="1h"]').click();
    await page.locator('[data-inbox-drawer="snoozed"]').waitFor({ timeout: 5_000 });
  }

  // 3. SpaceScopeControl popover showing All computers + This computer + paired computers + Spaces.
  await page.locator('[data-space-scope-pill="all"]').click();
  await page.locator('[data-space-scope-all]').waitFor({ state: 'visible', timeout: 5_000 });
  const menuText = (await page.locator('[data-space-switcher-menu]').textContent()) ?? '';
  if (menuText.includes('⌃⌥') || menuText.includes('另一个空间') || menuText.includes('在新窗口打开')) {
    throw new Error(`sidebar-inbox: forbidden legacy text leaked into SpaceSwitchSheet: ${menuText}`);
  }
  await shot('sidebar-inbox-space-popover');

  // 4. Focus This computer (0ms filter), then return to All computers.
  const localFilter = page.locator('[data-space-computer-local]');
  if (await localFilter.count() > 0 && await localFilter.isEnabled()) {
    await localFilter.click();
    await page.locator('[data-space-scope-pill]:not([data-space-scope-pill="all"])').waitFor({ timeout: 5_000 });
    await shot('sidebar-inbox-space-focused');
    await page.locator('[data-space-switcher]').click();
    await page.locator('[data-space-scope-all]').waitFor({ state: 'visible', timeout: 5_000 });
    await page.locator('[data-space-scope-all]').click();
    await page.locator('[data-space-scope-pill="all"]').waitFor({ timeout: 5_000 });
  } else {
    await page.keyboard.press('Escape');
  }

  // 5. Switch to Sessions view -> verify unified multi-computer rows + 72h cold fold ("Older · 2" / "更早 · 2").
  await page.locator('[data-sidebar-mode="sessions"]').click();
  await page.locator('[data-sidebar-cold-fold="collapsed"]').waitFor({ timeout: 8_000 });
  await page.locator('[data-session-row="session_remote_done"]').waitFor({ timeout: 8_000 });
  await shot('sidebar-sessions-cold-fold');

  // 5b. Open remote session in-place (`/p/:connectionId/s/:sessionId`) and verify active highlight.
  await page.locator('[data-session-row="session_remote_done"] button').first().click();
  await page.waitForURL(/\/p\/11111111-1111-4111-8111-111111111111\/s\/session_remote_done/, { timeout: 10_000 });
  await page.locator('[data-composer-input][contenteditable="true"]').waitFor({ timeout: 10_000 });
  await page.waitForTimeout(300);
  await shot('sidebar-remote-session-inplace');

  // 6. Switch back to Inbox, clear remaining active items to verify Inbox-Zero empty state + bottom drawers.
  await openDrawerIfNarrow();
  await page.locator('[data-sidebar-mode="inbox"]').click();
  await page.locator('[data-sidebar-inbox]').waitFor({ timeout: 5_000 });
  for (let i = 0; i < 6; i += 1) {
    const activeRows = page.locator('[data-inbox-active-list] [data-inbox-row]');
    if (await activeRows.count() === 0) break;
    const firstRow = activeRows.first();
    await firstRow.hover().catch(() => undefined);
    const settleBtn = firstRow.locator('[data-inbox-action="settle"]');
    if (await settleBtn.count() > 0) {
      await settleBtn.click({ force: true });
    } else {
      await firstRow.locator('[data-inbox-action="snooze"]').click({ force: true });
      await page.locator('[data-snooze-preset="1h"]').click();
    }
    await page.waitForTimeout(120);
  }
  await page.locator('[data-inbox-all-clear]').waitFor({ timeout: 8_000 });
  await shot('sidebar-inbox-all-clear');

  // 7. NewSessionPage target space chip (when >1 writable space exists in All spaces).
  if (!narrow) {
    await page.locator('[data-new-session]').click();
    await page.waitForURL(/\/new/, { timeout: 10_000 });
    const spaceChip = page.locator('[data-hero-target-space]');
    await spaceChip.waitFor({ timeout: 8_000 });
    await spaceChip.click();
    await page.locator('[data-hero-space-menu]').waitFor({ state: 'visible', timeout: 5_000 });
    await shot('new-session-space-chip');
    await page.keyboard.press('Escape');
  }
}

async function scenarioResponsive() {
  await selectSession('Fixture: settings demo');

  const widths = [1440, 1024, 768, 320];
  for (const width of widths) {
    await resizeViewport(width);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('text=Fixture: settings demo', { timeout: 10_000 });
    await page.waitForTimeout(600);
    await shot(`responsive-session-${width}`);

    const railToggle = page.locator(`button[aria-label="${S.togglePanelAria}"]`);
    await railToggle.waitFor({ timeout: 10_000 });
    if ((await railToggle.getAttribute('aria-expanded')) !== 'true') {
      await railToggle.click();
    }
    await page.waitForTimeout(400);
    await shot(`responsive-rail-${width}`);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(200);

    if (width < 768) {
      await page.click(`button[aria-label="${S.openMenuAria}"]`);
      await page.waitForTimeout(400);
      await shot(`responsive-sidebar-${width}`);
      await page.keyboard.press('Escape');
      await page.waitForTimeout(200);
    }

    await page.goto(`${WEB_URL}/settings?server=${encodeURIComponent(fixtureUrl())}&token=${FIXTURE_TOKEN}`, {
      waitUntil: 'domcontentloaded',
    });
    await page.waitForSelector(`text=${S.settings}`, { timeout: 10_000 });
    await page.waitForTimeout(400);
    await shot(`responsive-settings-${width}`);

    // Return to the session for the next width iteration.
    await page.goto(`${WEB_URL}/?server=${encodeURIComponent(fixtureUrl())}&token=${FIXTURE_TOKEN}`, {
      waitUntil: 'domcontentloaded',
    });
  }
}

/**
 * Queue rows rest as one summary line tucked behind the composer and keep
 * their actions in a hover-revealed group: open the strip when it is folded,
 * then point at the row the way a user would before reaching its action.
 */
async function queueRowAction(row, label) {
  await openQueueStrip();
  await row.hover();
  return row.locator(`button[aria-label="${label}"]`);
}

/** The queue's rows grow inside the composer card: open them from the row. */
async function openQueueStrip() {
  const tab = page.locator('[data-composer-header] [data-header-toggle="queue"]');
  if ((await tab.getAttribute('aria-expanded')) !== 'true') await tab.click();
  await page.locator('[data-queue-strip]').waitFor({ state: 'visible', timeout: 5000 });
  // Let the detail's rise land before a row is hovered or shot.
  await page.waitForTimeout(500);
}

/** The goal's detail grows inside the composer card: open it from the row. */
async function openGoalDrawer() {
  const tab = page.locator('[data-composer-header] [data-header-toggle="goal"]');
  await tab.waitFor({ timeout: 10_000 });
  if ((await tab.getAttribute('aria-expanded')) !== 'true') await tab.click();
  await page.locator('[data-goal-card]').waitFor({ state: 'visible', timeout: 5000 });
  await page.waitForTimeout(500);
}

async function scenarioQueue() {
  await selectSession('Fixture: queue');
  await sendPrompt('A: hold the floor.');
  await waitForText('A holds the floor.');
  // The busy composer keeps a mouse path to the queue: fill, then click Send.
  await page.fill('textarea', 'B: wait your turn.');
  await page.click(`button[aria-label="${S.queuePromptAria}"]`);
  console.log('[flow] queued via the busy Send button');
  // The parked prompt surfaces in the queue bar only — the transcript stays
  // clean until the prompt actually starts running.
  await page.waitForSelector(`text=${S.onePromptQueued}`, { timeout: 10_000 });
  const bBlocks = page.locator('[role="log"] [data-block-id^="user-"]', { hasText: 'B: wait your turn.' });
  if ((await bBlocks.count()) !== 0) {
    throw new Error(`queued prompt leaked into the transcript: ${await bBlocks.count()} block(s)`);
  }
  await shot('queue-queued');
  // Release A → B promotes to running: its user block lands in the transcript
  // exactly once and the queue bar clears.
  await control({ action: 'release', session_id: 'session_fixture_queue' });
  await waitForText('B runs after A.');
  await bBlocks.waitFor({ timeout: 10_000 });
  if ((await bBlocks.count()) !== 1) {
    const ids = await page.evaluate(() =>
      Array.from(document.querySelectorAll('[role="log"] [data-block-id]')).map((n) => n.getAttribute('data-block-id')),
    );
    console.log('[debug] block ids at promotion:', JSON.stringify(ids));
    throw new Error(`B user block duplicated after promotion: ${await bBlocks.count()}`);
  }
  if ((await page.locator(`text=${S.queueBarPattern}`).count()) !== 0) throw new Error('queue bar still visible after promotion');
  await shot('queue-promoted');
  // Removing a parked prompt leaves no transcript trace at all: it never
  // started, so there is no user block and no aborted marker.
  await sendPrompt('A: hold the floor.', 'queue');
  await page.waitForSelector('[data-header-working]', { timeout: 10_000 });
  await sendPrompt('B: cancel me.', 'queue');
  await page.waitForSelector(`text=${S.onePromptQueued}`, { timeout: 10_000 });
  const cancelRow = page.locator('[data-queue-strip] li', { hasText: 'B: cancel me.' });
  await (await queueRowAction(cancelRow, S.removeQueued)).click();
  await cancelRow.locator(`button[aria-label="${S.queueRemoveConfirm}"]`).click();
  await page.waitForSelector('[data-queue-strip]', { state: 'detached', timeout: 10_000 });
  if ((await page.locator('[role="log"] [data-block-id^="user-"]', { hasText: 'B: cancel me.' }).count()) !== 0) {
    const ids = await page.evaluate(() =>
      Array.from(document.querySelectorAll('[role="log"] [data-block-id]')).map((n) => n.getAttribute('data-block-id')),
    );
    console.log('[debug] block ids at removal leak:', JSON.stringify(ids));
    throw new Error('removed queued prompt leaked into the transcript');
  }
  if ((await page.locator(`text=${S.queueBarPattern}`).count()) !== 0) {
    throw new Error('queue bar survived the removal');
  }
  await shot('queue-cancelled');
  await control({ action: 'release', session_id: 'session_fixture_queue' });
  await page.waitForSelector('[data-header-working]', { state: 'detached', timeout: 10_000 }).catch(() => undefined);

  // Queue strip: two parked prompts render as ordered rows above the composer.
  await sendPrompt('A: hold the floor.', 'queue');
  await page.waitForSelector('[data-header-working]', { timeout: 10_000 });
  await sendPrompt('B: steer me in.', 'queue');
  // Back-to-back queueing must wait out the previous send's draft clear,
  // otherwise the next fill is wiped before Enter fires.
  await page.waitForSelector('[data-composer-header] [data-header-toggle="queue"]', { state: 'attached', timeout: 10_000 });
  await page.waitForFunction(() => document.querySelector('textarea')?.value === '');
  await sendPrompt('C: clear me out.', 'queue');
  await page.waitForSelector(`text=${S.twoPromptsQueued}`, { timeout: 10_000 });
  await openQueueStrip();
  const strip = page.locator('[data-queue-strip]');
  if ((await strip.locator('li').count()) !== 2) {
    throw new Error(`expected 2 queue-strip rows, saw ${await strip.locator('li').count()}`);
  }
  // At rest the queue is text in the composer's top row ("2 queued");
  // its rows expand inside the card and collapse again on Escape.
  const queueTab = page.locator('[data-composer-header] [data-header-toggle="queue"]');
  // The detail stays as the user left it (the cancel step above opened it);
  // Escape from its half collapses it back to the resting row.
  if ((await queueTab.getAttribute('aria-expanded')) === 'true') {
    await queueTab.focus();
    await page.keyboard.press('Escape');
    await page.waitForTimeout(400);
  }
  if ((await queueTab.getAttribute('aria-expanded')) !== 'false') {
    throw new Error('queue detail did not default to collapsed');
  }
  if (!((await queueTab.innerText()).includes(S.twoPromptsQueued))) {
    throw new Error('composer row does not carry the queue count');
  }
  await page.waitForTimeout(400);
  await shot('queue-collapsed');
  await openQueueStrip();
  if ((await queueTab.getAttribute('aria-expanded')) !== 'true') {
    throw new Error('queue half did not expand its rows');
  }
  if ((await strip.locator('li:visible').count()) !== 2) {
    throw new Error('expanded queue detail hid its rows');
  }
  // Let the rows' anim-enter fade finish before the shot.
  await page.waitForTimeout(600);
  await shot('queue-two-rows');

  // Edit round-trip: the row's Edit parks its text in the composer (banner +
  // confirm icon + row badge), Enter replaces the prompt AT ITS SLOT.
  await (await queueRowAction(strip.locator('li', { hasText: 'C: clear me out.' }), S.queueEditRowAria)).click();
  await page.waitForFunction(() => document.querySelector('textarea')?.value === 'C: clear me out.');
  await page.waitForSelector(`text=${S.queueEditBanner}`, { timeout: 5000 });
  if ((await page.locator(`button[aria-label="${S.queueEditConfirmAria}"]`).count()) !== 1) {
    throw new Error('composer send button did not switch to the queue-edit confirm');
  }
  if ((await strip.locator('li [data-queue-edit-status]').count()) !== 1) {
    throw new Error('edited row did not pick up its editing status');
  }
  // Edit hold: C (#2) is edited, so B (#1, ahead) still sends as usual and
  // the notice says so; nothing sits behind C.
  if ((await strip.locator('[data-queue-hold-notice]').count()) !== 1) {
    throw new Error('queue detail did not explain the edit hold');
  }
  if ((await strip.locator('[data-queue-waits-hint]').count()) !== 0) {
    throw new Error('a row ahead of the edit was marked as waiting');
  }
  // The banner and badge mount with anim-enter — let the fade land.
  await page.waitForTimeout(300);
  await shot('queue-edit-roundtrip');
  await page.fill('textarea', 'C: clear me out. (edited)');
  await page.press('textarea', 'Control+Enter');
  await page.waitForSelector('[data-queue-edit-banner]', { state: 'detached', timeout: 10_000 });
  // Confirmed: the composer hands the pre-edit draft back (empty here)…
  await page.waitForFunction(() => document.querySelector('textarea')?.value === '');
  // …and the row keeps its #2 slot with the new text — no requeue to the tail.
  await page.waitForFunction(
    (expected) => {
      const rows = Array.from(document.querySelectorAll('[data-queue-strip] ol > li:not([aria-hidden])'));
      return rows.length === 2 && rows[1]?.textContent?.includes(expected) === true;
    },
    'C: clear me out. (edited)',
    { timeout: 10_000 },
  );
  await shot('queue-edit-confirmed');

  // Real mouse reorder in both directions, through the shipped move handler
  // and fixture HTTP receipt + prompt.moved projection (no dispatched DnD).
  const dragQueued = async (sourceText, targetText, after) => {
    const source = await strip.locator('[data-queue-item]', { hasText: sourceText })
      .locator(`button[aria-label="${S.queueDragHandleAria}"]`).boundingBox();
    const target = await strip.locator('[data-queue-item]', { hasText: targetText }).boundingBox();
    if (source === null || target === null) throw new Error('queue drag geometry missing');
    const receipt = page.waitForResponse((response) => response.request().method() === 'POST' && response.url().endsWith(':move'));
    await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2);
    await page.mouse.down();
    await page.mouse.move(target.x + target.width / 2, target.y + target.height * (after ? 0.8 : 0.2), { steps: 12 });
    await page.mouse.up();
    const response = await receipt;
    if (!response.ok()) throw new Error(`queue move failed: ${response.status()}`);
    const expectedFirst = after ? targetText : sourceText;
    await page.waitForFunction((expected) => document.querySelector('[data-queue-item]')?.textContent?.includes(expected) === true, expectedFirst);
    await page.waitForTimeout(300);
  };
  await dragQueued('C: clear me out. (edited)', 'B: steer me in.', false);
  await shot('queue-mouse-up');
  await dragQueued('C: clear me out. (edited)', 'B: steer me in.', true);
  await shot('queue-mouse-down');

  // Keyboard reorder still goes through the same authoritative move path.
  const rowTexts = async () =>
    page.evaluate(() =>
      Array.from(document.querySelectorAll('[data-queue-strip] ol > li:not([aria-hidden])')).map(
        (row) => row.textContent ?? '',
      ),
    );
  await strip.locator('li', { hasText: 'C: clear me out. (edited)' })
    .locator(`button[aria-label="${S.queueDragHandleAria}"]`)
    .press('ArrowUp');
  await page.waitForFunction(
    (expected) => {
      const rows = Array.from(document.querySelectorAll('[data-queue-strip] ol > li:not([aria-hidden])'));
      return rows.length === 2 && rows[0]?.textContent?.includes(expected) === true;
    },
    'C: clear me out. (edited)',
    { timeout: 10_000 },
  );
  if (!((await rowTexts())[1] ?? '').includes('B: steer me in.')) {
    throw new Error('keyboard reorder did not land B below C');
  }
  // Reordering moves the DOM rows, which replays their anim-enter fade — let
  // it finish before the shot.
  await page.waitForTimeout(600);
  await shot('queue-reordered');

  // Send now (wire steer): B leaves the queue immediately while A keeps
  // running; the strip drops to one row and B's user block lands in the
  // transcript. C stays parked without any transcript trace.
  await (await queueRowAction(strip.locator('li', { hasText: 'B: steer me in.' }), S.sendNow)).click();
  await page.waitForSelector(`text=${S.onePromptQueued}`, { timeout: 10_000 });
  if ((await strip.locator('li').count()) !== 1) throw new Error('steered prompt stayed in the strip');
  const steeredBlock = page.locator('[role="log"] [data-block-id^="user-"]', { hasText: 'B: steer me in.' });
  await steeredBlock.waitFor({ timeout: 10_000 });
  if ((await steeredBlock.count()) !== 1) throw new Error('steered prompt landed in the transcript twice');
  const parkedBlock = page.locator('[role="log"] [data-block-id^="user-"]', { hasText: 'C: clear me out. (edited)' });
  if ((await parkedBlock.count()) !== 0) {
    throw new Error('still-queued prompt leaked into the transcript');
  }
  await shot('queue-steered');

  // Clear all empties the queue: confirm the dialog, then the strip and the
  // bar disappear; the cleared prompt never touches the transcript.
  await openQueueStrip();
  await page.getByRole('button', { name: S.clearQueue }).click();
  const clearDialog = page.getByRole('alertdialog', { name: S.queueClearTitle });
  await clearDialog.waitFor({ timeout: 5000 });
  await clearDialog.getByRole('button', { name: S.clearQueue }).click();
  await page.waitForSelector('[data-queue-strip]', { state: 'detached', timeout: 10_000 });
  if ((await page.locator(`text=${S.queueBarPattern}`).count()) !== 0) {
    throw new Error('queue bar survived Clear all');
  }
  if ((await parkedBlock.count()) !== 0) {
    throw new Error('cleared queued prompt leaked into the transcript');
  }
  await shot('queue-cleared');

  // Two-step remove: the first click only arms the row's Remove ("Remove?"),
  // the second actually drops the parked prompt.
  await sendPrompt('B: remove me.', 'queue');
  await page.waitForSelector('[data-composer-header] [data-header-toggle="queue"]', { state: 'attached', timeout: 10_000 });
  await page.waitForFunction(() => document.querySelector('textarea')?.value === '');
  await sendPrompt('C: remove me too.', 'queue');
  await page.waitForSelector(`text=${S.twoPromptsQueued}`, { timeout: 10_000 });
  const removeRow = strip.locator('li', { hasText: 'B: remove me.' });
  await (await queueRowAction(removeRow, S.removeQueued)).click();
  // Armed, not executed: both rows are still there and the button now asks.
  await page.waitForSelector(`button[aria-label="${S.queueRemoveConfirm}"]`, { timeout: 5000 });
  if ((await strip.locator('li').count()) !== 2) {
    throw new Error('an armed (not confirmed) Remove dropped the row');
  }
  // The hover-revealed action group fades in (transition-opacity) — let it land.
  await page.waitForTimeout(300);
  await shot('queue-remove-armed');
  await removeRow.locator(`button[aria-label="${S.queueRemoveConfirm}"]`).click();
  await page.waitForSelector(`text=${S.onePromptQueued}`, { timeout: 10_000 });
  if ((await strip.locator('li').count()) !== 1) {
    throw new Error('confirmed Remove did not drop the row');
  }
  if ((await strip.locator('li', { hasText: 'B: remove me.' }).count()) !== 0) {
    throw new Error('removed row is still in the strip');
  }
  await shot('queue-remove-confirmed');
  // Leave the session clean: clear the leftover row, then release the floor.
  await openQueueStrip();
  await page.getByRole('button', { name: S.clearQueue }).click();
  const tailClearDialog = page.getByRole('alertdialog', { name: S.queueClearTitle });
  await tailClearDialog.waitFor({ timeout: 5000 });
  await tailClearDialog.getByRole('button', { name: S.clearQueue }).click();
  await page.waitForSelector('[data-queue-strip]', { state: 'detached', timeout: 10_000 });
  await control({ action: 'release', session_id: 'session_fixture_queue' });
  await page.waitForSelector('[data-header-working]', { state: 'detached', timeout: 10_000 }).catch(() => undefined);
}

async function scenarioSendTiming() {
  const SID = 'session_fixture_send_timing';
  await selectSession('Fixture: send timing');
  await page.fill('textarea', 'Run the suite.');
  const send = page.locator('button[data-send-ready]');
  await send.hover();
  await page.waitForTimeout(250);
  if (await page.locator('[data-send-timing-menu]').count() !== 0) throw new Error('idle composer offered busy send timings');
  await send.click();
  await page.locator('[data-header-working]').waitFor();
  await page.waitForFunction(() => document.querySelector('textarea')?.value === '');
  await page.fill('textarea', 'After the subagents.');
  await page.locator('textarea').hover();
  await send.hover();
  const menu = page.locator('[data-send-timing-menu]');
  await menu.waitFor();
  for (const timing of ['default', 'now', 'subagents_done', 'tasks_done']) {
    await menu.locator(`[data-send-timing="${timing}"]`).waitFor();
  }
  await shot('send-timing-hover');
  const promptResponse = (text) => page.waitForResponse((response) => response.request().method() === 'POST' && response.request().postData()?.includes(text));
  let submitted = promptResponse('After the subagents.');
  await menu.locator('[data-send-timing="subagents_done"]').click();
  await submitted;
  await page.waitForFunction(() => document.querySelector('textarea')?.value === '');
  let state = await control({ action: 'session', session_id: SID });
  if (state.data.last_prompt_submission.append_timing !== 'subagents_done') throw new Error(`subagent timing did not reach the prompt wire: ${JSON.stringify(state.data.last_prompt_submission)}`);

  await resizeViewport(390);
  await page.fill('textarea', 'After all tasks.');
  await send.focus();
  await page.keyboard.press('ArrowUp');
  await menu.waitFor();
  if (!await menu.locator('[data-send-timing="tasks_done"]').evaluate((node) => node === document.activeElement)) throw new Error('ArrowUp did not focus the last timing');
  const box = await menu.boundingBox();
  if (box === null || box.x < -1 || box.x + box.width > 391) throw new Error('send timing menu overflows the mobile viewport');
  await shot('send-timing-keyboard-390');
  submitted = promptResponse('After all tasks.');
  await page.keyboard.press('Enter');
  await submitted;
  await page.waitForFunction(() => document.querySelector('textarea')?.value === '');
  state = await control({ action: 'session', session_id: SID });
  if (state.data.last_prompt_submission.append_timing !== 'tasks_done') throw new Error('task timing did not reach the prompt wire');

  // Each explicit timing applies once: the ordinary send keeps the configured default.
  await page.fill('textarea', 'Use the default timing again.');
  submitted = promptResponse('Use the default timing again.');
  await send.click();
  await submitted;
  await page.waitForFunction(() => document.querySelector('textarea')?.value === '');
  state = await control({ action: 'session', session_id: SID });
  if (state.data.last_prompt_submission.append_timing !== 'agent_idle') throw new Error('one-shot timing changed the default send');
  await openQueueStrip();
  await shot('send-timing-queued-390');
}

async function scenarioBurst() {
  // Instrument BEFORE the app boots: count WS messages, wrap fetch to time
  // prompt POSTs, and collect longtasks. The runner already reloaded once for
  // this scenario; reload again so the init script wins over the app socket.
  await page.addInitScript(() => {
    window.__wsMessages = 0;
    window.__promptFetches = [];
    window.__longtasks = [];
    const OriginalWebSocket = window.WebSocket;
    window.WebSocket = class extends OriginalWebSocket {
      constructor(...args) {
        super(...args);
        this.addEventListener('message', () => {
          window.__wsMessages += 1;
        });
      }
    };
    const originalFetch = window.fetch;
    window.fetch = (input, init) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (typeof url === 'string' && url.includes('/prompts') && (init?.method ?? 'GET') === 'POST') {
        window.__promptFetches.push(performance.now());
      }
      return originalFetch(input, init);
    };
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) window.__longtasks.push(entry.duration);
    }).observe({ entryTypes: ['longtask'] });
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector(`text=${S.newSession}`, { timeout: 15_000 });
  await selectSession('Fixture: burst');
  // Idle baseline: the same press→POST path before any flood begins.
  await page.fill('textarea', 'Start the burst.');
  const idlePressedAt = await page.evaluate(() => performance.now());
  await page.press('textarea', 'Control+Enter');
  await page.waitForFunction(() => window.__promptFetches.length > 0, undefined, { timeout: 5000 });
  const idleLatency = await page.evaluate(
    (start) => window.__promptFetches[0] - start,
    idlePressedAt,
  );
  console.log(`[check] idle prompt POST initiation baseline: ${idleLatency.toFixed(1)}ms`);
  // Catch the storm while it is arriving: poll the in-page WS message counter.
  const baselineCount = await page.evaluate(() => window.__wsMessages);
  let streaming = false;
  for (let i = 0; i < 120; i += 1) {
    const current = await page.evaluate(() => window.__wsMessages);
    if (current - baselineCount > 100) {
      streaming = true;
      break;
    }
    await page.waitForTimeout(25);
  }
  if (!streaming) throw new Error('burst frames never streamed');
  // Mid-burst: a prompt POST must still initiate inside ~100ms. Both clocks
  // are the page's performance.now(): the gap covers event-queue wait plus
  // React handling plus fetch initiation — exactly what starvation destroys.
  const fetchesBefore = await page.evaluate(() => window.__promptFetches.length);
  await page.fill('textarea', 'B: second during burst.');
  const pressedAt = await page.evaluate(() => performance.now());
  // Ctrl+Enter is the product's busy-state "send now" shortcut: it steers
  // the prompt into A instead of leaving it in the queue. Use the ordinary
  // busy-state send button so this walk exercises queue → promotion.
  await page.getByRole('button', { name: S.queuePromptAria }).click();
  await page.waitForFunction((before) => window.__promptFetches.length > before, fetchesBefore, { timeout: 5000 });
  const latency = await page.evaluate(
    (start) => window.__promptFetches[window.__promptFetches.length - 1] - start,
    pressedAt,
  );
  const framesAtSend = await page.evaluate(() => window.__wsMessages);
  console.log(
    `[check] mid-burst prompt POST initiation: ${latency.toFixed(1)}ms (idle baseline ${idleLatency.toFixed(1)}ms)`,
  );
  // The second prompt parked behind the parked turn (A holds a release gate
  // after the storm, so B deterministically lands in the server queue). A
  // queued prompt shows in the strip only — never in the transcript.
  const queueToggle = page.locator('[data-composer-header] [data-header-toggle="queue"]');
  try {
    await queueToggle.waitFor({ state: 'attached', timeout: 30_000 });
  } catch (error) {
    const ids = await page.evaluate(() =>
      Array.from(document.querySelectorAll('[role="log"] [data-block-id]')).map((n) => n.getAttribute('data-block-id')),
    );
    console.log('[debug] block ids at chip timeout:', JSON.stringify(ids));
    throw error;
  }
  await shot('burst-queued');
  // Let A finish; B must leave the queue through promotion before its script
  // emits the reply. This distinguishes a real queue drain from a missing B.
  await control({ action: 'release', session_id: 'session_fixture_burst' });
  await waitForText('Burst survived — the composer stayed responsive.', 90_000);
  await queueToggle.waitFor({ state: 'detached', timeout: 30_000 });
  await waitForText('Second prompt landed after the burst — exactly once.', 30_000);
  await page.waitForTimeout(600);
  const report = await page.evaluate(() => ({
    frames: window.__wsMessages,
    longtasks: window.__longtasks.length,
    maxLongtask: window.__longtasks.length > 0 ? Math.max(...window.__longtasks) : 0,
  }));
  console.log(
    `[check] burst frames=${report.frames} (at B send: ${framesAtSend}) longtasks=${report.longtasks} maxLongtask=${report.maxLongtask.toFixed(0)}ms`,
  );
  if (report.frames - framesAtSend < 1000) {
    throw new Error('B was not sent mid-burst — the storm had already drained');
  }
  if (report.maxLongtask > 800) {
    throw new Error(`main-thread longtask ${report.maxLongtask.toFixed(0)}ms during burst`);
  }
  // Latency asserted after reporting so a failing run still prints the full
  // profile. Pre-pipeline this was seconds (a publish + full render per
  // frame); the budget is 250ms over the idle floor — an order of magnitude
  // below the starvation failure mode, tolerant of shared-machine load.
  if (latency > idleLatency + 250) {
    throw new Error(
      `prompt POST took ${latency.toFixed(1)}ms to initiate mid-burst (idle ${idleLatency.toFixed(1)}ms)`,
    );
  }
  const bBlocks = page.locator('[role="log"] [data-block-id^="user-"]', { hasText: 'B: second during burst.' });
  if ((await bBlocks.count()) !== 1) throw new Error(`expected one B user block, saw ${await bBlocks.count()}`);
  await shot('burst');
}

async function scenarioSubagentsBurst() {
  await selectSession('Fixture: subagents burst');
  await page.waitForSelector(`text=${S.blankPage}`, { timeout: 10_000 });
  await page.evaluate(() => {
    window.__mainMutations = 0;
    new MutationObserver((records) => {
      window.__mainMutations += records.length;
    }).observe(document.querySelector('main'), {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
    });
  });
  const emitted = await control({ action: 'burst', session_id: 'session_fixture_subagents_burst', count: 8000 });
  console.log(`[check] hidden child deltas emitted: ${emitted.data?.emitted}`);
  await page.waitForTimeout(700); // let any straggler flush land
  const mutations = await page.evaluate(() => window.__mainMutations);
  console.log(`[check] main-DOM mutations during hidden child burst: ${mutations}`);
  if (mutations > 2) throw new Error(`hidden child deltas caused ${mutations} main-DOM mutations`);
  // The scoped per-agent channel captured the stream: open the agent page and
  // fire a second burst — the tool card materializes without a main resync.
  await page.goto(
    `${WEB_URL}/s/session_fixture_subagents_burst/agent/agent-hidden?server=${encodeURIComponent(fixtureUrl())}&token=${FIXTURE_TOKEN}`,
    { waitUntil: 'domcontentloaded' },
  );
  // The subagent note is a header tooltip now; wait on the workspace itself.
  await page.waitForSelector('[data-agent-workspace-target="agent-hidden"] [data-transcript-scroll]', { timeout: 15_000 });
  await page.waitForSelector('[data-composer-variant="subagent"]', { timeout: 15_000 });
  await control({ action: 'burst', session_id: 'session_fixture_subagents_burst', count: 500 });
  await page.waitForSelector('[data-block-id="tool-burst-call"]', { timeout: 15_000 });
  await page.waitForTimeout(400);
  await shot('subagents-burst-agent-page');
}

async function scenarioResyncHold() {
  await selectSession('Fixture: resync hold');
  await sendPrompt('Hold my snapshot.');
  await waitForText('Settled before the hold.');
  await page.waitForSelector('[data-header-working]', { state: 'detached', timeout: 20_000 }).catch(() => undefined);
  // Hold every snapshot fetch until released below.
  const held = [];
  let holding = true;
  await page.route('**/api/klient/session-view/*/snapshot**', async (route) => {
    if (!holding) return route.continue();
    await new Promise((resolve) => held.push({ route, resolve }));
  });
  await control({ action: 'resync', session_id: 'session_fixture_resync_hold' });
  await page.waitForSelector(`text=${S.resyncing}`, { timeout: 10_000 });
  // A duplicate trigger must not stack a second in-flight snapshot.
  await control({ action: 'resync', session_id: 'session_fixture_resync_hold' });
  await page.waitForTimeout(1500);
  console.log(`[check] snapshot requests held in flight: ${held.length}`);
  if (held.length !== 1) throw new Error(`expected exactly 1 held snapshot request, saw ${held.length}`);
  await shot('resync-hold-held');
  holding = false;
  for (const { route, resolve } of held.splice(0)) {
    resolve();
    await route.continue();
  }
  await page.waitForSelector(`text=${S.resyncing}`, { state: 'detached', timeout: 15_000 });
  await page.unroute('**/api/klient/session-view/*/snapshot**');
  await page.waitForTimeout(500);
  const occurrences = await page.evaluate(
    () => document.body.innerText.split('Settled before the hold.').length - 1,
  );
  if (occurrences !== 1) throw new Error(`expected the pre-hold text exactly once, saw ${occurrences}`);
  const userBlocks = page.locator('[role="log"] [data-block-id^="user-"]', { hasText: 'Hold my snapshot.' });
  if ((await userBlocks.count()) !== 1) throw new Error(`expected one user block after resync, saw ${await userBlocks.count()}`);
  await shot('resync-hold-recovered');
}

async function scenarioReminder() {
  await selectSession('Fixture: reminder');
  await waitForText('Fixed — the flake was a missing await on the fixture client.');
  const bubbles = page.locator('[role="log"] [data-block-id^="user-"]');
  if ((await bubbles.count()) !== 1) throw new Error(`expected exactly one user bubble, saw ${await bubbles.count()}`);
  const bubbleText = await bubbles.first().innerText();
  if (!bubbleText.includes('Fix the flaky integration test.')) throw new Error('user text missing from the bubble');
  if (bubbleText.includes('system-reminder') || bubbleText.includes('repeated several times')) {
    throw new Error('reminder content leaked into the user bubble');
  }
  const reminders = page.locator('[role="log"] button', { hasText: S.systemReminder });
  if ((await reminders.count()) !== 2) throw new Error(`expected 2 collapsed reminders, saw ${await reminders.count()}`);
  // The folded row names the reminder by its first readable line; the rest of
  // the body is rendered only once the row is opened.
  const firstLine = await reminders.first().innerText();
  if (!firstLine.includes('The same tool call has been repeated')) {
    throw new Error(`collapsed reminder must name its first line, saw "${firstLine}"`);
  }
  if ((await page.locator('text=Before making your next call').count()) !== 0) {
    throw new Error('collapsed reminder content rendered before expansion');
  }
  await shot('reminder-collapsed');
  await reminders.first().click();
  await waitForText('Before making your next call');
  await page.waitForTimeout(300);
  await shot('reminder-expanded');
}

async function scenarioTaskNotifiedMidturn() {
  await selectSession('Fixture: task notified mid-turn');
  await waitForText('Suite is green — 42 passed.');
  // Positive control: the typed prompt is the only You bubble.
  const bubbles = page.locator('[role="log"] [data-block-id^="user-"]');
  if ((await bubbles.count()) !== 1) {
    throw new Error(`expected exactly one user bubble, saw ${await bubbles.count()}`);
  }
  const bubbleText = await bubbles.first().innerText();
  if (!bubbleText.includes('Run the fixture suite in the background.')) {
    throw new Error('user text missing from the bubble');
  }
  if (bubbleText.includes('Background process completed') || bubbleText.includes('<notification')) {
    throw new Error('task notification leaked into the user bubble');
  }
  // Both notification shapes stay inline as their own rows (no history run),
  // each with its body collapsed until opened.
  if (await page.locator('[role="log"] [data-history-run]').count() !== 0) {
    throw new Error('task notifications were folded behind a history run');
  }
  const systemRows = page.locator('[role="log"] [data-system="task"]');
  if ((await systemRows.count()) !== 2) {
    throw new Error(`expected 2 retained task notifications, saw ${await systemRows.count()}`);
  }
  if ((await page.locator('text=pnpm test — 42 passed').count()) !== 0) {
    throw new Error('collapsed notification body rendered before expansion');
  }
  await shot('task-notified-collapsed');
  await systemRows.first().locator('[data-activity-toggle]').first().click();
  await waitForText('pnpm test — 42 passed');
  await page.waitForTimeout(300);
  await shot('task-notified-expanded');
}

async function scenarioInjectionLanes() {
  await selectSession('Fixture: injection lanes');
  await waitForText('Nightly job fired on schedule');
  // Positive control: only the typed prompt is a You bubble.
  const bubbles = page.locator('[role="log"] [data-block-id^="user-"]');
  if ((await bubbles.count()) !== 1) {
    throw new Error(`expected exactly one user bubble, saw ${await bubbles.count()}`);
  }
  const bubbleText = await bubbles.first().innerText();
  if (!bubbleText.includes('Keep an eye on the nightly job.')) {
    throw new Error('user text missing from the bubble');
  }
  for (const leaked of ['cron-fire', 'SKILL.md', 'Continue toward the goal', 'Earlier context summarized']) {
    if (bubbleText.includes(leaked)) throw new Error(`injection leaked into the user bubble: ${leaked}`);
  }
  // cron + compaction + goal continuation are system rows; a non-slash skill
  // activation is its own left-lane row. All four stay collapsed (bodies
  // hidden until expanded).
  const systemRows = page.locator('[role="log"] [data-block-id^="system-"]');
  if ((await systemRows.count()) !== 3) {
    throw new Error(`expected 3 system rows, saw ${await systemRows.count()}`);
  }
  const skillRows = page.locator('[role="log"] [data-block-id^="skill-"]');
  if ((await skillRows.count()) !== 1) {
    throw new Error(`expected 1 skill row, saw ${await skillRows.count()}`);
  }
  if ((await page.locator('text=Continue toward the goal').count()) !== 0) {
    throw new Error('collapsed injection body rendered before expansion');
  }
  await shot('injection-lanes');
}

async function scenarioTurnPolish() {
  await selectSession('Fixture: turn polish');
  // 1) Abort mid-stream: the assistant message gains a Stopped marker and
  // the orphaned running tool flips to its amber stopped square.
  await sendPrompt('Abort me mid-stream.');
  await waitForText('half-finished sentence', 20_000);
  await page.mouse.click(720, 300); // non-editable focus
  // Escape arbitration: the first Escape closes the open rail drawer; the
  // subsequent Escape reaches the session controller to abort mid-stream.
  const rail = page.locator('[data-session-rail]');
  if ((await rail.count()) > 0 && (await rail.isVisible())) {
    await page.keyboard.press('Escape');
    await rail.waitFor({ state: 'detached', timeout: 5000 });
  }
  await page.keyboard.press('Escape'); // abort mid-stream
  await page.waitForSelector(`text=${S.promptAborted}`, { timeout: 10_000 });
  // The latest turn's stop reads as ONE line: the cancelled turn tail
  // ("Stopped by you · Resume"). The inline assistant "Stopped" mark is kept
  // for older stopped turns only, so it must not repeat the tail here.
  const stoppedTail = page.locator('[data-turn-tail-state="cancelled"]');
  if ((await stoppedTail.count()) !== 1) {
    throw new Error(`expected 1 cancelled turn tail, saw ${await stoppedTail.count()}`);
  }
  await stoppedTail.locator('[data-turn-tail-resume]').waitFor({ timeout: 5000 });
  const stoppedMark = page.locator('[data-block-id^="agent-frame-"], [data-block-id^="assistant-"]', { hasText: S.stopped });
  if ((await stoppedMark.count()) !== 0) {
    throw new Error(`the cancelled tail already states the stop; saw ${await stoppedMark.count()} inline Stopped marks`);
  }
  await page.waitForTimeout(400);
  await shot('turn-stopped');
  // 2) Slow first token: the status line shows during the gap, its cumulative
  // clock once the wait passes 15s (the fixture pauses 16.5s), then the turn
  // tail reports "Ran for … · TTFT …".
  await sendPrompt('Think slowly before answering.');
  const status = page.locator('[data-turn-status]');
  await status.waitFor({ timeout: 10_000 });
  if (!(await status.innerText()).includes(S.turnWorking)) {
    throw new Error('turn status line missing the Working label');
  }
  await page.waitForFunction(
    () => /\d/.test(document.querySelector('[data-turn-status] [aria-hidden="true"]')?.textContent ?? ''),
    undefined,
    { timeout: 20_000 },
  );
  await shot('turn-status-clock');
  await page.waitForSelector('[data-turn-tail]', { timeout: 20_000 });
  const tail = await page.locator('[data-turn-tail]').innerText();
  if (!S.ranForPattern.test(tail) || !S.ttftPattern.test(tail)) {
    throw new Error(`turn tail missing Ran for / TTFT facts: ${tail}`);
  }
  await page.waitForTimeout(300);
  await shot('turn-tail');
}

async function scenarioAgentReferences() {
  await selectSession('Fixture: agent references');
  // Five chips in one user bubble: worker delegated (twice → a run menu),
  // reviewer rejected, planner only mentioned, helper on an external engine
  // with a persisted engine label, scout on one without (an older record).
  const bubble = page.locator('[role="log"] [data-block-id^="user-"]').first();
  await bubble.waitFor({ timeout: 15_000 });
  const chips = bubble.locator('[data-agent-ref-chip]');
  await chips.first().waitFor({ timeout: 10_000 });
  if ((await chips.count()) !== 5) throw new Error(`expected 5 agent reference chips, saw ${await chips.count()}`);
  const chipOf = (profile) => bubble.locator(`[data-agent-ref-chip]`, { hasText: profile }).first();
  const statusOf = async (profile) => chipOf(profile).getAttribute('data-agent-ref-status');
  const statuses = [await statusOf('worker'), await statusOf('reviewer'), await statusOf('planner'), await statusOf('helper'), await statusOf('scout')];
  console.log(`[check] agent ref statuses: worker=${statuses[0]} reviewer=${statuses[1]} planner=${statuses[2]} helper=${statuses[3]} scout=${statuses[4]}`);
  if (statuses[0] !== 'delegated') throw new Error(`worker chip should be delegated, got ${statuses[0]}`);
  if (statuses[1] !== 'rejected') throw new Error(`reviewer chip should be rejected, got ${statuses[1]}`);
  if (statuses[2] !== 'pending') throw new Error(`planner chip should be pending, got ${statuses[2]}`);
  // The external engine names its label: helper reads the reference's own
  // persisted engine_label, scout (an older record) the catalog's — both the
  // badge the picker shows, never the raw id, never "native engine".
  const helperText = await chipOf('helper').textContent();
  if (!helperText?.includes('Claude Code') || helperText.includes('claude-code') || helperText.includes('native engine') || helperText.includes('原生引擎')) {
    throw new Error(`helper chip should read "Claude Code", got "${helperText}"`);
  }
  const scoutText = await chipOf('scout').textContent();
  if (!scoutText?.includes('Codex') || scoutText.includes('codex') || scoutText.includes('native engine') || scoutText.includes('原生引擎')) {
    throw new Error(`scout chip should read "Codex" from the catalog, got "${scoutText}"`);
  }
  const reviewerText = await chipOf('reviewer').textContent();
  if (!reviewerText?.includes(S.agentRefRejectedCue)) throw new Error(`reviewer chip should read its rejection, got "${reviewerText}"`);
  await shot('agent-references-bubble');
  // The worker chip ran twice: clicking opens a run menu. Each entry is told
  // apart without a task id: "Most recent" leads, then the run's own label
  // and status; the most recent run is the jump target.
  const workerRuns = await chipOf('worker').getAttribute('data-agent-ref-runs');
  if (workerRuns !== '2') throw new Error(`worker chip should read 2 runs, got ${workerRuns}`);
  await chipOf('worker').click();
  const runMenu = page.locator('[data-agent-ref-runs-menu]');
  await runMenu.waitFor({ timeout: 5_000 });
  const runItems = runMenu.locator('[data-menu-item]');
  if ((await runItems.count()) !== 2) throw new Error(`expected 2 runs in the menu, saw ${await runItems.count()}`);
  const firstRunText = await runItems.first().textContent();
  if (!firstRunText?.includes(S.agentRefRunLatest)) throw new Error(`first run should be marked most recent, got "${firstRunText}"`);
  if (firstRunText?.includes('task-')) throw new Error(`run menu must not show a task id, got "${firstRunText}"`);
  await shot('agent-references-runs');
  // Picking the most recent run opens that child as a preview tab.
  await runItems.first().click();
  const panel = page.locator('[data-preview-tabpanel="panel:agent-worker"]');
  await panel.waitFor({ timeout: 10_000 });
  await waitForText('投影扫完了');
  await shot('agent-references-jump');
  // The parked prompt renders the same chip in the queue strip before sending,
  // and the collapsed header summary reads "@worker", never the raw link.
  await openQueueStrip();
  const queueChip = page.locator('[data-queue-strip] [data-agent-ref-chip]').first();
  await queueChip.waitFor({ timeout: 10_000 });
  if (!(await queueChip.textContent())?.includes('worker')) throw new Error('queue chip does not name worker');
  await shot('agent-references-queue');
  const summaryText = await page.locator('[data-composer-header] [data-header-toggle="queue"]').textContent();
  if (summaryText?.includes('kiki://agents/')) throw new Error(`queue summary must not show the raw link, got "${summaryText}"`);
  if (!summaryText?.includes('@worker')) throw new Error(`queue summary should read @worker, got "${summaryText}"`);
}

async function scenarioSubagentApproval() {
  await selectSession('Fixture: subagent approval');
  await sendPrompt('Clean the build output.');
  // The child's request surfaces in the MAIN transcript, tagged with its
  // subagent name — and it is actionable in place.
  const card = page.locator('[data-approval-id="approval_fixture_child"]');
  await card.waitFor({ timeout: 15_000 });
  await waitForText(S.fromSubagentApprover);
  await shot('subagent-approval-main');
  await card.locator('button', { hasText: S.approve }).click();
  // The same approval ID unblocks the child; its resolved fact remains inline
  // as a history line and no pending controls survive.
  await card.waitFor({ state: 'detached', timeout: 10_000 });
  await waitForText('The gated cleanup finished.');
  const revealResolvedApproval = async () => {
    // Resolved approvals render in place — nothing to unfold first.
    const line = page.locator('[data-history-line]', { hasText: S.approved }).first();
    await line.waitFor({ timeout: 10_000 });
    return line;
  };
  await revealResolvedApproval();
  if (await page.locator('[data-approval-id="approval_fixture_child"]').count() !== 0) throw new Error('resolved child approval still exposes pending actions');
  await page.waitForSelector('[data-header-working]', { state: 'detached', timeout: 20_000 });
  // Focusing the child retains that same archived approval, without pending actions.
  // Subagent panels open as preview-workspace tabs by default — no route change.
  const childCard = page.locator('[data-subagent-id="agent-worker"]');
  const childRail = page.locator('[data-agent-id="agent-worker"]');
  if (await childCard.count() > 0) {
    await childCard.click();
  } else {
    await openInspector();
    await childRail.waitFor({ timeout: 10_000 });
    await childRail.click();
  }
  await page.locator('[data-preview-tabpanel="panel:agent-worker"]').waitFor({ timeout: 10_000 });
  await revealResolvedApproval();
  if (await page.locator('[data-approval-id="approval_fixture_child"]').count() !== 0) throw new Error('resolved child approval still exposes pending actions');
  await page.waitForTimeout(400);
  await shot('subagent-approval-agent-page');
}

async function scenarioReconnectMidTurn() {
  await selectSession('Fixture: reconnect mid-turn');
  await sendPrompt('Stream both halves.');
  await waitForText('Part one streamed before the drop.');
  await control({ action: 'drop_ws' });
  await page.waitForSelector(`text=${S.bannerPattern}`, { timeout: 10_000 });
  // The turn continues and ENDS during the blackout: its volatile deltas are
  // lost to the wire, only the journal commit persists. No epoch bump.
  await control({ action: 'release', session_id: 'session_fixture_reconnect_mid_turn' });
  await page.waitForSelector(`text=${S.bannerPattern}`, {
    state: 'detached',
    timeout: 15_000,
  });
  // Busy at drop ⇒ the post-reconnect ack triggers a snapshot resync, and the
  // finalized text must be COMPLETE — not truncated at the drop point.
  await page.waitForSelector(
    'text=Part two streamed during the blackout.',
    { timeout: 15_000 },
  );
  await page.waitForTimeout(600);
  const full = 'Part one streamed before the drop. Part two streamed during the blackout.';
  const occurrences = await page.evaluate(
    (needle) => document.body.innerText.split(needle).length - 1,
    full,
  );
  console.log(`[check] full-text occurrences after mid-turn reconnect: ${occurrences}`);
  if (occurrences !== 1) throw new Error(`expected the complete text exactly once, saw ${occurrences}`);
  await shot('reconnect-mid-turn');
}

async function scenarioSessionPages() {
  // 125 sessions: page 1 (100) + load-more page 2 (25) via before_id keyset.
  await page.waitForSelector('text=Fixture: paged session 001', { timeout: 15_000 });
  const rows = page.locator('aside div.group');
  const firstCount = await rows.count();
  console.log(`[check] sidebar first page rows: ${firstCount}`);
  if (firstCount !== 100) throw new Error(`expected 100 first-page rows, saw ${firstCount}`);
  await page.click(`button:has-text("${S.loadMore}")`);
  await page.waitForFunction(
    () => document.querySelectorAll('aside div.group').length === 125,
    undefined,
    { timeout: 15_000 },
  );
  // The page-1 poll keeps ticking every 5s; the merge must not duplicate rows.
  await page.waitForTimeout(6000);
  const finalCount = await rows.count();
  console.log(`[check] sidebar rows after load-more + poll ticks: ${finalCount}`);
  if (finalCount !== 125) throw new Error(`expected 125 unique rows, saw ${finalCount}`);
  await page.locator('aside div.group', { hasText: 'paged session 125' }).scrollIntoViewIfNeeded();
  await shot('session-pages');
}

async function scenarioTerminal() {
  const SID = 'session_fixture_terminal';
  const mirrorText = () =>
    page.evaluate(
      () => document.querySelector('[data-terminal-screen]')?.textContent ?? '',
    );
  const waitMirror = async (predicate, label, timeout = 15_000) => {
    const deadline = Date.now() + timeout;
    for (;;) {
      const text = await mirrorText();
      if (predicate(text)) return text;
      if (Date.now() > deadline) {
        throw new Error(`terminal mirror never satisfied "${label}"; tail: ${JSON.stringify(text.slice(-120))}`);
      }
      await page.waitForTimeout(120);
    }
  };
  const canvas = page.locator('[data-terminal-canvas]:visible');

  await selectSession('Fixture: terminal');
  // The panel's header toggle now lives in the ⋯ menu; open it there once so
  // the menu item is proven, and close it with the new Ctrl+` binding below.
  await page.click(`header button[aria-label="${S.sessionActionsAria}"]`);
  await page.waitForSelector('[data-terminal-toggle]', { timeout: 5000 });
  await shot('session-actions-menu');
  await page.click('[data-terminal-toggle]');
  await page.waitForSelector('[data-terminal-panel]', { timeout: 10_000 });
  // Empty state → the first terminal is created from it.
  await page.waitForSelector(`text=${S.terminalEmpty}`, { timeout: 10_000 });
  await shot('terminal-empty');
  await page.click('[data-terminal-new-empty]');
  await page.waitForSelector('[data-terminal-tab]', { timeout: 10_000 });
  // The fake shell's prompt rides the attach replay.
  await waitMirror((text) => text.includes('$'), 'initial prompt');

  // Full keyboard round-trip: typed input echoes, the command output follows.
  await canvas.click();
  await page.keyboard.type('echo kiki-term-ok');
  await page.keyboard.press('Enter');
  await waitMirror(
    (text) => text.split('kiki-term-ok').length - 1 >= 2,
    'echo input + output',
  );
  await page.waitForTimeout(400);
  await shot('terminal-open');

  // Drag the panel taller → fit → a resize frame reaches the fixture.
  const beforeResize = await control({ action: 'session', session_id: SID });
  const rowsBefore = beforeResize.data?.terminals?.[0]?.rows;
  const handle = page.locator('[data-terminal-panel] [role="separator"]');
  const box = await handle.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + 1);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2, box.y - 140, { steps: 6 });
  await page.mouse.up();
  let rowsAfter = rowsBefore;
  for (let i = 0; i < 40 && rowsAfter === rowsBefore; i += 1) {
    await sleep(150);
    const state = await control({ action: 'session', session_id: SID });
    rowsAfter = state.data?.terminals?.[0]?.rows;
  }
  console.log(`[check] terminal rows after drag: ${rowsBefore} → ${rowsAfter}`);
  if (rowsAfter === undefined || rowsAfter === rowsBefore) {
    throw new Error('panel drag never resized the PTY');
  }
  const heightBefore = await page.locator('[data-terminal-panel]').evaluate((node) => node.offsetHeight);

  // Second terminal in a tab; independent IO.
  await page.click('[data-terminal-new]');
  await page.waitForFunction(
    () => document.querySelectorAll('[data-terminal-tab]').length === 2,
    undefined,
    { timeout: 10_000 },
  );
  await canvas.click();
  await page.keyboard.type('echo second-shell');
  await page.keyboard.press('Enter');
  await waitMirror(
    (text) => text.split('second-shell').length - 1 >= 2,
    'second tab output',
  );
  await page.waitForTimeout(300);
  await shot('terminal-tabs');

  // Back on tab 1 its scrollback is still there (per-tab xterm instances).
  await page.locator('[data-terminal-tab]').first().click();
  await waitMirror((text) => text.includes('kiki-term-ok'), 'tab-1 scrollback');

  // Theme hot-swap: xterm cannot read CSS variables, so the panel re-resolves
  // the shell tokens when <html data-theme> flips and pushes them into the
  // mounted instance. The DOM renderer paints the ground as an inline style on
  // .xterm-viewport — that property is the observable.
  const terminalGround = () =>
    page.evaluate(() => {
      const host = document.querySelector('[data-terminal-canvas]:not(.hidden)');
      const viewport = host?.querySelector('.xterm-viewport');
      return viewport?.style.backgroundColor ?? null;
    });
  // A palette follows the stored preference, not an isolated attribute write.
  // Dispatch the cross-tab settings notification so the mounted terminal and
  // the skin sync both see the same live theme change, without a reload.
  const flipTheme = async (theme) => {
    await page.evaluate((next) => {
      const key = 'kiki.settings';
      const oldValue = localStorage.getItem(key);
      const settings = oldValue === null ? {} : JSON.parse(oldValue);
      const newValue = JSON.stringify({ ...settings, theme: next });
      localStorage.setItem(key, newValue);
      window.dispatchEvent(new StorageEvent('storage', { key, oldValue, newValue, storageArea: localStorage }));
    }, theme);
    await page.waitForFunction((next) => document.documentElement.dataset.theme === next, theme);
  };
  await page.evaluate(() => { window.__proofTerminalViewport = document.querySelector('[data-terminal-canvas]:not(.hidden) .xterm-viewport'); });
  const groundBefore = await terminalGround();
  await flipTheme('dark');
  let groundAfter = groundBefore;
  for (let i = 0; i < 40 && groundAfter === groundBefore; i += 1) {
    await sleep(100);
    groundAfter = await terminalGround();
  }
  console.log(`[check] terminal theme hot-swap: ${groundBefore} → ${groundAfter}`);
  if (groundBefore === null || groundAfter === null) {
    throw new Error('terminal viewport ground not readable for the hot-swap proof');
  }
  if (groundAfter === groundBefore) {
    throw new Error('mounted terminal did not follow the app theme flip');
  }
  if (!await page.evaluate(() => document.querySelector('[data-terminal-canvas]:not(.hidden) .xterm-viewport') === window.__proofTerminalViewport)) {
    throw new Error('terminal remounted during the live theme flip');
  }
  await shot('terminal-theme-dark');
  await flipTheme('light');
  await page.waitForFunction((color) => document.querySelector('[data-terminal-canvas]:not(.hidden) .xterm-viewport')?.style.backgroundColor === color, groundBefore);

  // Kill tab 2 — the two-step confirm guards it.
  await page.locator('[data-terminal-kill]').nth(1).click();
  await page.waitForSelector(`text=${S.terminalKillConfirm}`, { timeout: 5000 });
  await page.locator('[data-terminal-kill]').nth(1).click();
  await page.waitForFunction(
    () => document.querySelectorAll('[data-terminal-tab]').length === 1,
    undefined,
    { timeout: 10_000 },
  );
  const afterKill = await control({ action: 'session', session_id: SID });
  if (afterKill.data?.terminals?.[1]?.status !== 'exited') {
    throw new Error(`killed terminal did not exit server-side: ${JSON.stringify(afterKill.data?.terminals)}`);
  }

  // `exit` in tab 1 → the dead state with the exit code, then restart.
  await canvas.click();
  await page.keyboard.type('exit');
  await page.keyboard.press('Enter');
  await page.waitForSelector(`text=${S.terminalExited}`, { timeout: 10_000 });
  await page.waitForTimeout(300);
  await shot('terminal-dead');
  await page.click('[data-terminal-restart]');
  await page.waitForSelector('[data-terminal-restart]', { state: 'detached', timeout: 10_000 });
  await canvas.click();
  await page.keyboard.type('echo back-alive');
  await page.keyboard.press('Enter');
  await waitMirror(
    (text) => text.split('back-alive').length - 1 >= 2,
    'restarted terminal output',
  );

  // Reload: the panel reopens at the dragged height, terminals relist, the
  // running one reattaches and replays its buffer without any typing.
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-terminal-panel]', { timeout: 20_000 });
  await page.waitForFunction(
    () => document.querySelectorAll('[data-terminal-tab]').length === 3,
    undefined,
    { timeout: 15_000 },
  );
  await waitMirror(
    (text) => text.split('back-alive').length - 1 >= 2,
    'replayed scrollback after reload',
  );
  const heightAfter = await page.locator('[data-terminal-panel]').evaluate((node) => node.offsetHeight);
  console.log(`[check] panel height persisted: ${heightBefore} → ${heightAfter}`);
  if (Math.abs(heightAfter - heightBefore) > 4) {
    throw new Error(`panel height not persisted: ${heightBefore} vs ${heightAfter}`);
  }
  await page.waitForTimeout(400);
  await shot('terminal-restored');

  // Ctrl+` closes and reopens the panel from the transcript — the binding is
  // the only keyboard path now that the header toggle is gone.
  await page.mouse.click(720, 300);
  await page.keyboard.press('Control+`');
  await page.waitForSelector('[data-terminal-panel]', { state: 'detached', timeout: 5000 });
  await page.keyboard.press('Control+`');
  await page.waitForSelector('[data-terminal-panel]', { timeout: 5000 });

  // Overflow the bounded server buffer while the socket is down. The
  // reconnect must reset old xterm/ANSI history and visibly disclose that the
  // replay is only a retained suffix.
  const restored = await control({ action: 'session', session_id: SID });
  const running = restored.data?.terminals?.find((terminal) => terminal.status === 'running');
  if (running?.id === undefined) throw new Error('no running terminal for truncation proof');
  await control({
    action: 'terminal_gap',
    session_id: SID,
    terminal_id: running.id,
    count: 2001,
  });
  await page.waitForSelector('[data-terminal-truncated]', { timeout: 20_000 });
  const suffix = await waitMirror(
    (text) => text.includes('gap-output-2001') && !text.includes('back-alive'),
    'truncated replay suffix replaces prior scrollback',
    20_000,
  );
  if (suffix.includes('gap-output-1\n')) {
    throw new Error('truncated replay incorrectly retained the evicted first frame');
  }
  await page.waitForTimeout(400);
  await shot('terminal-truncated');
}

// ---------------------------------------------------------------------------

/** 1x1 transparent PNG — the paste payload for the attachments walker. */
const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

async function scenarioSlashCommands() {
  await selectSession('Fixture: slash commands');
  await page.click('textarea');
  // Typing "/" opens the menu: seeded skills + client shortcuts.
  await page.fill('textarea', '/');
  await page.waitForSelector('text=/review', { timeout: 5000 });
  await page.waitForSelector('text=/handoff', { timeout: 5000 });
  await page.waitForSelector(`text=${S.shortcuts}`, { timeout: 5000 });
  await page.waitForTimeout(450); // let the menu entrance animation settle
  await shot('slash-commands-menu');
  // The reference-type skill is visible but marked not activatable.
  await page.waitForSelector(`text=${S.notActivatable}`, { timeout: 5000 });
  // Filter + keyboard-accept the skill: draft becomes "/review " for args.
  await page.fill('textarea', '/rev');
  await page.waitForTimeout(300);
  await page.press('textarea', 'Enter');
  await page.waitForTimeout(300);
  const draft = await page.inputValue('textarea');
  if (draft !== '/review ') throw new Error(`expected "/review " after accept, saw "${draft}"`);
  await page.type('textarea', '--strict');
  await page.press('textarea', 'Control+Enter');
  await waitForText('Skill /review ran in the fixture');
  await shot('slash-commands-activated');
  const activation = await control({ action: 'session', session_id: 'session_fixture_slash' });
  const lastActivation = activation.data?.last_skill_activation;
  if (lastActivation?.name !== 'review' || lastActivation?.args !== '--strict') {
    throw new Error(`skill activation mismatch: ${JSON.stringify(lastActivation)}`);
  }
  // Client shortcut: /plan toggles the plan switch, which now lives one level
  // in — behind its own [plan ▾]. Assert the FLIP, not an absolute state:
  // client settings persisted by earlier scenarios (settings-write) can start
  // plan mode either way. aria-pressed is the contractual hook; the accent
  // class and the trigger's `· plan` segment are presentation.
  const planPressed = async () => {
    await openPlanPanel();
    const pressed = await page
      .locator('[data-mode-switch="plan"]')
      .getAttribute('aria-checked');
    await closePlanPanel();
    return pressed;
  };
  const planBefore = await planPressed();
  await page.fill('textarea', '/pl');
  await page.waitForTimeout(300);
  await page.press('textarea', 'Enter');
  await page.waitForTimeout(300);
  const planAfter = await planPressed();
  if (planAfter === planBefore || planAfter === undefined) {
    throw new Error(`/plan did not toggle the plan pill (before=${planBefore}, after=${planAfter})`);
  }
  await shot('slash-commands-plan');
  // Unknown slash text degrades honestly — but since a8b237bfa the typo guard
  // holds the send behind an explicit confirm; the proof walks through the
  // gate, then still asserts the draft ships verbatim as a plain prompt.
  await page.fill('textarea', '/notarealcommand hello');
  await page.press('textarea', 'Control+Enter');
  await page.waitForSelector('[data-slash-confirm]', { timeout: 5000 });
  await shot('slash-commands-unknown-confirm');
  await page.locator('[data-slash-confirm] button', { hasText: S.sendAnyway }).click();
  await waitForText('Plain prompt received by the fixture.');
  const after = await control({ action: 'session', session_id: 'session_fixture_slash' });
  const plainText = (after.data?.last_prompt_submission?.content ?? [])
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('');
  if (!plainText.startsWith('/notarealcommand')) {
    throw new Error(`unknown slash command was not sent as plain text: "${plainText}"`);
  }
  await shot('slash-commands-plain');
}

async function scenarioAttachments() {
  await selectSession('Fixture: attachments');
  await page.click('textarea');
  // "@" opens the picker; an empty query lists the workspace top level.
  await page.fill('textarea', '@');
  await page.waitForSelector(`text=${S.filesHeader}`, { timeout: 5000 });
  await page.waitForSelector('[role="option"]:has-text("README.md")', { timeout: 5000 });
  await page.waitForTimeout(450); // menu entrance settle
  await shot('attachments-picker');
  // Filter, then accept the file row → reference chip, token lifted from text.
  await page.fill('textarea', '@serv');
  await page.waitForSelector('[role="option"]:has-text("server.ts")', { timeout: 5000 });
  await page.locator('[role="option"]', { hasText: 'server.ts' }).first().click();
  await page.waitForSelector('[data-attachment-chips]', { timeout: 5000 });
  const chipText = await page.locator('[data-attachment-chips]').innerText();
  if (!chipText.includes('server.ts')) throw new Error(`file chip missing: ${chipText}`);
  const remaining = await page.inputValue('textarea');
  if (remaining !== '') throw new Error(`@token should be lifted out of the draft, saw "${remaining}"`);
  await shot('attachments-chip');
  // Paste an image: preview chip with thumbnail.
  await page.evaluate((pngBase64) => {
    const bytes = Uint8Array.from(atob(pngBase64), (char) => char.charCodeAt(0));
    const file = new File([bytes], 'paste.png', { type: 'image/png' });
    const transfer = new DataTransfer();
    transfer.items.add(file);
    const textarea = document.querySelector('textarea');
    textarea?.dispatchEvent(
      new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }),
    );
  }, TINY_PNG_BASE64);
  await page.waitForSelector('[data-attachment-chips] img', { timeout: 5000 });
  await shot('attachments-image');
  // Send: text part carries the @path mention, image rides as a base64 part.
  await page.type('textarea', 'what is in these?');
  await page.press('textarea', 'Control+Enter');
  await waitForText('Attachments received by the fixture.');
  const state = await control({ action: 'session', session_id: 'session_fixture_attach' });
  const content = state.data?.last_prompt_submission?.content ?? [];
  const textPart = content.find((part) => part.type === 'text');
  const imagePart = content.find((part) => part.type === 'image');
  if (textPart === undefined || !textPart.text.startsWith('@src/server.ts')) {
    throw new Error(`mention did not fold into the text part: ${JSON.stringify(textPart)}`);
  }
  if (!textPart.text.includes('what is in these?')) {
    throw new Error(`typed text missing from the text part: ${JSON.stringify(textPart)}`);
  }
  if (
    imagePart === undefined ||
    imagePart.source?.kind !== 'base64' ||
    imagePart.source?.media_type !== 'image/png' ||
    typeof imagePart.source?.data !== 'string' ||
    imagePart.source.data.length === 0
  ) {
    throw new Error(`image part missing or malformed: ${JSON.stringify(imagePart)}`);
  }
  await shot('attachments-sent');
}

/**
 * agent-mentions — the composer `@` menu's agent group beside the file group.
 * The walker opens the menu, reads both group headers, sees the unavailable
 * Codex target dimmed with its reason (and unselectable), filters, accepts an
 * available target so the draft gains the server's `kiki://agents/…` link
 * verbatim and a tinted token, sends, and inspects the wire submission for the
 * link in the text part.
 */
async function scenarioAgentMentions() {
  await selectSession('Fixture: agent mentions');
  const input = page.locator('[data-composer-variant="main"] [data-composer-input]');
  await input.click();
  // "@" opens the unified menu: the file group header, then the agent groups.
  await input.fill('@');
  await page.waitForSelector(`text=${S.filesHeader}`, { timeout: 5000 });
  await page.waitForSelector('[role="option"]:has-text("agent")', { timeout: 5000 });
  await page.waitForSelector(`text=${S.agentGroupNative}`, { timeout: 5000 });
  await page.waitForSelector(`text=${S.agentGroupProfile}`, { timeout: 5000 });
  const codex = page.locator('[role="option"]', { hasText: 'codex' }).first();
  await codex.waitFor({ timeout: 5000 });
  if ((await codex.getAttribute('aria-disabled')) !== 'true' && !(await codex.isDisabled())) {
    throw new Error('unavailable agent target must be disabled');
  }
  if (!(await codex.textContent())?.includes(S.agentReasonNotInstalled)) {
    throw new Error(`unavailable reason must be localized, got "${await codex.textContent()}"`);
  }
  await page.waitForTimeout(450);
  await shot('agent-mentions-picker');
  await input.fill('@clau');
  await page.waitForSelector('[role="option"]:has-text("claude-code")', { timeout: 5000 });
  await page.locator('[role="option"]', { hasText: 'claude-code' }).first().click();
  const token = page.locator('[data-thread-ref-overlay-token][data-ref-kind="agent"]');
  await token.waitFor({ timeout: 5000 });
  if ((await token.textContent()) !== '@claude-code') {
    throw new Error(`agent token must show the readable @label, got "${await token.textContent()}"`);
  }
  if (!(await token.getAttribute('title'))?.includes('kiki://agents/claude-code')) {
    throw new Error('agent chip tooltip must retain the complete target');
  }
  await shot('agent-mentions-chip');

  // Native clipboard reads the raw document, not the shorter replacement label.
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await input.focus();
  await page.keyboard.press('Control+A');
  await page.keyboard.press('Control+C');
  const draft = await page.evaluate(() => navigator.clipboard.readText());
  if (!draft.includes('kiki://agents/claude-code')) throw new Error(`agent link missing from raw draft: "${draft}"`);
  await page.keyboard.press('End');
  await page.keyboard.type(' please review');
  await input.press('Control+Enter');
  await waitForText('Agent reference received by the fixture.');
  const state = await control({ action: 'session', session_id: 'session_fixture_agent_mentions' });
  const content = state.data?.last_prompt_submission?.content ?? [];
  const textPart = content.find((part) => part.type === 'text');
  if (textPart === undefined || !textPart.text.includes('kiki://agents/claude-code')) {
    throw new Error(`agent link did not reach the wire text part: ${JSON.stringify(textPart)}`);
  }
  if (!textPart.text.includes('please review')) {
    throw new Error(`typed text missing from the text part: ${JSON.stringify(textPart)}`);
  }
  await shot('agent-mentions-sent');
}

/**
 * agent-mentions-delegation — `delegation_available: false`: the agent groups
 * stay listed with a banner saying the current engine cannot delegate (with
 * the server's reason), instead of being silently dropped.
 */
async function scenarioAgentMentionsDelegation() {
  await selectSession('Fixture: agent mentions (no delegation)');
  const input = page.locator('[data-composer-variant="main"] [data-composer-input]');
  await input.click();
  await input.fill('@');
  await page.waitForSelector('[role="option"]:has-text("agent")', { timeout: 5000 });
  const note = page.locator('[data-agent-mention-note]');
  await note.waitFor({ timeout: 5000 });
  const noteText = await note.textContent();
  if (!noteText?.includes(S.agentNoDelegation)) {
    throw new Error(`no-delegation banner must state the engine cannot delegate, got "${noteText}"`);
  }
  if (!noteText?.includes('External dispatch is off for this engine')) {
    throw new Error(`no-delegation banner must carry the server reason, got "${noteText}"`);
  }
  // The group is still listed, not dropped.
  await page.waitForSelector('[role="option"]:has-text("claude-code")', { timeout: 5000 });
  await page.waitForTimeout(450);
  await shot('agent-mentions-no-delegation');
}

/**
 * agent-mentions-failure — the candidate load fails: the menu shows a single
 * readable line instead of crashing or hanging.
 */
async function scenarioAgentMentionsFailure() {
  await selectSession('Fixture: agent mentions (load failure)');
  const input = page.locator('[data-composer-variant="main"] [data-composer-input]');
  await input.click();
  await input.fill('@');
  // The file group still loads; the failed candidate query leaves the menu on
  // its empty line rather than a broken list.
  await page.waitForSelector(`text=${S.agentMentionFailed}`, { timeout: 8000 });
  await page.waitForTimeout(450);
  await shot('agent-mentions-load-failure');
}

/** composer-caret — native and desktop clipboard paste keep the live insertion point. */
async function scenarioComposerCaret() {
  const THREAD = '/s/session_0f8e2a4c-1b3d-4e5f-8a9b-0c1d2e3f4a5b';
  const input = page.locator('[data-composer-variant="main"] [data-composer-input]');
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  const openComposerSession = async () => {
    await selectSession('Harden the upload pipeline');
    if ((page.viewportSize()?.width ?? 1440) >= 768) return;
    const drawer = page.locator('#app-sidebar.open');
    if (await drawer.count() > 0) {
      await page.keyboard.press('Escape');
      await drawer.waitFor({ state: 'detached', timeout: 5000 });
      await page.waitForTimeout(300);
    }
  };
  const copyDraft = async () => {
    const stale = '__kiki_proof_stale_clipboard__';
    await page.evaluate((text) => navigator.clipboard.writeText(text), stale);
    await input.focus();
    await page.keyboard.press('Control+A');
    await page.keyboard.press('Control+C');
    await page.waitForFunction(async (previous) => await navigator.clipboard.readText() !== previous, stale, { timeout: 5000 });
    return page.evaluate(() => navigator.clipboard.readText());
  };
  const pasteAndProbe = async (name, holdFrame = false) => {
    await input.fill('Before  after');
    await input.press('Home');
    for (let index = 0; index < 7; index += 1) await input.press('ArrowRight');
    await page.evaluate((text) => navigator.clipboard.writeText(text), THREAD);
    if (holdFrame) {
      await page.evaluate(() => {
        if (window.__proofFrameControl === undefined) {
          const request = window.requestAnimationFrame.bind(window);
          const cancel = window.cancelAnimationFrame.bind(window);
          const pending = new Map();
          let nextId = -1;
          window.__proofFrameControl = {
            hold: false,
            release() {
              this.hold = false;
              const callbacks = [...pending.values()];
              pending.clear();
              for (const callback of callbacks) request(callback);
            },
          };
          window.requestAnimationFrame = (callback) => {
            if (!window.__proofFrameControl.hold) return request(callback);
            const id = nextId--;
            pending.set(id, callback);
            return id;
          };
          window.cancelAnimationFrame = (id) => {
            if (!pending.delete(id)) cancel(id);
          };
        }
        window.__proofFrameControl.hold = true;
      });
    }
    await input.press('Control+V');
    if (holdFrame) await page.waitForTimeout(40);
    await page.keyboard.type('.');
    if (holdFrame) await page.evaluate(() => { window.__proofFrameControl.release(); });
    await input.press('Control+z');
    await input.press('Control+Shift+z');
    await page.keyboard.type('?');
    await input.press('Control+z');
    await input.press('Control+Shift+z');
    await page.keyboard.type('!');
    const chip = page.locator('[data-composer-variant="main"] [data-thread-ref-overlay-token][data-ref-kind="session"]');
    await chip.waitFor({ timeout: 5000 });
    if ((await chip.textContent()) !== 'Fix the flaky upload test') throw new Error(`thread title did not resolve: ${await chip.textContent()}`);
    await shot(`composer-caret-${name}`);
    const raw = await copyDraft();
    const expected = `Before ${THREAD}.?! after`;
    if (raw !== expected) throw new Error(`${name} paste moved the caret: ${JSON.stringify({ expected, actual: raw })}`);
  };

  const pasteCrLfAndCompose = async (name) => {
    await input.fill('Before\nafter');
    await input.press('Control+End');
    await page.evaluate(() => {
      window.__proofCompositionEvents = [];
      const composer = document.querySelector('[data-composer-variant="main"] [data-composer-input]');
      for (const type of ['compositionstart', 'compositionend']) {
        composer.addEventListener(type, () => { window.__proofCompositionEvents.push(type); });
      }
    });
    await page.evaluate((text) => navigator.clipboard.writeText(text), `clip\r\n${THREAD}`);
    await input.press('Control+V');
    const chip = page.locator('[data-composer-variant="main"] [data-thread-ref-overlay-token][data-ref-kind="session"]');
    await chip.waitFor({ timeout: 5000 });
    await page.keyboard.type('.');

    const cdp = await page.context().newCDPSession(job().page);
    await cdp.send('Input.imeSetComposition', { text: '中', selectionStart: 1, selectionEnd: 1 });
    await cdp.send('Input.insertText', { text: '中' });
    await page.keyboard.type('文');
    await cdp.detach();
    const compositionEvents = await page.evaluate(() => window.__proofCompositionEvents);
    if (!compositionEvents.includes('compositionstart') || !compositionEvents.includes('compositionend')) {
      throw new Error(`${name} IME did not complete a composition: ${JSON.stringify(compositionEvents)}`);
    }
    await shot(`composer-caret-${name}-crlf-ime`);
    const raw = await copyDraft();
    const expected = `Before\nafterclip\n${THREAD}.中文`;
    if (raw !== expected) throw new Error(`${name} CRLF/IME input broke the live caret: ${JSON.stringify({ expected, actual: raw })}`);
  };

  await openComposerSession();
  await pasteAndProbe('browser');
  await pasteCrLfAndCompose('browser');

  await page.context().addInitScript(spaceDesktopMock, { fixtureUrl: fixtureUrl(), token: FIXTURE_TOKEN, spaces: [], windowMode: 'switch' });
  await page.context().addInitScript(() => {
    const internals = window.__TAURI_INTERNALS__;
    const original = internals.invoke;
    internals.invoke = (command, args) => {
      if (command === 'read_clipboard_file_paths' || command === 'read_plugin_focus') return null;
      if (command === 'desktop_window_mode') return {};
      if (command === 'set_unread_count' || command === 'mutate_desktop_update_state') return undefined;
      return original(command, args);
    };
  });
  await page.goto(`${WEB_URL}/s/session_fixture_tl_current?server=${encodeURIComponent(fixtureUrl())}&token=${FIXTURE_TOKEN}`, { waitUntil: 'domcontentloaded' });
  await openComposerSession();
  await pasteAndProbe('desktop', true);
  await pasteCrLfAndCompose('desktop');
}

/**
 * selection-annotate — one selection entry immediately creates a sourced item,
 * with an optional comment edited in place. Empty and commented items accumulate
 * in selection order and are individually removable. The walk also proves the
 * thread widget's visible width, raw clipboard/editing behavior, send failure
 * recovery, retained newer items, immediate send, and cold source replay.
 */
async function scenarioSelectionAnnotate() {
  await selectSession('Fixture: selection annotate');
  await waitForText('drains parked prompts in order');

  const SID = 'session_fixture_selection_annotate';
  const THREAD = `/s/${SID}`;
  const FRAGMENT_A = 'batches transcript blocks into floors';
  const COMMENT_A = 'Floor batching keeps long sessions cheap';
  const FRAGMENT_B = 'drains parked prompts in order';
  const QUOTE = 'Queue promotion';
  const NEW_QUOTE = 'so long sessions stay cheap';
  const NEW_COMMENT = 'Added after the successful send';
  const TYPED = `Before ${THREAD} after`;
  const input = page.locator('[data-composer-variant="main"] [data-composer-input]');
  const notesPill = page.locator('[data-composer-notes-pill]');
  const noteRows = page.locator('[data-composer-note]');
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);

  const selectFragment = async (marker) => {
    await page.evaluate((needle) => {
      const log = document.querySelector('[role="log"]');
      const walker = document.createTreeWalker(log, NodeFilter.SHOW_TEXT);
      let node = walker.nextNode();
      while (node !== null) {
        const index = node.textContent.indexOf(needle);
        if (index !== -1) {
          const range = document.createRange();
          range.setStart(node, index);
          range.setEnd(node, index + needle.length);
          const selection = window.getSelection();
          selection.removeAllRanges();
          selection.addRange(range);
          break;
        }
        node = walker.nextNode();
      }
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    }, marker);
    await page.waitForSelector('[data-selection-quote]', { timeout: 5000 });
  };
  const annotate = async (marker, comment, key = 'Enter') => {
    await selectFragment(marker);
    await page.click('[data-selection-annotate-action]');
    await page.waitForSelector('[data-selection-annotate-input]', { timeout: 5000 });
    if (comment !== '') await page.fill('[data-selection-annotate-input]', comment);
    await page.press('[data-selection-annotate-input]', key);
  };
  const openNotesPanel = async () => {
    await notesPill.waitFor({ timeout: 5000 });
    await notesPill.click();
    await page.waitForSelector('[data-composer-notes-panel]', { timeout: 5000 });
  };
  const closeNotesPanel = async () => {
    await notesPill.click();
    await page.waitForSelector('[data-composer-notes-panel]', { state: 'detached', timeout: 5000 });
  };
  const rawDraft = async () => {
    // Whole-token deletion restores its caret in a frame; let that restoration
    // finish before Select All, or it can collapse the selection before Copy.
    await page.evaluate(() => new Promise((resolve) => { requestAnimationFrame(() => resolve()); }));
    // A sentinel makes a missing/stale system-clipboard write observable. Wait
    // for this copy instead of sleeping and accidentally reading the prior draft.
    const stale = '__kiki_proof_stale_clipboard__';
    await page.evaluate((text) => navigator.clipboard.writeText(text), stale);
    await input.focus();
    await page.keyboard.press('Control+A');
    await page.keyboard.press('Control+C');
    await page.waitForFunction(async (previous) => await navigator.clipboard.readText() !== previous, stale, { timeout: 5000 });
    const raw = await page.evaluate(() => navigator.clipboard.readText());
    await page.keyboard.press('End');
    return raw;
  };

  // One action only. Activation creates the item before any comment exists.
  await selectFragment(FRAGMENT_A);
  const actionPill = page.locator('[data-selection-quote]');
  if ((await actionPill.locator('button').count()) !== 1) throw new Error('selection must offer exactly one entry');
  const actionText = await actionPill.innerText();
  if (!actionText.includes(S.annotateAction) || actionText.includes(S.quoteAction)) {
    throw new Error(`selection entry is not unified: ${actionText}`);
  }
  await shot('selection-annotate-actions');
  await page.click('[data-selection-annotate-action]');
  await page.waitForSelector('[data-selection-annotate-input]', { timeout: 5000 });
  await notesPill.waitFor({ timeout: 5000 });
  if ((await notesPill.innerText()).trim() !== S.notesPillOne) throw new Error('empty annotation was not created immediately');
  await shot('selection-annotate-input');
  await page.fill('[data-selection-annotate-input]', COMMENT_A);
  await page.press('[data-selection-annotate-input]', 'Enter');

  // A second item stays with an empty comment after Escape.
  await annotate(FRAGMENT_B, '', 'Escape');
  if ((await notesPill.innerText()).trim() !== S.notesPillTwo) throw new Error('mixed selections did not accumulate');
  await openNotesPanel();
  if ((await noteRows.count()) !== 2) throw new Error('notes panel must list both selections');
  const firstRow = await noteRows.nth(0).innerText();
  const secondRow = await noteRows.nth(1).innerText();
  if (!firstRow.includes(COMMENT_A) || !secondRow.includes(S.notesEmptyComment)) {
    throw new Error(`mixed note rows are wrong: ${firstRow} / ${secondRow}`);
  }
  await shot('selection-annotate-notes');

  // Removal is per item, and re-selecting creates a new independent item.
  await noteRows.nth(1).getByRole('button', { name: S.removeAnnotation }).click();
  if ((await noteRows.count()) !== 1 || !(await noteRows.nth(0).innerText()).includes(COMMENT_A)) {
    throw new Error('individual note removal removed the wrong item');
  }
  await closeNotesPanel();
  await annotate(FRAGMENT_B, '', 'Escape');
  if ((await notesPill.innerText()).trim() !== S.notesPillTwo) throw new Error('re-annotation did not create a new item');

  // The visible title participates in layout; the raw long link does not leave a blank tail.
  await input.fill(TYPED);
  const chip = page.locator('[data-composer-variant="main"] [data-thread-ref-overlay-token][data-ref-kind="session"]');
  await chip.waitFor({ timeout: 5000 });
  if ((await chip.textContent()) !== 'Fixture: selection annotate') throw new Error(`wrong thread label: ${await chip.textContent()}`);
  if (!(await chip.getAttribute('title'))?.includes(THREAD)) throw new Error('thread chip lost its complete raw target');
  const trayChip = page.locator(`[data-thread-ref-chip="${SID}"]`);
  await trayChip.waitFor({ timeout: 5000 });
  const trayRaw = `${await trayChip.getAttribute('href') ?? ''}\n${await trayChip.getAttribute('title') ?? ''}`;
  if (!trayRaw.includes(SID)) throw new Error(`thread tray chip lost its raw id: ${JSON.stringify(trayRaw)}`);
  const geometry = await page.evaluate(() => {
    const chip = document.querySelector('[data-composer-variant="main"] [data-thread-ref-overlay-token][data-ref-kind="session"]');
    const root = chip.closest('[data-composer-input]');
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node = walker.nextNode();
    let range = null;
    while (node !== null) {
      const index = node.textContent.indexOf('after');
      if (index !== -1) {
        range = document.createRange();
        range.setStart(node, index);
        range.setEnd(node, index + 'after'.length);
        break;
      }
      node = walker.nextNode();
    }
    const chipBox = chip.getBoundingClientRect();
    const afterBox = range.getBoundingClientRect();
    return {
      gap: afterBox.left - chipBox.right,
      above: chipBox.top - afterBox.top,
      chipWidth: chipBox.width,
      inputWidth: root.getBoundingClientRect().width,
      pageOverflow: document.documentElement.scrollWidth - window.innerWidth,
    };
  });
  if (geometry.above > 1 || geometry.gap < -1 || geometry.gap > 24 || geometry.chipWidth > geometry.inputWidth * 0.91 + 1 || geometry.pageOverflow > 1) {
    throw new Error(`thread label left raw-width space or overflowed: ${JSON.stringify(geometry)}`);
  }
  await shot('selection-thread-reference');
  const copiedDraft = await rawDraft();
  if (copiedDraft !== TYPED) throw new Error(`copy did not return the complete raw thread link: ${JSON.stringify(copiedDraft)}`);

  // Whole-token Backspace/Delete and undo operate on the raw document.
  await input.fill(THREAD);
  await input.press('End');
  await input.press('Backspace');
  if (await rawDraft() !== '') throw new Error('Backspace did not remove the complete thread token');
  await input.press('Control+z');
  if (await rawDraft() !== THREAD) throw new Error('undo did not restore the raw thread token');
  // A trailing space keeps `x` outside the session id grammar; without it the
  // entire `/s/session_…x` string is itself one valid raw reference.
  await input.fill(`${THREAD} x`);
  await input.press('Home');
  await input.press('Delete');
  const afterDelete = await rawDraft();
  if (afterDelete !== 'x') throw new Error(`Delete did not remove the complete thread token: ${JSON.stringify(afterDelete)}`);
  await page.evaluate((text) => navigator.clipboard.writeText(text), TYPED);
  await input.focus();
  await page.keyboard.press('Control+A');
  await page.keyboard.press('Control+V');
  if (await rawDraft() !== TYPED) throw new Error('paste did not preserve the raw draft');

  // Navigation restores the full raw draft and the same two selection items.
  const menu = page.locator(`button[aria-label="${S.openMenuAria}"]`).first();
  if ((page.viewportSize()?.width ?? 1440) < 768) {
    await menu.waitFor({ state: 'visible', timeout: 10_000 });
    if (await menu.getAttribute('aria-expanded') !== 'true') {
      await menu.click();
      await page.waitForTimeout(300);
    }
  }
  await page.locator(`text=${S.newSession}`).first().click();
  await page.waitForURL(/\/new/, { timeout: 10_000 });
  await selectSession('Fixture: selection annotate');
  if (await rawDraft() !== TYPED) throw new Error('navigation did not restore the complete raw draft');
  if ((await notesPill.innerText()).trim() !== S.notesPillTwo) throw new Error('navigation lost selection items');

  // Hold the first request, add another empty item, then reject the captured send.
  let requestSeen;
  let releaseRequest;
  let requestFinished;
  const seen = new Promise((resolve) => { requestSeen = resolve; });
  const gate = new Promise((resolve) => { releaseRequest = resolve; });
  const finished = new Promise((resolve) => { requestFinished = resolve; });
  await page.route(`**/api/sessions/${SID}/prompts?*`, async (route) => {
    if (route.request().method() !== 'POST') {
      await route.continue();
      return;
    }
    requestSeen();
    await gate;
    await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ code: 50000, msg: 'Fixture rejected prompt', data: null }) });
    requestFinished();
  });
  await page.locator('[data-send-ready]').click();
  await seen;
  await annotate(QUOTE, '', 'Escape');
  // The captured two are already out of the editable draft; only the item
  // created during the request remains until failure restores the snapshot.
  if ((await notesPill.innerText()).trim() !== S.notesPillOne) throw new Error('item added during send was not retained');
  releaseRequest();
  await finished;
  await page.unroute(`**/api/sessions/${SID}/prompts?*`);
  await page.waitForTimeout(300);
  if ((await notesPill.innerText()).trim() !== S.notesPillThree) throw new Error('failed send duplicated or dropped selections');
  if (await rawDraft() !== TYPED) throw new Error('failed send lost the raw draft');
  await openNotesPanel();
  await shot('selection-annotate-send-failed');
  await closeNotesPanel();

  // Immediate send clears only its captured items. A newer commented item stays.
  await input.press('Control+Enter');
  await page.waitForFunction(() => document.querySelector('[data-composer-notes-pill]') === null, undefined, { timeout: 10_000 });
  await waitForText('Selection annotations received by the fixture.');
  await page.waitForSelector('[data-header-working]', { state: 'detached', timeout: 10_000 });
  // Select from a settled transcript; this assertion targets post-send item
  // ownership, not whether a live DOM replacement should preserve a text selection.
  await annotate(NEW_QUOTE, NEW_COMMENT);
  if ((await notesPill.innerText()).trim() !== S.notesPillOne) throw new Error('successful send cleared an item added afterwards');
  const state = await control({ action: 'session', session_id: SID });
  const content = state.data?.last_prompt_submission?.content ?? [];
  const textPart = content.find((part) => part.type === 'text');
  if (textPart === undefined) throw new Error('sent text part is missing');
  const expectedQuotes = [FRAGMENT_A, FRAGMENT_B, QUOTE];
  const offsets = expectedQuotes.map((quote) => textPart.text.indexOf(`> ${quote}`));
  if (offsets.some((offset) => offset < 0) || !(offsets[0] < offsets[1] && offsets[1] < offsets[2])) {
    throw new Error(`selection order or source text is wrong: ${JSON.stringify(textPart)}`);
  }
  if (!textPart.text.includes(`Comment: ${COMMENT_A}`) || textPart.text.includes(NEW_COMMENT) || !textPart.text.includes(THREAD)) {
    throw new Error(`send snapshot or raw thread is wrong: ${JSON.stringify(textPart)}`);
  }
  const selectionSpans = (textPart.presentation?.spans ?? []).filter((span) => span.kind === 'selection');
  if (selectionSpans.map((span) => span.quote).join('|') !== expectedQuotes.join('|')) {
    throw new Error(`selection presentation order is wrong: ${JSON.stringify(selectionSpans)}`);
  }
  if (selectionSpans.some((span) => span.source === undefined)) throw new Error('a generated selection lost its source anchor');
  const liveRow = page.locator('[role="log"] [data-block-id]', { hasText: 'Before' })
    .filter({ has: page.locator('[data-user-context]'), hasNot: page.locator('[data-optimistic-status]') }).last();
  await liveRow.waitFor({ timeout: 5000 });
  const liveRowText = await liveRow.innerText();
  for (const hidden of ['<!-- kiki-source:', '<thread_refs>', 'Comment:']) {
    if (liveRowText.includes(hidden)) throw new Error(`live user row exposed generated content ${hidden}: ${liveRowText}`);
  }
  const liveQuoteTitles = await liveRow.locator('[data-quote-chip]').evaluateAll((nodes) => nodes.map((node) => node.getAttribute('title')));
  if (liveQuoteTitles.join('|') !== [FRAGMENT_B, QUOTE].join('|')) throw new Error(`live quote chips are out of order: ${JSON.stringify(liveQuoteTitles)}`);
  const liveSentNote = liveRow.locator('[data-annotation-bubble]').first();
  if ((await liveRow.locator('[data-annotation-bubble]').count()) !== 1) throw new Error('live user row lost its commented selection');
  await liveSentNote.click();
  const liveSentPanel = page.locator('[data-annotation-bubble-panel]');
  await liveSentPanel.waitFor({ timeout: 5000 });
  if ((await liveSentPanel.locator('[data-annotation-bubble-quote]').innerText()) !== FRAGMENT_A
    || (await liveSentPanel.locator('[data-annotation-bubble-comment]').innerText()) !== COMMENT_A) {
    throw new Error(`live comment or quote changed: ${await liveSentPanel.innerText()}`);
  }
  await shot('selection-annotate-live-comment');
  await page.keyboard.press('Escape');
  await liveSentPanel.waitFor({ state: 'detached', timeout: 5000 });
  await shot('selection-annotate-new-item-retained');

  for (const span of selectionSpans) {
    const source = span.source;
    if (source?.blockId === undefined) throw new Error(`live selection has no source block: ${JSON.stringify(span)}`);
    const sourceBody = page.locator(`[role="log"] [data-source-block-id="${source.blockId}"]`).first();
    await sourceBody.scrollIntoViewIfNeeded();
    await sourceBody.waitFor({ timeout: 5000 });
    if ((await sourceBody.getAttribute('data-source-version')) !== source.version) throw new Error(`live source version changed for ${source.blockId}`);
    const mark = sourceBody.locator('mark[data-annotation-ref]').filter({ hasText: span.quote }).first();
    await mark.waitFor({ timeout: 5000 });
    if (!(await mark.isVisible()) || (await sourceBody.innerText()).includes('kiki-source:')) {
      throw new Error(`live source anchor is not cleanly rendered for ${span.quote}`);
    }
  }

  // Canonical cold replay keeps generated source metadata out of the user message.
  await page.reload({ waitUntil: 'domcontentloaded' });
  await waitForText('Selection annotations received by the fixture.');
  const coldState = await control({ action: 'session', session_id: SID });
  const coldText = (coldState.data?.last_prompt_submission?.content ?? []).find((part) => part.type === 'text');
  const coldSpans = (coldText?.presentation?.spans ?? []).filter((span) => span.kind === 'selection');
  if (coldText === undefined || !coldText.text.includes(`Comment: ${COMMENT_A}`)) throw new Error('cold replay lost the sent annotation');
  if (coldSpans.map((span) => span.quote).join('|') !== expectedQuotes.join('|') || coldSpans.some((span) => span.source === undefined)) {
    throw new Error(`cold replay lost selection source metadata: ${JSON.stringify(coldSpans)}`);
  }

  // The durable payload is necessary but not sufficient: scroll the real
  // virtualized transcript until the settled carrying user row is mounted.
  const scroll = page.locator('[data-transcript-scroll]').first();
  const coldRow = page.locator('[role="log"] [data-block-id]', { hasText: 'Before' })
    .filter({ has: page.locator('[data-user-context]'), hasNot: page.locator('[data-optimistic-status]') }).last();
  for (let attempt = 0; attempt < 6 && (await coldRow.count()) === 0; attempt += 1) {
    await scroll.evaluate((node, step) => {
      const max = Math.max(0, node.scrollHeight - node.clientHeight);
      node.scrollTop = Math.max(0, max - step * Math.max(240, node.clientHeight * 0.7));
    }, attempt);
    await page.waitForTimeout(250);
  }
  await coldRow.waitFor({ timeout: 5000 });
  await coldRow.scrollIntoViewIfNeeded();
  const coldRowText = await coldRow.innerText();
  if (!coldRowText.includes('Before') || !coldRowText.includes('after')) throw new Error(`cold user row is incomplete: ${coldRowText}`);
  for (const hidden of ['<!-- kiki-source:', '<thread_refs>', 'Comment:']) {
    if (coldRowText.includes(hidden)) throw new Error(`cold user row exposed generated content ${hidden}: ${coldRowText}`);
  }
  const quoteTitles = await coldRow.locator('[data-quote-chip]').evaluateAll((nodes) => nodes.map((node) => node.getAttribute('title')));
  if (quoteTitles.join('|') !== [FRAGMENT_B, QUOTE].join('|')) throw new Error(`cold quote chips are out of order: ${JSON.stringify(quoteTitles)}`);
  const sentNote = coldRow.locator('[data-annotation-bubble]').first();
  if ((await coldRow.locator('[data-annotation-bubble]').count()) !== 1) throw new Error('cold user row lost its commented selection');
  await sentNote.click();
  const sentPanel = page.locator('[data-annotation-bubble-panel]');
  await sentPanel.waitFor({ timeout: 5000 });
  if ((await sentPanel.locator('[data-annotation-bubble-quote]').innerText()) !== FRAGMENT_A
    || (await sentPanel.locator('[data-annotation-bubble-comment]').innerText()) !== COMMENT_A) {
    throw new Error(`cold comment or quote changed: ${await sentPanel.innerText()}`);
  }
  await page.keyboard.press('Escape');
  await sentPanel.waitFor({ state: 'detached', timeout: 5000 });
  await shot('selection-annotate-cold-replay');

  // Resolve every persisted anchor to its real rendered source block and mark.
  for (const span of coldSpans) {
    const source = span.source;
    if (source?.blockId === undefined) throw new Error(`cold selection has no source block: ${JSON.stringify(span)}`);
    const sourceBody = page.locator(`[role="log"] [data-source-block-id="${source.blockId}"]`).first();
    await sourceBody.scrollIntoViewIfNeeded();
    await sourceBody.waitFor({ timeout: 5000 });
    if ((await sourceBody.getAttribute('data-source-version')) !== source.version) throw new Error(`source version changed for ${source.blockId}`);
    const mark = sourceBody.locator('mark[data-annotation-ref]').filter({ hasText: span.quote }).first();
    await mark.waitFor({ timeout: 5000 });
    if (!(await mark.isVisible()) || (await sourceBody.innerText()).includes('kiki-source:')) {
      throw new Error(`source anchor is not cleanly rendered for ${span.quote}`);
    }
  }
  await shot('selection-annotate-cold-sources');
}

async function scenarioAnnotationBubbles() {
  await selectSession('Fixture: annotation bubbles');
  await page.waitForSelector('[data-annotation-bubble]', { timeout: 10_000 });
  await shot('annotation-bubbles-overview');
  await page.locator('[data-annotation-bubble]').last().click();
  await page.waitForSelector('[data-annotation-bubble-panel]', { timeout: 5000 });
  await shot('annotation-bubbles-popover');
}

/**
 * annotation-save-performance — real save gestures over a large canonical
 * source shared by many sent notes. In-page timestamps separate visible
 * feedback from the following effects; storage wrappers, longtasks and CPU
 * profiles make the cost attributable instead of inferring it from a screenshot.
 */
async function scenarioAnnotationSavePerformance() {
  const SID = 'session_fixture_annotation_save_performance';
  await page.addInitScript(() => {
    const perf = { longtasks: [], storage: [] };
    Object.defineProperty(window, '__annotationPerf', { value: perf });
    for (const method of ['getItem', 'setItem', 'removeItem']) {
      const original = Storage.prototype[method];
      Storage.prototype[method] = function (...args) {
        const started = performance.now();
        try {
          return original.apply(this, args);
        } finally {
          perf.storage.push({
            method,
            key: String(args[0]),
            bytes: method === 'setItem' ? String(args[1]).length : 0,
            ms: performance.now() - started,
          });
        }
      };
    }
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) perf.longtasks.push({ startTime: entry.startTime, duration: entry.duration });
    }).observe({ entryTypes: ['longtask'] });
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await selectSession('Fixture: annotation save performance');
  await waitForText('History follow-up 23');
  const cdp = await page.context().newCDPSession(job().page);
  await cdp.send('Profiler.enable');
  await cdp.send('Profiler.setSamplingInterval', { interval: 1000 });
  const measurements = [];
  const view = job().view;
  const measureSave = async (name, button, selector, expected, mode = 'text') => {
    await button.evaluate((node, args) => {
      const perf = window.__annotationPerf;
      const measure = {
        startedAt: null,
        visibleAt: null,
        settledAt: null,
        storageStart: perf.storage.length,
        longtaskStart: perf.longtasks.length,
      };
      window.__annotationSaveMeasure = measure;
      node.addEventListener('click', () => {
        measure.startedAt = performance.now();
        const done = () => {
          const target = document.querySelector(args.selector);
          if (args.mode === 'detached') return target === null;
          if (target === null) return false;
          if (args.mode === 'disabled') return target.disabled;
          if (args.mode === 'includes') return target.textContent.includes(args.expected);
          return target.textContent === args.expected;
        };
        const observer = new MutationObserver(() => {
          if (measure.visibleAt !== null || !done()) return;
          measure.visibleAt = performance.now();
          observer.disconnect();
          requestAnimationFrame(() => requestAnimationFrame(() => { measure.settledAt = performance.now(); }));
        });
        observer.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
      }, { capture: true, once: true });
    }, { selector, expected, mode });
    await cdp.send('Profiler.start');
    await button.click();
    await page.waitForFunction(() => window.__annotationSaveMeasure.settledAt !== null, undefined, { timeout: 30_000 });
    const sample = await page.evaluate(() => {
      const measure = window.__annotationSaveMeasure;
      const perf = window.__annotationPerf;
      return {
        visibleMs: measure.visibleAt - measure.startedAt,
        settledMs: measure.settledAt - measure.startedAt,
        longtasks: perf.longtasks.slice(measure.longtaskStart),
        storage: perf.storage.slice(measure.storageStart),
      };
    });
    const profile = await cdp.send('Profiler.stop');
    const suffix = `${view.width}-${view.locale}`;
    await writeFile(join(job().out, `annotation-save-${name}-${suffix}.cpuprofile`), JSON.stringify(profile.profile));
    const summary = {
      name,
      visibleMs: sample.visibleMs,
      settledMs: sample.settledMs,
      maxLongtaskMs: Math.max(0, ...sample.longtasks.map((entry) => entry.duration)),
      storageMs: sample.storage.reduce((total, entry) => total + entry.ms, 0),
      storage: sample.storage,
    };
    measurements.push(summary);
    console.log(`[check] annotation ${name}: visible ${summary.visibleMs.toFixed(1)}ms, settled ${summary.settledMs.toFixed(1)}ms, max longtask ${summary.maxLongtaskMs.toFixed(1)}ms, storage ${summary.storageMs.toFixed(1)}ms`);
    return sample;
  };
  const selectFragment = async (marker) => {
    await page.evaluate((needle) => {
      const log = document.querySelector('[role="log"]');
      const walker = document.createTreeWalker(log, NodeFilter.SHOW_TEXT);
      let node = walker.nextNode();
      while (node !== null) {
        const index = node.textContent.indexOf(needle);
        if (index !== -1) {
          const range = document.createRange();
          range.setStart(node, index);
          range.setEnd(node, index + needle.length);
          const selection = window.getSelection();
          selection.removeAllRanges();
          selection.addRange(range);
          break;
        }
        node = walker.nextNode();
      }
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    }, marker);
    await page.waitForSelector('[data-selection-annotate-action]', { timeout: 5000 });
  };

  const sentBubble = page.locator('[data-annotation-bubble]').last();
  await sentBubble.scrollIntoViewIfNeeded();
  await sentBubble.click();
  const sentPanel = page.locator('[data-annotation-bubble-panel]');
  await sentPanel.waitFor({ timeout: 5000 });
  const readTop = await page.locator('[data-transcript-scroll]').first().evaluate((node) => node.scrollTop);
  await sentPanel.locator('[data-annotation-bubble-edit]').click();
  await sentPanel.locator('[data-annotation-bubble-input]').fill('Sent note after save');
  await measureSave(
    'sent-overlay',
    sentPanel.locator('[data-annotation-bubble-save]'),
    '[data-annotation-bubble-panel] [data-annotation-bubble-comment]',
    'Sent note after save',
  );
  const afterTop = await page.locator('[data-transcript-scroll]').first().evaluate((node) => node.scrollTop);
  if (Math.abs(afterTop - readTop) > 1) throw new Error(`sent save moved the reading position: ${readTop} -> ${afterTop}`);
  await shot('annotation-save-sent-overlay');
  await page.keyboard.press('Escape');
  await sentPanel.waitFor({ state: 'detached', timeout: 5000 });

  await page.reload({ waitUntil: 'domcontentloaded' });
  await waitForText('History follow-up 23');
  const coldBubble = page.locator('[data-annotation-bubble]').last();
  await coldBubble.scrollIntoViewIfNeeded();
  await coldBubble.click();
  const coldPanel = page.locator('[data-annotation-bubble-panel]');
  await coldPanel.waitFor({ timeout: 5000 });
  if ((await coldPanel.locator('[data-annotation-bubble-comment]').innerText()) !== 'Sent note after save') {
    throw new Error('reopening the session lost the sent annotation override');
  }
  await page.keyboard.press('Escape');
  await coldPanel.waitFor({ state: 'detached', timeout: 5000 });
  const snapshotResponse = await fetch(`${fixtureUrl()}/api/sessions/${SID}/snapshot`, {
    headers: { authorization: `Bearer ${FIXTURE_TOKEN}` },
  });
  const snapshot = await snapshotResponse.json();
  const carrier = snapshot.data.messages.items.find((message) => message.content?.[0]?.text?.includes('History follow-up 23'));
  const raw = carrier?.content?.[0]?.text ?? '';
  if (!raw.includes('Comment: Sent note before save') || raw.includes('Sent note after save')) {
    throw new Error('editing the presentation overlay changed the sent prompt');
  }

  await selectFragment('Draft target passage');
  await page.click('[data-selection-annotate-action]');
  await page.fill('[data-selection-annotate-input]', 'Draft note before save');
  await page.press('[data-selection-annotate-input]', 'Enter');
  const notesPill = page.locator('[data-composer-notes-pill]');
  await notesPill.waitFor({ timeout: 5000 });
  await notesPill.click();
  const notesPanel = page.locator('[data-composer-notes-panel]');
  await notesPanel.waitFor({ timeout: 5000 });
  const noteRow = notesPanel.locator('[data-composer-note]').first();
  await noteRow.locator('[data-composer-note-edit]').click();
  await noteRow.locator('[data-composer-note-input]').fill('Draft note after tray save');
  await measureSave(
    'draft-tray',
    noteRow.locator('[data-composer-note-save]'),
    '[data-composer-notes-panel] [data-composer-note]',
    'Draft note after tray save',
    'includes',
  );
  await shot('annotation-save-draft-tray');
  await notesPill.click();
  await notesPanel.waitFor({ state: 'detached', timeout: 5000 });

  const draftMark = page.locator('[role="log"] mark[data-annotation-ref]').filter({ hasText: 'Draft target passage' }).last();
  await draftMark.scrollIntoViewIfNeeded();
  await draftMark.click();
  const annotationPanel = page.locator('[data-annotation-panel]');
  await annotationPanel.waitFor({ timeout: 5000 });
  await annotationPanel.locator('[data-annotation-panel-input]').fill('Draft note after mark save');
  await measureSave(
    'draft-mark',
    annotationPanel.locator('[data-annotation-panel-save]'),
    '[data-annotation-panel]',
    '',
    'detached',
  );
  await shot('annotation-save-draft-mark');

  await selectFragment('Second draft target');
  await page.click('[data-selection-annotate-action]');
  await page.press('[data-selection-annotate-input]', 'Escape');
  if ((await notesPill.innerText()).trim() !== S.notesPillTwo) throw new Error('an empty follow-up selection did not accumulate');
  const composer = page.locator('[data-composer-variant="main"] [data-composer-input]');
  await composer.fill('Composer remains responsive after annotation saves');
  if (!(await composer.innerText()).includes('Composer remains responsive after annotation saves')) throw new Error('annotation saves blocked composer input');
  await writeFile(join(job().out, `annotation-save-metrics-${view.width}-${view.locale}.json`), JSON.stringify({ measurements }, null, 2));
  throwOnPageErrors('annotation save performance');
}

/**
 * image-hover-details — the lightbox details popup is hover/focus only, never
 * a click toggle. A long Windows host path wraps in full inside the popup
 * (no truncation, no overflow), revealed by pointer hover and keyboard focus,
 * closed on leave/blur. Zoom 500% and the right-click copy/path menu still
 * work. Runs wide and at 390px.
 */
async function scenarioImageHoverDetails() {
  const LONG_PATH = 'C:/Users/someone/AppData/Local/Programs/Kiki/workspaces/deeply/nested/project/output/renders/2026-11-01/session-screenshots/final-composite-frame.png';
  await selectSession('Fixture: image hover details');
  // The tool-result image carries the long host path; open it in the lightbox.
  const thumb = page.locator('.conversation-body img[alt="final-composite-frame.png"]').first();
  await thumb.waitFor({ timeout: 10_000 });
  await thumb.click();
  const viewport = page.locator('[data-lightbox-viewport]');
  await viewport.waitFor({ timeout: 10_000 });
  await shot('image-hover-lightbox');

  const detailsButton = page.locator(`[aria-label="${S.mediaDetails}"]`);
  await detailsButton.waitFor({ timeout: 5000 });
  const info = page.locator('[data-lightbox-info]');
  const infoVisibility = () => info.evaluate((el) => getComputedStyle(el).visibility);
  // Hidden until hover or focus: never pinned open on load.
  if (await infoVisibility() !== 'hidden') throw new Error('details pinned open without hover');

  // Hover reveals the full path, wrapped not truncated, inside the viewport.
  await detailsButton.hover();
  await page.waitForTimeout(250);
  if (await infoVisibility() !== 'visible') throw new Error('details did not reveal on hover');
  const sourceText = await page.locator('[data-lightbox-source]').innerText();
  if (sourceText !== LONG_PATH) throw new Error(`details did not show the full host path: ${JSON.stringify(sourceText)}`);
  const overflow = await info.evaluate((el) => {
    const rect = el.getBoundingClientRect();
    return { right: rect.right, left: rect.left, vw: window.innerWidth, scrollW: el.scrollWidth, clientW: el.clientWidth };
  });
  if (overflow.scrollW > overflow.clientW + 1 || overflow.right > overflow.vw + 1 || overflow.left < -1) {
    throw new Error(`details popup overflows: ${JSON.stringify(overflow)}`);
  }
  await shot('image-hover-details-hover');

  // The trigger is aria-describedby the tooltip, collapsed by default.
  const describedBy = await detailsButton.getAttribute('aria-describedby');
  const infoId = await info.getAttribute('id');
  if (describedBy === null || infoId === null || describedBy !== infoId) {
    throw new Error(`trigger/tooltip not linked: aria-describedby=${describedBy} id=${infoId}`);
  }
  if ((await detailsButton.getAttribute('aria-expanded')) !== 'false') throw new Error('details expanded without interaction');

  // A mouse click must not pin the panel: release blurs the button, and moving
  // the pointer away leaves it hidden — no toggle state survives the click.
  await page.mouse.move(4, 4); // ensure no hover before the click
  await detailsButton.click();
  await page.waitForTimeout(200);
  await page.mouse.move(4, 4); // move away without hovering the trigger
  await page.waitForTimeout(300);
  // The click did focus the trigger; only :focus-visible (keyboard) may open it.
  if (!(await detailsButton.evaluate((el) => document.activeElement === el && !el.matches(':focus-visible')))) throw new Error('mouse click did not leave plain (non-visible) focus on the trigger');
  if (await infoVisibility() !== 'hidden') throw new Error('details stayed open after a mouse click and pointer leave');
  if ((await detailsButton.getAttribute('aria-expanded')) !== 'false') throw new Error('mouse click latched aria-expanded');

  // A real touch tap (CDP touch emulation: touchstart/touchend → pointerType
  // touch, focus, click) never leaves the panel resident either.
  const cdp = await page.context().newCDPSession(job().page);
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
  const box = await detailsButton.boundingBox();
  const tapAt = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [tapAt] });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await page.waitForTimeout(300);
  const tapState = await detailsButton.evaluate((el) => ({ focused: document.activeElement === el, visible: el.matches(':focus-visible') }));
  if (await infoVisibility() !== 'hidden') throw new Error(`details stayed open after a touch tap: ${JSON.stringify(tapState)}`);
  if ((await detailsButton.getAttribute('aria-expanded')) !== 'false') throw new Error('touch tap latched aria-expanded');
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false });
  await cdp.detach();

  // Keyboard Tab focus is the readable equivalent; blur closes it. Walk Tab
  // from the document until the trigger takes real keyboard focus.
  await page.mouse.move(4, 4);
  await detailsButton.evaluate((el) => el.blur());
  await page.waitForTimeout(250);
  if (await infoVisibility() !== 'hidden') throw new Error('details stayed open after the tap was blurred');
  let reached = false;
  for (let step = 0; step < 40 && !reached; step += 1) {
    await page.keyboard.press('Tab');
    reached = await detailsButton.evaluate((el) => document.activeElement === el);
  }
  if (!reached) throw new Error('Tab never reached the details trigger');
  await page.waitForTimeout(250);
  if (await infoVisibility() !== 'visible') throw new Error('details did not reveal on keyboard focus');
  await shot('image-hover-details-focus');
  // An explicit Enter expands it as the keyboard modal.
  await detailsButton.press('Enter');
  await page.waitForTimeout(150);
  if ((await detailsButton.getAttribute('aria-expanded')) !== 'true') throw new Error('Enter did not expand the keyboard details modal');
  if (await infoVisibility() !== 'visible') throw new Error('keyboard modal did not stay readable');
  await page.keyboard.press('Shift+Tab'); // keyboard blur
  await page.waitForTimeout(250);
  if (await infoVisibility() !== 'hidden') throw new Error('details stayed open after blur');
  if ((await detailsButton.getAttribute('aria-expanded')) !== 'false') throw new Error('aria-expanded did not reset on blur');

  // Zoom regression: 100% then 500% via the controls still work.
  await page.locator('button[data-autofocus]').click(); // fit → actual
  await page.waitForTimeout(200);
  const zoomSlider = page.locator('[data-lightbox-zoom-slider]');
  await zoomSlider.fill('500');
  await page.waitForTimeout(200);
  const zoomLabel = await page.locator('[data-lightbox-zoom]').innerText();
  if (zoomLabel !== '500%') throw new Error(`expected 500% zoom, saw ${zoomLabel}`);
  await shot('image-hover-zoom-500');
  await page.locator('button[data-autofocus]').click(); // back to fit

  // Right-click still opens the image menu with copy / path entries.
  await viewport.click({ button: 'right' });
  await page.waitForSelector('[data-lightbox-image-menu] [role="menuitem"]', { timeout: 5000 });
  await shot('image-hover-context-menu');
  await page.keyboard.press('Escape'); // close menu
  await page.keyboard.press('Escape'); // close lightbox
  await page.waitForSelector('[data-lightbox-viewport]', { state: 'detached', timeout: 5000 });

  // The remote image shows its genuine same-origin URL (secret redacted), not a path.
  // It sits at the bottom of the transcript and lazy-loads on approach, so scroll
  // the transcript to the end and let the thumbnail mount before opening it.
  await page.locator('[data-transcript-scroll]').evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await page.waitForTimeout(400);
  const remoteThumb = page.locator('img[src*="/media-image/remote-frame"]').first();
  await remoteThumb.waitFor({ timeout: 10_000 });
  await remoteThumb.scrollIntoViewIfNeeded();
  await remoteThumb.click();
  await page.locator('[data-lightbox-viewport]').waitFor({ timeout: 10_000 });
  const remoteDetails = page.locator(`[aria-label="${S.mediaDetails}"]`);
  await remoteDetails.hover();
  await page.waitForTimeout(250);
  const remoteInfo = page.locator('[data-lightbox-info]');
  if (await remoteInfo.evaluate((el) => getComputedStyle(el).visibility) !== 'visible') {
    throw new Error('remote details did not reveal on hover');
  }
  const remoteSource = await page.locator('[data-lightbox-source]').innerText();
  if (!/^http:\/\/127\.0\.0\.1:\d+\/media-image\/remote-frame/.test(remoteSource)) {
    throw new Error(`remote details did not show the same-origin URL: ${JSON.stringify(remoteSource)}`);
  }
  if (remoteSource.includes('secret') || remoteSource.includes('token=')) throw new Error(`remote details leaked the query: ${JSON.stringify(remoteSource)}`);
  if (/^(?:[A-Za-z]:[\\/]|\\\\|\/)/.test(remoteSource)) throw new Error(`remote details showed a host path: ${JSON.stringify(remoteSource)}`);
  await shot('image-hover-details-remote');
}

async function scenarioPreviewWorkbench() {
  await selectSession('Fixture: preview workbench');
  await page.waitForSelector('text=Workbench notes', { timeout: 10_000 });
  // Clicking a transcript file link opens the resident workspace with one tab.
  await page.locator('.conversation-body a', { hasText: 'server.ts' }).first().click();
  await page.waitForSelector('[data-preview-workspace]', { timeout: 5000 });
  await page.waitForSelector('[data-preview-tab="C:/fixture/workshop/src/server.ts"]');
  // Code tab: CodeMirror mounts (read-only in the browser build — the hint
  // strip asserts the missing server write endpoint degradation).
  await page.waitForSelector('[data-preview-tabpanel="C:/fixture/workshop/src/server.ts"] .cm-content', { timeout: 10_000 });
  await shot('preview-workbench-code');
  const readonlyHint = await page.locator('[data-preview-workspace]').innerText();
  if (!S.previewReadonlyPattern.test(readonlyHint)) {
    throw new Error(`read-only hint missing from the browser build: ${readonlyHint}`);
  }
  // A second link adds a tab and activates it; markdown defaults to rendered.
  await page.locator('.conversation-body a', { hasText: 'design.md' }).first().click();
  await page.waitForSelector('[data-preview-tab="C:/fixture/workshop/docs/design.md"]');
  await page.waitForSelector('[data-preview-tabpanel="C:/fixture/workshop/docs/design.md"] h1', { timeout: 5000 });
  await shot('preview-workbench-markdown');
  // Source mode swaps the renderer for the editor.
  await page.locator('[data-md-mode="source"]').click();
  await page.waitForSelector('[data-preview-tabpanel="C:/fixture/workshop/docs/design.md"] .cm-content', { timeout: 10_000 });
  await shot('preview-workbench-md-source');
  // Image tab renders inline bytes.
  await page.locator('.conversation-body a', { hasText: 'board.svg' }).first().click();
  await page.waitForSelector('[data-preview-tab="C:/fixture/workshop/shots/board.svg"]');
  await page.waitForSelector('[data-preview-tabpanel="C:/fixture/workshop/shots/board.svg"] img', { timeout: 5000 });
  await shot('preview-workbench-image');
  // Re-clicking an already-open file only reactivates its tab (no duplicate).
  await page.locator('.conversation-body a', { hasText: 'server.ts' }).first().click();
  await page.waitForTimeout(300);
  const tabCount = await page.locator('[data-preview-tab]').count();
  if (tabCount !== 3) throw new Error(`expected 3 tabs after re-open, saw ${tabCount}`);
  // Context menu → close others leaves exactly the right-clicked tab.
  await page.locator('[data-preview-tab="C:/fixture/workshop/src/server.ts"]').click({ button: 'right' });
  await page.waitForSelector('[data-preview-tab-menu]', { timeout: 5000 });
  // Let the 200ms anim-enter fade finish so the menu box is fully opaque.
  await page.waitForTimeout(300);
  await shot('preview-workbench-tab-menu');
  await page.locator('[data-preview-tab-menu] button').nth(1).click();
  await page.waitForTimeout(300);
  const remaining = await page.locator('[data-preview-tab]').count();
  if (remaining !== 1) throw new Error(`close-others should leave 1 tab, saw ${remaining}`);
  // Collapsing hides the panel in place (mounted editors keep their buffers);
  // the header toggle brings it back.
  await page.getByRole('button', { name: S.previewCollapse }).click();
  await page.waitForSelector('[data-preview-workspace][hidden]', { state: 'attached', timeout: 5000 });
  if (await page.locator('[data-preview-workspace]').isVisible()) {
    throw new Error('collapsed preview workspace is still visible');
  }
  await page.locator('[data-preview-toggle]').click();
  await page.waitForSelector('[data-preview-workspace]', { state: 'visible', timeout: 5000 });
  await shot('preview-workbench-reopened');

  await page.getByRole('link', { name: 'taskService.ts:1063', exact: true }).click();
  const taskPanel = '[data-preview-tabpanel="C:/fixture/workshop/src/taskService.ts"]';
  await page.waitForSelector(`${taskPanel} .cm-content`, { timeout: 10_000 });
  await page.waitForFunction((selector) => {
    const panel = document.querySelector(selector);
    const scroller = panel?.querySelector('.cm-scroller');
    const line = [...(panel?.querySelectorAll('.cm-line') ?? [])]
      .find((item) => item.textContent.includes('citation-line-1063'));
    if (!scroller || !line) return false;
    const viewport = scroller.getBoundingClientRect();
    const bounds = line.getBoundingClientRect();
    return scroller.scrollTop > 0 && bounds.top >= viewport.top && bounds.bottom <= viewport.bottom;
  }, taskPanel);
  await shot('preview-workbench-citation-1063');
  await page.getByRole('link', { name: 'taskService.ts:4', exact: true }).click();
  await page.waitForFunction((selector) => {
    const panel = document.querySelector(selector);
    const scroller = panel?.querySelector('.cm-scroller');
    const line = [...(panel?.querySelectorAll('.cm-line') ?? [])]
      .find((item) => item.textContent === 'export const task4 = 4;');
    if (!scroller || !line) return false;
    const viewport = scroller.getBoundingClientRect();
    const bounds = line.getBoundingClientRect();
    return bounds.top >= viewport.top && bounds.bottom <= viewport.bottom;
  }, taskPanel);
  if (await page.locator('[data-preview-tab="C:/fixture/workshop/src/taskService.ts"]').count() !== 1) {
    throw new Error('citation navigation created duplicate tabs');
  }
  await shot('preview-workbench-citation-revisit');
}

/**
 * preview-media — a video container plays in the preview tab's native player
 * (paused frame, then mid-playback), a truncated copy of the same file
 * degrades to the download fallback instead of a dead player, and a zip lands
 * on the binary view directly. In the browser build the desktop opener pair
 * stays hidden; under the mocked desktop shell it appears beside every
 * download anchor (and on the fallback's caption strip), the clicks reaching
 * the shell bridge as the desktop commands.
 */
async function scenarioPreviewMedia() {
  const link = (path) =>
    `${WEB_URL}${path}${path.includes('?') ? '&' : '?'}server=${encodeURIComponent(fixtureUrl())}&token=${FIXTURE_TOKEN}`;
  const videoPanel = '[data-preview-tabpanel="C:/fixture/workshop/clips/drift-720.mp4"]';
  const brokenPanel = '[data-preview-tabpanel="C:/fixture/workshop/clips/broken.mp4"]';
  const zipPanel = '[data-preview-tabpanel="C:/fixture/workshop/bundles/release.zip"]';
  const openMediaLink = async (name) => {
    await page.locator('.conversation-body a', { hasText: name }).first().click();
  };
  const waitVideoFrame = async () => {
    await page.waitForSelector(`${videoPanel} video[data-preview-video]`, { timeout: 10_000 });
    await page.waitForFunction((selector) => {
      const video = document.querySelector(selector);
      return video !== null && video.readyState >= 2 && video.videoWidth > 0;
    }, `${videoPanel} video[data-preview-video]`);
  };

  await selectSession('Fixture: preview media');
  await page.waitForSelector('text=Media shelf', { timeout: 10_000 });

  // Video tab: intrinsic size, native controls, no frame around the picture.
  await openMediaLink('drift-720.mp4');
  await page.waitForSelector('[data-preview-tab="C:/fixture/workshop/clips/drift-720.mp4"]');
  await waitVideoFrame();
  await shot('preview-media-video');
  // Browser host: the download anchor renders; the opener pair never does.
  if (await page.locator(`${videoPanel} [data-download-file]`).count() !== 1) {
    throw new Error('video tab lost its download anchor');
  }
  if (await page.locator(`${videoPanel} [data-open-default-app], ${videoPanel} [data-reveal-file]`).count() !== 0) {
    throw new Error('browser host must keep the opener pair hidden');
  }
  await page.evaluate((selector) => {
    const video = document.querySelector(selector);
    if (video !== null) void video.play().catch(() => undefined);
  }, `${videoPanel} video[data-preview-video]`);
  await page.waitForFunction((selector) => {
    const video = document.querySelector(selector);
    return video !== null && video.currentTime > 0.25;
  }, `${videoPanel} video[data-preview-video]`);
  await shot('preview-media-video-playing');

  // Binary tab: the fallback body carries only the download in the browser.
  await openMediaLink('release.zip');
  await page.waitForSelector(`${zipPanel} [data-download-file]`, { timeout: 10_000 });
  const zipText = await page.locator(zipPanel).innerText();
  if (!zipText.includes(S.previewUnsupported)) throw new Error(`binary fallback text missing: ${zipText}`);
  if (await page.locator(`${zipPanel} [data-reveal-file]`).count() !== 0) {
    throw new Error('browser host must keep the opener pair hidden');
  }
  await shot('preview-media-binary');

  // The truncated copy degrades to the same fallback rather than a dead player.
  // The video tab's own header carries the same buttons, so wait for the
  // player to actually leave the panel before reading the fallback.
  await openMediaLink('broken.mp4');
  await page.waitForFunction(([selector, text]) => {
    const panel = document.querySelector(selector);
    return panel !== null && panel.querySelector('video') === null && (panel.textContent ?? '').includes(text);
  }, [brokenPanel, S.previewUnsupported]);

  // Desktop shell (mocked): the opener pair appears beside every download
  // anchor, and the fallback's caption strip gains the reveal icon.
  await page.context().addInitScript(spaceDesktopMock, { fixtureUrl: fixtureUrl(), token: FIXTURE_TOKEN, spaces: [], windowMode: 'switch' });
  await page.goto(link('/'), { waitUntil: 'domcontentloaded' });
  await selectSession('Fixture: preview media');
  await openMediaLink('drift-720.mp4');
  await waitVideoFrame();
  await page.waitForSelector(`${videoPanel} [data-open-default-app]`, { timeout: 10_000 });
  await page.waitForSelector(`${videoPanel} [data-reveal-file]`);
  await shot('preview-media-video-desktop');
  await openMediaLink('broken.mp4');
  await page.waitForFunction(([selector, text]) => {
    const panel = document.querySelector(selector);
    return panel !== null && panel.querySelector('video') === null && (panel.textContent ?? '').includes(text);
  }, [brokenPanel, S.previewUnsupported]);
  await page.waitForSelector(`${brokenPanel} [data-open-default-app]`, { timeout: 10_000 });
  if (await page.locator(`${brokenPanel} [data-reveal-file]`).count() !== 2) {
    throw new Error('fallback must offer reveal in the caption strip and beside the download');
  }
  await shot('preview-media-binary-desktop');

  // The buttons reach the shell bridge as the desktop opener commands.
  await page.evaluate(() => {
    window.__proofHostCalls = [];
    const internals = window.__TAURI_INTERNALS__;
    const original = internals.invoke;
    internals.invoke = (cmd, args) => {
      window.__proofHostCalls.push({ cmd, path: args?.path ?? null });
      return original(cmd, args);
    };
  });
  await page.locator(`${brokenPanel} [data-open-default-app]`).click();
  await page.locator(`${brokenPanel} [data-reveal-file]`).first().click();
  await page.waitForFunction(() => {
    const calls = window.__proofHostCalls ?? [];
    return (
      calls.some((call) => call.cmd === 'open_host_path' && call.path === 'C:/fixture/workshop/clips/broken.mp4') &&
      calls.some((call) => call.cmd === 'reveal_host_path' && call.path === 'C:/fixture/workshop/clips/broken.mp4')
    );
  });

  // A text tab carries the same trio in its busier (editable) header.
  const textPanel = '[data-preview-tabpanel="C:/fixture/workshop/notes/readme.txt"]';
  await openMediaLink('readme.txt');
  await page.waitForSelector(`${textPanel} .cm-content`, { timeout: 10_000 });
  await page.waitForSelector(`${textPanel} [data-open-default-app]`);
  await page.waitForSelector(`${textPanel} [data-reveal-file]`);
  if (await page.locator(`${textPanel} [data-reveal-file]`).count() !== 1) {
    throw new Error('text tab header must carry exactly one reveal affordance');
  }
  await shot('preview-media-text-desktop');

  // Narrow window: the trio stays intact while the path truncates.
  await page.setViewportSize({ width: 500, height: 900 });
  await page.waitForTimeout(300);
  await shot('preview-media-text-desktop-narrow');
}

/**
 * The sidebar search field is collapsed behind the header's search icon
 * ([data-search-toggle]); open it (if closed) before typing into it.
 */
async function fillSidebarSearch(text) {
  if ((await page.locator('[data-search-box]').count()) === 0) {
    await page.click('[data-search-toggle]');
    await page.waitForSelector('[data-search-box]', { timeout: 5000 });
  }
  await page.fill('[data-search-box]', text);
}

async function scenarioSearch() {
  // Open a session first so the main panel is not sitting on the previous
  // scenario's (stale) lastSessionId redirect.
  await selectSession('Fixture: search gamma');
  await page.waitForSelector('text=Fixture: search alpha', { timeout: 10_000 });
  await fillSidebarSearch('persimmon');
  await page.waitForSelector('text=rotate the persimmon cache', { timeout: 5000 });
  await page.waitForTimeout(300);
  await shot('search-results');
  // Messages group: every content hit names its session; both fixture
  // sessions with persimmon hits appear.
  const hitSessions = await page.evaluate(() =>
    [...new Set(Array.from(document.querySelectorAll('[data-search-messages] [data-search-result]'))
      .map((row) => row.textContent ?? '')
      .flatMap((text) => (text.match(/Fixture: search \w+/) ?? [])))]);
  if (hitSessions.length !== 2) throw new Error(`expected hits from 2 sessions, saw ${JSON.stringify(hitSessions)}`);
  // Highlighted terms render as <mark>.
  if ((await page.locator('[data-search-messages] mark').count()) === 0) throw new Error('content hits carry no highlight');

  // Pagination: the fixture ents the first page to 2 hits, so a "load more"
  // button must appear and advance to the remaining hits on request.
  const loadMoreButton = page.locator('[data-search-load-more]');
  await loadMoreButton.waitFor({ state: 'visible', timeout: 5000 });
  await loadMoreButton.click();
  await page.waitForSelector('text=keep the persimmon cache under half of the heap', {
    timeout: 5000,
  });
  await shot('search-results-paged');

  const state = await control({ action: 'state' });
  if (state.data?.last_search?.query !== 'persimmon') {
    throw new Error(`search body mismatch: ${JSON.stringify(state.data?.last_search)}`);
  }
  if (state.data?.last_search?.page_token === undefined) {
    throw new Error(`expected the load-more request to carry a page_token: ${JSON.stringify(state.data?.last_search)}`);
  }
  await page
    .locator('[data-search-results] button', { hasText: 'draining the queue' })
    .first()
    .click();
  await page.waitForURL(/\/s\/session_fixture_search_a/, { timeout: 5000 });
  await page.waitForSelector('text=Rotate the persimmon cache', { timeout: 10_000 });
  await shot('search-opened');
  // Empty state.
  // Local layer: a title match is instant (no network) and keyboard-driven.
  await fillSidebarSearch('gamma');
  await page.waitForSelector('[data-search-result^="s:"]', { timeout: 2000 });
  await shot('search-local');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('Enter');
  await page.waitForURL(/\/s\/session_fixture_search_c/, { timeout: 5000 });

  // Workspace filter scopes the content layer: exactly one workspace sends
  // workspace_id on the /search body, and the chip stays visible.
  await pickFilterOption('[data-workspace-filter="wd_fixture_000000000000"]');
  await closeFilterMenu();
  await fillSidebarSearch('persimmon');
  await page.waitForSelector('[data-search-messages] [data-search-result]', { timeout: 5000 });
  await page.waitForSelector('[data-sidebar-filter-chip="ws"]', { timeout: 2000 });
  await page.waitForSelector('[data-search-scope]', { timeout: 2000 });
  // The content layer debounces before it re-queries with the scope, so wait
  // for the scoped request instead of reading whatever landed last.
  let scopedSearch;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    scopedSearch = (await control({ action: 'state' })).data?.last_search;
    if (scopedSearch?.workspace_id === 'wd_fixture_000000000000') break;
    await page.waitForTimeout(100);
  }
  if (scopedSearch?.workspace_id !== 'wd_fixture_000000000000') {
    throw new Error(`scoped search did not send workspace_id: ${JSON.stringify(scopedSearch)}`);
  }
  if (scopedSearch.query !== 'persimmon') {
    throw new Error(`scoped search sent the wrong query: ${JSON.stringify(scopedSearch)}`);
  }
  await shot('search-scoped');
  await page.click('[data-sidebar-filter-clear="ws"]');

  // Empty state; Esc clears the query.
  await fillSidebarSearch('zzzznothing');
  await waitForText(S.sidebarNoMatches);
  await shot('search-empty');
  await page.focus('[data-search-box]');
  await page.keyboard.press('Escape');
  if ((await page.inputValue('[data-search-box]')) !== '') throw new Error('Esc did not clear the search');
}

/**
 * /usage V2 dashboard (§15.3): today's default, explicit all-history selection,
 * the cost/tokens KPIs, and the three-axis filter bar driving
 * the URL, the 5h rhythm granularity with a bucket drilldown into
 * session/turn ids, the agent dimension's parent/child breakdown tree, the
 * always-visible data-reliability card, and the 390px mobile layout.
 */
async function scenarioUsageDashboard() {
  const usageUrl = (query) =>
    `${WEB_URL}/usage?panel=history&${query === '' ? '' : `${query}&`}server=${encodeURIComponent(fixtureUrl())}&token=${FIXTURE_TOKEN}`;

  // 1. History starts today; all-history remains an explicit choice.
  //    Verify the 4-column planar KPI band, unpriced model trigger, and + Filter popover.
  await page.goto(usageUrl(''), { waitUntil: 'domcontentloaded' });
  await page.waitForSelector(`text=${S.usageEstimatedCost}`, { timeout: 15_000 });
  for (const kpiId of ['cost', 'tokens', 'cache', 'activity']) {
    await page.waitForSelector(`[data-usage-kpi="${kpiId}"]`, { timeout: 10_000 });
  }
  await page.waitForSelector('[data-axis="range"] [data-axis-value="last_24_hours"][aria-pressed="true"]', { timeout: 10_000 });
  await page.waitForSelector('[data-usage-unpriced-trigger]', { timeout: 10_000 });
  await page.waitForSelector('text=mystery-9', { timeout: 10_000 });
  await page.waitForSelector('[data-usage-trend]', { timeout: 10_000 });
  await page.waitForTimeout(500);
  await shot('usage-today');

  await page.locator('[data-axis="range"] [data-axis-value="all"]').click();
  await page.waitForSelector('[data-axis="range"] [data-axis-value="all"][aria-pressed="true"]', { timeout: 10_000 });
  if (!page.url().includes('range=all')) {
    throw new Error(`all-history selection missing from URL: ${page.url()}`);
  }
  await page.waitForTimeout(300);
  await shot('usage-all-history');

  const unfilteredCost = await page.locator('[data-usage-summary-cost]').innerText();
  await page.locator('[data-usage-add-filter]').click();
  await page.waitForSelector('[data-usage-filter-popover]', { timeout: 10_000 });
  await page.locator('[data-usage-facet-option="provider:kimi"]').click();
  await page.waitForSelector('[data-usage-filter-chip="provider"]', { timeout: 10_000 });
  await page.keyboard.press('Escape');
  await page.waitForFunction(
    (prevCost) => {
      const el = document.querySelector('[data-usage-summary-cost]');
      return el !== null && el.textContent !== prevCost;
    },
    unfilteredCost,
    { timeout: 10_000 },
  );
  await page.locator('[data-usage-clear-filters]').click();
  await page.waitForSelector('[data-usage-filter-chips]', { state: 'detached', timeout: 10_000 });

  // 2. The planar Activity KPI inline strip reads the remembered session rather
  // than the selected history. Verify a known accounting subtotal keeps its
  // amount and marker, then switch to a read-failed zero placeholder and prove
  // it never becomes a misleading $0.00.
  await selectSession('Fixture: usage aggregation rework');
  await page.goto(usageUrl(''), { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-usage-trend]', { timeout: 15_000 });
  await page.waitForSelector('[data-usage-strip-current-cost]', { timeout: 10_000 });
  const knownStrip = await page.locator('[data-usage-strip-current-cost]').innerText();
  const knownMarkerCount = await page.locator('[data-usage-strip-current-cost] [data-usage-accounting-known-subtotal]').count();
  if (!/\$0\.53/.test(knownStrip) || knownMarkerCount !== 1) {
    throw new Error(`known subtotal strip lost its amount or marker: ${knownStrip} (markers=${knownMarkerCount})`);
  }
  await shot('usage-live-known-subtotal');

  await selectSession('Fixture: reference corpus index');
  await page.goto(usageUrl(''), { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-usage-trend]', { timeout: 15_000 });
  await page.waitForSelector('[data-usage-strip-current-cost]', { timeout: 10_000 });
  const failedStrip = await page.locator('[data-usage-strip-current-cost]').innerText();
  if (failedStrip.includes('$0.00') || !failedStrip.includes('—')) {
    throw new Error(`read-failed strip rendered a zero placeholder: ${failedStrip}`);
  }
  await shot('usage-live-read-failed');

  // 3. The advanced agent dimension is a shareable query choice; reliability
  // opens as a compact AnchoredPopover from the filter bar icon.
  await page.goto(usageUrl('granularity=day&range=last_7_days&dimension=agent'), { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-usage-trend]', { timeout: 15_000 });
  await page.locator('[data-usage-reliability-toggle]').click();
  await page.waitForSelector('[data-usage-reliability]', { timeout: 10_000 });
  await page.waitForSelector(`text=${S.usageDeletedExcluded}`, { timeout: 10_000 });
  await page.waitForTimeout(300);
  await shot('usage-filters-reliability');
  await page.keyboard.press('Escape');

  // Agent breakdown tab: parent/child tree expands to the researcher rows.
  await page.locator('[data-usage-tab="breakdown"]').click();
  await page.waitForSelector('[data-usage-agent-tree]', { timeout: 10_000 });
  if (!page.url().includes('view=breakdown')) {
    throw new Error(`breakdown tab missing from the URL: ${page.url()}`);
  }
  await page.locator('[data-usage-agent-tree] button', { hasText: S.usageSubagentPattern }).first().click();
  await page.waitForSelector('text=researcher', { timeout: 5000 });
  await page.waitForTimeout(300);
  await shot('usage-breakdown-agents');

  // 4. 5h window granularity via SettingsSelect (data-axis-select) + SidePanel session trace.
  await page.goto(usageUrl('granularity=day&range=today'), { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-usage-trend-card] [data-axis-select] button', { timeout: 15_000 });
  await page.locator('[data-usage-trend-card] [data-axis-select] button').click();
  await page.waitForSelector('[data-select-panel] [data-option-value="five_hour"]', { timeout: 10_000 });
  await page.locator('[data-select-panel] [data-option-value="five_hour"]').click();
  await page.waitForSelector('[data-usage-trend-card] [data-axis-select="five_hour"]', { timeout: 10_000 });
  await page.waitForTimeout(400);
  await page.locator('[data-usage-trend] [data-bucket]').last().click();
  await page.waitForSelector('[data-usage-clear-bucket]', { timeout: 10_000 });
  await page.locator('[data-usage-open-sessions]').click();
  await page.waitForSelector('[data-usage-session-panel]', { timeout: 10_000 });
  const traceLocate = page.locator('[data-usage-session-panel] [data-usage-trace-locate="session_fixture_usage_zeta"]');
  await traceLocate.waitFor({ timeout: 10_000 });
  await traceLocate.click();
  const turnChips = await page.locator('[data-usage-session-panel] [data-usage-trace-turn]').count();
  console.log(`[check] 5h trace turnChips=${turnChips}`);
  if (turnChips === 0) throw new Error('5h session trace renders no turn locators');
  await shot('usage-fivehour-drilldown');
  await page.keyboard.press('Escape');

  // 5. Mobile: narrow viewport must not overflow; the strip and filter bar wrap.
  await resizeViewport(390);
  await page.goto(usageUrl('granularity=day'), { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-usage-trend]', { timeout: 15_000 });
  await page.waitForTimeout(500);
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  if (overflow > 1) throw new Error(`390px layout overflows by ${overflow}px`);
  const bleeders = await page.evaluate(() => {
    const names = [];
    for (const el of document.querySelectorAll('[data-axis]')) {
      const rect = el.getBoundingClientRect();
      if (rect.right > window.innerWidth + 1 || rect.left < -1) names.push(el.dataset.axis);
    }
    return names;
  });
  if (bleeders.length > 0) throw new Error(`390px axis groups bleed off-edge: ${bleeders.join(',')}`);
  await shot('usage-mobile-390');

  // 6. Workspace breakdown over a week (names resolve from the registry), the
  //    cache-hit trend metric, bucket range pill, and 820px + dark-theme passes.
  await resizeViewport(1440);
  await page.goto(usageUrl('granularity=day&range=last_7_days&group_by=workspace&view=sources'), { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-usage-breakdown-row="wd_docs_site_000000000000"]', { timeout: 15_000 });
  const projectText = await page.locator('[data-usage-breakdown-row="wd_docs_site_000000000000"]').innerText();
  if (!projectText.includes('docs-site')) throw new Error(`workspace breakdown shows no workspace name: ${projectText}`);
  await page.waitForTimeout(300);
  await shot('usage-breakdown-workspace');
  await page.goto(usageUrl('granularity=day&range=last_7_days'), { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-usage-trend]', { timeout: 15_000 });
  await page.locator('[data-trend-metric="cache"]').click();
  await page.waitForTimeout(300);
  await shot('usage-week-cache');
  await page.locator('[data-trend-metric="cost"]').click();
  await page.locator('[data-usage-trend] [data-bucket]').nth(3).click();
  await page.waitForSelector('[data-usage-clear-bucket] [data-usage-source-scope]', { timeout: 5000 });
  const selectedScope = (await page.locator('[data-usage-source-scope]').innerText()).trim();
  if (selectedScope === '') throw new Error('selected bucket rendered an empty range pill');
  await page.waitForTimeout(300);
  await shot('usage-week-drilldown');
  await resizeViewport(820);
  await page.evaluate(() => { window.scrollTo(0, 0); });
  await page.waitForTimeout(300);
  const overflow820 = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  if (overflow820 > 1) throw new Error(`820px usage layout overflows by ${overflow820}px`);
  await shot('usage-week-820');
  await setProofTheme('dark');
  await shot('usage-week-820-dark');
  await resizeViewport(1440);
  await shot('usage-week-dark');
  await setProofTheme('light');
}

/**
 * execution-pause — the Live tab's session pause/cancel/resume: one session's
 * row action pauses it through the real klient dispatcher, the pausing state
 * exposes an explicit cancel action, and a real click retracts the request
 * before a second pause carries it to durably `paused`. A reload reads the
 * held state back from the server (the restart-recovery view), and an explicit
 * resume returns it to running. Asserts hit the fixture's session record so
 * the wire contract is proven, not just the repaint.
 */
async function scenarioExecutionPause() {
  const usageUrl = () =>
    `${WEB_URL}/usage?panel=realtime&server=${encodeURIComponent(fixtureUrl())}&token=${FIXTURE_TOKEN}`;
  const ZETA = 'session_fixture_usage_zeta';
  const executionOf = async () => (await control({ action: 'session', session_id: ZETA })).data?.executionControl;
  // Two live sessions fold behind the session list's disclosure; unfold it.
  const unfold = async () => {
    const toggle = page.locator('[data-execution-sessions-toggle]');
    await toggle.waitFor({ timeout: 15_000 });
    if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click();
  };

  await page.goto(usageUrl(), { waitUntil: 'domcontentloaded' });
  await unfold();
  const row = page.locator(`[data-execution-control="${ZETA}"]`);
  await row.waitFor({ timeout: 15_000 });
  // Running: the session's own row offers pause; nothing claims restart safety.
  const pauseLabel = dictionaryText(job().view.locale, 'usage.execution.pauseSession');
  const cancelPauseLabel = dictionaryText(job().view.locale, 'usage.execution.cancelPause');
  const pausedHint = dictionaryText(job().view.locale, 'usage.execution.pausedHint');
  if (!(await row.innerText()).includes(pauseLabel)) throw new Error(`running row lost its pause action: ${await row.innerText()}`);
  if (await page.locator('[data-execution-paused]').count() !== 0) throw new Error('paused row rendered before any pause');
  await shot('execution-running');

  // The first pause is cancelled while it is still settling. This is a real
  // button press against the klient fixture, not a local state shortcut.
  await row.locator('button').first().click();
  const dialog = page.locator('[role="alertdialog"]');
  await dialog.waitFor({ timeout: 5000 });
  await dialog.locator('[data-confirm-action="confirm"]').click();
  const cancelPause = row.locator('[data-execution-action="cancel-pause"]');
  await cancelPause.waitFor({ timeout: 5000 });
  if (!(await cancelPause.innerText()).includes(cancelPauseLabel)) throw new Error(`pausing row lost its cancel action: ${await row.innerText()}`);
  await shot('execution-pausing-cancel');
  await cancelPause.click();
  let cancelled;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    cancelled = await executionOf();
    if (cancelled?.phase === 'running') break;
    await page.waitForTimeout(100);
  }
  if (cancelled?.phase !== 'running') throw new Error(`fixture did not retract the pause: ${JSON.stringify(cancelled)}`);
  await row.waitFor({ timeout: 5000 });
  if (await page.locator('[data-execution-paused]').count() !== 0) throw new Error('cancelled pause still rendered as held');
  await shot('execution-cancelled');

  // A second pause settles to durably paused, proving cancellation did not
  // alter the underlying task or make the row unusable.
  await row.locator('button').first().click();
  await dialog.locator('[data-confirm-action="confirm"]').click();
  await page.locator(`[data-execution-paused="${ZETA}"]`).waitFor({ timeout: 15_000 });
  const settled = await executionOf();
  if (settled?.phase !== 'paused') throw new Error(`fixture did not reach durably paused: ${JSON.stringify(settled)}`);
  const pausedRow = page.locator(`[data-execution-paused="${ZETA}"]`);
  if (!(await pausedRow.innerText()).includes(pausedHint)) throw new Error('paused row lost its restart-safety hint');
  await shot('execution-paused');

  // Reload: the paused state comes back from the server, not a local flag.
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator(`[data-execution-paused="${ZETA}"]`).waitFor({ timeout: 15_000 });
  await shot('execution-paused-reloaded');
  await unfold();

  // Narrow: the paused row wraps inside the viewport instead of bleeding.
  await resizeViewport(390);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  if (overflow > 1) throw new Error(`390px execution layout overflows by ${overflow}px`);
  await shot('execution-paused-narrow');
  await resizeViewport(1440);

  // Explicit resume returns the session to running and clears the overview.
  await page.locator(`[data-execution-paused="${ZETA}"] [data-execution-action]`).click();
  await page.locator(`[data-execution-paused="${ZETA}"]`).waitFor({ state: 'detached', timeout: 15_000 });
  const resumed = await executionOf();
  if (resumed?.phase !== 'running') throw new Error(`fixture did not resume to running: ${JSON.stringify(resumed)}`);
  await page.locator(`[data-execution-control="${ZETA}"]`).waitFor({ timeout: 10_000 });
  await shot('execution-resumed');

  // Review fix 1: with two paused sessions a row resumes only its own session.
  const ETA = 'session_fixture_usage_eta';
  const executionOfEta = async () => (await control({ action: 'session', session_id: ETA })).data?.executionControl;
  // Pause both, then resume only zeta: eta must stay paused with zero resume calls.
  for (const id of [ZETA, ETA]) {
    const row2 = page.locator(`[data-execution-control="${id}"]`);
    await row2.waitFor({ timeout: 10_000 });
    await row2.locator('button').first().click();
    await page.locator('[role="alertdialog"] [data-confirm-action="confirm"]').click();
    await page.locator(`[data-execution-paused="${id}"]`).waitFor({ timeout: 15_000 });
  }
  await page.locator(`[data-execution-paused="${ZETA}"] [data-execution-action]`).click();
  await page.locator(`[data-execution-paused="${ZETA}"]`).waitFor({ state: 'detached', timeout: 15_000 });
  const etaAfter = await executionOfEta();
  if (etaAfter?.phase !== 'paused') throw new Error(`strict row resume leaked into the other session: ${JSON.stringify(etaAfter)}`);
  await shot('execution-strict-row-resume');
  // Clean up eta so the walker leaves the fixture running.
  await page.locator(`[data-execution-paused="${ETA}"] [data-execution-action]`).click();
  await page.locator(`[data-execution-paused="${ETA}"]`).waitFor({ state: 'detached', timeout: 15_000 });

  // Review fix 2: a second pause after a settled one is a NEW operation, not a
  // replay of the first receipt — the fixture records each distinct operationId.
  await page.locator(`[data-execution-control="${ZETA}"]`).waitFor({ timeout: 10_000 });
  const pauseOnce = async () => {
    await page.locator(`[data-execution-control="${ZETA}"] button`).first().click();
    await page.locator('[role="alertdialog"] [data-confirm-action="confirm"]').click();
    await page.locator(`[data-execution-paused="${ZETA}"]`).waitFor({ timeout: 15_000 });
  };
  const resumeOnce = async () => {
    await page.locator(`[data-execution-paused="${ZETA}"] [data-execution-action]`).click();
    await page.locator(`[data-execution-paused="${ZETA}"]`).waitFor({ state: 'detached', timeout: 15_000 });
  };
  await pauseOnce();
  const firstPause = await executionOf();
  await resumeOnce();
  await page.locator(`[data-execution-control="${ZETA}"]`).waitFor({ timeout: 10_000 });
  await pauseOnce();
  const secondPause = await executionOf();
  if (firstPause?.pauseOperationId === undefined || secondPause?.pauseOperationId === undefined) {
    throw new Error(`missing pause operation ids: ${JSON.stringify({ firstPause, secondPause })}`);
  }
  if (firstPause.pauseOperationId === secondPause.pauseOperationId) {
    throw new Error(`second pause replayed the settled operation id ${firstPause.pauseOperationId}`);
  }
  console.log(`[check] two settled pauses minted distinct operation ids`);
  await resumeOnce();
}

/** Usage → Live session list: names, folding, pause/resume (scripts/visual-proof-live-agents.mjs). */
function liveAgentsWalkerOptions() {
  return {
    page, shot, control, view: job().view,
    text: (key, params) => dictionaryText(job().view.locale, key, params),
    webUrl: WEB_URL, fixtureUrl: () => fixtureUrl(), fixtureToken: FIXTURE_TOKEN,
  };
}

async function scenarioLiveAgentsCompact() {
  await createLiveAgentsCompactWalker(liveAgentsWalkerOptions())();
}

async function scenarioLiveAgentsAttention() {
  await createLiveAgentsAttentionWalker(liveAgentsWalkerOptions())();
}

/** Keep the fixture's authoritative theme and the device boot value in step. */
async function setProofTheme(theme) {
  const headers = { authorization: `Bearer ${FIXTURE_TOKEN}` };
  const request = async (path, data) => {
    const response = data === undefined
      ? await page.request.get(`${fixtureUrl()}/api${path}`, { headers })
      : await page.request.post(`${fixtureUrl()}/api${path}`, { headers, data });
    const body = await response.json();
    if (!response.ok() || body.code !== 0) throw new Error(`Theme fixture request failed: ${path}: ${body.msg}`);
    return body.data;
  };
  const meta = await request('/meta');
  if (!meta.current_space_id) throw new Error('Theme fixture has no confirmed space identity');
  const path = `/homes/${encodeURIComponent(meta.current_space_id)}/settings`;
  const preview = await request(`${path}/preview`, { action: 'edit', changes: [{ id: 'pref:theme', value: theme }] });
  const applied = await request(`${path}/apply`, { token: preview.token, selected: ['pref:theme'] });
  if (!applied.detail.preference_authority || applied.detail.preferences.theme !== theme) throw new Error('Theme fixture did not confirm the requested preference');
  await page.evaluate((next) => {
    const raw = localStorage.getItem('kiki.settings');
    const settings = raw === null ? {} : JSON.parse(raw);
    localStorage.setItem('kiki.settings', JSON.stringify({ ...settings, theme: next }));
  }, theme);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction((next) => document.documentElement.dataset['theme'] === next, theme, { timeout: 10_000 });
  await page.waitForTimeout(900);
}

/**
 * Cron across both scopes: all workspaces and one workspace, at 1440 and 820
 * in both themes. Switching the scope must land in the URL.
 */
async function scenarioWorkspaceTools() {
  const pageUrl = (path) => `${WEB_URL}${path}${path.includes('?') ? '&' : '?'}server=${encodeURIComponent(fixtureUrl())}&token=${FIXTURE_TOKEN}`;

  await page.goto(pageUrl('/cron'), { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-cron-section="active"] [data-cron-task]', { timeout: 15_000 });
  const allRows = await page.locator('[data-cron-task]').count();
  if (allRows !== 5) throw new Error(`cron all-scope expected 5 rows, got ${allRows}`);
  if (await page.locator('[data-scope-option="all"][aria-pressed="true"]').count() !== 1) throw new Error('cron all-scope not pressed');
  await page.waitForTimeout(300);
  await shot('cron-all');
  await page.locator('[data-scope-option="wd_docs_site_000000000000"]').click();
  await page.waitForFunction(() => document.querySelectorAll('[data-cron-task]').length === 2, null, { timeout: 5000 });
  if (!page.url().includes('workspace=wd_docs_site_000000000000')) throw new Error(`cron scope not in URL: ${page.url()}`);
  await page.waitForTimeout(300);
  await shot('cron-workspace');
  await resizeViewport(820);
  await shot('cron-workspace-820');
  await setProofTheme('dark');
  await shot('cron-workspace-820-dark');
  await resizeViewport(1440);
  await page.locator('[data-scope-option="all"]').click();
  await page.waitForTimeout(300);
  await shot('cron-all-dark');
  await setProofTheme('light');
}

/**
 * Session footer context ring: open the composer's ring detail card (amber at
 * ~57%), assert its lifetime session-usage rows, verify clicking the card
 * (not the ring) triggers compaction; then open the textarea's custom
 * right-click menu (cut/copy disabled without a selection, paste/select-all
 * present), and prove the ring apologizes in place during a stream by flipping
 * amber → red once the context crosses the danger threshold.
 */
async function scenarioContextRing() {
  if (job().view.width === 390) {
    await page.goto(`${WEB_URL}/s/session_fixture_context_ring?server=${encodeURIComponent(fixtureUrl())}&token=${FIXTURE_TOKEN}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-context-meter]', { timeout: 15_000 });
    await page.locator('[data-context-meter]').click();
    await page.waitForSelector('[data-context-details]', { timeout: 5000 });
    await page.waitForSelector('[data-context-usage]', { timeout: 10_000 });
    const mobileDetails = page.locator('[data-context-details]');
    const mobileText = await mobileDetails.innerText();
    const mobileMarkerCount = await mobileDetails.locator('[data-usage-accounting-known-subtotal]').count();
    if (!mobileText.includes(S.contextDetails) || !mobileText.includes(S.sessionUsage) || !/258\.8k/.test(mobileText) || mobileMarkerCount !== 1) {
      throw new Error(`mobile context details missing session subject or subtotal marker: ${mobileText}`);
    }
    await shot('context-ring-details-390');
    await page.locator('[data-context-meter]').click();
    await page.waitForSelector('[data-context-details]', { state: 'detached', timeout: 5000 });
    await shot('context-ring-closed-390');
    return;
  }
  await selectSession('Fixture: context ring');
  await page.waitForSelector('[data-context-meter]', { timeout: 10_000 });
  const levelBefore = await page
    .locator('[data-context-meter]')
    .getAttribute('data-context-level');
  if (levelBefore !== 'warn') throw new Error(`expected warn ring on load, saw ${levelBefore}`);
  const warnArc = await page.evaluate(() => {
    const arc = document.querySelector('[data-context-meter] circle[stroke-dasharray="100"]');
    return arc === null ? null : getComputedStyle(arc).stroke;
  });
  console.log(`[check] warn arc stroke: ${warnArc}`);
  // The arc paints the token layer (ContextMeter's LEVEL_STROKE), so resolve
  // the token in this page instead of copying the hex it happens to hold.
  const tokenColor = (name) => page.evaluate((cssVar) => {
    const probe = document.createElement('span');
    probe.style.color = `var(${cssVar})`;
    document.body.appendChild(probe);
    const value = getComputedStyle(probe).color;
    probe.remove();
    return value;
  }, name);
  const AMBER = await tokenColor('--color-amber-rule');
  if (warnArc !== AMBER) throw new Error(`expected amber warn arc, saw ${warnArc}`);
  await shot('context-ring-warn');

  // Open the detail card via the ring; its usage rows must carry the seeded numbers.
  await page.click('[data-context-meter]');
  await page.waitForSelector('[data-context-details]', { timeout: 5000 });
  await page.waitForSelector('[data-context-usage]', { timeout: 10_000 });
  const details = page.locator('[data-context-details]');
  const detailsText = await details.innerText();
  const knownMarkerCount = await details.locator('[data-usage-accounting-known-subtotal]').count();
  if (!detailsText.includes(S.contextDetails) || !detailsText.includes(S.sessionUsage) || !/258\.8k/.test(detailsText)) {
    throw new Error(`main context details missing session subject or total: ${detailsText}`);
  }
  if (!/\$0\.84/.test(detailsText) || knownMarkerCount !== 1) {
    throw new Error(`main context details lost known subtotal: ${detailsText} (markers=${knownMarkerCount})`);
  }
  await shot('context-ring-details');
  await page.locator('[data-context-meter]').click();
  await page.waitForSelector('[data-context-details]', { state: 'detached', timeout: 5000 });
  await shot('context-ring-closed');

  // Compaction fires from the detail card's button, not the ring click itself.
  await page.locator('[data-context-meter]').click();
  await page.waitForSelector('[data-context-details]', { timeout: 5000 });
  await page.locator('[data-context-details] button', { hasText: S.compactOlderContext }).click();
  await page.waitForSelector(`text=${S.compactionRequested}`, { timeout: 5000 });
  await shot('context-ring-compact');

  // The input's custom right-click menu.
  await page.fill('[data-composer-input]', 'ring menu probe');
  await page.click('[data-composer-input]');
  await page.press('[data-composer-input]', 'Control+A');
  await page.click('[data-composer-input]', { button: 'right' });
  await page.waitForSelector('[data-composer-context-menu]', { timeout: 5000 });
  const menuText = await page.locator('[data-composer-context-menu]').innerText();
  if (!menuText.includes(S.contextMenuCut) || !menuText.includes(S.contextMenuCopy) || !menuText.includes(S.pasteAsPlainText) || !menuText.includes(S.contextMenuSelectAll)) {
    throw new Error(`unexpected context menu: ${menuText}`);
  }
  await shot('context-menu-open');
  await page.locator('[data-composer-context-menu] button', { hasText: S.contextMenuSelectAll }).click();
  await page.waitForSelector('[data-composer-context-menu]', { state: 'detached', timeout: 5000 });

  // Now prove the ring recolors live during a stream.
  await page.fill('[data-composer-input]', 'Push the context over the danger threshold.');
  await page.press('[data-composer-input]', 'Control+Enter');
  await page.waitForFunction(
    () => document.querySelector('[data-context-meter]')?.getAttribute('data-context-level') === 'danger',
    { timeout: 15_000 },
  );
  // The arc transitions stroke + dash offset over 300ms — let it settle so the
  // computed color reflects the target danger red, not the transition start.
  await page.waitForTimeout(450);
  const dangerArc = await page.evaluate(() => {
    const arc = document.querySelector('[data-context-meter] circle[stroke-dasharray="100"]');
    return arc === null ? null : getComputedStyle(arc).stroke;
  });
  console.log(`[check] danger arc stroke: ${dangerArc}`);
  const RED = await tokenColor('--color-danger'); // --color-danger in the token layer
  if (dangerArc !== RED) throw new Error(`expected red danger arc, saw ${dangerArc}`);
  await shot('context-ring-danger');
  await page.waitForSelector('[data-header-working]', { state: 'detached', timeout: 20_000 }).catch(() => undefined);
}

/** Settings IA v2: nav blocks, owned pages, storage line, search, redirects (scripts/visual-proof-settings-ia.mjs). */
async function scenarioSubagentContextMeter() {
  const sessionUrl = `${WEB_URL}/s/session_fixture_subagent_context_meter/agent/agent-research?server=${encodeURIComponent(fixtureUrl())}&token=${FIXTURE_TOKEN}`;
  await page.goto(sessionUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-context-meter]', { timeout: 15_000 });
  const childLevel = await page.locator('[data-context-meter]').getAttribute('data-context-level');
  if (childLevel !== 'warn' && childLevel !== 'danger') {
    throw new Error(`child context meter did not render an attention state: ${childLevel}`);
  }
  await page.locator('[data-context-meter]').click();
  await page.waitForSelector('[data-context-details]', { timeout: 5000 });
  await page.waitForFunction(
    () => document.querySelector('[data-context-usage]')?.textContent?.includes('152.0k') === true,
    { timeout: 10_000 },
  );
  const details = page.locator('[data-context-details]');
  const detailsText = await details.innerText();
  if (!detailsText.includes('152.0k') || !detailsText.includes('12.4k')) {
    throw new Error(`child details did not render self projected totals: ${detailsText}`);
  }
  if (detailsText.includes('$0.043') || detailsText.includes('$0.04')) {
    throw new Error(`child details appears to have read session cost: ${detailsText}`);
  }
  await shot(`subagent-context-details-${job().view.width}`);
  await page.locator('[data-context-meter]').click();
  await page.waitForSelector('[data-context-details]', { state: 'detached', timeout: 5000 });
  await shot(`subagent-context-closed-${job().view.width}`);
}

/** Settings external-engines list on the native-engine discovery (scripts/visual-proof-settings-engines.mjs). */
async function scenarioSettingsEngines() {
  const walk = createSettingsEnginesWalker({
    page, shot, view: job().view, webUrl: WEB_URL, fixtureUrl: () => fixtureUrl(), fixtureToken: FIXTURE_TOKEN,
  });
  await walk();
}

async function scenarioSettingsIa() {
  const walk = createSettingsIaWalker({
    page, shot, resizeViewport, setProofTheme, view: job().view,
    webUrl: WEB_URL, fixtureUrl: () => fixtureUrl(), fixtureToken: FIXTURE_TOKEN,
  });
  await walk();
}

/** Agents team view + profile editor (scripts/visual-proof-profile-editor.mjs). */
async function scenarioProfileEditor() {
  const walk = createProfileEditorWalker({
    page, shot, resizeViewport, setProofTheme, control, view: job().view,
    webUrl: WEB_URL, fixtureUrl: () => fixtureUrl(), fixtureToken: FIXTURE_TOKEN,
  });
  await walk();
}

/** External harness as main: sessions, profile switch, Antigravity (scripts/visual-proof-external-main.mjs). */
async function scenarioExternalMain() {
  const walk = createExternalMainWalker({
    page, shot, view: job().view, webUrl: WEB_URL, fixtureUrl: () => fixtureUrl(), fixtureToken: FIXTURE_TOKEN,
  });
  await walk();
}

/** Antigravity 1.5+ flagship bridge: CLI update bar, code_paste login, entitled models, multi-account & quota panel. */
async function scenarioAntigravityBridge() {
  const walk = createAntigravityBridgeWalker({
    page, shot, webUrl: WEB_URL, fixtureUrl: () => fixtureUrl(), fixtureToken: FIXTURE_TOKEN,
  });
  await walk();
}

/** Send now into a running main / child turn (scripts/visual-proof-steer.mjs). */
async function scenarioSteer() {
  const walk = createSteerWalker({
    page, shot, control, view: job().view, webUrl: WEB_URL, fixtureUrl: () => fixtureUrl(), fixtureToken: FIXTURE_TOKEN,
  });
  await walk();
}

/** Settings › Models & providers (scripts/visual-proof-models-page.mjs). */
const modelsPageWalker = () => createModelsPageWalker({
  page, shot, resizeViewport, setProofTheme, view: job().view,
  webUrl: WEB_URL, fixtureUrl: () => fixtureUrl(), fixtureToken: FIXTURE_TOKEN, locale: job().view.locale,
});
async function scenarioModelsPage() { await modelsPageWalker().populated(); }
async function scenarioModelsBilling() { await modelsPageWalker().billing(); }

/** Worktree isolation: /new opt-in, branch marks, Worktrees card, archive option (scripts/visual-proof-worktrees.mjs). */
async function scenarioWorktrees() {
  const walk = createWorktreesWalker({
    page, shot, resizeViewport, setProofTheme, control, view: job().view,
    webUrl: WEB_URL, fixtureUrl: () => fixtureUrl(), fixtureToken: FIXTURE_TOKEN, locale: job().view.locale,
  });
  await walk();
}
async function scenarioModelsPageEmpty() { await modelsPageWalker().empty(); }

/** Native SSH: settings, composer hosts, SSH approval cards (scripts/visual-proof-native-ssh.mjs). */
/** `/usage?panel=export`: destinations, add to preview to consent, recovery, handoff. */
async function scenarioPluginImport() {
  const walk = createPluginImportWalker({
    page, shot, resizeViewport, view: job().view,
    webUrl: WEB_URL, fixtureUrl: () => fixtureUrl(), fixtureToken: FIXTURE_TOKEN,
  });
  await walk();
}

async function scenarioUsageExport() {
  const walk = createUsageExportWalker({
    page, shot, resizeViewport, control, view: job().view,
    webUrl: WEB_URL, fixtureUrl: () => fixtureUrl(), fixtureToken: FIXTURE_TOKEN,
  });
  await walk();
}

async function scenarioNativeSsh() {
  const walk = createNativeSshWalker({
    page, shot, resizeViewport, setProofTheme, control, view: job().view,
    webUrl: WEB_URL, fixtureUrl: () => fixtureUrl(), fixtureToken: FIXTURE_TOKEN, locale: job().view.locale,
  });
  await walk();
}

/** Automatic-compaction point: panel, model editor, profile editor (scripts/visual-proof-context-compact.mjs). */
async function scenarioContextCompact() {
  const walk = createContextCompactWalker({
    page, shot, selectSession, resizeViewport, setProofTheme, control, view: job().view,
    webUrl: WEB_URL, fixtureUrl: () => fixtureUrl(), fixtureToken: FIXTURE_TOKEN,
  });
  await walk();
}

/**
 * /memory, all three states. Off → the turn-on guide (nav entry present, one
 * switch, no console). On → the entry console: global list, type filter,
 * search, the detail editor with its history and Undo, the per-workspace
 * switch, and a save that survives a reload. Review → the Inbox tab, which
 * only exists at `approval: 'review'`. Both themes; 1440 and 390.
 */
async function scenarioMemoryOff() {
  const memoryUrl = `${WEB_URL}/memory?server=${encodeURIComponent(fixtureUrl())}&token=${FIXTURE_TOKEN}`;
  // The nav entry is permanent — prove it is there while memory is off.
  if (await page.locator('[data-nav-memory]').count() !== 1) throw new Error('memory nav entry missing while memory is off');
  await page.locator('[data-nav-memory]').click();
  await page.waitForSelector('[data-memory-intro]', { timeout: 15_000 });
  if (await page.locator('[data-memory-console]').count() !== 0) throw new Error('memory console rendered while memory is off');
  await page.waitForTimeout(300);
  await shot('memory-off');
  await resizeViewport(390);
  await shot('memory-off-390');
  await setProofTheme('dark');
  await page.goto(memoryUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-memory-intro]', { timeout: 15_000 });
  await shot('memory-off-390-dark');
  await resizeViewport(1440);
  await shot('memory-off-dark');
  await setProofTheme('light');

  // Turning it on from the guide swaps in the console, no reload.
  await page.goto(memoryUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-memory-enable]', { timeout: 15_000 });
  await page.locator('[data-memory-enable]').click();
  await page.waitForSelector('[data-memory-console]', { timeout: 10_000 });
  await page.waitForTimeout(400);
  await shot('memory-turned-on');
}

async function scenarioMemory() {
  const memoryUrl = `${WEB_URL}/memory?server=${encodeURIComponent(fixtureUrl())}&token=${FIXTURE_TOKEN}`;
  await page.goto(memoryUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-memory-list] [data-memory-row]', { timeout: 15_000 });
  const globalRows = await page.locator('[data-memory-row]').count();
  if (globalRows !== 3) throw new Error(`memory global scope expected 3 active rows, got ${globalRows}`);
  // Inbox only exists under approval=review.
  if (await page.locator('[data-memory-tab="inbox"]').count() !== 0) throw new Error('inbox tab present with approval=auto');
  await page.waitForTimeout(300);
  await shot('memory-global');

  // Archived entries are opt-in.
  await page.locator('[data-memory-console] [role="switch"]').first().click();
  await page.waitForFunction(() => document.querySelectorAll('[data-memory-row]').length === 4, null, { timeout: 5000 });
  await shot('memory-global-archived');
  await page.locator('[data-memory-console] [role="switch"]').first().click();
  await page.waitForFunction(() => document.querySelectorAll('[data-memory-row]').length === 3, null, { timeout: 5000 });

  // Type filter, then search.
  await page.locator('[data-memory-type-filter="feedback"]').click();
  await page.waitForFunction(() => document.querySelectorAll('[data-memory-row]').length === 1, null, { timeout: 5000 });
  await shot('memory-filter-feedback');
  await page.locator('[data-memory-type-filter="all"]').click();
  await page.fill('[data-memory-search]', 'analyses');
  await page.waitForFunction(() => document.querySelectorAll('[data-memory-row]').length === 1, null, { timeout: 8000 });
  await shot('memory-search');
  await page.fill('[data-memory-search]', '');
  await page.waitForFunction(() => document.querySelectorAll('[data-memory-row]').length === 3, null, { timeout: 8000 });

  // Detail: editor + journal history with Undo.
  await page.locator('[data-memory-row="m_20260926_d4e5f6"]').click();
  await page.waitForSelector('[data-memory-detail="m_20260926_d4e5f6"]', { timeout: 10_000 });
  await page.waitForSelector('[data-memory-history]', { timeout: 10_000 });
  if (await page.locator('[data-memory-undo]').count() === 0) throw new Error('memory history offers no undo');
  await page.waitForTimeout(300);
  await shot('memory-detail');

  // A real save round-trips through PUT with expected_revision.
  await page.fill('[data-memory-body]', 'Finishing a task does not mean writing a summary file. Only create documents that were asked for.');
  await page.locator('[data-memory-save]').click();
  await page.waitForSelector(`text=${S.memorySaved}`, { timeout: 8000 });
  await shot('memory-saved');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-memory-row]', { timeout: 15_000 });
  await page.locator('[data-memory-row="m_20260926_d4e5f6"]').click();
  const savedBody = await page.locator('[data-memory-body]').inputValue();
  if (!savedBody.startsWith('Finishing a task does not mean writing a summary file')) {
    throw new Error(`memory edit did not persist: ${savedBody}`);
  }

  // Workspace scope: its own switch, and its own entries.
  await page.locator('[data-scope-option="wd_fixture_000000000000"]').click();
  await page.waitForSelector('[data-memory-workspace-switch]', { timeout: 10_000 });
  await page.waitForFunction(() => document.querySelectorAll('[data-memory-row]').length === 3, null, { timeout: 10_000 });
  if (!page.url().includes('workspace=wd_fixture_000000000000')) throw new Error(`memory scope not in URL: ${page.url()}`);
  await page.waitForTimeout(300);
  await shot('memory-workspace');
  await page.locator('[data-memory-ws-option="false"]').click();
  await page.waitForSelector('[data-memory-scope-off]', { timeout: 8000 });
  await shot('memory-workspace-off');
  await page.locator('[data-memory-ws-option="null"]').click();
  await page.waitForSelector('[data-memory-scope-off]', { state: 'detached', timeout: 8000 });

  await resizeViewport(390);
  await page.waitForTimeout(300);
  await shot('memory-workspace-390');
  await setProofTheme('dark');
  await page.waitForSelector('[data-memory-row]', { timeout: 15_000 });
  await page.waitForTimeout(400);
  await shot('memory-workspace-390-dark');
  await resizeViewport(1440);
  await shot('memory-workspace-dark');
  await setProofTheme('light');

  // The delete confirmation must not claim anything is permanent.
  await page.waitForSelector('[data-memory-row]', { timeout: 15_000 });
  await page.locator('[data-memory-row="m_20260925_555666"]').click();
  await page.waitForSelector('[data-memory-delete]', { timeout: 10_000 });
  await page.locator('[data-memory-delete]').click();
  await page.waitForTimeout(400);
  const confirmText = await page.locator('[role="alertdialog"]').first().innerText();
  for (const banned of S.memoryBannedInDelete) {
    if (confirmText.toLowerCase().includes(banned.toLowerCase())) {
      throw new Error(`delete confirmation claims permanence: ${confirmText}`);
    }
  }
  await shot('memory-delete-confirm');
  await page.locator(`[role="alertdialog"] button:has-text("${S.memoryDelete}")`).last().click();
  await page.waitForFunction(() => document.querySelectorAll('[data-memory-row]').length === 2, null, { timeout: 8000 });
  await shot('memory-deleted');

  // Timeline: the quiet memory rows, with View / Undo on the write.
  await selectSession('Fixture: memory');
  await page.waitForSelector('[data-memory-tool="MemoryWrite"]', { timeout: 15_000 });
  const memoryTools = await page.locator('[data-memory-tool]').count();
  if (memoryTools !== 3) throw new Error(`expected 3 memory tool rows, got ${memoryTools}`);
  if (await page.locator('[data-memory-tool-view]').count() !== 1) throw new Error('memory write row has no View action');
  if (await page.locator('[data-memory-tool-undo]').count() !== 1) throw new Error('memory write row has no Undo action');
  await page.waitForTimeout(300);
  await shot('memory-timeline');
  await page.locator('[data-memory-tool="MemoryWrite"] [data-memory-tool-toggle]').click();
  await page.waitForTimeout(250);
  await shot('memory-timeline-expanded');
  await setProofTheme('dark');
  await page.waitForSelector('[data-memory-tool="MemoryWrite"]', { timeout: 15_000 });
  await page.waitForTimeout(400);
  await shot('memory-timeline-dark');
  await setProofTheme('light');
}

async function scenarioMemoryReview() {
  // The tab selection is component state, so every reload (theme switch) needs
  // the tab re-opened before the inbox rows can be asserted again.
  const openInbox = async () => {
    await page.waitForSelector('[data-memory-tab="inbox"]', { timeout: 15_000 });
    await page.locator('[data-memory-tab="inbox"]').click();
    await page.waitForSelector('[data-memory-inbox-row]', { timeout: 10_000 });
  };
  await page.goto(`${WEB_URL}/memory?server=${encodeURIComponent(fixtureUrl())}&token=${FIXTURE_TOKEN}`, { waitUntil: 'domcontentloaded' });
  await openInbox();
  const pending = await page.locator('[data-memory-inbox-row]').count();
  if (pending !== 2) throw new Error(`memory inbox expected 2 pending entries, got ${pending}`);
  await page.waitForTimeout(300);
  await shot('memory-inbox');
  await resizeViewport(390);
  await shot('memory-inbox-390');
  await setProofTheme('dark');
  await openInbox();
  await page.waitForTimeout(300);
  await shot('memory-inbox-390-dark');
  await resizeViewport(1440);
  await shot('memory-inbox-dark');
  await setProofTheme('light');
  // Keep promotes one entry out of the inbox.
  await openInbox();
  await page.locator('[data-memory-inbox-row="m_20260928_pend01"] [data-memory-inbox-keep]').click();
  await page.waitForFunction(() => document.querySelectorAll('[data-memory-inbox-row]').length === 1, null, { timeout: 8000 });
  await shot('memory-inbox-kept');
}

/**
 * Thread relations in the sidebar: sessions a session started (ThreadCreate)
 * and branches forked off it sit directly under their creator as single
 * indented rows (no spine, no fold bar; only the branch carries a glyph); a
 * relation whose creator is not loaded stays top-level and names it. Checked in
 * the time view and the workspace view, because the nesting rules differ there.
 */
async function scenarioThreadRelations() {
  await page.waitForSelector('[data-session-row]', { timeout: 15_000 });
  const spine = '[data-session-threads="session_fixture_release"]';
  await page.waitForSelector(spine, { timeout: 10_000 });
  const nested = await page.locator(`${spine} [data-session-row]`).count();
  if (nested !== 2) throw new Error(`expected 2 threads under the release session, got ${nested}`);
  // The fork nests under its own parent, with the branch glyph.
  await page.waitForSelector('[data-session-threads="session_fixture_spike"] [data-session-relation="branch"]', { timeout: 10_000 });
  // ThreadCreate children carry no glyph, and nothing folds.
  if (await page.locator(`${spine} [data-session-relation]`).count() !== 0) {
    throw new Error('a ThreadCreate child carries a relation glyph');
  }
  if (await page.locator('[data-session-threads-toggle]').count() !== 0) {
    throw new Error('the thread fold bar is back');
  }
  // The orphan keeps its row and names the creator it could not nest under.
  await page.waitForSelector('[data-session-relation-note="thread"]', { timeout: 10_000 });
  await page.waitForTimeout(300);
  await shot('thread-relations-time');
  await page.hover('[data-session-row="session_fixture_changelog_thread"]');
  await page.waitForTimeout(250);
  await shot('thread-relations-hover');
  await page.mouse.move(900, 450);
  await setProofTheme('dark');
  await page.waitForSelector('[data-session-row]', { timeout: 15_000 });
  await page.waitForTimeout(400);
  await shot('thread-relations-time-dark');
  await setProofTheme('light');

  // Workspace view: nesting stays inside a bucket, so the docs-site thread
  // becomes a top-level row in its own workspace group and says where it came from.
  await pickViewOption('[data-group-by="workspace"]');
  await closeViewMenu();
  await page.waitForSelector('[data-session-group]', { timeout: 10_000 });
  await page.waitForSelector('[data-session-row="session_fixture_docs_thread"]', { timeout: 10_000 });
  const docsNested = await page.locator(`${spine} [data-session-row="session_fixture_docs_thread"]`).count();
  if (docsNested !== 0) throw new Error('cross-workspace thread nested inside another workspace group');
  await page.waitForTimeout(300);
  await shot('thread-relations-workspace');
  await setProofTheme('dark');
  await page.waitForSelector('[data-session-row]', { timeout: 15_000 });
  await page.waitForTimeout(400);
  await shot('thread-relations-workspace-dark');
  await setProofTheme('light');
  await pickViewOption('[data-group-by="time"]');
  await closeViewMenu();

  // 390: the sidebar is a drawer here, so open it — the indent and the time
  // must still fit without clipping a title.
  await resizeViewport(390);
  await page.click(`button[aria-label="${S.openMenuAria}"]`);
  await page.waitForTimeout(400);
  await shot('thread-relations-390');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(200);
  await resizeViewport(1440);
}

/**
 * Activity inbox: the bell in the sidebar header is the one place that counts
 * what needs you; /activity lists blocked sessions first, then finished-unread
 * ones. The sidebar rows show the four row states (waiting, still working,
 * unread, caught up with no dot). The caught-up row needs a seen-mark, so it
 * is seeded before the reload.
 */
async function scenarioActivityInbox() {
  await page.evaluate(() => {
    localStorage.setItem('kiki.sessionSeen.v1', JSON.stringify({ session_fixture_act_read: 7 }));
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-session-row="session_fixture_act_read"]', { timeout: 15_000 });
  await page.waitForSelector('[data-activity-badge]', { timeout: 10_000 });
  if (await page.locator('[data-session-row="session_fixture_act_read"] [data-life]').count() !== 0) {
    throw new Error('a caught-up row still draws a status dot');
  }
  await page.waitForTimeout(300);
  await shot('activity-sidebar');
  await page.locator('[data-nav-activity]').click();
  await page.waitForSelector('[data-activity-page]', { timeout: 10_000 });
  await page.waitForSelector('[data-activity-group="needs-you"] [data-activity-item]', { timeout: 10_000 });
  await page.waitForSelector('[data-activity-group="unread"] [data-activity-item]', { timeout: 10_000 });
  await page.waitForTimeout(300);
  await shot('activity-page');
  await setProofTheme('dark');
  await page.waitForSelector('[data-activity-page]', { timeout: 15_000 });
  await shot('activity-page-dark');
  await setProofTheme('light');
  await resizeViewport(390);
  await page.waitForTimeout(400);
  await shot('activity-page-390');
  await resizeViewport(1440);
}

async function scenarioSessionActions() {
  await selectSession('Fixture: session actions');
  await page.waitForSelector('text=Second reply, undone.', { timeout: 10_000 });
  // Export (header overflow) — playwright captures the raw download.
  await page.locator('[data-session-actions] > button').click();
  const downloadPromise = page.waitForEvent('download', { timeout: 10_000 });
  await page.locator('[data-session-actions] button', { hasText: S.exportArchive }).click();
  const download = await downloadPromise;
  const filename = download.suggestedFilename();
  if (!filename.includes('export')) throw new Error(`unexpected export filename: ${filename}`);
  await page.waitForSelector(`text=${S.archiveDownloaded}`, { timeout: 5000 });
  await shot('session-actions-export');
  // Undo (header overflow) — confirm-first, then the transcript resyncs.
  await page.locator('[data-session-actions] > button').click();
  await page.locator('[data-session-actions] button', { hasText: S.undoLastTurn }).click();
  await page.waitForSelector(`text=${S.undoTitle}`, { timeout: 5000 });
  await page.waitForTimeout(400); // dialog entrance settle
  await shot('session-actions-undo-confirm');
  await page.locator('button', { hasText: S.undoTurn }).click();
  await page.waitForSelector(`text=${S.lastTurnRemoved}`, { timeout: 5000 });
  await page.waitForSelector('text=Second exchange — removed by undo.', {
    state: 'detached',
    timeout: 10_000,
  });
  await page.waitForSelector('text=First reply — survives the undo.', { timeout: 10_000 });
  await shot('session-actions-undone');
  // Compact (sidebar context menu).
  const row = page.locator('aside div.group', { hasText: 'Fixture: session actions' }).first();
  await row.hover();
  await row.locator(`button[aria-label^="${S.sessionActionsAria}"]`).click();
  await page.locator('[data-session-menu] button', { hasText: S.compactContext }).click();
  await page.waitForSelector(`text=${S.compactionRequested}`, { timeout: 5000 });
  await shot('session-actions-compact');
  // Fork (sidebar context menu) → lands on the copy.
  await row.hover();
  await row.locator(`button[aria-label^="${S.sessionActionsAria}"]`).click();
  await page.locator('[data-session-menu] button', { hasText: S.forkSession }).click();
  await page.waitForSelector('text=Fixture: session actions (fork)', { timeout: 10_000 });
  await shot('session-actions-fork');
}

/**
 * Language toggle through Settings → General: switch to the OTHER locale,
 * assert the chrome re-renders instantly (no reload), verify the choice
 * persists across a reload, then switch back so later scenarios stay in the
 * run's locale.
 */
async function scenarioI18n() {
  const locale = job().view.locale;
  const other = locale === 'zh' ? 'en' : 'zh';
  // General's "Composer & session" card title (st-card-composer) is the
  // locale probe; new-session defaults moved to Models & providers › Defaults.
  const otherTitle = STRINGS[other].composerCardTitle;
  const cardTitle = (text) => `#st-card-composer >> text=${text}`;
  await page.goto(`${WEB_URL}/settings/general?server=${encodeURIComponent(fixtureUrl())}&token=${FIXTURE_TOKEN}`, {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForSelector(cardTitle(S.composerCardTitle), { timeout: 10_000 });
  await page.locator(`[data-locale-choice="${other}"]`).click();
  // Instant switch: the same page re-renders in the other locale, no reload.
  await page.waitForSelector(cardTitle(otherTitle), { timeout: 5000 });
  const htmlLang = await page.evaluate(() => document.documentElement.lang);
  if ((other === 'zh' ? 'zh-CN' : 'en') !== htmlLang) {
    throw new Error(`<html lang> did not follow the locale: ${htmlLang}`);
  }
  await page.waitForTimeout(400);
  await shot(`i18n-switched-${other}`);
  // Persisted per device: a reload keeps the choice.
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector(cardTitle(otherTitle), { timeout: 10_000 });
  // Back to the run locale.
  await page.locator(`[data-locale-choice="${locale}"]`).click();
  await page.waitForSelector(cardTitle(S.composerCardTitle), { timeout: 5000 });
  await shot(`i18n-restored-${locale}`);
}

// ---------------------------------------------------------------------------

/** /capabilities and the settings Skills / MCP / Plugins leaves (scripts/visual-proof-capabilities.mjs). */
async function scenarioCapabilities() {
  const walk = createCapabilitiesWalker({
    page, shot, setProofTheme, control, view: job().view,
    webUrl: WEB_URL, fixtureUrl: () => fixtureUrl(), fixtureToken: FIXTURE_TOKEN,
  });
  await walk();
}

/** The capability block's tool groups, in the rail and at the narrow width (scripts/visual-proof-tool-groups.mjs). */
async function scenarioToolGroups() {
  const walk = createToolGroupsWalker({
    page, shot, view: job().view,
    webUrl: WEB_URL, fixtureUrl: () => fixtureUrl(), fixtureToken: FIXTURE_TOKEN,
  });
  await walk();
}

/** The same groups under the home's own dark preference (scripts/visual-proof-tool-groups.mjs). */
async function scenarioToolGroupsDark() {
  const walk = createToolGroupsWalker({
    page, shot, view: job().view,
    webUrl: WEB_URL, fixtureUrl: () => fixtureUrl(), fixtureToken: FIXTURE_TOKEN, dark: true,
  });
  await walk();
}

/**
 * first-run — /new shows ModelConnectCard in the composer's place when the
 * fixture has no providers or models. Each connection lane opens in place and
 * no dialog interrupts the next step.
 */
async function scenarioFirstRun() {
  const link = `${WEB_URL}/new?server=${encodeURIComponent(fixtureUrl())}&token=${FIXTURE_TOKEN}`;
  await page.evaluate(() => { localStorage.removeItem('kiki.newSessionDraft'); });
  await page.goto(link, { waitUntil: 'domcontentloaded' });

  const seat = page.locator('[data-first-run-card-seat]');
  await seat.locator('[data-first-run-card="lanes"]').waitFor({ timeout: 15_000 });
  const lanes = await seat.locator('[data-first-run-lane]').evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-first-run-lane')));
  if (lanes.join(',') !== 'account,key,local') throw new Error(`connect lanes: ${lanes.join(',')}`);
  if (await page.locator('[role="dialog"], [aria-modal="true"]').count() !== 0) {
    throw new Error('the model connect card must not open a dialog');
  }
  if (await page.locator('textarea:not([disabled])').count() !== 0) {
    throw new Error('the composer must stay replaced while no model is configured');
  }
  await shot('first-run-model-connect');

  await seat.locator('[data-first-run-lane="account"]').click();
  await seat.locator('[data-first-run-card="account"]').waitFor({ timeout: 10_000 });
  if (await seat.locator('[data-first-run-open-lane="account"]').count() !== 1) {
    throw new Error('the account lane did not open in place');
  }
  await shot('first-run-account-lane');
  if (await page.locator('[role="dialog"], [aria-modal="true"]').count() !== 0) {
    throw new Error('opening the account lane must not open a dialog');
  }

  await seat.locator('[data-first-run-switch]').click();
  await seat.locator('[data-first-run-card="lanes"]').waitFor({ timeout: 5000 });
  await seat.locator('[data-first-run-lane="key"]').click();
  await seat.locator('[data-first-run-card="key"]').waitFor({ timeout: 10_000 });
  if (await seat.locator('[data-first-run-open-lane="key"]').count() !== 1) {
    throw new Error('the key lane did not open in place');
  }
  await shot('first-run-key-lane');
  if (await page.locator('[role="dialog"], [aria-modal="true"]').count() !== 0) {
    throw new Error('opening the key lane must not open a dialog');
  }
}

// ---------------------------------------------------------------------------

/**
 * skins — native reskinning.
 *
 * Walks every skin (built-in and from the fixture themes directory) across
 * light and dark, on the four surfaces a palette actually has to survive:
 * the conversation, the new-session page, settings, and usage. Then the
 * adjustment controls (live preview) and the export field.
 *
 * Skins are applied by writing localStorage and reloading rather than by
 * clicking through settings for each one: the point of these shots is the
 * palette on four different routes, and thirty-two navigations through a
 * picker would be the slowest possible way to get them.
 */
async function scenarioSkins() {
  const link = (path) =>
    `${WEB_URL}${path}${path.includes('?') ? '&' : '?'}server=${encodeURIComponent(fixtureUrl())}&token=${FIXTURE_TOKEN}`;
  const SESSION = '/s/session_fixture_skins';

  const applySkin = async (source, id, theme) => {
    await page.evaluate(([src, skinId, mode]) => {
      localStorage.setItem('kiki.skin', JSON.stringify({ selection: { source: src, id: skinId }, tweaks: {} }));
      const settings = JSON.parse(localStorage.getItem('kiki.settings') ?? '{}');
      settings.theme = mode;
      localStorage.setItem('kiki.settings', JSON.stringify(settings));
    }, [source, id, theme]);
  };

  // Land on settings once so the skin catalog query runs and the user skins
  // are in the store before anything is selected.
  await page.goto(link('/settings/appearance'), { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-skin-settings]', { timeout: 15_000 });
  await page.waitForSelector('[data-skin-choice="ocean"]', { timeout: 15_000 });
  await page.waitForSelector('[data-skin-choice="midnight"]', { timeout: 10_000 });

  // The two invalid files must be reported as skipped, not silently dropped:
  // a TUI theme in the same directory and a skin carrying raw CSS.
  const skipped = await page.locator('[data-skin-settings] details summary').first().textContent();
  if (!/2/.test(skipped ?? '')) {
    throw new Error(`expected 2 skipped skin files, summary read: ${skipped}`);
  }
  await page.locator('[data-skin-settings] details summary').first().click();
  await page.locator('#st-card-skin-files').scrollIntoViewIfNeeded();
  await page.waitForTimeout(250);
  await shot('skins-picker');

  const directory = await page.locator('[data-skin-directory]').textContent();
  console.log(`[skins] themes directory reported: ${directory}`);
  const theme = job().view.theme;

  // Every skin on every surface it has to hold up on.
  const SURFACES = [
    ['session', SESSION],
    ['new', '/new'],
    ['settings', '/settings/appearance'],
    ['usage', '/usage?panel=history'],
  ];
  const SKINS = [
    ['builtin', 'paper', ['light', 'dark']],
    ['builtin', 'porcelain', ['light', 'dark']],
    ['builtin', 'celadon', ['light', 'dark']],
    ['builtin', 'apricot', ['light', 'dark']],
    ['builtin', 'iris', ['light', 'dark']],
    ['builtin', 'contrast', ['light', 'dark']],
    ['user', 'ocean', ['light', 'dark']],
    ['user', 'midnight', ['dark']],
  ];

  for (const [source, id, themes] of SKINS) {
    // The theme is the job's dimension (`matrix: ['theme']`): shoot this skin
    // only in the theme it declares, in the context that already carries it.
    if (!themes.includes(theme)) continue;
    await applySkin(source, id, theme);
    for (const [label, path] of SURFACES) {
        await page.goto(link(path), { waitUntil: 'domcontentloaded' });
        // Each route has its own landmark; waiting on the skin attribute alone
        // would screenshot a half-painted page.
        if (label === 'usage') {
          await page.waitForSelector('[data-usage-trend]', { timeout: 20_000 });
        } else if (label === 'settings') {
          await page.waitForSelector('[data-skin-settings]', { timeout: 20_000 });
        } else {
          await page.waitForSelector('textarea', { timeout: 20_000 });
        }
        const applied = await page.evaluate(() => ({
          skin: document.documentElement.dataset.skin ?? null,
          theme: document.documentElement.dataset.theme ?? null,
          paper: getComputedStyle(document.documentElement).getPropertyValue('--color-paper').trim(),
        }));
        if (applied.skin !== id) {
          throw new Error(`expected data-skin=${id} on ${label}, got ${applied.skin}`);
        }
        if (applied.theme !== theme) {
          throw new Error(`expected data-theme=${theme} on ${label}, got ${applied.theme}`);
        }
        await page.waitForTimeout(350);
        await shot(`skin-${id}-${theme}-${label}`);
    }
    console.log(`[skins] ${id}/${theme}: 4 surfaces captured`);
  }

  // Adjustments apply at once (the page has no draft): the accent repaints
  // the whole app and lands in storage in the same step.
  await applySkin('builtin', 'porcelain', 'light');
  await page.goto(link('/settings/appearance'), { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-skin-settings]', { timeout: 15_000 });

  const accentBefore = await page.evaluate(() =>
    getComputedStyle(document.documentElement).getPropertyValue('--color-accent').trim());
  // `fill` sets the value and fires the React-visible input event; a
  // hand-dispatched event on a native color picker does not reach React.
  await page.locator('#skin-accent').fill('#7c3aed');
  await page.locator('#skin-radius').fill('2');
  await page.locator('[aria-labelledby="skin-density-label"] button', { hasText: /Compact|紧凑/ }).click();
  await page.waitForTimeout(400);
  const accentAfter = await page.evaluate(() =>
    getComputedStyle(document.documentElement).getPropertyValue('--color-accent').trim());
  if (accentAfter === accentBefore) {
    throw new Error(`accent tweak did not apply (still ${accentBefore})`);
  }
  console.log(`[skins] accent applied ${accentBefore} -> ${accentAfter}`);
  const stored = await page.evaluate(() => localStorage.getItem('kiki.skin'));
  if (!/7c3aed/i.test(stored ?? '')) {
    throw new Error(`the accent tweak did not persist: ${stored}`);
  }
  await shot('skins-tweaks-saved');

  // The tweak survives a reload and still shows on a real page.
  await page.goto(link(SESSION), { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('textarea', { timeout: 20_000 });
  await page.waitForTimeout(400);
  await shot('skins-tweaks-session');

  // Export: fill a name and confirm the affirmation. The download itself is a
  // host concern; what matters here is that the control completes.
  await page.goto(link('/settings/appearance'), { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-skin-settings]', { timeout: 15_000 });
  await page.locator('#skin-export-name').fill('My Slate');
  await page.locator('#st-card-skin-files').scrollIntoViewIfNeeded();
  await page.waitForTimeout(200);
  await shot('skins-export');

  // Leave the run on the default skin so later scenarios are not reskinned.
  await page.evaluate(() => { localStorage.removeItem('kiki.skin'); });
}

/**
 * settings-appearance — the Appearance leaf and the settings shell around it.
 *
 * Captures the page in light, dark and a non-default skin at desktop and
 * phone widths, a second leaf (General) for the shared shell, and asserts the
 * contract the page promises: the old `#st-card-appearance` anchor lands on
 * the new page, motion/prose choices reach <html>, and the nav selection is a
 * raised sheet rather than an accent fill.
 */
async function scenarioSettingsAppearance() {
  const link = (path) =>
    `${WEB_URL}${path}${path.includes('?') ? '&' : '?'}server=${encodeURIComponent(fixtureUrl())}&token=${FIXTURE_TOKEN}`;
  const setLook = async (skin, theme) => {
    await page.evaluate(([skinId, mode]) => {
      localStorage.setItem('kiki.skin', JSON.stringify({ selection: { source: 'builtin', id: skinId }, tweaks: {} }));
      const settings = JSON.parse(localStorage.getItem('kiki.settings') ?? '{}');
      settings.theme = mode;
      localStorage.setItem('kiki.settings', JSON.stringify(settings));
    }, [skin, theme]);
  };

  // The retired General anchor redirects to the new leaf.
  await page.goto(`${link('/settings/general')}#st-card-appearance`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-appearance-page]', { timeout: 15_000 });
  if (!page.url().includes('/settings/appearance')) {
    throw new Error(`#st-card-appearance did not land on /settings/appearance: ${page.url()}`);
  }

  const shots = [
    ['paper', 'light'],
    ['paper', 'dark'],
    ['porcelain', 'light'],
  ];
  for (const [skin, theme] of shots) {
    await setLook(skin, theme);
    for (const [width, height, label] of [[1440, 1000, 'desktop'], [390, 844, 'mobile']]) {
      await page.setViewportSize({ width, height });
      await page.goto(link('/settings/appearance'), { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('[data-appearance-page]', { timeout: 15_000 });
      await page.waitForTimeout(350);
      await shot(`appearance-${skin}-${theme}-${label}`);
    }
  }
  await page.setViewportSize({ width: 1440, height: 1000 });

  // Controls reach <html> immediately and "Restore defaults" appears. The
  // prose font is a select over the registered presets now.
  await setLook('paper', 'light');
  await page.goto(link('/settings/appearance'), { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-appearance-page]', { timeout: 15_000 });
  await page.locator(`[data-font-role="prose"] [aria-label="${S.proseFontLabel}"]`).click();
  await page.waitForSelector('[role="listbox"] [role="option"]', { timeout: 5000 });
  await page.getByRole('option', { name: S.proseSans, exact: true }).click();
  await page.locator('[data-motion-choice="reduce"]').click();
  const attrs = await page.evaluate(() => ({
    motion: document.documentElement.dataset.kikiMotion,
    prose: document.documentElement.dataset.kikiProse,
  }));
  if (attrs.motion !== 'reduce' || attrs.prose !== 'sans') {
    throw new Error(`appearance attributes not applied: ${JSON.stringify(attrs)}`);
  }
  await page.waitForSelector('[data-appearance-restore]', { timeout: 3000 });
  await page.locator('#st-card-appearance-type').scrollIntoViewIfNeeded();
  await page.waitForTimeout(250);
  await shot('appearance-changed-type');
  await page.locator('[data-appearance-restore]').click();
  await page.waitForTimeout(250);
  await page.evaluate(() => { document.querySelector('[data-settings-scroll]')?.scrollTo(0, 0); });
  await page.waitForTimeout(200);
  await shot('appearance-restored-undo');

  // The nav selection is a raised sheet in every leaf, never an accent fill.
  const navActive = await page.locator('nav [aria-current="page"]').first().getAttribute('class');
  if (/accent/.test(navActive ?? '')) throw new Error(`nav selection uses accent: ${navActive}`);

  // Shared shell on a draft-bearing leaf, clean and dirty.
  for (const [path, label] of [['/settings/general', 'general'], ['/settings/tasks', 'tasks'], ['/settings/ai?tab=providers', 'providers']]) {
    await page.goto(link(path), { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-settings-page-title]', { timeout: 15_000 });
    await page.waitForTimeout(500);
    await shot(`settings-shell-${label}`);
  }
  await setLook('paper', 'dark');
  await page.goto(link('/settings/tasks'), { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-settings-page-title]', { timeout: 15_000 });
  await page.waitForTimeout(500);
  await shot('settings-shell-tasks-dark');

  await page.evaluate(() => {
    localStorage.removeItem('kiki.skin');
    const settings = JSON.parse(localStorage.getItem('kiki.settings') ?? '{}');
    delete settings.theme;
    delete settings.motion;
    delete settings.proseFont;
    localStorage.setItem('kiki.settings', JSON.stringify(settings));
  });
}

/**
 * Workspace-row new session and composer history edges.
 * Reuses the two-workspace sidebar fixture. The open conversation is workspace
 * B; the plus on workspace A must not follow it.
 */
async function scenarioWorkspaceHistory() {
  const wsA = 'wd_fixture_000000000000';
  const wsB = 'wd_fixture_000000000001';
  await page.waitForSelector('[data-view-menu-toggle]', { timeout: 15_000 });
  await page.waitForSelector('textarea[data-composer]', { timeout: 20_000 });
  await page.fill('textarea[data-composer]', 'keep this draft');

  await pickViewOption('[data-group-by="workspace"]');
  await closeViewMenu();
  await page.waitForSelector(`[data-session-group-new="${wsA}"]`, { timeout: 10_000 });
  if (await page.locator('[data-session-group-new="pinned"]').count() !== 0) {
    throw new Error('pinned group forged a new-session target');
  }

  await selectSession('ws-b beta');
  const sessionDraft = 'session draft stays';
  await page.fill('textarea[data-composer]', sessionDraft);

  const headerA = page.locator(`[data-session-group-header="${wsA}"]`);
  await headerA.hover();
  const plusA = page.locator(`[data-session-group-new="${wsA}"]`);
  const hoverOpacity = Number(await plusA.evaluate((element) => getComputedStyle(element).opacity));
  if (hoverOpacity < 0.9) throw new Error(`workspace plus stayed hidden on hover (${hoverOpacity})`);
  await shot('workspace-new-hover');
  await plusA.focus();
  const focusOpacity = Number(await plusA.evaluate((element) => getComputedStyle(element).opacity));
  if (focusOpacity < 0.9) throw new Error(`workspace plus stayed hidden on focus (${focusOpacity})`);
  await shot('workspace-new-focus');

  const expandedBefore = await page.locator(`[data-session-group="${wsA}"]`).getAttribute('aria-expanded');
  if (expandedBefore !== 'true') throw new Error(`workspace A was already folded (${expandedBefore})`);
  await plusA.click();
  await page.waitForURL(new RegExp(`/new\\?workspace=${wsA}`), { timeout: 10_000 });
  const opened = new URL(page.url());
  if (opened.searchParams.get('workspace') !== wsA) {
    throw new Error(`new draft did not use workspace A: ${opened.search}`);
  }
  if (opened.searchParams.get('workspace') === wsB) {
    throw new Error('new draft followed the open session workspace');
  }
  await page.waitForFunction((name) => {
    const chip = document.querySelector('[data-hero-workspace]');
    const text = chip?.textContent ?? '';
    return text.includes(name) && !text.includes('other');
  }, 'fixture', { timeout: 10_000 });
  await page.waitForFunction(() => {
    const node = document.querySelector('textarea[data-composer]');
    return node instanceof HTMLTextAreaElement && node.value === 'keep this draft';
  }, undefined, { timeout: 10_000 });
  const expandedAfter = await page.locator(`[data-session-group="${wsA}"]`).getAttribute('aria-expanded');
  if (expandedAfter !== 'true') throw new Error('the workspace plus folded the group');
  if (await page.locator('aside').getByText('Fixture: ws-a alpha', { exact: false }).count() === 0) {
    throw new Error('workspace A rows disappeared after the plus');
  }
  await shot('workspace-new-target-a');

  await selectSession('ws-b beta');
  await page.waitForFunction((expected) => {
    const node = document.querySelector('textarea[data-composer]');
    return node instanceof HTMLTextAreaElement && node.value === expected;
  }, sessionDraft, { timeout: 10_000 });
  await shot('workspace-session-draft-restored');

  await page.fill('textarea[data-composer]', 'boundary prompt');
  await page.press('textarea[data-composer]', 'Enter');
  await page.waitForFunction(() => {
    const node = document.querySelector('textarea[data-composer]');
    const sent = document.body.textContent?.includes('boundary prompt') === true;
    return sent && node instanceof HTMLTextAreaElement && node.value === '';
  }, undefined, { timeout: 15_000 });

  const wrapped = `${'alpha '.repeat(80).trim()}`;
  await page.fill('textarea[data-composer]', wrapped);
  const textarea = page.locator('textarea[data-composer]');
  await textarea.focus();
  const before = await textarea.evaluate((node) => {
    const at = Math.min(180, node.value.length - 1);
    node.setSelectionRange(at, at);
    return node.selectionStart;
  });
  await page.keyboard.press('ArrowUp');
  const moved = await textarea.evaluate((node) => ({ start: node.selectionStart, value: node.value }));
  if (moved.value !== wrapped) throw new Error(`ArrowUp replaced wrapped text: ${moved.value.slice(0, 80)}`);
  if (moved.start >= before) {
    throw new Error(`ArrowUp did not move the caret inside wrapped text (${before} -> ${moved.start})`);
  }
  await shot('composer-wrap-arrow-up');

  const multiline = 'line one stays\nline two stays';
  await page.fill('textarea[data-composer]', multiline);
  await textarea.evaluate((node, value) => {
    node.focus();
    const at = value.indexOf('\n') + 3;
    node.setSelectionRange(at, at);
  }, multiline);
  await page.keyboard.press('ArrowUp');
  if (await textarea.inputValue() !== multiline) {
    throw new Error('ArrowUp on the second line replaced the draft');
  }
  await textarea.evaluate((node) => {
    node.focus();
    node.setSelectionRange(2, 2);
  });
  await page.keyboard.press('ArrowUp');
  if (await textarea.inputValue() !== multiline) {
    throw new Error('ArrowUp on the first logical line, not the text start, replaced the draft');
  }

  await textarea.evaluate((node) => {
    node.focus();
    node.setSelectionRange(0, 0);
  });
  await page.keyboard.press('ArrowUp');
  await page.waitForFunction(() => {
    const node = document.querySelector('textarea[data-composer]');
    return node instanceof HTMLTextAreaElement && node.value === 'boundary prompt';
  }, undefined, { timeout: 5_000 });

  await textarea.evaluate((node) => {
    node.focus();
    node.setSelectionRange(node.value.length, node.value.length);
  });
  await page.keyboard.press('ArrowUp');
  if (await textarea.inputValue() !== 'boundary prompt') {
    throw new Error('ArrowUp while browsing ignored the end boundary');
  }
  await textarea.evaluate((node) => {
    node.focus();
    node.setSelectionRange(0, 0);
  });
  await page.keyboard.press('Shift+ArrowUp');
  if (await textarea.inputValue() !== 'boundary prompt') {
    throw new Error('Shift+ArrowUp recalled history');
  }
  await page.keyboard.press('Escape');
  if (await textarea.inputValue() !== multiline) {
    throw new Error(`Escape did not restore the draft: ${await textarea.inputValue()}`);
  }
  await shot('composer-history-restored');

  await page.click('[data-new-session]');
  await page.waitForURL(/\/new(?:\?|$)/, { timeout: 10_000 });
  const globalNew = new URL(page.url());
  if (globalNew.searchParams.has('workspace')) {
    throw new Error(`the global new-session button pinned a workspace: ${globalNew.search}`);
  }
}

async function scenarioGuiPresetStates() {
  // Navigate directly to the preset Persona + Audio + 85-session fixture thread.
  const SID = 'session_preset_persona_audio';
  await page.goto(job().link(`/s/${SID}`), { waitUntil: 'domcontentloaded' });
  await page.locator('[data-session-persona-identity="nia"]').waitFor({ timeout: 15_000 });
  await page.locator('[data-composer-input][contenteditable="true"]').waitFor({ timeout: 15_000 });
  await page.locator('[data-transcript-scroll]').waitFor({ timeout: 15_000 });
  await page.waitForTimeout(350);

  // ---- Scenario 1: Persona single-row h-12 header + stripped redundant prefix + audio ----
  const headerCheck = await page.evaluate(() => {
    const personaName = document.querySelector('[data-session-persona-name]');
    const header = personaName?.closest('header') ?? document.querySelector('header');
    const titleEl = header?.querySelector('[data-session-title]') ?? null;
    if (!header || !personaName || !titleEl) return { ok: false, reason: 'missing header elements' };
    const hRect = header.getBoundingClientRect();
    const pRect = personaName.getBoundingClientRect();
    const tRect = titleEl.getBoundingClientRect();
    const pFont = getComputedStyle(personaName).fontFamily;
    const tFont = getComputedStyle(titleEl).fontFamily;
    return {
      ok: true,
      headerHeight: Math.round(hRect.height),
      sameRowDeltaY: Math.abs(Math.round((pRect.top + pRect.height / 2) - (tRect.top + tRect.height / 2))),
      titleText: (titleEl.textContent ?? '').trim(),
      personaFont: pFont,
      titleFont: tFont,
      clipped: tRect.top < hRect.top - 1 || tRect.bottom > hRect.bottom + 1,
    };
  });
  console.log(`[check] preset-01 header=${JSON.stringify(headerCheck)}`);
  if (!headerCheck.ok) throw new Error(`preset-01 failed: ${headerCheck.reason}`);
  if (headerCheck.headerHeight > 52) throw new Error(`header taller than h-12: ${headerCheck.headerHeight}px`);
  if (headerCheck.sameRowDeltaY > 6) throw new Error(`persona & title not single-row inline (dy=${headerCheck.sameRowDeltaY}px)`);
  if (headerCheck.titleText.startsWith('大妮娅')) throw new Error(`redundant persona prefix not stripped: "${headerCheck.titleText}"`);
  if (headerCheck.personaFont !== headerCheck.titleFont) throw new Error(`header font mismatch: "${headerCheck.personaFont}" vs "${headerCheck.titleFont}"`);
  if (headerCheck.clipped) throw new Error('header title vertically clipped');
  await shot('preset-01-persona-header-audio');

  // ---- Scenario 2: Sidebar >80 sessions + Persona expanded + scrolled mid-list + flat circular + New session ----
  const newSessionRow = await page.evaluate(() => {
    const btn = document.querySelector('[data-new-session]');
    if (!btn) return null;
    const cs = getComputedStyle(btn);
    const badge = btn.querySelector('span');
    const badgeCs = badge ? getComputedStyle(badge) : null;
    return {
      shadow: cs.boxShadow,
      bg: cs.backgroundColor,
      height: Math.round(btn.getBoundingClientRect().height),
      badgeRadius: badgeCs ? Number.parseFloat(badgeCs.borderTopLeftRadius) : 0,
    };
  });
  console.log(`[check] preset-02 newSession=${JSON.stringify(newSessionRow)}`);
  if (!newSessionRow || newSessionRow.shadow !== 'none' || newSessionRow.badgeRadius < 8) {
    throw new Error(`+ 新会话 button must be flat Zone-1 rail row with circular + badge, got ${JSON.stringify(newSessionRow)}`);
  }
  // Load page 2 so >60 sessions cross SIDEBAR_VIRTUALIZE_THRESHOLD.
  const loadMoreBtn = page.locator('[data-session-load-more]');
  if ((await loadMoreBtn.count()) > 0) {
    await loadMoreBtn.click();
    await page.locator('[data-session-list-virtualized="true"]').waitFor({ timeout: 10_000 });
  }
  const personaSectionToggle = page.locator('[data-sidebar-personas] button[aria-expanded]').first();
  if ((await personaSectionToggle.count()) > 0) {
    if ((await personaSectionToggle.getAttribute('aria-expanded')) === 'true') {
      await personaSectionToggle.click();
      await page.waitForTimeout(120);
    }
    await personaSectionToggle.click();
    await page.waitForTimeout(200);
  }
  const sidebarCheck = await page.evaluate(async () => {
    const scroller = document.querySelector('[data-session-list]');
    const vList = document.querySelector('[data-session-list-virtualized="true"]');
    if (!scroller || !vList) return { ok: false, reason: 'sidebar not virtualized' };
    const anchorBefore = vList.getBoundingClientRect().top;
    const firstRowBefore = vList.querySelector('[data-index]');
    const gapBefore = firstRowBefore ? Math.round(firstRowBefore.getBoundingClientRect().top - anchorBefore) : 999;
    scroller.scrollTop = 480;
    scroller.dispatchEvent(new Event('scroll'));
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const sticky = vList.querySelector('[data-sticky-active]') ?? vList.querySelector('[data-session-group-header]');
    const stickyTop = sticky ? Math.round(sticky.getBoundingClientRect().top - scroller.getBoundingClientRect().top) : 999;
    return {
      ok: true,
      gapBefore,
      scrollTop: scroller.scrollTop,
      hasStickyHeader: sticky !== null,
      stickyTop,
    };
  });
  console.log(`[check] preset-02 sidebar=${JSON.stringify(sidebarCheck)}`);
  if (!sidebarCheck.ok) throw new Error(`preset-02 failed: ${sidebarCheck.reason}`);
  if (sidebarCheck.gapBefore > 24) throw new Error(`sidebar virtualized list blank gap after Persona expand: ${sidebarCheck.gapBefore}px`);
  await shot('preset-02-sidebar-virtualized');
  await page.evaluate(() => {
    const scroller = document.querySelector('[data-session-list]');
    if (scroller) scroller.scrollTop = 0;
  });

  // ---- Scenario 3: Sweep ALL 5 composer triggers for mutual exclusion, unified surface, radius >= 10px, and 5-point elementFromPoint non-occlusion ----
  const assertPopoverUnoccluded = async (selector, label) => {
    const hit = await page.evaluate((sel) => {
      const panel = document.querySelector(sel);
      if (!panel) return { ok: false, reason: 'missing' };
      const r = panel.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const inViewport = r.left >= -1 && r.top >= -1 && r.right <= vw + 1 && r.bottom <= vh + 1 && r.width > 0 && r.height > 0;
      const inset = Math.min(4, r.width / 4, r.height / 4);
      const points = [
        { name: 'center', x: r.left + r.width / 2, y: r.top + r.height / 2 },
        { name: 'tl', x: r.left + inset, y: r.top + inset },
        { name: 'tr', x: r.right - inset, y: r.top + inset },
        { name: 'bl', x: r.left + inset, y: r.bottom - inset },
        { name: 'br', x: r.right - inset, y: r.bottom - inset },
      ];
      const misses = [];
      for (const pt of points) {
        const el = document.elementFromPoint(pt.x, pt.y);
        if (!el || !panel.contains(el)) {
          misses.push({
            point: pt.name,
            x: Math.round(pt.x),
            y: Math.round(pt.y),
            hitTag: el ? `${el.tagName.toLowerCase()}${el.className ? `.${String(el.className).slice(0, 40)}` : ''}` : null,
          });
        }
      }
      return {
        ok: inViewport && misses.length === 0,
        inViewport,
        rect: { left: Math.round(r.left), top: Math.round(r.top), right: Math.round(r.right), bottom: Math.round(r.bottom), vw, vh },
        misses,
      };
    }, selector);
    console.log(`[check] non-occlusion ${label}=${JSON.stringify(hit)}`);
    if (!hit.ok) throw new Error(`popover occlusion/clipping breach on ${label}: ${JSON.stringify(hit)}`);
    return hit;
  };

  const checkSinglePopup = async (label) => {
    const metrics = await page.evaluate(() => {
      const panels = [
        ...document.querySelectorAll('.composer-floating-panel, [data-add-panel], [data-permission-panel], [data-composer-ssh-list], [data-composer-notes-panel]'),
      ].filter((el) => {
        const cs = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return cs.visibility !== 'hidden' && cs.display !== 'none' && r.width > 0 && r.height > 0;
      });
      const panel = panels[0];
      const cs = panel ? getComputedStyle(panel) : null;
      const r = panel ? panel.getBoundingClientRect() : null;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const inViewport = r !== null && r.left >= -1 && r.top >= -1 && r.right <= vw + 1 && r.bottom <= vh + 1;
      const misses = [];
      if (panel && r) {
        const inset = Math.min(4, r.width / 4, r.height / 4);
        const points = [
          { name: 'center', x: r.left + r.width / 2, y: r.top + r.height / 2 },
          { name: 'tl', x: r.left + inset, y: r.top + inset },
          { name: 'tr', x: r.right - inset, y: r.top + inset },
          { name: 'bl', x: r.left + inset, y: r.bottom - inset },
          { name: 'br', x: r.right - inset, y: r.bottom - inset },
        ];
        for (const pt of points) {
          const el = document.elementFromPoint(pt.x, pt.y);
          if (!el || !panel.contains(el)) {
            misses.push({ point: pt.name, hitTag: el?.tagName?.toLowerCase() ?? null });
          }
        }
      }
      return {
        visiblePopupCount: panels.length,
        radius: cs ? Number.parseFloat(cs.borderTopLeftRadius) : 0,
        fontFamily: cs?.fontFamily ?? '',
        inViewport,
        occlusionMisses: misses.length,
        misses,
      };
    });
    console.log(`[check] preset-03 ${label}=${JSON.stringify(metrics)}`);
    if (metrics.visiblePopupCount !== 1) throw new Error(`popup mutual exclusion breach on ${label}: visiblePopupCount=${metrics.visiblePopupCount}`);
    if (metrics.radius < 9.5) throw new Error(`popup radius breach on ${label}: ${metrics.radius}px`);
    if (!metrics.inViewport) throw new Error(`popup viewport clip breach on ${label}`);
    if (metrics.occlusionMisses > 0) throw new Error(`popup 5-point occlusion breach on ${label}: ${JSON.stringify(metrics.misses)}`);
    return metrics;
  };

  await page.locator('#composer-profile-select').click();
  await page.locator('[data-execution-panel]').waitFor({ timeout: 5_000 });
  const profileMetrics = await checkSinglePopup('profile');
  const selectedProfileRows = await page.evaluate(() =>
    document.querySelectorAll('[data-execution-panel] [role="option"][aria-selected="true"]').length,
  );
  console.log(`[check] preset-03a selectedProfileRows=${selectedProfileRows}`);
  if (selectedProfileRows !== 1) {
    throw new Error(`ProfileSelect showed ${selectedProfileRows} selected options (expected exactly 1)`);
  }
  await shot('preset-03a-composer-profile-picker');

  await page.locator('#composer-execution-select').click();
  await page.waitForTimeout(120);
  const execMetrics = await checkSinglePopup('execution');
  if (profileMetrics.fontFamily !== execMetrics.fontFamily) {
    throw new Error(`Profile/Execution popup font mismatch: "${profileMetrics.fontFamily}" vs "${execMetrics.fontFamily}"`);
  }
  await shot('preset-03b-composer-execution-picker');

  await page.locator('[data-add-menu-trigger]').click();
  await page.locator('[data-add-panel]').waitFor({ timeout: 5_000 });
  await checkSinglePopup('addMenu');

  await page.locator('[data-mode-select] > button').click();
  await page.locator('[data-permission-panel]').waitFor({ timeout: 5_000 });
  await checkSinglePopup('permission');

  // ---- Scenario 4: Composer SSH popover with 14 hosts (<= 1 scroll container, mutual exclusion from Permission) ----
  const sshToggle = page.locator('[data-composer-ssh-toggle]');
  await sshToggle.waitFor({ timeout: 5_000 });
  await sshToggle.click();
  await page.locator('[data-composer-ssh-list]').waitFor({ timeout: 5_000 });
  await checkSinglePopup('ssh');
  const sshMetrics = await page.evaluate(() => {
    const popup = document.querySelector('[data-composer-ssh-list]');
    if (!popup) return { ok: false };
    const scrollable = [...popup.querySelectorAll('*')].filter((el) => {
      const oy = getComputedStyle(el).overflowY;
      return (oy === 'auto' || oy === 'scroll') && el.scrollHeight > el.clientHeight + 2;
    });
    return { ok: true, hostRows: popup.querySelectorAll('[data-composer-ssh-host]').length, scrollableDescendantCount: scrollable.length };
  });
  console.log(`[check] preset-04 sshPopover=${JSON.stringify(sshMetrics)}`);
  if (!sshMetrics.ok || sshMetrics.hostRows < 12) throw new Error(`expected >=12 SSH hosts, got ${JSON.stringify(sshMetrics)}`);
  if (sshMetrics.scrollableDescendantCount > 1) throw new Error(`SSH popover has nested scroll containers: ${sshMetrics.scrollableDescendantCount}`);
  await shot('preset-04-composer-ssh-popover');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(100);

  // ---- Scenario 5: Context shelf (2 real notes capsule leftmost + 3 images in 1,2,3 order + 1 PDF + Notes popover) ----
  const createAnnotationFromParagraph = async (paragraphIndex, commentText) => {
    const ok = await page.evaluate((idx) => {
      const inView = (el) => {
        const r = el.getBoundingClientRect();
        return r.height > 0 && r.bottom > 60 && r.top < window.innerHeight - 160;
      };
      const proseParas = [...document.querySelectorAll('[data-transcript-scroll] .kiki-prose p')].filter((p) => (p.textContent ?? '').trim().length >= 8 && inView(p));
      const paras = proseParas.length > 0
        ? proseParas
        : [...document.querySelectorAll('[data-transcript-scroll] p')].filter((p) => (p.textContent ?? '').trim().length >= 8 && inView(p));
      const target = paras[idx] ?? paras[0];
      if (!target || !target.firstChild) return false;
      const walker = document.createTreeWalker(target, NodeFilter.SHOW_TEXT);
      const textNode = walker.nextNode();
      if (!textNode || (textNode.textContent ?? '').length < 4) return false;
      const range = document.createRange();
      range.setStart(textNode, 0);
      range.setEnd(textNode, Math.min(12, (textNode.textContent ?? '').length));
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
      target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      return true;
    }, paragraphIndex);
    if (!ok) throw new Error(`could not select text in transcript paragraph ${paragraphIndex}`);
    await page.locator('[data-selection-annotate-action]').waitFor({ timeout: 5_000 });
    await page.locator('[data-selection-annotate-action]').click();
    const noteInput = page.locator('[data-selection-annotate-input]');
    await noteInput.waitFor({ timeout: 5_000 });
    await noteInput.fill(commentText);
    await noteInput.press('Enter');
    await page.waitForTimeout(120);
  };
  await createAnnotationFromParagraph(0, '确认第一条批注胶囊高度');
  await createAnnotationFromParagraph(1, '确认第二条批注计数汇总');
  await page.locator('[data-composer-notes-pill]').waitFor({ timeout: 5_000 });
  const pngBuffer = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
  const fileInput = page.locator('[data-composer-toolbar] input[type="file"]');
  await fileInput.setInputFiles([
    { name: 'img-1.png', mimeType: 'image/png', buffer: pngBuffer },
    { name: 'img-2.png', mimeType: 'image/png', buffer: pngBuffer },
    { name: 'img-3.png', mimeType: 'image/png', buffer: pngBuffer },
    { name: 'spec.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\n%preset\n') },
  ]);
  await page.waitForTimeout(350);
  await page.locator('[data-composer-notes-pill]').click();
  await page.locator('[data-composer-notes-panel]').waitFor({ timeout: 5_000 });
  const shelfMetrics = await page.evaluate(() => {
    const shelf = document.querySelector('[data-context-shelf]');
    const pill = document.querySelector('[data-composer-notes-pill]');
    const panel = document.querySelector('[data-composer-notes-panel]');
    if (!shelf || !pill || !panel) return { ok: false };
    const pillRect = pill.getBoundingClientRect();
    const pillCs = getComputedStyle(pill);
    const firstChild = shelf.firstElementChild;
    const imageNames = [...shelf.querySelectorAll('[data-image-tile]')].map((el) => el.getAttribute('title') ?? el.getAttribute('aria-label') ?? el.textContent ?? '');
    return {
      ok: true,
      pillHeight: Math.round(pillRect.height),
      pillRadius: Number.parseFloat(pillCs.borderTopLeftRadius),
      pillText: (pill.textContent ?? '').trim(),
      notesIsLeftmost: firstChild !== null && (firstChild === pill || firstChild.contains(pill)),
      notesPortaledOutsideCard: panel.closest('[data-composer-card]') === null,
      imageCount: imageNames.length,
      imageNames,
      hasStandingRecordsLoaded: /已加载|message records loaded/i.test(document.body.innerText),
    };
  });
  console.log(`[check] preset-05 shelf=${JSON.stringify(shelfMetrics)}`);
  if (!shelfMetrics.ok) throw new Error('preset-05 shelf elements missing');
  if (shelfMetrics.pillHeight > 30) throw new Error(`notes capsule taller than 30px: ${shelfMetrics.pillHeight}px`);
  if (!shelfMetrics.notesIsLeftmost) throw new Error('notes capsule is not leftmost in context shelf');
  if (!shelfMetrics.notesPortaledOutsideCard) throw new Error('notes popover is not portaled outside composer card');
  if (shelfMetrics.imageCount !== 3) throw new Error(`expected 3 images in shelf, got ${shelfMetrics.imageCount}`);
  if (shelfMetrics.hasStandingRecordsLoaded) throw new Error('standing recordsLoaded prose leaked into UI');
  await assertPopoverUnoccluded('[data-composer-notes-panel]', 'preset-05-notes');
  await shot('preset-05-context-shelf-notes-queue');
  await page.keyboard.press('Escape');
  // Reload cleanly to clear in-memory draft annotations/attachments before Scenarios 6-9.
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('[data-transcript-scroll]').waitFor({ timeout: 15_000 });

  // ---- Scenario 6: Right Rail (1 running + 5 settled folded, read-only 能力 vs collapsed 环境与扩展) ----
  const rail = page.locator('[data-session-rail]');
  if ((await rail.count()) === 0) {
    await page.locator('[data-rail-toggle]').click();
    await rail.waitFor({ timeout: 10_000 });
  }
  await page.waitForTimeout(250);
  const railMetrics = await page.evaluate(() => {
    const r = document.querySelector('[data-session-rail]');
    if (!r) return { ok: false };
    return {
      ok: true,
      runningTaskRows: r.querySelectorAll('[data-rail-section="tasks"] [data-rail-item]').length,
      settledToggleText: r.querySelector('[data-tasks-settled-toggle]')?.textContent?.trim() ?? '',
      settledListMounted: r.querySelector('[data-tasks-settled-list]') !== null,
      duplicatePluginTabs: r.querySelectorAll('[data-plugin-inspector-open]').length,
      hasCapabilitiesFold: r.querySelector('[data-rail-capabilities]') !== null,
      hasEnvironmentFold: r.querySelector('[data-rail-environment]') !== null,
      envExpanded: r.querySelector('[data-rail-environment] [aria-expanded]')?.getAttribute('aria-expanded'),
    };
  });
  console.log(`[check] preset-06 rightRail=${JSON.stringify(railMetrics)}`);
  if (!railMetrics.ok) throw new Error('preset-06 rail missing');
  if (railMetrics.runningTaskRows !== 1) throw new Error(`expected 1 expanded running task row, got ${railMetrics.runningTaskRows}`);
  if (railMetrics.settledListMounted) throw new Error('5 settled tasks should be folded by default');
  if (railMetrics.duplicatePluginTabs !== 0) throw new Error(`duplicate plugin inspector tabs in rail tail: ${railMetrics.duplicatePluginTabs}`);
  if (!railMetrics.hasCapabilitiesFold || !railMetrics.hasEnvironmentFold || railMetrics.envExpanded !== 'false') {
    throw new Error(`Right Rail IA mismatch: ${JSON.stringify(railMetrics)}`);
  }
  await shot('preset-06-right-rail-tasks-ia');

  // ---- Scenario 7: <480px mobile CompactModelSheet open ----
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(250);
  const compactTrigger = page.locator('[data-compact-model-sheet-trigger]');
  await compactTrigger.waitFor({ timeout: 5_000 });
  await compactTrigger.click();
  await page.locator('[data-compact-model-sheet]').waitFor({ timeout: 5_000 });
  await page.waitForTimeout(150);
  await shot('preset-07-mobile-compact-sheet');
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForTimeout(250);

  // ---- Scenario 8: Ctrl+K QuickSwitcher with >60 virtualized items navigated to index 25 ----
  await page.keyboard.press('Control+k');
  const switcherInput = page.locator('[role="dialog"] input[type="text"]').first();
  await switcherInput.waitFor({ timeout: 5_000 });
  await switcherInput.fill('preset');
  await page.waitForFunction(
    () => document.querySelectorAll('[role="dialog"] [data-switcher-hit-turn]').length >= 3,
    undefined,
    { timeout: 10_000 },
  );
  await page.waitForTimeout(150);
  for (let step = 0; step < 10; step += 1) {
    await page.keyboard.press('ArrowDown');
  }
  await page.waitForTimeout(200);
  const switcherMetrics = await page.evaluate(() => {
    const highlighted = document.querySelector('[role="dialog"] [data-highlighted]');
    const list = highlighted?.closest('#quick-switcher-list') ?? highlighted?.closest('[role="listbox"]');
    if (!highlighted || !list) return { ok: false };
    const hRect = highlighted.getBoundingClientRect();
    const lRect = list.getBoundingClientRect();
    return {
      ok: true,
      index: Number(highlighted.getAttribute('data-index') ?? -1),
      inViewport: hRect.top >= lRect.top - 4 && hRect.bottom <= lRect.bottom + 4,
      scrollTop: Math.round(list.scrollTop),
    };
  });
  console.log(`[check] preset-08 quickSwitcher=${JSON.stringify(switcherMetrics)}`);
  if (!switcherMetrics.ok || switcherMetrics.index < 9 || !switcherMetrics.inViewport || switcherMetrics.scrollTop <= 0) {
    throw new Error(`QuickSwitcher highlight out of view: ${JSON.stringify(switcherMetrics)}`);
  }
  await shot('preset-08-quick-switcher-virtualized');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(150);

  // ---- Scenario 9A (P0 t564 + t565): Audio click/open rAF + MutationObserver flight recorder ----
  let playbackPostCount = 0;
  page.on('request', (req) => {
    if (req.method() === 'POST' && req.url().includes('/media-playback')) {
      playbackPostCount += 1;
    }
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('[data-transcript-scroll]').waitFor({ timeout: 15_000 });
  const inlineAudio = page.locator('[data-transcript-scroll] audio').last();
  await inlineAudio.waitFor({ timeout: 10_000 });
  await page.waitForFunction(
    () => {
      const audios = [...document.querySelectorAll('[data-transcript-scroll] audio')];
      return audios.some((a) => (a.getAttribute('src') ?? '').includes('/media-preview/'));
    },
    undefined,
    { timeout: 10_000 },
  );
  const postCountBeforeOpen = playbackPostCount;
  console.log(`[check] p0-audio initial POST /media-playback count=${postCountBeforeOpen}`);
  if (postCountBeforeOpen !== 1) {
    throw new Error(`expected exactly 1 POST /media-playback on load (shared cache dedupes duplicate audio refs), got ${postCountBeforeOpen}`);
  }
  await page.evaluate(() => {
    const audios = [...document.querySelectorAll('[data-transcript-scroll] audio')];
    const targetAudio = audios[audios.length - 1];
    const log = {
      active: true,
      audioUnmounted: false,
      busyPulseMounts: 0,
      frames: 0,
    };
    window.__kikiAudioFlight = log;
    const obs = new MutationObserver(() => {
      if (targetAudio && !document.contains(targetAudio)) log.audioUnmounted = true;
      const busyPulses = document.querySelectorAll('[data-audio-card] [aria-busy="true"], [data-audio-card] .animate-pulse, [data-preview-workspace] [aria-busy="true"], [data-preview-workspace] .animate-pulse');
      if (busyPulses.length > 0) log.busyPulseMounts += busyPulses.length;
    });
    obs.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-busy', 'class', 'src'] });
    const tick = () => {
      if (!log.active) { obs.disconnect(); return; }
      log.frames += 1;
      if (targetAudio && !document.contains(targetAudio)) log.audioUnmounted = true;
      const busyPulses = document.querySelectorAll('[data-audio-card] [aria-busy="true"], [data-audio-card] .animate-pulse, [data-preview-workspace] [aria-busy="true"], [data-preview-workspace] .animate-pulse');
      if (busyPulses.length > 0) log.busyPulseMounts += busyPulses.length;
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  const openAudioBtn = page.locator('[data-transcript-scroll] [data-audio-open], [data-transcript-scroll] [data-attachment-open]').last();
  if ((await openAudioBtn.count()) > 0) {
    await openAudioBtn.click();
    await page.locator('[data-preview-workspace] audio').waitFor({ timeout: 10_000 });
    await page.waitForTimeout(250);
  }
  const audioFlight = await page.evaluate(() => {
    const log = window.__kikiAudioFlight;
    log.active = false;
    return {
      ...log,
      previewAudioSrc: document.querySelector('[data-preview-workspace] audio')?.getAttribute('src') ?? null,
    };
  });
  console.log(`[check] p0-audio flight=${JSON.stringify(audioFlight)} postAfterOpen=${playbackPostCount}`);
  if (audioFlight.audioUnmounted) throw new Error('P0 audio regression: inline <audio> unmounted while opening preview');
  if (audioFlight.busyPulseMounts > 0) throw new Error(`P0 audio regression: mounted ${audioFlight.busyPulseMounts} aria-busy/animate-pulse flash frames`);
  if (playbackPostCount !== postCountBeforeOpen) {
    throw new Error(`P0 audio regression: opening preview triggered duplicate POST /media-playback (${postCountBeforeOpen} -> ${playbackPostCount})`);
  }
  await shot('preset-09a-p0-audio-preview-reuse');

  const closePreview = page.locator('[data-preview-close]').first();
  if ((await closePreview.count()) > 0) {
    await closePreview.click();
    await page.waitForTimeout(150);
  }

  // ---- Scenario 9B (P0 t564 + t565): Mid-session send rAF + MutationObserver flight recorder ----
  await page.evaluate(() => {
    const shell = document.querySelector('.conversation-shell');
    const scroller = document.querySelector('[data-transcript-scroll]');
    const initialScrollTop = scroller ? scroller.scrollTop : 0;
    const log = {
      active: true,
      frames: 0,
      settlingFlips: 0,
      scrollNodeReplaced: false,
      clientHeightCollapsed: false,
      scrollHeightCollapsed: false,
      jumpedToTop: false,
      minScrollTop: initialScrollTop,
      initialScrollTop,
    };
    window.__kikiSendFlight = log;
    const sample = () => {
      if (shell && shell.getAttribute('data-phase') === 'settling') log.settlingFlips += 1;
      const curScroller = document.querySelector('[data-transcript-scroll]');
      if (!curScroller || curScroller !== scroller) log.scrollNodeReplaced = true;
      if (curScroller) {
        if (curScroller.clientHeight === 0) log.clientHeightCollapsed = true;
        if (curScroller.scrollHeight === 0) log.scrollHeightCollapsed = true;
        if (curScroller.scrollTop < log.minScrollTop) log.minScrollTop = curScroller.scrollTop;
        if (initialScrollTop > 120 && curScroller.scrollTop <= 10) log.jumpedToTop = true;
      }
    };
    const obs = new MutationObserver(sample);
    if (shell) obs.observe(shell, { attributes: true, attributeFilter: ['data-phase'], childList: true, subtree: true });
    const tick = () => {
      if (!log.active) { obs.disconnect(); return; }
      log.frames += 1;
      sample();
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  await sendPrompt('验证发消息零闪屏与发送后持续可用');
  await waitForText('发送完成：整个发送过程中界面零闪屏');
  await page.waitForTimeout(250);
  const midSendFlight = await page.evaluate(() => {
    const log = window.__kikiSendFlight;
    log.active = false;
    const input = document.querySelector('[data-composer-input][contenteditable="true"]');
    return {
      ...log,
      finalPhase: document.querySelector('.conversation-shell')?.getAttribute('data-phase') ?? null,
      composerUsable: input !== null && input.getAttribute('aria-disabled') !== 'true',
    };
  });
  console.log(`[check] p0-mid-send flight=${JSON.stringify(midSendFlight)}`);
  if (midSendFlight.settlingFlips > 0) throw new Error(`P0 send flash: .conversation-shell flipped to data-phase="settling" ${midSendFlight.settlingFlips} times`);
  if (midSendFlight.scrollNodeReplaced) throw new Error('P0 send flash: [data-transcript-scroll] unmounted/remounted mid-send');
  if (midSendFlight.clientHeightCollapsed || midSendFlight.scrollHeightCollapsed) throw new Error('P0 send flash: transcript scroll container collapsed to 0');
  if (midSendFlight.jumpedToTop) throw new Error(`P0 send flash: transcript jumped to top (initial=${midSendFlight.initialScrollTop}, min=${midSendFlight.minScrollTop})`);
  if (!midSendFlight.composerUsable) throw new Error('P0 send degraded: composer not usable after send without reload');
  await shot('preset-09b-p0-mid-session-send-stable');

  // ---- Scenario 9C (P0 t564 + t565): /new -> /s/:id first-send rAF + MutationObserver flight recorder ----
  await page.locator('[data-new-session]').click();
  await page.waitForURL(/\/new(?:\?|$)/, { timeout: 10_000 });
  await page.locator('[data-phase="hero"]').waitFor({ timeout: 10_000 });
  await page.locator('[data-composer-input][contenteditable="true"]').waitFor({ timeout: 10_000 });
  await page.evaluate(() => {
    let firstScroller = null;
    const log = {
      active: true,
      frames: 0,
      reachedActive: false,
      anySettlingFlips: 0,
      regressedToSettling: 0,
      transcriptRootRemounts: 0,
      scrollCollapsed: false,
    };
    window.__kikiNewSendFlight = log;
    const sample = () => {
      const shell = document.querySelector('.conversation-shell');
      const phase = shell?.getAttribute('data-phase');
      if (phase === 'active') log.reachedActive = true;
      else if (phase === 'settling') {
        log.anySettlingFlips += 1;
        if (log.reachedActive) log.regressedToSettling += 1;
      }
      const scroller = document.querySelector('[data-transcript-scroll]');
      if (scroller) {
        if (firstScroller === null) firstScroller = scroller;
        else if (scroller !== firstScroller) {
          log.transcriptRootRemounts += 1;
          firstScroller = scroller;
        }
        if (scroller.clientHeight === 0) log.scrollCollapsed = true;
      }
    };
    const obs = new MutationObserver(sample);
    obs.observe(document.body, { attributes: true, attributeFilter: ['data-phase'], childList: true, subtree: true });
    const tick = () => {
      if (!log.active) { obs.disconnect(); return; }
      log.frames += 1;
      sample();
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  await sendPrompt('新建会话首次发送零闪屏验证');
  await page.waitForURL(/\/s\//, { timeout: 15_000 });
  await waitForText('发送完成：整个发送过程中界面零闪屏');
  await page.waitForTimeout(250);
  const newSendFlight = await page.evaluate(() => {
    const log = window.__kikiNewSendFlight;
    log.active = false;
    return {
      ...log,
      finalPhase: document.querySelector('.conversation-shell')?.getAttribute('data-phase') ?? null,
      composerUsable: document.querySelector('[data-composer-input][contenteditable="true"]:not([aria-disabled="true"])') !== null,
    };
  });
  console.log(`[check] p0-new-send flight=${JSON.stringify(newSendFlight)}`);
  if (newSendFlight.anySettlingFlips > 0) throw new Error(`P0 /new send flash: .conversation-shell flashed data-phase="settling" ${newSendFlight.anySettlingFlips} times on /new -> /s/:id handoff`);
  if (newSendFlight.transcriptRootRemounts > 0) throw new Error(`P0 /new send flash: [data-transcript-scroll] remounted ${newSendFlight.transcriptRootRemounts} times`);
  if (newSendFlight.scrollCollapsed) throw new Error('P0 /new send flash: scroll container collapsed to 0');
  if (!newSendFlight.composerUsable) throw new Error('P0 /new send degraded: composer not usable after first send');
  await shot('preset-09c-p0-new-session-send-stable');

  // ---- Scenario 10: Error toast visual & deduplication proof (single × close, warning icon, zero duplicate stack) ----
  const interceptCompact = async (route) => {
    const req = route.request();
    const url = req.url();
    const body = req.postData() ?? '';
    if (url.includes('compact') || body.includes('compact')) {
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ code: 50001, msg: 'Compact failed for toast proof' }),
      });
      return;
    }
    await route.continue();
  };
  await page.route('**/api/**', interceptCompact);
  await page.goto(job().link(`/s/${SID}`), { waitUntil: 'domcontentloaded' });
  await page.locator('[data-composer-input][contenteditable="true"]').waitFor({ timeout: 15_000 });
  const triggerCompactFailure = async () => {
    await page.locator('[data-context-meter]').first().click();
    const compactBtn = page.locator('[data-context-details] [data-context-compact]').first();
    await compactBtn.waitFor({ timeout: 5_000 });
    await compactBtn.click();
    await page.waitForTimeout(250);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(100);
  };
  await triggerCompactFailure();
  await triggerCompactFailure();
  await page.locator('[data-toast="error"]').first().waitFor({ timeout: 5_000 });
  const toastMetrics = await page.evaluate(() => {
    const cards = [...document.querySelectorAll('[data-toast="error"]')];
    const first = cards[0];
    return {
      errorToastCount: cards.length,
      crossIconCount: first ? first.querySelectorAll('[data-icon="cross"]').length : -1,
      warningIconCount: first ? first.querySelectorAll('[data-icon="warning"]').length : -1,
      closeIconCount: first ? first.querySelectorAll('[data-icon="close"]').length : -1,
      text: first?.textContent?.trim() ?? '',
    };
  });
  console.log(`[check] preset-10 errorToast=${JSON.stringify(toastMetrics)}`);
  if (toastMetrics.errorToastCount !== 1) throw new Error(`duplicate error toasts stacked: count=${toastMetrics.errorToastCount}`);
  if (toastMetrics.crossIconCount !== 0) throw new Error(`error toast rendered bare cross icon alongside close: ${toastMetrics.crossIconCount}`);
  if (toastMetrics.warningIconCount !== 1) throw new Error(`error toast missing distinct warning icon: ${toastMetrics.warningIconCount}`);
  if (toastMetrics.closeIconCount !== 1) throw new Error(`error toast must have exactly 1 close icon, got ${toastMetrics.closeIconCount}`);
  await shot('preset-10-error-toast-single-close');
  await page.unroute('**/api/**', interceptCompact);
  const closeToast = page.locator('[data-toast="error"] button').last();
  if (await closeToast.count() > 0) await closeToast.click().catch(() => {});

  // ── Preset 11: Renderer Idle CPU, Layout/Style Recalc & GPU Animation Guard ─
  await page.waitForTimeout(350);
  const cdp = await page.context().newCDPSession(job().page);
  await cdp.send('Performance.enable');
  const readMetrics = async () => {
    const { metrics } = await cdp.send('Performance.getMetrics');
    return Object.fromEntries(metrics.map((m) => [m.name, m.value]));
  };
  const perfBefore = await readMetrics();
  const idleAudit = await page.evaluate(() => new Promise((resolve) => {
    let mutations = 0;
    let layoutShifts = 0;
    const mo = new MutationObserver((records) => { mutations += records.length; });
    mo.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true });
    let po = null;
    try {
      po = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          if (!entry.hadRecentInput) layoutShifts += entry.value;
        }
      });
      po.observe({ type: 'layout-shift', buffered: false });
    } catch { /* unsupported */ }
    setTimeout(() => {
      mo.disconnect();
      po?.disconnect();
      const runningInfinite = document.getAnimations().filter((anim) => {
        const timing = anim.effect?.getTiming?.();
        return anim.playState === 'running' && timing?.iterations === Infinity;
      }).length;
      // Verify inactive-document visibility guard halts infinite compositor loops.
      const probe = document.createElement('span');
      probe.className = 'status-dot-busy';
      probe.style.cssText = 'position:fixed;top:0;left:0;width:6px;height:6px;';
      document.body.append(probe);
      const visibleProbeRunning = probe.getAnimations().filter((a) => a.playState === 'running').length;
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
      document.dispatchEvent(new Event('visibilitychange'));
      void probe.offsetHeight;
      const hiddenRunningInfinite = document.getAnimations().filter((anim) => {
        const timing = anim.effect?.getTiming?.();
        return anim.playState === 'running' && timing?.iterations === Infinity;
      }).length;
      delete document.hidden;
      document.dispatchEvent(new Event('visibilitychange'));
      probe.remove();
      resolve({ mutations, layoutShifts, runningInfinite, visibleProbeRunning, hiddenRunningInfinite });
    }, 1200);
  }));
  const perfAfter = await readMetrics();
  await cdp.detach();
  const idleMetrics = {
    ...idleAudit,
    deltaLayoutCount: Math.round((perfAfter.LayoutCount ?? 0) - (perfBefore.LayoutCount ?? 0)),
    deltaRecalcStyleCount: Math.round((perfAfter.RecalcStyleCount ?? 0) - (perfBefore.RecalcStyleCount ?? 0)),
    deltaTaskDurationMs: Math.round(((perfAfter.TaskDuration ?? 0) - (perfBefore.TaskDuration ?? 0)) * 1000),
  };
  console.log(`[check] preset-11 idlePerf=${JSON.stringify(idleMetrics)}`);
  if (idleMetrics.hiddenRunningInfinite !== 0) {
    throw new Error(`document-hidden guard failed to pause infinite animations: ${idleMetrics.hiddenRunningInfinite}`);
  }
  if (idleMetrics.deltaLayoutCount > 2) {
    throw new Error(`idle session triggered repeated layouts: deltaLayoutCount=${idleMetrics.deltaLayoutCount}`);
  }
  if (idleMetrics.deltaTaskDurationMs > 120) {
    throw new Error(`idle session burned excessive main-thread CPU over 1.2s: ${idleMetrics.deltaTaskDurationMs}ms`);
  }
  if (idleMetrics.layoutShifts > 0) {
    throw new Error(`idle session had unexpected layout shifts: ${idleMetrics.layoutShifts}`);
  }

  // ── Preset 9D (A1): Cold/preparing -> live/ready send zero-remount proof ───
  const coldId = 'session_preset_cold_preparing';
  let injectedPreparingOnce = false;
  const interceptColdPreparing = async (route) => {
    const url = route.request().url();
    if (!injectedPreparingOnce && url.includes(`/api/sessions/${coldId}/transcript/page`) && route.request().method() === 'GET') {
      injectedPreparingOnce = true;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: true,
          data: {
            agent_id: 'main',
            items: [],
            has_more: true,
            read: { readiness: 'preparing' },
          },
        }),
      });
      return;
    }
    await route.continue();
  };
  await page.route('**/api/**', interceptColdPreparing);
  await page.goto(job().link(`/s/${coldId}`), { waitUntil: 'domcontentloaded' });
  await page.locator('[data-transcript-scroll]').waitFor({ timeout: 15_000 });
  await page.locator('[data-composer-input][contenteditable="true"]').waitFor({ timeout: 10_000 });
  await page.waitForTimeout(250);
  await page.evaluate(() => {
    const scroller = document.querySelector('[data-transcript-scroll]');
    const shell = document.querySelector('.conversation-shell');
    const log = {
      active: true,
      frames: 0,
      settlingFlips: 0,
      transcriptRootRemounts: 0,
      scrollCollapsed: false,
      sawLoadingSpinner: false,
    };
    window.__kikiColdSendFlight = log;
    const sample = () => {
      if (shell && shell.getAttribute('data-phase') === 'settling') log.settlingFlips += 1;
      if (document.querySelector('[data-transcript-loading]') !== null) log.sawLoadingSpinner = true;
      const cur = document.querySelector('[data-transcript-scroll]');
      if (!cur || cur !== scroller) log.transcriptRootRemounts += 1;
      if (cur && (cur.clientHeight === 0 || cur.scrollHeight === 0)) log.scrollCollapsed = true;
    };
    const obs = new MutationObserver(sample);
    if (shell) obs.observe(shell, { attributes: true, attributeFilter: ['data-phase'], childList: true, subtree: true });
    const tick = () => {
      if (!log.active) { obs.disconnect(); return; }
      log.frames += 1;
      sample();
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  await sendPrompt('验证冷开历史会话在 preparing 到 ready 升级期间滚动根零卸载');
  await waitForText('发送完成：整个发送过程中界面零闪屏');
  await page.waitForTimeout(200);
  const coldSendFlight = await page.evaluate(() => {
    const log = window.__kikiColdSendFlight;
    log.active = false;
    return log;
  });
  await page.unroute('**/api/**', interceptColdPreparing);
  console.log(`[check] preset-09d coldPreparingToLive=${JSON.stringify(coldSendFlight)}`);
  if (coldSendFlight.transcriptRootRemounts > 0) {
    throw new Error(`A1 cold->live send remounted [data-transcript-scroll] ${coldSendFlight.transcriptRootRemounts} times`);
  }
  if (coldSendFlight.sawLoadingSpinner) {
    throw new Error('A1 cold->live send flashed <TranscriptLoading />');
  }
  if (coldSendFlight.settlingFlips > 0 || coldSendFlight.scrollCollapsed) {
    throw new Error(`A1 cold->live send flash/collapse: ${JSON.stringify(coldSendFlight)}`);
  }

  // ── Preset 12 (C10): Dense combined preset (QueueStrip + open ComposerNotes + attachments + deduped error toast + 520 subagents) in wide/light & narrow/dark ─
  const denseId = 'session_preset_dense_combined';
  const interceptDenseCompact = async (route) => {
    const req = route.request();
    const url = req.url();
    const body = req.postData() ?? '';
    if (req.method() === 'POST' && (url.includes('compact') || body.includes('compact'))) {
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ code: 50001, msg: 'Dense preset toast proof' }),
      });
      return;
    }
    await route.continue();
  };
  await page.route('**/api/**', interceptDenseCompact);

  const runDenseCombinedPass = async ({ label, viewport, theme }) => {
    await page.setViewportSize(viewport);
    await page.emulateMedia({ colorScheme: theme });
    await applyFixtureTheme(fixtureUrl(), theme, FIXTURE_TOKEN);
    await page.goto(job().link(`/s/${denseId}`), { waitUntil: 'domcontentloaded' });
    await page.waitForSelector(`html[data-theme="${theme}"]`, { timeout: 10_000 });
    await page.locator('[data-transcript-scroll]').waitFor({ timeout: 15_000 });
    await page.locator('[data-queue-strip], [data-queue-count]').first().waitFor({ timeout: 10_000 });
    await page.waitForTimeout(300);
    // Create 2 annotations + attach 2 images + 1 PDF first, then ensure QueueStrip is expanded,
    // trigger 2 identical compact errors, and open ComposerNotes popover on top of all of them.
    await createAnnotationFromParagraph(0, '密集态批注一：核验队列条不遮挡');
    await createAnnotationFromParagraph(1, '密集态批注二：核验暗色窄屏视口边界');
    await page.locator('[data-composer-notes-pill]').waitFor({ timeout: 5_000 });
    const denseFileInput = page.locator('[data-composer-toolbar] input[type="file"]');
    await denseFileInput.setInputFiles([
      { name: 'dense-1.png', mimeType: 'image/png', buffer: pngBuffer },
      { name: 'dense-2.png', mimeType: 'image/png', buffer: pngBuffer },
      { name: 'dense-spec.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\n%dense\n') },
    ]);
    await page.waitForTimeout(250);
    // On narrow viewports QueueStrip expands into a modal bottom sheet with backdrop,
    // so keep the collapsed QueueStrip bar mounted right above Composer while opening Notes.
    if (viewport.width >= 640) {
      const queueCount = page.locator('[data-queue-count]');
      if ((await page.locator('[data-queue-strip]').count()) === 0 && (await queueCount.count()) > 0) {
        await queueCount.first().click();
        await page.locator('[data-queue-strip]').waitFor({ timeout: 5_000 });
      }
    }
    // Trigger 2 identical compact errors to verify deduplicated single-X toast alongside QueueStrip + Notes popover.
    const fireDenseToast = async () => {
      const meter = page.locator('[data-context-meter]').first();
      if (await meter.isVisible().catch(() => false)) {
        await meter.click();
        const compactBtn = page.locator('[data-context-details] [data-context-compact]').first();
        await compactBtn.waitFor({ timeout: 5_000 });
        await compactBtn.click();
        await page.waitForTimeout(220);
        await page.keyboard.press('Escape');
        await page.waitForTimeout(80);
      } else {
        await sendPrompt('/compact');
        await page.waitForTimeout(250);
      }
    };
    await fireDenseToast();
    await fireDenseToast();
    await page.locator('[data-toast="error"]').first().waitFor({ timeout: 5_000 });
    // Now open ComposerNotes popover while QueueStrip + attachments + error toast are ALL mounted!
    await page.locator('[data-composer-notes-pill]').click();
    await page.locator('[data-composer-notes-panel]').waitFor({ timeout: 5_000 });
    await page.waitForTimeout(150);
    const notesHit = await assertPopoverUnoccluded('[data-composer-notes-panel]', `preset-12-${label}-notes`);
    const denseMetrics = await page.evaluate(() => {
      const queueBar = document.querySelector('[data-queue-strip], [data-queue-count]');
      const notesPanel = document.querySelector('[data-composer-notes-panel]');
      const toasts = [...document.querySelectorAll('[data-toast="error"]')];
      const firstToast = toasts[0];
      const bgColor = getComputedStyle(document.body).backgroundColor;
      const hasSessionError = /Could not open session|Session recovery failed/i.test(document.body.innerText);
      return {
        hasQueueStrip: queueBar !== null && queueBar.getBoundingClientRect().height > 0,
        queueText: (queueBar?.closest('[data-composer-header]')?.textContent ?? queueBar?.textContent ?? '').trim().slice(0, 60),
        notesPortaledOutsideCard: notesPanel !== null && notesPanel.closest('[data-composer-card]') === null,
        imageTiles: document.querySelectorAll('[data-context-shelf] [data-image-tile]').length,
        errorToastCount: toasts.length,
        crossIconCount: firstToast ? firstToast.querySelectorAll('[data-icon="cross"]').length : -1,
        warningIconCount: firstToast ? firstToast.querySelectorAll('[data-icon="warning"]').length : -1,
        closeIconCount: firstToast ? firstToast.querySelectorAll('[data-icon="close"]').length : -1,
        theme: document.documentElement.dataset.theme ?? '',
        bgColor,
        hasSessionError,
      };
    });
    console.log(`[check] preset-12-${label}=${JSON.stringify({ ...denseMetrics, notesInViewport: notesHit.inViewport })}`);
    if (denseMetrics.hasSessionError) throw new Error(`preset-12-${label}: session failed to open or recover cleanly`);
    if (theme === 'dark' && denseMetrics.bgColor === 'rgb(251, 250, 246)') {
      throw new Error(`preset-12-${label}: dark theme did not apply to body background (${denseMetrics.bgColor})`);
    }
    if (!denseMetrics.hasQueueStrip) throw new Error(`preset-12-${label}: active QueueStrip missing`);
    if (!denseMetrics.notesPortaledOutsideCard) throw new Error(`preset-12-${label}: notes popover not portaled`);
    if (denseMetrics.imageTiles < 2) throw new Error(`preset-12-${label}: expected >=2 image tiles, got ${denseMetrics.imageTiles}`);
    if (denseMetrics.errorToastCount !== 1 || denseMetrics.crossIconCount !== 0 || denseMetrics.warningIconCount !== 1 || denseMetrics.closeIconCount !== 1) {
      throw new Error(`preset-12-${label}: error toast integrity breach: ${JSON.stringify(denseMetrics)}`);
    }
    await shot(`preset-12-${label}`);
  };

  await runDenseCombinedPass({ label: 'dense-combined-wide-light', viewport: { width: 1440, height: 900 }, theme: 'light' });
  await runDenseCombinedPass({ label: 'dense-combined-narrow-dark', viewport: { width: 390, height: 844 }, theme: 'dark' });
  await applyFixtureTheme(fixtureUrl(), 'light', FIXTURE_TOKEN);
  await page.emulateMedia({ colorScheme: 'light' });
  await page.unroute('**/api/**', interceptDenseCompact);
  await page.setViewportSize({ width: 1440, height: 900 });

  // ── Preset 13: Unified Composer SSH + Mesh leases + human_controlling seat + port tunnel capsule ─
  await page.goto(job().link('/s/session_preset_mesh_ssh'), { waitUntil: 'domcontentloaded' });
  await page.locator('[data-transcript-scroll]').waitFor({ timeout: 15_000 });
  const meshCapsuleToggle = page.locator('[data-composer-ssh-strip] [data-composer-ssh-toggle]');
  await meshCapsuleToggle.waitFor({ timeout: 10_000 });
  await page.waitForFunction(
    () => (document.querySelector('[data-composer-ssh-toggle]')?.textContent ?? '').includes('GPU Worker 01 +3'),
    null,
    { timeout: 10_000 },
  );
  await meshCapsuleToggle.click();
  await page.locator('[data-composer-ssh-list]').waitFor({ timeout: 5_000 });
  await page.locator('[data-composer-mesh-takeover="human"]').waitFor({ timeout: 5_000 });
  await page.locator('[data-composer-mesh-tunnel="tun-5173"]').waitFor({ timeout: 5_000 });
  await page.waitForTimeout(150);
  const meshHit = await assertPopoverUnoccluded('[data-composer-ssh-list]', 'preset-13-composer-mesh-ssh-capsule');
  const meshCapsuleMetrics = await page.evaluate(() => {
    const popup = document.querySelector('[data-composer-ssh-list]');
    if (!popup) return { ok: false };
    const scrollable = [...popup.querySelectorAll('*')].filter((el) => {
      const oy = getComputedStyle(el).overflowY;
      return (oy === 'auto' || oy === 'scroll') && el.scrollHeight > el.clientHeight + 2;
    });
    return {
      ok: true,
      summary: (document.querySelector('[data-composer-ssh-toggle]')?.textContent ?? '').trim(),
      sshChips: popup.querySelectorAll('[data-composer-ssh-chip]').length,
      meshNodes: popup.querySelectorAll('[data-composer-mesh-item^="node:"]').length,
      meshSeats: popup.querySelectorAll('[data-composer-mesh-item^="seat:"]').length,
      humanTakeoverMarks: popup.querySelectorAll('[data-composer-mesh-takeover="human"]').length,
      portTunnels: popup.querySelectorAll('[data-composer-mesh-tunnel]').length,
      tunnelText: (popup.querySelector('[data-composer-mesh-tunnel="tun-5173"]')?.textContent ?? '').trim(),
      scrollableDescendantCount: scrollable.length,
    };
  });
  console.log(`[check] preset-13 meshSshCapsule=${JSON.stringify({ ...meshCapsuleMetrics, inViewport: meshHit.inViewport })}`);
  if (!meshCapsuleMetrics.ok || meshCapsuleMetrics.sshChips !== 1 || meshCapsuleMetrics.meshNodes !== 1 || meshCapsuleMetrics.meshSeats !== 1 || meshCapsuleMetrics.humanTakeoverMarks !== 1 || meshCapsuleMetrics.portTunnels !== 1) {
    throw new Error(`preset-13 mesh/ssh capsule items mismatch: ${JSON.stringify(meshCapsuleMetrics)}`);
  }
  if (meshCapsuleMetrics.scrollableDescendantCount > 1) {
    throw new Error(`preset-13 mesh/ssh popover has nested scroll containers: ${meshCapsuleMetrics.scrollableDescendantCount}`);
  }
  await shot('preset-13-composer-mesh-ssh-capsule');
  await page.keyboard.press('Escape');
  await page.locator('[data-composer-ssh-list]').waitFor({ state: 'detached', timeout: 5_000 });

  // ── Preset 14 (CLS Storm Guard): 10-subagent live storm + RightRail status updates + multi-line typing + PNG attach + queued prompt ─
  await page.goto(job().link('/s/session_preset_mesh_ssh'), { waitUntil: 'domcontentloaded' });
  await page.locator('[data-transcript-scroll]').waitFor({ timeout: 15_000 });
  if ((await page.locator('[data-session-rail]').count()) === 0) {
    await page.locator('[data-rail-toggle]').click();
    await page.locator('[data-session-rail]').waitFor({ timeout: 10_000 });
  }
  await page.waitForTimeout(350);
  await page.evaluate(() => {
    window.__clsStorm = { cls: 0, rawLayoutShift: 0, entries: [] };
    const obs = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        const value = typeof entry.value === 'number' ? entry.value : 0;
        if (value <= 0) continue;
        window.__clsStorm.rawLayoutShift += value;
        if (!entry.hadRecentInput) window.__clsStorm.cls += value;
        if (window.__clsStorm.entries.length < 30) {
          const sources = (entry.sources ?? []).slice(0, 5).map((s) => {
            const el = s.node;
            if (!el) return 'null';
            const cls = typeof el.className === 'string' ? el.className.slice(0, 60) : '';
            return `${el.tagName}[${cls}]`;
          });
          window.__clsStorm.entries.push({
            v: Number(value.toFixed(5)),
            hadInput: entry.hadRecentInput,
            sources,
          });
        }
      }
    });
    obs.observe({ type: 'layout-shift', buffered: false });
    window.__clsStormObs = obs;
  });

  // Trigger the 10-subagent live storm via real prompt submission.
  await sendPrompt('[cls-storm] run 10 concurrent subagents');
  await page.waitForTimeout(180);

  // While subagents are spawning and completing in the RightRail, exercise Composer multi-line growth + PNG attach + queued prompt.
  const stormInput = page.locator('[data-composer-input]');
  await stormInput.click();
  await page.keyboard.type('First storm line', { delay: 10 });
  await page.keyboard.down('Shift');
  await page.keyboard.press('Enter');
  await page.keyboard.up('Shift');
  await page.keyboard.type('Second storm line', { delay: 10 });
  await page.keyboard.down('Shift');
  await page.keyboard.press('Enter');
  await page.keyboard.up('Shift');
  await page.keyboard.type('Third storm line', { delay: 10 });
  await page.waitForTimeout(120);

  const stormFileInput = page.locator('[data-composer-toolbar] input[type="file"]');
  await stormFileInput.setInputFiles([
    { name: 'storm-1.png', mimeType: 'image/png', buffer: pngBuffer },
    { name: 'storm-2.png', mimeType: 'image/png', buffer: pngBuffer },
  ]);
  await page.waitForTimeout(160);

  // Queue a follow-up prompt while the storm turn is active so QueueStrip toggles.
  await page.keyboard.press('Enter');
  await page.waitForTimeout(900);
  // Wait for all 10 storm subagents + turn completion to settle.
  await page.waitForFunction(
    () => document.querySelectorAll('[data-session-rail] [data-agent-tree] [data-rail-item]').length >= 6,
    null,
    { timeout: 10_000 },
  );
  await page.waitForTimeout(600);

  const stormResult = await page.evaluate(() => {
    window.__clsStormObs?.disconnect();
    return {
      cls: Number(window.__clsStorm.cls.toFixed(5)),
      rawLayoutShift: Number(window.__clsStorm.rawLayoutShift.toFixed(5)),
      entryCount: window.__clsStorm.entries.length,
      entries: window.__clsStorm.entries,
    };
  });
  console.log(`[check] preset-14 clsStorm=${JSON.stringify(stormResult)}`);
  if (stormResult.cls > 0.01 || stormResult.rawLayoutShift > 0.01) {
    throw new Error(`preset-14 layout-shift breach: cls=${stormResult.cls}, rawLayoutShift=${stormResult.rawLayoutShift}, entries=${JSON.stringify(stormResult.entries)}`);
  }
}

// ---------------------------------------------------------------------------

/**
 * Scenario registry: one entry per GUI fixture scenario. `fixture` names the
 * data module under ../fixtures; the runner gives every entry its own browser
 * context, fixture server and screenshot budget.
 */
function scenario(name, run, extra = {}) {
  return {
    name,
    fixture: name,
    ...extra,
    async run(context) {
      return jobs.run(context, async () => {
        await drainTimeline(page); // count only this scenario's frames
        const shots = await run();
        if (TIMELINE_GATED.has(name)) {
          const integrity = await assertTimelineIntegrity(page, `scenario ${name}`);
          console.log(`[check] timeline integrity: ${integrity.frames} frames, ${JSON.stringify(integrity.totals)}`);
        }
        return shots;
      });
    },
  };
}

/** Registry fields a scenario needs beyond name and body. */
const ENTRY_EXTRA = {
  cockpit: { fixture: 'rail-scale' },
  'composer-caret': { fixture: 'thread-links' },
  'sidebar-workspace-activity': { fixture: 'sidebar-workspace-groups' },
  'sidebar-inbox': { fixture: 'sidebar-inbox' },
  'question-reconnect': { fixture: 'question-card' },
  'question-dismiss': { fixture: 'question-dismiss' },
  'models-billing': { fixture: 'models-page' },
  'execution-pause': { fixture: 'usage-dashboard' },
  'live-agents-compact': { fixture: 'live-agents-compact' },
  'live-agents-attention': { fixture: 'live-agents-attention' },
  // Two engines' own facts, read from the one fixture that carries both.
  'codex-claude-engine-facts': { fixture: 'external-main' },
  'workspace-history': { fixture: 'sidebar-organize' },
};

/** Walk order. `responsive` shrinks the viewport, so it stays last. */
const BODIES = [
  ['basic-stream', scenarioBasicStream],
  ['prompt-dedupe', scenarioPromptDedupe],
  ['durable-admission', scenarioDurableAdmission],
  ['queue', scenarioQueue],
  ['send-timing', scenarioSendTiming],
  ['steer', scenarioSteer],
  ['subagents', scenarioSubagents],
  ['subagent-invocations', scenarioSubagentInvocations],
  ['agent-references', scenarioAgentReferences],
  ['subagent-approval', scenarioSubagentApproval],
  ['subagents-burst', scenarioSubagentsBurst],
  ['goal', scenarioGoal],
  ['goal-queue', scenarioGoalQueue],
  ['tool-pipeline', scenarioToolPipeline],
  ['question-card', scenarioQuestionCard],
  ['question-reconnect', scenarioQuestionReconnect],
  ['question-dismiss', scenarioQuestionDismiss],
  ['busy-rail', scenarioBusyRail],
  ['notes-rail', scenarioNotesRail],
  ['burst', scenarioBurst],
  ['long-transcript', scenarioLongTranscript],
  ['reminder', scenarioReminder],
  ['task-notified-midturn', scenarioTaskNotifiedMidturn],
  ['injection-lanes', scenarioInjectionLanes],
  ['turn-polish', scenarioTurnPolish],
  ['error-abort', scenarioErrorAbort],
  ['approvals-gallery', scenarioApprovalsGallery],
  ['external-harness', scenarioExternalHarness],
  ['codex-claude-engine-facts', scenarioCodexClaudeEngineFacts],
  ['external-main', scenarioExternalMain],
  ['antigravity-bridge', scenarioAntigravityBridge],
  ['reconnect', scenarioReconnect],
  ['reconnect-mid-turn', scenarioReconnectMidTurn],
  ['resync-hold', scenarioResyncHold],
  ['session-pages', scenarioSessionPages],
  ['sidebar-organize', scenarioSidebarOrganize],
  ['sidebar-workspace-activity', scenarioSidebarWorkspaceActivity],
  ['sidebar-inbox', scenarioSidebarInbox],
  ['workspace-history', scenarioWorkspaceHistory],
  ['empty-states', scenarioEmptyStates],
  ['new-no-workspace', scenarioNewNoWorkspace],
  ['first-run', scenarioFirstRun],
  ['draft-flow', scenarioDraftFlow],
  ['hero-shell', scenarioHeroShell],
  ['composer-modes', scenarioComposerModes],
  ['composer-caret', scenarioComposerCaret],
  ['settings', scenarioSettings],
  ['settings-search', scenarioSettingsSearch],
  ['settings-write', scenarioSettingsWrite],
  ['connection-token', scenarioConnectionToken],
  ['settings-invalid', scenarioSettingsInvalid],
  ['settings-browser-editable', scenarioSettingsBrowserEditable],
  ['settings-communication', scenarioSettingsCommunication],
  ['settings-workspaces', scenarioWorkspaces],
  ['settings-agents', scenarioSettingsAgents],
  ['settings-shipped', scenarioSettingsShipped],
  ['settings-nbsearch', scenarioSettingsNbSearch],
  ['settings-ia', scenarioSettingsIa],
  ['settings-engines', scenarioSettingsEngines],
  ['slash-commands', scenarioSlashCommands],
  ['attachments', scenarioAttachments],
  ['agent-mentions', scenarioAgentMentions],
  ['agent-mentions-delegation', scenarioAgentMentionsDelegation],
  ['agent-mentions-failure', scenarioAgentMentionsFailure],
  ['selection-annotate', scenarioSelectionAnnotate],
  ['annotation-bubbles', scenarioAnnotationBubbles],
  ['annotation-save-performance', scenarioAnnotationSavePerformance],
  ['preview-workbench', scenarioPreviewWorkbench],
  ['image-hover-details', scenarioImageHoverDetails],
  ['preview-media', scenarioPreviewMedia],
  ['search', scenarioSearch],
  ['session-actions', scenarioSessionActions],
  ['memory-off', scenarioMemoryOff],
  ['memory', scenarioMemory],
  ['memory-review', scenarioMemoryReview],
  ['thread-relations', scenarioThreadRelations],
  ['activity-inbox', scenarioActivityInbox],
  ['context-ring', scenarioContextRing],
  ['subagent-context-meter', scenarioSubagentContextMeter],
  ['context-compact', scenarioContextCompact],
  ['models-page', scenarioModelsPage],
  ['models-page-empty', scenarioModelsPageEmpty],
  ['models-billing', scenarioModelsBilling],
  ['worktrees', scenarioWorktrees],
  ['native-ssh', scenarioNativeSsh],
  ['plugin-import', scenarioPluginImport],
  ['usage-export', scenarioUsageExport],
  ['profile-editor', scenarioProfileEditor],
  ['usage-dashboard', scenarioUsageDashboard],
  ['execution-pause', scenarioExecutionPause],
  ['live-agents-compact', scenarioLiveAgentsCompact],
  ['live-agents-attention', scenarioLiveAgentsAttention],
  ['workspace-tools', scenarioWorkspaceTools],
  ['terminal', scenarioTerminal],
  ['capabilities', scenarioCapabilities],
  ['skins', scenarioSkins],
  ['settings-appearance', scenarioSettingsAppearance],
  ['i18n', scenarioI18n],
  ['rewrite-flow', scenarioRewriteFlow],
  ['rail-scale', scenarioRailScale],
  ['tool-groups', scenarioToolGroups],
  ['tool-groups-dark', scenarioToolGroupsDark],
  ['cockpit', scenarioCockpit],
  ['gui-preset-states', scenarioGuiPresetStates],
  // responsive stays last: it shrinks the viewport to 320px and nothing
  // afterward may assume a desktop layout.
  ['responsive', scenarioResponsive],
];

export const scenarios = BODIES.map(([name, body]) => scenario(name, body, { ...ENTRY_EXTRA[name], matrix: MATRIX[name] }));

async function main() {
  const argv = process.argv.slice(2);
  const { isGenericInvocation } = await import('./visual-proof-generic.mjs');
  if (isGenericInvocation(argv)) {
    try {
      const { runGenericVisualProof } = await import('./visual-proof-generic.mjs');
      await runGenericVisualProof({ argv });
      process.exitCode = 0;
    } catch (error) {
      console.error(`[visual-proof] ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
    return;
  }
  const { failed } = await runProof({
    root: ROOT,
    scenarios,
    argv,
    label: 'proof',
    onWebUp: (url) => { WEB_URL = url; },
  });
  process.exitCode = failed.length > 0 ? 1 : 0;
}

// Importing this module (the registry test) must not build or launch Chromium.
if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  await main();
}
