import {
  imageMimeSchema,
  providerIdSchema,
  requestIdentityPolicySchema,
} from '@kiki/protocol/model-catalog';
import { permissionConfigPatchSchema } from '@kiki/protocol/rest/config';
import { hooksConfigSchema, LEGACY_HOOK_EVENTS } from '@kiki/protocol/rest/hooks-config';
import type {
  HooksConfig,
  LegacyHookConfig,
  CreateModelRequest,
  CreateProviderRequest,
  GetModelResponse,
  ImagePolicyPatch,
  ImagePolicyWire,
  ModelCatalogItem,
  ModelBehaviorWire,
  ModelSwitchMode,
  NativeToolsConfig,
  NativeToolsPatch,
  NativeToolSources,
  PatchConfigRequest,
  PatchModelRequest,
  PatchProviderRequest,
  ProviderCatalogItem,
  RequestIdentityPolicyWire,
  SessionTitleTrigger,
} from '@kiki/protocol';

import type { DiscoveryState } from '../discovery/state';
import { LocalizedError, type I18nKey, type ValidationIssue } from '../i18n/locale';
import { onDidChangeSpaceStorage, spaceStorage, spaceStorageKey } from '../storage/spaceStorage';
import type { KikiConfigPatch, KikiConfigResponse } from '../transport';
import { questionGuardDraftFromBehavior, questionGuardModelPatch } from './questionGuardSettings';

/** Client-local preferences stored in localStorage (`kiki.settings`). */
export type SendShortcut = 'enter' | 'cmd-enter';

/** Deferred-append timing a client sends by default with each new message. */
export type DefaultAppendTiming = 'agent_idle' | 'subagents_done' | 'tasks_done';

export function isDefaultAppendTiming(value: unknown): value is DefaultAppendTiming {
  return value === 'agent_idle' || value === 'subagents_done' || value === 'tasks_done';
}

/** `system` follows the OS; the other two pin the palette regardless. */
export type ThemePreference = 'light' | 'dark' | 'system';

/** Motion level; `system` follows `prefers-reduced-motion`. Mirrored onto
 *  `<html data-kiki-motion>` so the motion stylesheet can honour it. */
export type MotionPreference = 'system' | 'reduce' | 'full';

export function isMotionPreference(value: unknown): value is MotionPreference {
  return value === 'system' || value === 'reduce' || value === 'full';
}

/** Face for assistant prose; mirrored onto `<html data-kiki-prose>`. */
export type ProseFontPreference = 'serif' | 'sans';

/** Device-local interface zoom steps in percent (`100` is 1:1). */
export const UI_ZOOM_STEPS = [80, 90, 100, 110, 125, 140, 150] as const;
export type UiZoomPercent = (typeof UI_ZOOM_STEPS)[number];
export const DEFAULT_UI_ZOOM: UiZoomPercent = 100;
export const MIN_UI_ZOOM: UiZoomPercent = 80;
export const MAX_UI_ZOOM: UiZoomPercent = 150;

export function isUiZoomPercent(value: unknown): value is UiZoomPercent {
  return typeof value === 'number' && (UI_ZOOM_STEPS as readonly number[]).includes(value);
}

/** Snap any finite percentage to the nearest clean zoom step; non-finite values fall back to 100%. */
export function normalizeUiZoom(value: unknown): UiZoomPercent {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_UI_ZOOM;
  if (isUiZoomPercent(value)) return value;
  return UI_ZOOM_STEPS.reduce((best, step) =>
    Math.abs(step - value) < Math.abs(best - value) ? step : best,
  );
}

/** Step one notch up or down on `UI_ZOOM_STEPS`, clamping at the ends. */
export function stepUiZoom(current: number, direction: 1 | -1): UiZoomPercent {
  const normalized = normalizeUiZoom(current);
  const index = UI_ZOOM_STEPS.indexOf(normalized);
  const nextIndex = Math.max(0, Math.min(UI_ZOOM_STEPS.length - 1, index + direction));
  return UI_ZOOM_STEPS[nextIndex]!;
}

/** Device-local conversation prose font size steps in CSS pixels (`14.5` is the default). */
export const PROSE_FONT_SIZE_STEPS = [13.5, 14, 14.5, 15, 15.5, 16, 17, 18, 20] as const;
export type ProseFontSizePx = (typeof PROSE_FONT_SIZE_STEPS)[number];
export const DEFAULT_PROSE_FONT_SIZE: ProseFontSizePx = 14.5;
export const MIN_PROSE_FONT_SIZE: ProseFontSizePx = 13.5;
export const MAX_PROSE_FONT_SIZE: ProseFontSizePx = 20;

export function isProseFontSize(value: unknown): value is ProseFontSizePx {
  return typeof value === 'number' && (PROSE_FONT_SIZE_STEPS as readonly number[]).includes(value);
}

/** Snap any finite pixel value to the nearest conversation prose step; non-finite values fall back to 14.5px. */
export function normalizeProseFontSize(value: unknown): ProseFontSizePx {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_PROSE_FONT_SIZE;
  if (isProseFontSize(value)) return value;
  return PROSE_FONT_SIZE_STEPS.reduce((best, step) =>
    Math.abs(step - value) < Math.abs(best - value) ? step : best,
  );
}

/** Step one notch up or down on `PROSE_FONT_SIZE_STEPS`, clamping at the ends. */
export function stepProseFontSize(current: number, direction: 1 | -1): ProseFontSizePx {
  const normalized = normalizeProseFontSize(current);
  const index = PROSE_FONT_SIZE_STEPS.indexOf(normalized);
  const nextIndex = Math.max(0, Math.min(PROSE_FONT_SIZE_STEPS.length - 1, index + direction));
  return PROSE_FONT_SIZE_STEPS[nextIndex]!;
}

/** Device-local code & terminal font size steps in CSS pixels (`12.5` is the default). */
export const CODE_FONT_SIZE_STEPS = [11, 12, 12.5, 13, 14, 15, 16] as const;
export type CodeFontSizePx = (typeof CODE_FONT_SIZE_STEPS)[number];
export const DEFAULT_CODE_FONT_SIZE: CodeFontSizePx = 12.5;
export const MIN_CODE_FONT_SIZE: CodeFontSizePx = 11;
export const MAX_CODE_FONT_SIZE: CodeFontSizePx = 16;

export function isCodeFontSize(value: unknown): value is CodeFontSizePx {
  return typeof value === 'number' && (CODE_FONT_SIZE_STEPS as readonly number[]).includes(value);
}

/** Snap any finite pixel value to the nearest code/terminal step; non-finite values fall back to 12.5px. */
export function normalizeCodeFontSize(value: unknown): CodeFontSizePx {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_CODE_FONT_SIZE;
  if (isCodeFontSize(value)) return value;
  return CODE_FONT_SIZE_STEPS.reduce((best, step) =>
    Math.abs(step - value) < Math.abs(best - value) ? step : best,
  );
}

/** Step one notch up or down on `CODE_FONT_SIZE_STEPS`, clamping at the ends. */
export function stepCodeFontSize(current: number, direction: 1 | -1): CodeFontSizePx {
  const normalized = normalizeCodeFontSize(current);
  const index = CODE_FONT_SIZE_STEPS.indexOf(normalized);
  const nextIndex = Math.max(0, Math.min(CODE_FONT_SIZE_STEPS.length - 1, index + direction));
  return CODE_FONT_SIZE_STEPS[nextIndex]!;
}

/** Device-local conversation column measure; mirrored onto `<html data-kiki-chat-width>`. */
export const CHAT_WIDTH_CHOICES = ['standard', 'wide', 'full'] as const;
export type ChatWidthPreference = (typeof CHAT_WIDTH_CHOICES)[number];
export const DEFAULT_CHAT_WIDTH: ChatWidthPreference = 'standard';

export function isChatWidthPreference(value: unknown): value is ChatWidthPreference {
  return value === 'standard' || value === 'wide' || value === 'full';
}

export function normalizeChatWidth(value: unknown): ChatWidthPreference {
  return isChatWidthPreference(value) ? value : DEFAULT_CHAT_WIDTH;
}

export function isThemePreference(value: unknown): value is ThemePreference {
  return value === 'light' || value === 'dark' || value === 'system';
}

export const DEFAULT_REQUEST_TIMEOUT_SECONDS = 30;
export const MIN_REQUEST_TIMEOUT_SECONDS = 5;
export const MAX_REQUEST_TIMEOUT_SECONDS = 600;

export type SubagentPanelOpenMode = 'tab' | 'fullscreen';

export type TimelineCrossThreadDisplay = 'bubble' | 'line' | 'fold';
export type TimelineRoomMessageDisplay = 'line' | 'fold';
export type TimelineMidTurnProseDisplay = 'expose' | 'fold';
export type TimelineSettledErrorsDisplay = 'badge' | 'quiet';

export const DEFAULT_TIMELINE_CROSS_THREAD: TimelineCrossThreadDisplay = 'bubble';
export const DEFAULT_TIMELINE_ROOM_MESSAGE: TimelineRoomMessageDisplay = 'line';
export const DEFAULT_TIMELINE_MID_TURN_PROSE: TimelineMidTurnProseDisplay = 'expose';
export const DEFAULT_TIMELINE_SETTLED_ERRORS: TimelineSettledErrorsDisplay = 'badge';
export const DEFAULT_TIMELINE_EXPAND_ACTIVE_STEPS = false;

export function isTimelineCrossThreadDisplay(value: unknown): value is TimelineCrossThreadDisplay {
  return value === 'bubble' || value === 'line' || value === 'fold';
}

export function isTimelineRoomMessageDisplay(value: unknown): value is TimelineRoomMessageDisplay {
  return value === 'line' || value === 'fold';
}

export function isTimelineMidTurnProseDisplay(value: unknown): value is TimelineMidTurnProseDisplay {
  return value === 'expose' || value === 'fold';
}

export function isTimelineSettledErrorsDisplay(value: unknown): value is TimelineSettledErrorsDisplay {
  return value === 'badge' || value === 'quiet';
}

export interface DesktopSettings {
  defaultPermissionMode: 'manual' | 'auto' | 'review' | 'yolo';
  defaultPlanMode: boolean;
  sendShortcut: SendShortcut;
  draftPersistence: boolean;
  defaultModel: string | undefined;
  defaultEffort: string | undefined;
  closeToTray: boolean;
  theme: ThemePreference;
  requestTimeoutSeconds: number;
  readingTimeoutSeconds: number;
  subagentPanelOpenMode: SubagentPanelOpenMode;
  defaultAppendTiming: DefaultAppendTiming;
  /** Fold runs of ≥3 consecutive pure reads into one summary line (off by default). */
  foldSteps: boolean;
  /** Display style for cross-thread and agent peer messages (`line` by default). */
  timelineCrossThread: TimelineCrossThreadDisplay;
  /** Display style for room / group-chat messages (`line` by default). */
  timelineRoomMessage: TimelineRoomMessageDisplay;
  /** Whether settled mid-turn assistant prose stays inline or folds in Process View (`expose` by default). */
  timelineMidTurnProse: TimelineMidTurnProseDisplay;
  /** Whether collapsed fold summaries highlight intermediate step failures in red (`badge` by default). */
  timelineSettledErrors: TimelineSettledErrorsDisplay;
  /** Keep steps in the active and just-finished turn expanded until the next turn starts (off by default). */
  timelineExpandActiveSteps: boolean;
  /**
   * Skip the /new worktree opt-in's confirmation dialog (its "don't ask
   * again"). Settings carries the way back to asking.
   */
  worktreeSkipConfirm: boolean;
  /** The session inspector (right rail) starts open on wide windows. */
  railOpenByDefault: boolean;
  /**
   * Offer the embedded terminal in the session menu while this device is in
   * phone mode (touch and narrow). Off by default: a phone keyboard has no
   * Ctrl, Tab or arrows. Ignored everywhere else, where the terminal is
   * always offered.
   */
  showTerminalOnPhone: boolean;
  motion: MotionPreference;
  proseFont: ProseFontPreference;
  /** Device-local interface zoom in percent (`100` is 1:1). */
  uiZoom: UiZoomPercent;
  /** Device-local conversation prose font size in CSS pixels (`14.5` is default). */
  proseFontSize: ProseFontSizePx;
  /** Device-local code & terminal font size in CSS pixels (`12.5` is default). */
  codeFontSize: CodeFontSizePx;
  /** Device-local conversation column measure (`standard` is default). */
  chatWidth: ChatWidthPreference;
  /**
   * Which kinds of away notifications this device shows. The master switch
   * is the desktop `notifications` preference (the native side reads it too);
   * these narrow it per kind.
   */
  awayNotifications: AwayNotificationKinds;
  /** Device-only learning progress, partitioned by home and connection, never portably synced. */
  featureDiscovery?: Readonly<Record<string, DiscoveryState>>;
}

/** Per-kind switches for notifications while the window is in the background. */
export interface AwayNotificationKinds {
  completed: boolean;
  failed: boolean;
  question: boolean;
  approval: boolean;
}

export const DEFAULT_AWAY_NOTIFICATION_KINDS: AwayNotificationKinds = {
  completed: true,
  failed: true,
  question: true,
  approval: true,
};

function readAwayNotificationKinds(value: unknown): AwayNotificationKinds {
  const record = typeof value === 'object' && value !== null ? value as Record<string, unknown> : {};
  const pick = (key: keyof AwayNotificationKinds) =>
    typeof record[key] === 'boolean' ? record[key] as boolean : DEFAULT_AWAY_NOTIFICATION_KINDS[key];
  return { completed: pick('completed'), failed: pick('failed'), question: pick('question'), approval: pick('approval') };
}

export type UpdateChannel = 'stable' | 'beta';
export type AutoUpdateMode = 'off' | 'notify' | 'install';

/**
 * What the updater still owes the next run. `skipped` holds the versions the
 * user chose not to hear about again on the channel they were offered on;
 * `snoozedUntil` is when "remind me later" runs out; `lastCheckedAt` is the
 * scheduler's cadence anchor, not a promise that anything was found.
 *
 * The native side stores this record whole: a field that is absent or `null`
 * is a field to clear, and a field that is absent from a *patch* is a field
 * the patch says nothing about. The two are different, which is why a write
 * builds the record field by field rather than merging into a snapshot.
 *
 * A skip belongs to the channel it was offered on, so a beta the user skipped
 * does not silence the stable build of the same version.
 */
export interface DesktopUpdateState {
  /** Versions the user skipped, per channel, oldest first. `null` clears. */
  skipped?: { readonly stable?: readonly string[] | null; readonly beta?: readonly string[] | null } | null;
  /** Epoch ms before which a known update stays quiet. `null` clears. */
  snoozedUntil?: number | null;
  /** Epoch ms of the last finished check, whether it found anything or not. `null` clears. */
  lastCheckedAt?: number | null;
}

export const DESKTOP_LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;
export type DesktopLogLevel = typeof DESKTOP_LOG_LEVELS[number];

export interface DesktopNativePrefs {
  notifications: boolean;
  closeToTray: boolean;
  /** UI locale mirrored to the native side (tray menu labels); frontend-owned. */
  locale?: string;
  updateChannel: UpdateChannel;
  autoUpdate: AutoUpdateMode;
  /**
   * Cross-run record of what the updater already offered and what the user
   * did about it. App scope, like the channel and the mode, because the version
   * being skipped is a property of this install rather than of a space.
   */
  updateState?: DesktopUpdateState;
  /** Backend verbosity; persisted per space and applied on the next owned backend launch. */
  logLevel?: DesktopLogLevel;
  compatibility: CompatibilitySettings;
  /**
   * How spaces open: one window that switches between them, or one window per
   * space. App-level (the main space's `desktop.json`), read at launch, so a
   * change applies the next time Kiki starts. The native side reads it as
   * `window_mode` and accepts either spelling on write.
   */
  windowMode: SpaceWindowMode;
}

export type CompatibilityHomeKind = 'kimi' | 'kiki' | 'custom';
export type SpaceWindowMode = 'switch' | 'windows';

export interface CompatibilitySettings {
  homeKind: CompatibilityHomeKind;
  customHome?: string;
}

export interface RestartRequirement {
  required: boolean;
  changedAt: string | undefined;
  fields: string[];
}

export interface ServerConnection {
  url: string;
  token: string;
}

export interface ServerFileSettings {
  subagent: {
    timeoutMs: number;
  };
  agents: {
    enabled: boolean;
  };
  builtinProductSkills: boolean;
}

export function configObjectOrEmpty(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null
    ? (value as Record<string, unknown>)
    : {};
}

/** Canonicalize config list projections without ever iterating a bare string. */
export function normalizeConfigStringList(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (typeof value === 'string') return [value];
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === 'string')) return [];
  return [...new Set(value)];
}

export function serverFileSettingsFromConfig(config: unknown): ServerFileSettings {
  const source = configObjectOrEmpty(config);
  const subagent = configObjectOrEmpty(source['subagent']);
  const agents = configObjectOrEmpty(source['agents']);
  return {
    subagent: {
      timeoutMs: typeof subagent['timeoutMs'] === 'number' ? subagent['timeoutMs'] : 7_200_000,
    },
    agents: {
      enabled: agents['enabled'] !== false,
    },
    builtinProductSkills: source['builtin_product_skills'] !== false,
  };
}

export function serverFileSettingsPatch(
  settings: ServerFileSettings,
  baseline?: ServerFileSettings,
): PatchConfigRequest {
  const subagent = {
    timeout_ms:
      baseline === undefined || settings.subagent.timeoutMs !== baseline.subagent.timeoutMs
        ? settings.subagent.timeoutMs
        : undefined,
  };
  const agents = {
    enabled:
      baseline === undefined || settings.agents.enabled !== baseline.agents.enabled
        ? settings.agents.enabled
        : undefined,
  };
  return {
    subagent: Object.values(subagent).some((value) => value !== undefined) ? subagent : undefined,
    agents: Object.values(agents).some((value) => value !== undefined) ? agents : undefined,
    builtin_product_skills:
      baseline === undefined || settings.builtinProductSkills !== baseline.builtinProductSkills
        ? settings.builtinProductSkills
        : undefined,
  };
}

export type ProviderWireType =
  | 'kimi'
  | 'openai'
  | 'openai_responses'
  | 'anthropic'
  | 'google-genai'
  | 'vertexai';

export const PROVIDER_WIRE_TYPES: readonly ProviderWireType[] = [
  'kimi',
  'openai',
  'openai_responses',
  'anthropic',
  'google-genai',
  'vertexai',
];

export type RequestIdentityPreset = NonNullable<RequestIdentityPolicyWire['preset']>;

/** `profile:<id>` selects a custom identity from the request-identity catalog. */
export type RequestIdentityChoice =
  | 'inherit'
  | 'custom_overrides'
  | RequestIdentityPreset
  | `profile:${string}`;

export const REQUEST_IDENTITY_CHOICES: readonly RequestIdentityChoice[] = [
  'inherit',
  'custom_overrides',
  'codex_compatible',
  'claude_code_compatible',
  'grok_build_compatible',
  'opencode_compatible',
  'kimi_code',
  'none',
];

export function requestIdentityProfileChoice(id: string): RequestIdentityChoice {
  return `profile:${id}`;
}

/** The custom profile id a choice selects, or undefined for inherit/presets/overrides-only. */
export function requestIdentityChoiceProfile(choice: RequestIdentityChoice): string | undefined {
  return choice.startsWith('profile:') ? choice.slice('profile:'.length) : undefined;
}

export interface RequestIdentityLayerDraft {
  requestIdentityChoice: RequestIdentityChoice;
  requestIdentityOverridesJson: string;
}

export type ImageConversionMode = NonNullable<ImagePolicyWire['convert_unsupported']>;

export interface ImagePolicyDraft {
  /** `null` leaves this leaf inherited; an explicit empty list is invalid. */
  imageAcceptedTypes: string[] | null;
  /** `null` inherits the enclosing provider/built-in conversion policy. */
  imageConvertUnsupported: ImageConversionMode | null;
}

export const KNOWN_IMAGE_MIME_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/bmp',
] as const;

/**
 * One editable local model row. `id` is the local alias (the config key a
 * session references) and `remoteId` the exact model name sent upstream; they
 * are independent, so a row keeps its identity whatever the alias looks like.
 * A row that does not exist on the server yet carries `id: ''` and is created
 * from `providerId/remoteId` on save.
 */
export interface ProviderModelDraft extends RequestIdentityLayerDraft, ImagePolicyDraft {
  id: string;
  remoteId: string;
  /** `0` means the stored model declares no context size yet. */
  maxContextSize: number;
  maxOutputSize?: number;
  /** Absolute positive integer tokens; omitted means inherit the existing compaction policy. */
  autoCompact?: number;
  /** Renewal strategy when the model reaches its compaction point; omitted inherits. */
  contextStrategy?: 'summarize' | 'auto' | 'fresh';
  /** Switch mode when leaving this concrete model; omitted inherits global rules/defaults. */
  switchMode?: ModelSwitchMode;
  displayName: string;
  /**
   * Canonical billing name for local cost and content-free usage export.
   * Empty keeps the current inference and does not change the remote id.
   */
  pricingModel?: string;
  capabilities: string[];
  supportEfforts: string[];
  defaultEffort?: string;
  behavior?: ModelBehaviorWire;
  nativeTools?: NativeToolsConfig;
  providerNativeTools?: NativeToolsConfig;
  effectiveNativeTools?: NativeToolsConfig;
  nativeToolSources?: NativeToolSources;
}

export interface ProviderDraft extends RequestIdentityLayerDraft, ImagePolicyDraft {
  id: string;
  type: ProviderWireType;
  nativeTools?: NativeToolsConfig;
  baseUrl: string;
  /**
   * The starred default row, as that row identified itself when it was
   * starred: its local alias for a stored model, its remote id for a row that
   * only exists in a not-yet-saved connection. Both save paths resolve it back
   * to the row (the create body wants the upstream half, the provider patch
   * the local alias).
   */
  defaultModel: string;
  apiKey: string;
  clearApiKey: boolean;
  models: ProviderModelDraft[];
}

export type SpacePortableDesktopSettings = Pick<DesktopSettings, 'theme' | 'proseFont' | 'defaultAppendTiming' | 'foldSteps' | 'worktreeSkipConfirm'>;
export interface SpacePortableSettingsBridge {
  read(): Partial<SpacePortableDesktopSettings>;
  write(patch: Partial<SpacePortableDesktopSettings>): void;
}
const PORTABLE_DESKTOP_KEYS: readonly (keyof SpacePortableDesktopSettings)[] = ['theme', 'proseFont', 'defaultAppendTiming', 'foldSteps', 'worktreeSkipConfirm'];
let portableSettingsBridge: SpacePortableSettingsBridge | undefined;
export function configureSpacePortableSettings(bridge?: SpacePortableSettingsBridge): void {
  portableSettingsBridge = bridge;
  publishSettings(readSettings());
}
export function refreshSpacePortableSettings(): void { publishSettings(readSettings()); }

const STORAGE_KEY = 'kiki.settings';
/** Space-scoped (§6.4): the session to reopen belongs to one space's list. */
const LAST_SESSION_KEY = 'kiki.lastSessionId';
const DESKTOP_PREFS_KEY = 'kiki.desktopPrefs';
/** Space-scoped (§6.4): a restart reminder is about the connected space's server. */
const RESTART_REQUIRED_KEY = 'kiki.restartRequired';

const DEFAULTS: DesktopSettings = {
  defaultPermissionMode: 'auto',
  defaultPlanMode: false,
  sendShortcut: 'enter',
  draftPersistence: true,
  defaultModel: undefined,
  defaultEffort: undefined,
  closeToTray: true,
  theme: 'system',
  requestTimeoutSeconds: DEFAULT_REQUEST_TIMEOUT_SECONDS,
  readingTimeoutSeconds: 0,
  subagentPanelOpenMode: 'tab',
  defaultAppendTiming: 'agent_idle',
  foldSteps: false,
  timelineCrossThread: DEFAULT_TIMELINE_CROSS_THREAD,
  timelineRoomMessage: DEFAULT_TIMELINE_ROOM_MESSAGE,
  timelineMidTurnProse: DEFAULT_TIMELINE_MID_TURN_PROSE,
  timelineSettledErrors: DEFAULT_TIMELINE_SETTLED_ERRORS,
  timelineExpandActiveSteps: DEFAULT_TIMELINE_EXPAND_ACTIVE_STEPS,
  worktreeSkipConfirm: false,
  railOpenByDefault: true,
  showTerminalOnPhone: false,
  motion: 'system',
  proseFont: 'sans',
  uiZoom: DEFAULT_UI_ZOOM,
  proseFontSize: DEFAULT_PROSE_FONT_SIZE,
  codeFontSize: DEFAULT_CODE_FONT_SIZE,
  chatWidth: DEFAULT_CHAT_WIDTH,
  awayNotifications: DEFAULT_AWAY_NOTIFICATION_KINDS,
};

export const DEFAULT_DESKTOP_SETTINGS: Readonly<DesktopSettings> = DEFAULTS;

const DESKTOP_PREFS_DEFAULTS: DesktopNativePrefs = {
  notifications: true,
  closeToTray: true,
  updateChannel: (import.meta as ImportMeta & { env?: Record<string, string | undefined> }).env?.['VITE_UPDATE_CHANNEL'] === 'beta' ? 'beta' : 'stable',
  autoUpdate: 'notify',
  logLevel: 'warn',
  compatibility: {
    homeKind: 'kimi',
    customHome: undefined,
  },
  windowMode: 'switch',
};

function readObject(
  key: string,
  storage: Pick<Storage, 'getItem'> = localStorage,
): Record<string, unknown> {
  try {
    const raw = storage.getItem(key);
    if (raw === null) return {};
    const parsed = JSON.parse(raw) as unknown;
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export function validateRequestTimeoutSeconds(value: number): ValidationIssue | null {
  return Number.isInteger(value)
    && value >= MIN_REQUEST_TIMEOUT_SECONDS
    && value <= MAX_REQUEST_TIMEOUT_SECONDS
    ? null
    : { key: 'val.requestTimeoutSeconds' };
}

export function validateReadingTimeoutSeconds(value: number): ValidationIssue | null {
  return Number.isSafeInteger(value) && value >= 0 && value * 1000 <= 2_147_483_647
    ? null : { key: 'val.readingTimeoutSeconds' };
}

export function readDeviceSettings(): DesktopSettings {
  return normalizeSettings(readObject(STORAGE_KEY));
}

export function readSettings(): DesktopSettings {
  return normalizeSettings({ ...readObject(STORAGE_KEY), ...portableSettingsBridge?.read() });
}

function normalizeSettings(stored: Partial<DesktopSettings>): DesktopSettings {
  const requestTimeoutSeconds = stored.requestTimeoutSeconds;
  return {
    ...DEFAULTS,
    ...stored,
    defaultPermissionMode: isPermissionMode(stored.defaultPermissionMode)
      ? stored.defaultPermissionMode
      : DEFAULTS.defaultPermissionMode,
    defaultPlanMode:
      typeof stored.defaultPlanMode === 'boolean'
        ? stored.defaultPlanMode
        : DEFAULTS.defaultPlanMode,
    sendShortcut:
      stored.sendShortcut === 'enter' || stored.sendShortcut === 'cmd-enter'
        ? stored.sendShortcut
        : DEFAULTS.sendShortcut,
    draftPersistence:
      typeof stored.draftPersistence === 'boolean'
        ? stored.draftPersistence
        : DEFAULTS.draftPersistence,
    defaultModel: typeof stored.defaultModel === 'string' && stored.defaultModel !== ''
      ? stored.defaultModel
      : undefined,
    defaultEffort: typeof stored.defaultEffort === 'string' && stored.defaultEffort !== ''
      ? stored.defaultEffort
      : undefined,
    closeToTray:
      typeof stored.closeToTray === 'boolean' ? stored.closeToTray : DEFAULTS.closeToTray,
    theme: isThemePreference(stored.theme) ? stored.theme : DEFAULTS.theme,
    requestTimeoutSeconds:
      requestTimeoutSeconds !== undefined
      && validateRequestTimeoutSeconds(requestTimeoutSeconds) === null
        ? requestTimeoutSeconds
        : DEFAULTS.requestTimeoutSeconds,
    readingTimeoutSeconds: stored.readingTimeoutSeconds !== undefined && validateReadingTimeoutSeconds(stored.readingTimeoutSeconds) === null
      ? stored.readingTimeoutSeconds : DEFAULTS.readingTimeoutSeconds,
    subagentPanelOpenMode:
      stored.subagentPanelOpenMode === 'fullscreen' ? 'fullscreen' : 'tab',
    defaultAppendTiming: isDefaultAppendTiming(stored.defaultAppendTiming)
      ? stored.defaultAppendTiming
      : DEFAULTS.defaultAppendTiming,
    foldSteps:
      typeof stored.foldSteps === 'boolean' ? stored.foldSteps : DEFAULTS.foldSteps,
    timelineCrossThread: isTimelineCrossThreadDisplay(stored.timelineCrossThread)
      ? stored.timelineCrossThread
      : DEFAULTS.timelineCrossThread,
    timelineRoomMessage: isTimelineRoomMessageDisplay(stored.timelineRoomMessage)
      ? stored.timelineRoomMessage
      : DEFAULTS.timelineRoomMessage,
    timelineMidTurnProse: isTimelineMidTurnProseDisplay(stored.timelineMidTurnProse)
      ? stored.timelineMidTurnProse
      : DEFAULTS.timelineMidTurnProse,
    timelineSettledErrors: isTimelineSettledErrorsDisplay(stored.timelineSettledErrors)
      ? stored.timelineSettledErrors
      : DEFAULTS.timelineSettledErrors,
    timelineExpandActiveSteps:
      typeof stored.timelineExpandActiveSteps === 'boolean'
        ? stored.timelineExpandActiveSteps
        : DEFAULTS.timelineExpandActiveSteps,
    worktreeSkipConfirm:
      typeof stored.worktreeSkipConfirm === 'boolean' ? stored.worktreeSkipConfirm : DEFAULTS.worktreeSkipConfirm,
    railOpenByDefault:
      typeof stored.railOpenByDefault === 'boolean' ? stored.railOpenByDefault : DEFAULTS.railOpenByDefault,
    showTerminalOnPhone:
      typeof stored.showTerminalOnPhone === 'boolean' ? stored.showTerminalOnPhone : DEFAULTS.showTerminalOnPhone,
    motion: isMotionPreference(stored.motion) ? stored.motion : DEFAULTS.motion,
    proseFont: stored.proseFont === 'serif' || stored.proseFont === 'sans' ? stored.proseFont : DEFAULTS.proseFont,
    uiZoom: normalizeUiZoom(stored.uiZoom),
    proseFontSize: normalizeProseFontSize(stored.proseFontSize),
    codeFontSize: normalizeCodeFontSize(stored.codeFontSize),
    chatWidth: normalizeChatWidth(stored.chatWidth),
    awayNotifications: readAwayNotificationKinds(stored.awayNotifications),
  };
}

// Local settings fan out through a tiny pub/sub so Composer / overlays react
// the moment Settings writes — a cached snapshot keeps useSyncExternalStore
// from looping on a fresh object per read. Cross-document writes arrive via
// the `storage` event (same-window setItem does not fire it).
const settingsListeners = new Set<() => void>();
let settingsSnapshotCache: DesktopSettings | undefined;
let storageListening = false;

function handleSettingsStorageEvent(event: StorageEvent): void {
  if (event.storageArea !== undefined && event.storageArea !== null) {
    try {
      if (event.storageArea !== localStorage) return;
    } catch {
      return;
    }
  }
  if (event.key !== null && event.key !== STORAGE_KEY) return;
  publishSettings(readSettings());
}

function attachSettingsStorageListener(): void {
  if (storageListening) return;
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
  window.addEventListener('storage', handleSettingsStorageEvent);
  storageListening = true;
}

function detachSettingsStorageListener(): void {
  if (!storageListening) return;
  if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
    window.removeEventListener('storage', handleSettingsStorageEvent);
  }
  storageListening = false;
}

export function subscribeSettings(listener: () => void): () => void {
  settingsListeners.add(listener);
  if (settingsListeners.size === 1) attachSettingsStorageListener();
  return () => {
    settingsListeners.delete(listener);
    if (settingsListeners.size === 0) detachSettingsStorageListener();
  };
}

export function settingsSnapshot(): DesktopSettings {
  settingsSnapshotCache ??= readSettings();
  return settingsSnapshotCache;
}

/** Stable SSR/server snapshot — never allocate a new object per read. */
export function settingsServerSnapshot(): DesktopSettings {
  return DEFAULTS;
}

function publishSettings(next: DesktopSettings): DesktopSettings {
  settingsSnapshotCache = next;
  for (const listener of settingsListeners) listener();
  return next;
}

export function writeSettings(patch: Partial<DesktopSettings>): void {
  const devicePatch = { ...patch };
  if (portableSettingsBridge !== undefined) {
    const portablePatch: Partial<SpacePortableDesktopSettings> = {};
    for (const key of PORTABLE_DESKTOP_KEYS) {
      if (Object.prototype.hasOwnProperty.call(patch, key)) Object.assign(portablePatch, { [key]: patch[key] });
      delete devicePatch[key];
    }
    if (Object.keys(portablePatch).length > 0) portableSettingsBridge.write(portablePatch);
  }
  const next = { ...readObject(STORAGE_KEY), ...devicePatch };
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Browser storage is a convenience; server-backed settings remain authoritative.
  }
  publishSettings(readSettings());
}

export type ComposerModelSource = 'server-default' | 'local-default' | 'session' | 'override';

/** Local default is never an implicit session override — only an explicit pick or nav hand-off. */
function presentModel(value: string | undefined): string | undefined {
  return value !== undefined && value !== '' ? value : undefined;
}

export function resolveSessionModelOverride(explicitModel: string | undefined): string | undefined {
  return presentModel(explicitModel);
}

export function resolveEffectiveModel(
  override: string | undefined,
  sessionModel: string | undefined,
  inheritedDefault: string | undefined,
): string | undefined {
  return presentModel(override) ?? presentModel(sessionModel) ?? presentModel(inheritedDefault);
}

export function resolveModelSource(
  override: string | undefined,
  sessionModel: string | undefined,
  localDefault?: string,
  serverDefault?: string,
): ComposerModelSource {
  if (presentModel(override) !== undefined) return 'override';
  if (presentModel(sessionModel) !== undefined) return 'session';
  // Server default outranks the local mirror (which is itself an echo of the
  // server field); the local value only shows when the server has none.
  if (presentModel(serverDefault) !== undefined) return 'server-default';
  if (presentModel(localDefault) !== undefined) return 'local-default';
  return 'server-default';
}

export interface ComposerKeyLike {
  readonly key: string;
  readonly shiftKey: boolean;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
}

/** True when the key event should send (or queue) according to the saved shortcut. */
export function isComposerSendKey(event: ComposerKeyLike, shortcut: SendShortcut): boolean {
  return composerEnterAction(event, shortcut) === 'send';
}

/**
 * What an Enter key press does in the composer:
 *   - `send`: send now when idle, queue behind the running turn when busy;
 *   - `send-now`: send into the running turn (steer); a plain send when idle;
 *   - `newline`: leave the key to the textarea;
 *   - `none`: not an Enter press, or an IME composition owns it.
 *
 * `enter` (default): Enter sends, ⌘/Ctrl+Enter sends now, Shift+Enter is a
 * new line. `cmd-enter`: Enter is a new line, ⌘/Ctrl+Enter sends,
 * ⌘/Ctrl+Shift+Enter sends now. An Enter that commits an IME candidate
 * (`isComposing`, or keyCode 229 on engines that drop the flag) never sends.
 */
export function composerEnterAction(
  event: ComposerKeyLike & { readonly isComposing?: boolean; readonly keyCode?: number; readonly altKey?: boolean },
  shortcut: SendShortcut,
): 'send' | 'send-now' | 'newline' | 'none' {
  if (event.key !== 'Enter') return 'none';
  if (event.isComposing === true || event.keyCode === 229) return 'none';
  if (event.altKey === true) return 'newline';
  const modified = event.metaKey || event.ctrlKey;
  if (shortcut === 'enter') {
    if (event.shiftKey) return 'newline';
    return modified ? 'send-now' : 'send';
  }
  if (!modified) return 'newline';
  return event.shiftKey ? 'send-now' : 'send';
}

export function readLastSessionId(): string | undefined {
  try {
    return spaceStorage.getItem(LAST_SESSION_KEY) ?? undefined;
  } catch {
    return undefined;
  }
}

export function writeLastSessionId(sessionId: string | undefined): void {
  try {
    if (sessionId === undefined) spaceStorage.removeItem(LAST_SESSION_KEY);
    else spaceStorage.setItem(LAST_SESSION_KEY, sessionId);
  } catch {
    // ignore
  }
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
  try {
    const event = typeof StorageEvent === 'function'
      ? new StorageEvent('storage', { key: spaceStorageKey(LAST_SESSION_KEY), newValue: sessionId ?? null })
      : new Event('storage');
    window.dispatchEvent(event);
  } catch {
    // ignore
  }
}

export function readDesktopPrefs(): DesktopNativePrefs {
  const stored = readObject(DESKTOP_PREFS_KEY) as Partial<DesktopNativePrefs>;
  const compatibility = stored.compatibility;
  const homeKind = compatibility?.homeKind;
  return {
    notifications:
      typeof stored.notifications === 'boolean'
        ? stored.notifications
        : DESKTOP_PREFS_DEFAULTS.notifications,
    closeToTray:
      typeof stored.closeToTray === 'boolean'
        ? stored.closeToTray
        : DESKTOP_PREFS_DEFAULTS.closeToTray,
    updateChannel:
      stored.updateChannel === 'stable' || stored.updateChannel === 'beta'
        ? stored.updateChannel
        : DESKTOP_PREFS_DEFAULTS.updateChannel,
    autoUpdate:
      stored.autoUpdate === 'off' || stored.autoUpdate === 'notify' || stored.autoUpdate === 'install'
        ? stored.autoUpdate
        : DESKTOP_PREFS_DEFAULTS.autoUpdate,
    updateState: parseDesktopUpdateState(stored.updateState),
    logLevel: DESKTOP_LOG_LEVELS.includes(stored.logLevel as DesktopLogLevel) ? stored.logLevel : 'warn',
    compatibility: {
      homeKind: homeKind === 'kimi' || homeKind === 'kiki' || homeKind === 'custom'
        ? homeKind
        : DESKTOP_PREFS_DEFAULTS.compatibility.homeKind,
      customHome:
        typeof compatibility?.customHome === 'string' && compatibility.customHome.trim() !== ''
          ? compatibility.customHome
          : undefined,
    },
    windowMode: parseSpaceWindowMode(stored.windowMode ?? (stored as { window_mode?: unknown }).window_mode),
  };
}

/** `read_desktop_prefs` returns the native `window_mode` spelling; the GUI stores `windowMode`. */
function parseSpaceWindowMode(value: unknown): SpaceWindowMode {
  return value === 'windows' || value === 'switch' ? value : DESKTOP_PREFS_DEFAULTS.windowMode;
}

/**
 * Only keep the update record when it is a real record; drop it rather than
 * trust a half-written one. `null` is the native side's "clear this field" and
 * reads back as absent, so a null never survives into the value the rest of the
 * app sees.
 */
function parseDesktopUpdateState(value: unknown): DesktopUpdateState | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const record = value as { skipped?: unknown; snoozedUntil?: unknown; lastCheckedAt?: unknown };
  const list = (input: unknown) =>
    Array.isArray(input) ? input.filter((entry): entry is string => typeof entry === 'string' && entry !== '') : undefined;
  const rawSkipped = typeof record.skipped === 'object' && record.skipped !== null ? record.skipped as { stable?: unknown; beta?: unknown } : undefined;
  const stable = rawSkipped === undefined ? undefined : list(rawSkipped.stable);
  const beta = rawSkipped === undefined ? undefined : list(rawSkipped.beta);
  const epoch = (input: unknown) =>
    typeof input === 'number' && Number.isFinite(input) && input >= 0 ? input : undefined;
  const skipped = stable === undefined && beta === undefined ? undefined : { stable, beta };
  const snoozedUntil = epoch(record.snoozedUntil);
  const lastCheckedAt = epoch(record.lastCheckedAt);
  if (skipped === undefined && snoozedUntil === undefined && lastCheckedAt === undefined) return undefined;
  return {
    skipped,
    snoozedUntil,
    lastCheckedAt,
  };
}

export function writeDesktopPrefs(prefs: Partial<DesktopNativePrefs>): void {
  const incoming = prefs as Partial<DesktopNativePrefs> & { window_mode?: unknown };
  const { window_mode: nativeWindowMode, ...rest } = incoming;
  // A key the caller left out means "unchanged", not "clear it". The boot sync
  // hands the native snapshot in whole, and the native side does not know every
  // frontend-owned key; spreading it verbatim would erase the ones it omits.
  const defined = Object.fromEntries(
    Object.entries(rest).filter(([, entry]) => entry !== undefined),
  ) as Partial<DesktopNativePrefs>;
  const next: DesktopNativePrefs = {
    ...readDesktopPrefs(),
    ...defined,
    ...(defined.windowMode === undefined && nativeWindowMode !== undefined ? { windowMode: parseSpaceWindowMode(nativeWindowMode) } : {}),
  };
  try {
    localStorage.setItem(DESKTOP_PREFS_KEY, JSON.stringify(next));
  } catch {
    // ignore
  }
}

export function readRestartRequirement(): RestartRequirement {
  const stored = readObject(RESTART_REQUIRED_KEY, spaceStorage);
  const fields = Array.isArray(stored['fields'])
    ? stored['fields'].filter((field): field is string => typeof field === 'string')
    : [];
  return {
    required: stored['required'] === true,
    changedAt: typeof stored['changedAt'] === 'string' ? stored['changedAt'] : undefined,
    fields,
  };
}

// The restart requirement is app-global chrome (a banner outside the settings
// tree renders it), so mutations fan out through a tiny pub/sub; the snapshot
// cache keeps `useSyncExternalStore` happy (a fresh object per read would loop).
const restartListeners = new Set<() => void>();
let restartSnapshotCache: RestartRequirement | undefined;
let restartSnapshotKey: string | undefined;

onDidChangeSpaceStorage(() => {
  restartSnapshotCache = undefined;
  restartSnapshotKey = undefined;
  for (const listener of restartListeners) listener();
});

export function subscribeRestartRequirement(listener: () => void): () => void {
  restartListeners.add(listener);
  return () => { restartListeners.delete(listener); };
}

export function restartRequirementSnapshot(): RestartRequirement {
  const currentKey = spaceStorageKey(RESTART_REQUIRED_KEY);
  if (restartSnapshotCache === undefined || restartSnapshotKey !== currentKey) {
    restartSnapshotCache = readRestartRequirement();
    restartSnapshotKey = currentKey;
  }
  return restartSnapshotCache;
}

function publishRestartRequirement(next: RestartRequirement): RestartRequirement {
  restartSnapshotCache = next;
  restartSnapshotKey = spaceStorageKey(RESTART_REQUIRED_KEY);
  for (const listener of restartListeners) listener();
  return next;
}

export function markRestartRequired(fields: readonly string[]): RestartRequirement {
  const current = readRestartRequirement();
  const next: RestartRequirement = {
    required: true,
    changedAt: new Date().toISOString(),
    fields: [...new Set([...current.fields, ...fields])],
  };
  try {
    spaceStorage.setItem(RESTART_REQUIRED_KEY, JSON.stringify(next));
  } catch {
    // The UI still keeps the returned in-memory state for this visit.
  }
  return publishRestartRequirement(next);
}

export function clearRestartRequirement(): RestartRequirement {
  const next: RestartRequirement = { required: false, changedAt: undefined, fields: [] };
  try {
    spaceStorage.removeItem(RESTART_REQUIRED_KEY);
  } catch {
    // ignore
  }
  return publishRestartRequirement(next);
}

// Browser users get a session-scoped acknowledgement instead of the permanent
// clear: hiding the reminder must not erase the pending requirement, which a
// later desktop restart (or reload) still needs to see. Memory-only, so a
// fresh app run shows the banner again until a real restart lands.
let restartAcknowledgedAt: string | undefined;

export function acknowledgeRestartRequirement(): void {
  restartAcknowledgedAt = restartRequirementSnapshot().changedAt;
  for (const listener of restartListeners) listener();
}

/** True when this app run already acknowledged the requirement's latest change. */
export function isRestartRequirementAcknowledged(requirement: RestartRequirement): boolean {
  return requirement.changedAt !== undefined && restartAcknowledgedAt === requirement.changedAt;
}

export function validateServerDefaults(permissionMode: string): ValidationIssue | null {
  return isPermissionMode(permissionMode) ? null : { key: 'val.permissionMode' };
}

export function validateExtraSkillDirs(value: string): ValidationIssue | null {
  const entries = value.split(/\r?\n/).map((entry) => entry.trim()).filter(Boolean);
  if (entries.some((entry) => entry.includes('\0'))) return { key: 'val.skillDirsNul' };
  return null;
}

/** Append native directory selections to the newline-delimited draft, deduped. */
export function appendExtraSkillDirs(value: string, selected: readonly string[]): string {
  const entries = value.split(/\r?\n/).map((entry) => entry.trim()).filter(Boolean);
  for (const path of selected.map((entry) => entry.trim()).filter(Boolean)) {
    if (!entries.includes(path)) entries.push(path);
  }
  return entries.join('\n');
}

export function parseExperimentalFlags(value: string): Record<string, boolean> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new LocalizedError({ key: 'val.flagsJson' });
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new LocalizedError({ key: 'val.flagsObject' });
  }
  const flags: Record<string, boolean> = {};
  for (const [name, enabled] of Object.entries(parsed)) {
    if (name.trim() === '') throw new LocalizedError({ key: 'val.flagNameEmpty' });
    if (typeof enabled !== 'boolean') {
      throw new LocalizedError({ key: 'val.flagBool', params: { name } });
    }
    flags[name] = enabled;
  }
  return flags;
}

export interface AdvancedServerConfigPatch {
  permission?: PatchConfigRequest['permission'];
  loop_control?: unknown;
  background?: unknown;
}

export function parseAdvancedServerConfig(value: string): AdvancedServerConfigPatch {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new LocalizedError({ key: 'val.advancedJson' });
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new LocalizedError({ key: 'val.advancedObject' });
  }
  const source = parsed as Record<string, unknown>;
  // Hooks left this editor in the batch-3 split: they only enter through the
  // Automation leaf's parseHooksJson, so a pasted `hooks` key is rejected as
  // an unsupported field like any other unknown domain.
  const allowed = new Set(['permission', 'loop_control', 'background']);
  const unknownKeys = Object.keys(source).filter((key) => !allowed.has(key));
  if (unknownKeys.length > 0) {
    throw new LocalizedError({ key: 'val.advancedUnknown', params: { fields: unknownKeys.join(', ') } });
  }
  if (Object.keys(source).length === 0) {
    throw new LocalizedError({ key: 'val.advancedEmpty' });
  }
  const permission = source['permission'] === undefined ? undefined
    : permissionConfigPatchSchema.safeParse(source['permission']);
  if (permission !== undefined && !permission.success) {
    throw new LocalizedError({ key: 'val.advancedObject' });
  }
  return {
    permission: permission?.data,
    loop_control: source['loop_control'],
    background: source['background'],
  };
}

export const HOOK_EVENTS = LEGACY_HOOK_EVENTS;
export type SettingsHook = LegacyHookConfig;

/** Validates the complete legacy or v2 config value without loading files or running hooks. */
export function hooksConfigPatch(hooks: unknown): { hooks: HooksConfig } {
  const result = hooksConfigSchema.safeParse(hooks);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new LocalizedError({ key: 'st.hooks.configInvalid', params: {
      field: issue?.path.join('.') || 'hooks', message: issue?.message ?? 'Invalid input',
    } });
  }
  return { hooks: result.data };
}

/** Parses both config shapes; use Array.isArray to choose the editor. */
export function parseHooksConfigJson(value: string): HooksConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new LocalizedError({ key: 'val.advancedJson' });
  }
  return hooksConfigPatch(parsed).hooks;
}

/** Legacy-only form adapter. Use parseHooksConfigJson for a full config editor. */
export function parseHooksJson(value: string): SettingsHook[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new LocalizedError({ key: 'val.advancedJson' });
  }
  if (!Array.isArray(parsed)) {
    throw new LocalizedError({ key: 'val.advancedHooks' });
  }
  for (const [index, value] of parsed.entries()) {
    const fail = (field: string): never => { throw new LocalizedError({ key: 'st.hooks.invalid', params: { rule: index + 1, field } }); };
    if (typeof value !== 'object' || value === null || Array.isArray(value)) fail('rule');
    const hook = value as Record<string, unknown>;
    const unknown = Object.keys(hook).find((key) => !['event', 'command', 'matcher', 'timeout'].includes(key));
    if (unknown !== undefined) fail(unknown);
    if (!HOOK_EVENTS.includes(hook['event'] as SettingsHook['event'])) fail('event');
    if (typeof hook['command'] !== 'string' || hook['command'].length === 0) fail('command');
    if (hook['matcher'] !== undefined) {
      if (typeof hook['matcher'] !== 'string') fail('matcher');
      try { void new RegExp(hook['matcher'] as string); } catch { fail('matcher'); }
    }
    if (hook['timeout'] !== undefined && (typeof hook['timeout'] !== 'number' || !Number.isInteger(hook['timeout']) || hook['timeout'] < 1 || hook['timeout'] > 600)) fail('timeout');
  }
  return parsed as SettingsHook[];
}

/**
 * Narrow MCP timeout patch for the MCP settings card (redesign §8.3): the
 * `replace_domains` scope stays `['mcp']` so saving timeouts never rewrites
 * the other engine domains. This is the only writer of the `mcp` domain.
 */
export function mcpTimeoutsPatch(startupTimeoutMs: string, toolTimeoutMs: string): KikiConfigPatch {
  const mcpMax = 2_147_483_647;
  return {
    mcp: {
      startup_timeout_ms: parseOptionalInteger(startupTimeoutMs, 'st.runtime.mcpStartupTimeout', 1, mcpMax),
      tool_timeout_ms: parseOptionalInteger(toolTimeoutMs, 'st.runtime.mcpToolTimeout', 1, mcpMax),
    },
    replace_domains: ['mcp'],
  };
}

/**
 * Narrow plugins-domain patch for the marketplace source field. An empty
 * draft clears the saved URL so the server stops fetching a remote catalog.
 */
export function marketplaceUrlPatch(url: string): KikiConfigPatch {
  const trimmed = url.trim();
  return {
    plugins: { marketplace_url: trimmed.length === 0 ? undefined : trimmed },
    replace_domains: ['plugins'],
  };
}

/** An empty model disables all AI title requests. */
export function sessionTitleModelPatch(model: string): KikiConfigPatch {
  const trimmed = model.trim();
  return {
    session_title: { model: trimmed.length === 0 ? null : trimmed },
  };
}

export const SESSION_TITLE_TRIGGERS: readonly SessionTitleTrigger[] = [
  'first_user_message', 'first_turn_completed', 'context_compacted',
];

export function sessionTitlePromptPatch(prompt: string | null): KikiConfigPatch {
  return { session_title: { prompt: prompt?.trim() ? prompt : null } };
}

/** Updates model and moments without changing the prompt; an empty trigger set disables automation. */
export function sessionTitleSettingsPatch(model: string, triggers: readonly SessionTitleTrigger[]): KikiConfigPatch {
  const patch = sessionTitleModelPatch(model);
  return { ...patch, session_title: { ...patch.session_title, triggers: [...new Set(triggers)] } };
}

export type TokenCountingStrategy = 'measured+estimated' | 'measured' | 'estimated';
export type PrintBackgroundMode = 'exit' | 'drain' | 'steer';

export interface RuntimeConfigDraft {
  cron: {
    debug: boolean;
    noJitter: boolean;
    noStale: boolean;
    disabled: boolean;
    manualTick: boolean;
    clock: string;
    pollIntervalMs: string;
  };
  threadCommunicationEnabled: boolean;
  tokenCountingStrategy: TokenCountingStrategy;
  agentsNotifyParent: boolean;
  workspaceIdleTtlMs: string;
  imageMaxEdgePx: string;
  imageReadByteBudget: string;
  task: {
    maxRunningTasks: string;
    keepAliveOnExit: boolean;
    bashAutoBackgroundOnTimeout: boolean;
    bashFileToolHints: boolean;
    bashTaskTimeoutS: string;
    killGracePeriodMs: string;
    printWaitCeilingS: string;
    printBackgroundMode: PrintBackgroundMode;
    printMaxTurns: string;
  };
  identityName: string;
  identitySlug: string;
  advertiseAsKimiCode: boolean;
  extraAgentDirs: string[];
  disabledNamedProfiles: string[];
  skipBuiltinProfileInstallation: string[];
  sessionTitleModel: string;
  sessionTitleTriggers: SessionTitleTrigger[];
}

function optionalNumberDraft(value: number | null | undefined): string {
  return value === null ? 'null' : value === undefined ? '' : String(value);
}

/**
 * Shared projection of the engine runtime config fields into editable drafts.
 * After the runtime-leaf split each owning card (task policy under Tasks,
 * resource limits under Advanced, thread/notify/token policy under Agent
 * communication, identity under Agents) reads the fields it edits and saves
 * through its own narrow patch helper; cron stays read-only display data.
 */
export function runtimeConfigDraftFromConfig(value: unknown): RuntimeConfigDraft {
  const config = configObjectOrEmpty(value) as unknown as KikiConfigResponse;
  const task = config.task;
  return {
    cron: {
      debug: config.cron?.debug ?? false,
      noJitter: config.cron?.noJitter ?? false,
      noStale: config.cron?.noStale ?? false,
      disabled: config.cron?.disabled ?? false,
      manualTick: config.cron?.manualTick ?? false,
      clock: config.cron?.clock ?? '',
      pollIntervalMs: optionalNumberDraft(config.cron?.pollIntervalMs),
    },
    threadCommunicationEnabled: config.thread_communication?.enabled ?? false,
    tokenCountingStrategy: config.token_counting?.strategy ?? 'measured+estimated',
    agentsNotifyParent: config.agents?.notify_parent !== false,
    workspaceIdleTtlMs: optionalNumberDraft(config.workspace_instance?.idleTtlMs ?? 300_000),
    imageMaxEdgePx: optionalNumberDraft(config.image?.maxEdgePx),
    imageReadByteBudget: optionalNumberDraft(config.image?.readByteBudget),
    task: {
      maxRunningTasks: optionalNumberDraft(task?.maxRunningTasks),
      keepAliveOnExit: task?.keepAliveOnExit ?? false,
      bashAutoBackgroundOnTimeout: task?.bashAutoBackgroundOnTimeout ?? true,
      bashFileToolHints: task?.bashFileToolHints ?? false,
      bashTaskTimeoutS: optionalNumberDraft(task?.bashTaskTimeoutS),
      killGracePeriodMs: optionalNumberDraft(task?.killGracePeriodMs),
      printWaitCeilingS: optionalNumberDraft(task?.printWaitCeilingS),
      printBackgroundMode: task?.printBackgroundMode ?? (task?.keepAliveOnExit === true ? 'drain' : 'steer'),
      printMaxTurns: optionalNumberDraft(task?.printMaxTurns),
    },
    identityName: config.identity?.name ?? '',
    identitySlug: config.identity?.slug ?? '',
    advertiseAsKimiCode: config.identity?.advertiseAsKimiCode ?? false,
    extraAgentDirs: normalizeConfigStringList(config.extra_agent_dirs),
    disabledNamedProfiles: normalizeConfigStringList(config.disabled_named_profiles),
    skipBuiltinProfileInstallation: normalizeConfigStringList(config.skip_builtin_profile_installation),
    sessionTitleModel: config.session_title?.model ?? '',
    sessionTitleTriggers: [...(config.session_title?.triggers ?? ['first_turn_completed'])],
  };
}

function parseOptionalInteger(
  value: string,
  field: I18nKey,
  minimum: number,
  maximum = Number.MAX_SAFE_INTEGER,
): number | undefined {
  const trimmed = value.trim();
  if (trimmed === '') return undefined;
  if (!/^\d+$/.test(trimmed)) {
    throw new LocalizedError({ key: minimum === 0 ? 'val.runtimeNonNegative' : 'val.runtimePositive', labelKeys: { field } });
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new LocalizedError({ key: minimum === 0 ? 'val.runtimeNonNegative' : 'val.runtimePositive', labelKeys: { field } });
  }
  return parsed;
}

function normalizeStringList(values: readonly string[]): string[] {
  return normalizeTags(values);
}

/**
 * The tasks leaf's background-task policy card (runtime split): only the
 * `task` domain, so a save can never roll back the resource-limit or
 * communication domains edited on other leaves from a stale draft. cron is
 * env-driven (KIKI_CRON_*) and intentionally never persisted — its card is
 * read-only, so no patch emits it.
 */
export function taskRuntimePatch(draft: RuntimeConfigDraft['task']): KikiConfigPatch {
  return {
    task: {
      max_running_tasks: parseOptionalInteger(draft.maxRunningTasks, 'st.taskPolicy.maxRunningTasks', 1),
      keep_alive_on_exit: draft.keepAliveOnExit,
      bash_auto_background_on_timeout: draft.bashAutoBackgroundOnTimeout,
      bash_file_tool_hints: draft.bashFileToolHints,
      bash_task_timeout_s: parseOptionalInteger(draft.bashTaskTimeoutS, 'st.taskPolicy.bashTimeout', 0),
      kill_grace_period_ms: parseOptionalInteger(draft.killGracePeriodMs, 'st.taskPolicy.killGrace', 0),
      print_wait_ceiling_s: parseOptionalInteger(draft.printWaitCeilingS, 'st.taskPolicy.printWait', 1),
      print_background_mode: draft.printBackgroundMode,
      print_max_turns: parseOptionalInteger(draft.printMaxTurns, 'st.taskPolicy.printTurns', 1),
    },
    replace_domains: ['task'],
  };
}

/** The advanced leaf's workspace/image resource ceilings (runtime split). */
export function resourceLimitPatch(
  draft: Pick<RuntimeConfigDraft, 'workspaceIdleTtlMs' | 'imageMaxEdgePx' | 'imageReadByteBudget'>,
): KikiConfigPatch {
  return {
    workspace_instance: {
      idle_ttl_ms: parseOptionalInteger(draft.workspaceIdleTtlMs, 'st.resourceLimits.workspaceIdle', 0),
    },
    image: {
      max_edge_px: parseOptionalInteger(draft.imageMaxEdgePx, 'st.resourceLimits.imageMaxEdge', 1),
      read_byte_budget: parseOptionalInteger(draft.imageReadByteBudget, 'st.resourceLimits.imageBudget', 1),
    },
    replace_domains: ['workspace_instance', 'image'],
  };
}

/** The communication leaf's thread communication patch. */
export function threadCommunicationPatch(enabled: boolean): KikiConfigPatch {
  return {
    thread_communication: { enabled },
    replace_domains: ['thread_communication'],
  };
}

/** Allow threads. `null` clears a hard-off back to the shipped allow bit. */
export function threadAllowPatch(enabled: boolean | null): KikiConfigPatch {
  return { thread_communication: { enabled } };
}

/** The communication leaf's token counting strategy patch. */
export function tokenCountingPatch(strategy: TokenCountingStrategy): KikiConfigPatch {
  return {
    token_counting: { strategy },
    replace_domains: ['token_counting'],
  };
}

/** The communication leaf's agent parent notification patch. */
export function agentNotifyParentPatch(notifyParent: boolean): KikiConfigPatch {
  return {
    agents: { notify_parent: notifyParent },
  };
}

/**
 * The agents leaf's identity and profile-loading card (runtime split): the
 * server-facing identity plus which agent-profile sources load at startup.
 * The mcp and tools domains are likewise absent here and above: the MCP
 * timeouts card (mcpTimeoutsPatch) and the automation leaf's tool policy card
 * (toolPolicyPatch) own them, so a save from any of these cards can never roll
 * back values edited on another leaf from a stale draft.
 */
export function agentIdentityPatch(
  draft: Pick<
    RuntimeConfigDraft,
    'identityName' | 'identitySlug' | 'advertiseAsKimiCode' | 'extraAgentDirs' | 'disabledNamedProfiles'
  >,
): KikiConfigPatch {
  return {
    identity: {
      name: draft.identityName.trim() || undefined,
      slug: draft.identitySlug.trim() || undefined,
      advertise_as_kimi_code: draft.advertiseAsKimiCode,
    },
    extra_agent_dirs: normalizeStringList(draft.extraAgentDirs),
    disabled_named_profiles: normalizeStringList(draft.disabledNamedProfiles),
    replace_domains: ['identity', 'extra_agent_dirs', 'disabled_named_profiles'],
  };
}

/** The automation leaf's tool-policy draft: enabled allowlist, disabled denylist, and restored platform-default-off tools. */
export interface ToolPolicyDraft {
  toolsEnabled: string[];
  toolsDisabled: string[];
  toolsRestored?: string[];
}

export function toolPolicyDraftFromConfig(value: unknown): ToolPolicyDraft {
  const config = configObjectOrEmpty(value) as unknown as KikiConfigResponse;
  const restored = normalizeConfigStringList(config.tools?.restored);
  return {
    toolsEnabled: normalizeConfigStringList(config.tools?.enabled),
    toolsDisabled: normalizeConfigStringList(config.tools?.disabled),
    toolsRestored: restored.length > 0 ? restored : undefined,
  };
}

/**
 * Narrow tool-policy patch (redesign §8.3): `replace_domains` stays
 * `['tools']` so saving the policy never rewrites the engine domains the
 * tasks/advanced/agents cards own.
 */
export function toolPolicyPatch(draft: ToolPolicyDraft): KikiConfigPatch {
  const restored = normalizeStringList(draft.toolsRestored ?? []);
  return {
    tools: {
      enabled: normalizeStringList(draft.toolsEnabled),
      disabled: normalizeStringList(draft.toolsDisabled),
      restored: restored.length > 0 ? restored : undefined,
    },
    replace_domains: ['tools'],
  };
}

export function toolPolicyValue(draft: ToolPolicyDraft, toolName: string): 'enabled' | 'disabled' | 'inherited' {
  if (draft.toolsDisabled.includes(toolName)) return 'disabled';
  if (draft.toolsEnabled.includes(toolName) || draft.toolsRestored?.includes(toolName) === true) return 'enabled';
  return 'inherited';
}

export function setToolPolicy(
  draft: ToolPolicyDraft,
  toolName: string,
  policy: 'enabled' | 'disabled' | 'inherited',
  mode: 'profile' | 'allowlist' = draft.toolsEnabled.length > 0 ? 'allowlist' : 'profile',
): ToolPolicyDraft {
  const enabled = draft.toolsEnabled.filter((name) => name !== toolName);
  const disabled = draft.toolsDisabled.filter((name) => name !== toolName);
  const restored = (draft.toolsRestored ?? []).filter((name) => name !== toolName);
  if (policy === 'enabled') {
    if (mode === 'allowlist') enabled.push(toolName);
    else restored.push(toolName);
  }
  if (policy === 'disabled') disabled.push(toolName);
  return {
    ...draft,
    toolsEnabled: enabled,
    toolsDisabled: disabled,
    toolsRestored: restored.length > 0 ? restored : undefined,
  };
}

export function validateDesktopConfigDraft(input: {
  subagentTimeoutMs: number;
}): ValidationIssue | null {
  if (!Number.isInteger(input.subagentTimeoutMs) || input.subagentTimeoutMs < 0) {
    return { key: 'val.timeoutWhole' };
  }
  if (input.subagentTimeoutMs > 86_400_000) {
    return { key: 'val.timeoutMax' };
  }
  return null;
}

export function requestIdentityLayerDraftFromPolicy(
  policy: RequestIdentityPolicyWire | undefined,
): RequestIdentityLayerDraft {
  return {
    requestIdentityChoice:
      policy?.preset
      ?? (policy?.profile === undefined ? undefined : requestIdentityProfileChoice(policy.profile))
      ?? (policy?.overrides === undefined ? 'inherit' : 'custom_overrides'),
    requestIdentityOverridesJson:
      policy?.overrides === undefined ? '' : JSON.stringify(policy.overrides, null, 2),
  };
}

export function requestIdentityPolicyFromDraft(
  draft: RequestIdentityLayerDraft,
): RequestIdentityPolicyWire | undefined {
  if (draft.requestIdentityChoice === 'inherit') return undefined;

  const trimmed = draft.requestIdentityOverridesJson.trim();
  if (draft.requestIdentityChoice === 'custom_overrides' && trimmed === '') {
    throw new LocalizedError({ key: 'val.requestIdentityOverridesRequired' });
  }

  let overrides: RequestIdentityPolicyWire['overrides'];
  if (trimmed !== '') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new LocalizedError({ key: 'val.requestIdentityJson' });
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new LocalizedError({ key: 'val.requestIdentityOverridesInvalid' });
    }
    overrides = parsed as RequestIdentityPolicyWire['overrides'];
  }

  const candidate = {
    preset: isRequestIdentityPreset(draft.requestIdentityChoice)
      ? draft.requestIdentityChoice
      : undefined,
    profile: requestIdentityChoiceProfile(draft.requestIdentityChoice),
    overrides,
  };
  const result = requestIdentityPolicySchema.safeParse(candidate);
  if (!result.success) {
    throw new LocalizedError({ key: 'val.requestIdentityOverridesInvalid' });
  }
  return result.data;
}

export function validateRequestIdentityLayerDraft(
  draft: RequestIdentityLayerDraft,
): ValidationIssue | null {
  try {
    requestIdentityPolicyFromDraft(draft);
    return null;
  } catch (error) {
    return error instanceof LocalizedError
      ? error.issue
      : { key: 'val.requestIdentityOverridesInvalid' };
  }
}

export function imagePolicyDraftFromWire(
  policy: ImagePolicyWire | undefined,
): ImagePolicyDraft {
  return {
    imageAcceptedTypes: policy?.accepted_types === undefined ? null : [...policy.accepted_types],
    imageConvertUnsupported: policy?.convert_unsupported ?? null,
  };
}

function parsedImageTypes(values: readonly string[]): NonNullable<ImagePolicyWire['accepted_types']> {
  const parsed: NonNullable<ImagePolicyWire['accepted_types']> = [];
  for (const value of normalizeTags(values)) {
    const result = imageMimeSchema.safeParse(value);
    if (!result.success) throw new LocalizedError({ key: 'val.imageMime', params: { mime: value } });
    if (!parsed.includes(result.data)) parsed.push(result.data);
  }
  return parsed;
}

export function imagePolicyFromDraft(draft: ImagePolicyDraft): ImagePolicyWire | undefined {
  if (draft.imageAcceptedTypes === null && draft.imageConvertUnsupported === null) return undefined;
  const acceptedTypes = draft.imageAcceptedTypes === null
    ? undefined
    : parsedImageTypes(draft.imageAcceptedTypes);
  if (acceptedTypes !== undefined && acceptedTypes.length === 0) {
    throw new LocalizedError({ key: 'val.imageAcceptedTypesEmpty' });
  }
  return {
    accepted_types: acceptedTypes,
    convert_unsupported: draft.imageConvertUnsupported ?? undefined,
  };
}

export function imagePolicyPatchFromDraft(
  draft: ImagePolicyDraft,
  baseline: ImagePolicyDraft,
): ImagePolicyPatch | null | undefined {
  const acceptedChanged = !nullableStringArraysEqual(
    draft.imageAcceptedTypes,
    baseline.imageAcceptedTypes,
  );
  const conversionChanged = draft.imageConvertUnsupported !== baseline.imageConvertUnsupported;
  if (!acceptedChanged && !conversionChanged) return undefined;
  if (draft.imageAcceptedTypes === null && draft.imageConvertUnsupported === null) return null;
  return {
    accepted_types: acceptedChanged
      ? (draft.imageAcceptedTypes === null ? null : parsedImageTypes(draft.imageAcceptedTypes))
      : undefined,
    convert_unsupported: conversionChanged ? draft.imageConvertUnsupported : undefined,
  };
}

export function validateImagePolicyDraft(
  draft: ImagePolicyDraft,
  inheritedAcceptedTypes?: readonly string[] | null,
): ValidationIssue | null {
  let authoredAccepted: readonly string[] | null = null;
  try {
    authoredAccepted = draft.imageAcceptedTypes === null
      ? null
      : parsedImageTypes(draft.imageAcceptedTypes);
  } catch (error) {
    return error instanceof LocalizedError ? error.issue : { key: 'val.imageMime', params: { mime: '' } };
  }
  if (authoredAccepted !== null && authoredAccepted.length === 0) {
    return { key: 'val.imageAcceptedTypesEmpty' };
  }
  const accepted = authoredAccepted ?? inheritedAcceptedTypes;
  if (accepted === undefined || accepted === null || draft.imageConvertUnsupported === null) return null;
  if (draft.imageConvertUnsupported === 'png' && !accepted.includes('image/png')) {
    return { key: 'val.imageConversionTarget', params: { mime: 'image/png' } };
  }
  if (draft.imageConvertUnsupported === 'jpeg' && !accepted.includes('image/jpeg')) {
    return { key: 'val.imageConversionTarget', params: { mime: 'image/jpeg' } };
  }
  if (
    draft.imageConvertUnsupported === 'auto'
    && !accepted.includes('image/png')
    && !accepted.includes('image/jpeg')
  ) {
    return { key: 'val.imageAutoTarget' };
  }
  return null;
}

/**
 * The capabilities a model gets when nothing has been decided yet.
 *
 * `thinking` and `tool_use` are what make a model usable through Kiki at all, so
 * a model the user has not configured about is assumed to have both. This is a
 * default, not a correction: it fills in only where nothing was ever stored, and
 * it never adds to or removes from a list the user (or discovery) actually set.
 * A model whose capabilities were explicitly configured to something narrower
 * keeps exactly that — including an empty list, which is a decision.
 */
export const DEFAULT_MODEL_CAPABILITIES = ['thinking', 'tool_use'] as const;

/**
 * The thinking levels a *new* model row starts with. Same rule as the default
 * capabilities above: it fills in only where nothing was ever stored, so a
 * model configured to a real set — including an explicitly empty one — keeps
 * exactly what it has. A session sends one effort, so these are the tiers the
 * picker offers, not two levels for one request. Ordered low to high, which is
 * the order the chip editor renders them in.
 */
export const DEFAULT_MODEL_SUPPORT_EFFORTS = ['low', 'high'] as const;

export function providerModelDraftFromCatalog(
  model: ModelCatalogItem | GetModelResponse,
): ProviderModelDraft {
  const configured = model.capabilities;
  return {
    id: model.id,
    remoteId: model.remote_id ?? '',
    maxContextSize: model.max_context_size ?? 0,
    maxOutputSize: 'max_output_size' in model ? model.max_output_size : undefined,
    autoCompact: model.auto_compact,
    contextStrategy: model.context_strategy,
    switchMode: model.switch_mode,
    displayName: model.display_name ?? '',
    pricingModel: model.pricing_model ?? '',
    capabilities: configured === undefined ? [...DEFAULT_MODEL_CAPABILITIES] : [...configured],
    supportEfforts: [...(model.support_efforts ?? [])],
    defaultEffort: model.default_effort,
    behavior: model.behavior,
    nativeTools: model.native_tools === undefined ? undefined : structuredClone(model.native_tools),
    providerNativeTools: 'provider_native_tools' in model && model.provider_native_tools !== undefined
      ? structuredClone(model.provider_native_tools)
      : undefined,
    effectiveNativeTools: model.effective_native_tools === undefined ? undefined : structuredClone(model.effective_native_tools),
    nativeToolSources: model.native_tool_sources === undefined ? undefined : structuredClone(model.native_tool_sources),
    ...requestIdentityLayerDraftFromPolicy(model.request_identity),
    ...imagePolicyDraftFromWire(model.images),
  };
}

export function providerDraftFromCatalog(
  provider: ProviderCatalogItem,
  models: readonly ModelCatalogItem[],
): ProviderDraft | null {
  if (!isProviderWireType(provider.type)) return null;
  const providerModels = models
    .filter((model) => model.provider_id === provider.id)
    .map(providerModelDraftFromCatalog);
  return {
    id: provider.id,
    type: provider.type,
    nativeTools: provider.native_tools === undefined ? undefined : structuredClone(provider.native_tools),
    baseUrl: provider.base_url ?? '',
    defaultModel: provider.default_model ?? '',
    apiKey: provider.api_key ?? '',
    clearApiKey: false,
    ...requestIdentityLayerDraftFromPolicy(provider.request_identity),
    ...imagePolicyDraftFromWire(provider.images),
    models: providerModels,
  };
}

/**
 * The row the starred default points at: its local alias when the row is
 * stored, its remote id for a row of a not-yet-saved connection.
 */
export function providerDefaultRow(draft: ProviderDraft): ProviderModelDraft | undefined {
  return (
    draft.models.find((model) => model.id !== '' && model.id === draft.defaultModel)
    ?? draft.models.find((model) => model.remoteId === draft.defaultModel)
  );
}

function requestIdentityDraftChanged(
  draft: RequestIdentityLayerDraft,
  baseline: RequestIdentityLayerDraft | undefined,
): boolean {
  return baseline === undefined
    || draft.requestIdentityChoice !== baseline.requestIdentityChoice
    || draft.requestIdentityOverridesJson !== baseline.requestIdentityOverridesJson;
}

/** Validate creation in full, or only authored fields when saving a sparse patch. */
export function validateProviderDraft(
  draft: ProviderDraft,
  baseline?: ProviderDraft,
): ValidationIssue | null {
  if ((baseline === undefined || draft.type !== baseline.type) && !isProviderWireType(draft.type)) {
    return { key: 'val.providerProtocol' };
  }
  if (requestIdentityDraftChanged(draft, baseline)) {
    const issue = validateRequestIdentityLayerDraft(draft);
    if (issue !== null) return issue;
  }
  if (baseline === undefined || !imagePolicyDraftsEqual(draft, baseline)) {
    const issue = validateImagePolicyDraft(draft);
    if (issue !== null) return issue;
  }
  if (draft.baseUrl !== '' && (baseline === undefined || draft.baseUrl !== baseline.baseUrl)) {
    let url: URL;
    try {
      url = new URL(draft.baseUrl);
    } catch {
      return { key: 'val.baseUrlAbsolute' };
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return { key: 'val.baseUrlHttp' };
    }
    if (draft.baseUrl.includes('${')) {
      return { key: 'val.baseUrlEnv' };
    }
  }
  if (!draft.clearApiKey && (draft.apiKey.includes('\n') || draft.apiKey.includes('\r'))) {
    return { key: 'val.apiKeyLineBreaks' };
  }
  const seen = new Set<string>();
  for (const model of draft.models) {
    const label = model.id || model.remoteId || '(unnamed)';
    const stored = model.id !== '';
    const previous = stored ? baseline?.models.find((row) => row.id === model.id) : undefined;
    if ((previous === undefined || model.remoteId !== previous.remoteId) && model.remoteId.trim() === '') {
      return { key: 'val.modelIdEmpty' };
    }
    const unconfiguredSize = model.maxContextSize === 0;
    if (
      (previous === undefined || model.maxContextSize !== previous.maxContextSize)
      && (!stored || !unconfiguredSize)
      && (!Number.isInteger(model.maxContextSize) || model.maxContextSize < 1)
    ) {
      return { key: 'val.modelContextSize', params: { model: label } };
    }
    if (requestIdentityDraftChanged(model, previous)) {
      const issue = validateRequestIdentityLayerDraft(model);
      if (issue !== null) return { key: 'val.modelRequestIdentity', params: { model: label } };
    }
    if (previous === undefined || !imagePolicyDraftsEqual(model, previous)) {
      const issue = validateImagePolicyDraft(model, draft.imageAcceptedTypes);
      if (issue !== null) return issue;
    }
    const key = stored ? model.id : `${draft.id}/${model.remoteId}`;
    if (seen.has(key)) return { key: 'val.modelDuplicate', params: { model: label } };
    seen.add(key);
  }
  if (
    (baseline === undefined || draft.defaultModel !== baseline.defaultModel)
    && draft.defaultModel !== '' && providerDefaultRow(draft) === undefined
  ) {
    return { key: 'val.defaultModelInModels' };
  }
  return null;
}

export function validateNewProviderDraft(draft: ProviderDraft): ValidationIssue | null {
  if (!providerIdSchema.safeParse(draft.id).success) return { key: 'val.providerId' };
  return validateProviderDraft(draft);
}

// ---- provider templates, chip editing, dirty tracking ----

export interface ProviderTemplate {
  readonly type: ProviderWireType;
  /** Brand label — wire values stay English in both locales. */
  readonly label: string;
  readonly baseUrl: string;
  readonly defaultContextSize: number;
}

/** First-wizard-step cards; `providerTemplateFor` covers the other wire types. */
export const PROVIDER_TEMPLATES: readonly ProviderTemplate[] = [
  { type: 'kimi', label: 'Kimi', baseUrl: 'https://api.moonshot.ai/v1', defaultContextSize: 131072 },
  { type: 'openai', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', defaultContextSize: 128000 },
  { type: 'anthropic', label: 'Anthropic', baseUrl: 'https://api.anthropic.com/v1', defaultContextSize: 200000 },
];

export function providerTemplateFor(type: ProviderWireType): ProviderTemplate {
  return PROVIDER_TEMPLATES.find((template) => template.type === type) ?? {
    type,
    label: type,
    baseUrl: '',
    defaultContextSize: 128000,
  };
}

/** Known enum chips; the chip editor also accepts free-form custom values.
 *  Capability names mirror the engine vocabulary (kosong model inspection):
 *  offering names the runtime never reads only produces dead metadata. */
export const KNOWN_CAPABILITIES = [
  'thinking',
  'always_thinking',
  'tool_use',
  'image_in',
  'video_in',
  'audio_in',
  'dynamically_loaded_tools',
] as const;
export const KNOWN_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'] as const;

/** Trim, drop empties, dedupe — the chip editor's canonical output. */
export function normalizeTags(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    const trimmed = value.trim();
    if (trimmed === '' || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

function stringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function nullableStringArraysEqual(
  a: readonly string[] | null,
  b: readonly string[] | null,
): boolean {
  return a === null || b === null ? a === b : stringArraysEqual(a, b);
}

function imagePolicyDraftsEqual(a: ImagePolicyDraft, b: ImagePolicyDraft): boolean {
  return nullableStringArraysEqual(a.imageAcceptedTypes, b.imageAcceptedTypes)
    && a.imageConvertUnsupported === b.imageConvertUnsupported;
}

export function providerModelDraftsEqual(
  model: ProviderModelDraft,
  other: ProviderModelDraft,
): boolean {
  return model.id === other.id
    && model.remoteId === other.remoteId
    && model.maxContextSize === other.maxContextSize
    && model.maxOutputSize === other.maxOutputSize
    && model.defaultEffort === other.defaultEffort
    && model.autoCompact === other.autoCompact
    && model.contextStrategy === other.contextStrategy
    && model.switchMode === other.switchMode
    && model.displayName === other.displayName
    && (model.pricingModel ?? '') === (other.pricingModel ?? '')
    && JSON.stringify(model.behavior) === JSON.stringify(other.behavior)
    && jsonValuesEqual(model.nativeTools, other.nativeTools)
    && model.requestIdentityChoice === other.requestIdentityChoice
    && model.requestIdentityOverridesJson === other.requestIdentityOverridesJson
    && imagePolicyDraftsEqual(model, other)
    && stringArraysEqual(model.capabilities, other.capabilities)
    && stringArraysEqual(model.supportEfforts, other.supportEfforts);
}

/** Deep field equality for "unsaved changes" badges and leave-section guards. */
export function providerDraftsEqual(a: ProviderDraft, b: ProviderDraft): boolean {
  if (a.id !== b.id || a.type !== b.type || a.baseUrl !== b.baseUrl) return false;
  if (a.defaultModel !== b.defaultModel || a.apiKey !== b.apiKey) return false;
  if (a.clearApiKey !== b.clearApiKey) return false;
  if (!jsonValuesEqual(a.nativeTools, b.nativeTools)) return false;
  if (a.requestIdentityChoice !== b.requestIdentityChoice) return false;
  if (a.requestIdentityOverridesJson !== b.requestIdentityOverridesJson) return false;
  if (!imagePolicyDraftsEqual(a, b)) return false;
  if (a.models.length !== b.models.length) return false;
  return a.models.every((model, index) => {
    const other = b.models[index];
    return other !== undefined && providerModelDraftsEqual(model, other);
  });
}

export function isProviderDraftDirty(draft: ProviderDraft, initial: ProviderDraft): boolean {
  return !providerDraftsEqual(draft, initial);
}

// ---- draft ⇄ wire mapping (the one place a form becomes a request body) ----

/**
 * Wire body for creating a connection (`POST /providers`). The request
 * identity is omitted when the draft inherits it, so the server keeps the
 * authored layer absent rather than recording an explicit null. The server
 * writes each listed model as the `${id}/${remote_id}` alias; `default_model`
 * names the upstream half of the starred row, which is what the create
 * contract expects.
 */
function keptDefaultEffort(model: Pick<ProviderModelDraft, 'defaultEffort' | 'supportEfforts'>): string | undefined {
  const effort = model.defaultEffort;
  return effort !== undefined && (model.supportEfforts.length === 0 || model.supportEfforts.includes(effort)) ? effort : undefined;
}

export function providerCreateBody(draft: ProviderDraft): CreateProviderRequest {
  const requestIdentity = requestIdentityPolicyFromDraft(draft);
  const images = imagePolicyFromDraft(draft);
  const defaultRow = providerDefaultRow(draft);
  return {
    id: draft.id,
    type: draft.type,
    api_key: draft.clearApiKey ? '' : draft.apiKey || undefined,
    base_url: draft.baseUrl.trim() || undefined,
    default_model: defaultRow?.remoteId,
    request_identity: requestIdentity,
    images,
    native_tools: draft.nativeTools === undefined ? undefined : structuredClone(draft.nativeTools),
    models: draft.models.map((model) => {
      const modelIdentity = requestIdentityPolicyFromDraft(model);
      const modelImages = imagePolicyFromDraft(model);
      return {
        remote_id: model.remoteId,
        max_context_size: model.maxContextSize > 0 ? model.maxContextSize : undefined,
        max_output_size: model.maxOutputSize,
        auto_compact: model.autoCompact,
        context_strategy: model.contextStrategy,
        switch_mode: model.switchMode,
        display_name: model.displayName || undefined,
        capabilities: model.capabilities.length > 0 ? [...model.capabilities] : undefined,
        support_efforts: model.supportEfforts.length > 0 ? [...model.supportEfforts] : undefined,
        default_effort: keptDefaultEffort(model),
        request_identity: modelIdentity,
        behavior: model.behavior,
        images: modelImages,
        native_tools: model.nativeTools === undefined ? undefined : structuredClone(model.nativeTools),
      };
    }),
  };
}

function jsonValuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length
      && a.every((item, index) => jsonValuesEqual(item, b[index]));
  }
  const aRecord = a as Record<string, unknown>;
  const bRecord = b as Record<string, unknown>;
  const aKeys = Object.keys(aRecord).filter((key) => aRecord[key] !== undefined);
  const bKeys = Object.keys(bRecord).filter((key) => bRecord[key] !== undefined);
  return aKeys.length === bKeys.length
    && aKeys.every((key) => Object.hasOwn(bRecord, key) && jsonValuesEqual(aRecord[key], bRecord[key]));
}

function nativeToolsPatchFromDraft(
  draft: NativeToolsConfig | undefined,
  baseline: NativeToolsConfig | undefined,
): NativeToolsPatch | null | undefined {
  const hasSlot = (value: NativeToolsConfig | undefined): boolean =>
    value?.openai_responses !== undefined
    || value?.anthropic !== undefined
    || value?.['google-genai'] !== undefined
    || value?.replay_scope_headers !== undefined
    || value?.max_pause_turns !== undefined
    || value?.summary_limits !== undefined;
  if (!hasSlot(draft)) return hasSlot(baseline) ? null : undefined;

  const patch: NativeToolsPatch = {};
  const diffSlot = (slot: 'openai_responses' | 'anthropic' | 'google-genai'): void => {
    const nextValue = draft?.[slot];
    const prevValue = baseline?.[slot];
    if (nextValue === undefined) {
      if (prevValue !== undefined) patch[slot] = null;
    } else if (!jsonValuesEqual(nextValue, prevValue)) {
      patch[slot] = structuredClone(nextValue);
    }
  };
  diffSlot('openai_responses');
  diffSlot('anthropic');
  diffSlot('google-genai');
  const nextScope = draft?.replay_scope_headers;
  const prevScope = baseline?.replay_scope_headers;
  if (nextScope === undefined) {
    if (prevScope !== undefined) patch.replay_scope_headers = null;
  } else if (!jsonValuesEqual(nextScope, prevScope)) {
    patch.replay_scope_headers = [...nextScope];
  }
  const nextMaxPause = draft?.max_pause_turns;
  const prevMaxPause = baseline?.max_pause_turns;
  if (nextMaxPause === undefined) {
    if (prevMaxPause !== undefined) patch.max_pause_turns = null;
  } else if (nextMaxPause !== prevMaxPause) {
    patch.max_pause_turns = nextMaxPause;
  }
  const nextSummaryLimits = draft?.summary_limits;
  const prevSummaryLimits = baseline?.summary_limits;
  if (nextSummaryLimits === undefined) {
    if (prevSummaryLimits !== undefined) patch.summary_limits = null;
  } else if (!jsonValuesEqual(nextSummaryLimits, prevSummaryLimits)) {
    patch.summary_limits = structuredClone(nextSummaryLimits);
  }
  return Object.keys(patch).length === 0 ? undefined : patch;
}

/**
 * Sparse connection patch: only the fields the user actually changed leave
 * this function, so saving a connection can no longer rewrite (or drop) the
 * models it does not mention. `null` clears, absent keeps. Returns `null` when
 * nothing changed.
 */
export function providerPatchBody(
  draft: ProviderDraft,
  baseline: ProviderDraft,
): PatchProviderRequest | null {
  const patch: PatchProviderRequest = {};
  if (draft.type !== baseline.type) patch.type = draft.type;
  if (draft.baseUrl !== baseline.baseUrl) patch.base_url = draft.baseUrl.trim() || null;
  if (draft.defaultModel !== baseline.defaultModel) {
    patch.default_model = providerDefaultRow(draft)?.id || null;
  }
  if (
    draft.requestIdentityChoice !== baseline.requestIdentityChoice
    || draft.requestIdentityOverridesJson !== baseline.requestIdentityOverridesJson
  ) {
    patch.request_identity = requestIdentityPolicyFromDraft(draft) ?? null;
  }
  const imagePatch = imagePolicyPatchFromDraft(draft, baseline);
  if (imagePatch !== undefined) patch.images = imagePatch;
  const nativeToolsPatch = nativeToolsPatchFromDraft(draft.nativeTools, baseline.nativeTools);
  if (nativeToolsPatch !== undefined) patch.native_tools = nativeToolsPatch;
  if (draft.clearApiKey) {
    patch.api_key = '';
  } else if (draft.apiKey !== baseline.apiKey) {
    patch.api_key = draft.apiKey;
  }
  return Object.keys(patch).length === 0 ? null : patch;
}

/** Sparse local-model patch for one stored row; `null` when nothing changed. */
export function modelPatchBody(
  draft: ProviderModelDraft,
  baseline: ProviderModelDraft,
): PatchModelRequest | null {
  const patch: PatchModelRequest = {};
  if (draft.remoteId !== baseline.remoteId && draft.remoteId.trim() !== '') {
    patch.remote_id = draft.remoteId.trim();
  }
  if (draft.displayName !== baseline.displayName) {
    patch.display_name = draft.displayName.trim() || null;
  }
  const nextPricing = (draft.pricingModel ?? '').trim();
  const previousPricing = (baseline.pricingModel ?? '').trim();
  if (nextPricing !== previousPricing) patch.pricing_model = nextPricing === '' ? null : nextPricing;
  if (draft.maxContextSize !== baseline.maxContextSize) {
    patch.max_context_size = draft.maxContextSize > 0 ? draft.maxContextSize : null;
  }
  if (draft.maxOutputSize !== baseline.maxOutputSize) patch.max_output_size = draft.maxOutputSize ?? null;
  if (draft.defaultEffort !== baseline.defaultEffort) patch.default_effort = draft.defaultEffort ?? null;
  if (draft.autoCompact !== baseline.autoCompact) {
    patch.auto_compact = draft.autoCompact ?? null;
  }
  if (draft.contextStrategy !== baseline.contextStrategy) {
    patch.context_strategy = draft.contextStrategy ?? null;
  }
  if (draft.switchMode !== baseline.switchMode) {
    patch.switch_mode = draft.switchMode ?? null;
  }
  if (!stringArraysEqual(draft.capabilities, baseline.capabilities)) {
    patch.capabilities = [...draft.capabilities];
  }
  if (!stringArraysEqual(draft.supportEfforts, baseline.supportEfforts)) {
    patch.support_efforts = [...draft.supportEfforts];
  }
  if (
    draft.requestIdentityChoice !== baseline.requestIdentityChoice
    || draft.requestIdentityOverridesJson !== baseline.requestIdentityOverridesJson
  ) {
    patch.request_identity = requestIdentityPolicyFromDraft(draft) ?? null;
  }
  const imagePatch = imagePolicyPatchFromDraft(draft, baseline);
  if (imagePatch !== undefined) patch.images = imagePatch;
  const behaviorPatch = questionGuardModelPatch(questionGuardDraftFromBehavior(draft.behavior), questionGuardDraftFromBehavior(baseline.behavior));
  if (behaviorPatch !== undefined) patch.behavior = behaviorPatch;
  const nativeToolsPatch = nativeToolsPatchFromDraft(draft.nativeTools, baseline.nativeTools);
  if (nativeToolsPatch !== undefined) patch.native_tools = nativeToolsPatch;
  return Object.keys(patch).length === 0 ? null : patch;
}

/** Wire body for creating one local model row (`POST /models`). */
export function modelCreateBody(
  providerId: string,
  row: ProviderModelDraft,
): CreateModelRequest {
  const requestIdentity = requestIdentityPolicyFromDraft(row);
  const images = imagePolicyFromDraft(row);
  return {
    id: row.id !== '' && row.id !== `${providerId}/${row.remoteId}` ? row.id : undefined,
    provider_id: providerId,
    remote_id: row.remoteId.trim(),
    display_name: row.displayName.trim() || undefined,
    pricing_model: row.pricingModel?.trim() || undefined,
    max_context_size: row.maxContextSize > 0 ? row.maxContextSize : undefined,
    max_output_size: row.maxOutputSize,
    auto_compact: row.autoCompact,
    context_strategy: row.contextStrategy,
    switch_mode: row.switchMode,
    capabilities: row.capabilities.length > 0 ? [...row.capabilities] : undefined,
    support_efforts: row.supportEfforts.length > 0 ? [...row.supportEfforts] : undefined,
    default_effort: keptDefaultEffort(row),
    behavior: row.behavior,
    request_identity: requestIdentity,
    images,
    native_tools: row.nativeTools === undefined ? undefined : structuredClone(row.nativeTools),
  };
}

// ---- remote /models probe ("test connection and pull models") ----

export interface RemoteModelsProbe {
  readonly type: ProviderWireType;
  readonly baseUrl: string;
  readonly apiKey: string;
}

/** Every supported wire family lists models at `{baseUrl}/models`. */
export function remoteModelsUrl(baseUrl: string): string {
  return `${baseUrl.trim().replace(/\/+$/, '')}/models`;
}

export function remoteModelsHeaders(type: ProviderWireType, apiKey: string): Record<string, string> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  const key = apiKey.trim();
  if (/[\u0000-\u001F\u007F]/.test(key)) throw new LocalizedError({ key: 'val.apiKeyLineBreaks' });
  if (type === 'anthropic') {
    if (key !== '') headers['x-api-key'] = key;
    headers['anthropic-version'] = '2023-06-01';
  } else if (key !== '') {
    headers['Authorization'] = `Bearer ${key}`;
  }
  return headers;
}

function idFromEntry(entry: unknown, keys: readonly string[]): string {
  if (typeof entry === 'string') return entry;
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return '';
  const record = entry as Record<string, unknown>;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string') return value;
  }
  return '';
}

/**
 * Parse a `/models` reply across the wire families into a clean id list:
 * openai-style `{data: [{id}]}`, anthropic `{data: [{id, display_name}]}`,
 * google-genai `{models: [{name: 'models/<id>'}]}` (prefix stripped).
 */
export function parseRemoteModels(payload: unknown): string[] {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    throw new LocalizedError({ key: 'val.remoteModelsShape' });
  }
  const record = payload as Record<string, unknown>;
  if (Array.isArray(record['data'])) {
    return normalizeTags(record['data'].map((entry) => idFromEntry(entry, ['id', 'name'])));
  }
  if (Array.isArray(record['models'])) {
    return normalizeTags(
      record['models'].map((entry) => {
        const raw = idFromEntry(entry, ['name', 'id']);
        return raw.startsWith('models/') ? raw.slice('models/'.length) : raw;
      }),
    );
  }
  throw new LocalizedError({ key: 'val.remoteModelsShape' });
}

/**
 * Probe the provider's `/models` with the draft's baseUrl + key. Filled
 * context sizes fall back to the protocol default; display names and
 * capabilities stay blank for the user to refine. Throws LocalizedError for
 * client-side problems, a plain Error with the HTTP status upstream ones.
 */
export async function fetchRemoteModels(probe: RemoteModelsProbe): Promise<ProviderModelDraft[]> {
  const baseUrl = probe.baseUrl.trim();
  if (baseUrl === '') throw new LocalizedError({ key: 'val.baseUrlRequired' });
  let url: URL;
  try {
    url = new URL(remoteModelsUrl(baseUrl));
  } catch {
    throw new LocalizedError({ key: 'val.baseUrlAbsolute' });
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new LocalizedError({ key: 'val.baseUrlHttp' });
  }

  const headers = remoteModelsHeaders(probe.type, probe.apiKey);
  const controller = new AbortController();
  const timeout = setTimeout(() => { controller.abort(); }, 15_000);
  let payload: unknown;
  try {
    const response = await fetch(url, { headers, signal: controller.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    try { payload = await response.json(); }
    catch { throw new LocalizedError({ key: 'val.remoteModelsShape' }); }
  } catch (error) {
    if (error instanceof LocalizedError) throw error;
    const status = error instanceof Error ? /^HTTP (\d+)$/.exec(error.message)?.[1] : undefined;
    if (status !== undefined) {
      throw new Error(
        status === '401' || status === '403'
          ? `Model probe credentials were rejected (HTTP ${status}).`
          : status === '404'
            ? 'Model probe endpoint was not found (HTTP 404).'
            : `Model probe request failed (HTTP ${status}).`,
        { cause: error },
      );
    }
    const timedOut = controller.signal.aborted || (error instanceof Error && error.name === 'AbortError');
    const safeCause = new Error(timedOut ? 'Request timed out.' : 'Fetch failed (network or browser CORS).');
    safeCause.name = timedOut ? 'AbortError' : error instanceof TypeError ? 'TypeError' : 'NetworkError';
    // oxlint-disable-next-line preserve-caught-error -- intentional sanitization to strip credentials from network errors
    throw new Error(timedOut
      ? 'Model probe timed out after 15000ms.'
      : 'Could not reach the model endpoint. Check the network or browser CORS settings.',
    { cause: safeCause });
  } finally {
    clearTimeout(timeout);
  }
  const ids = parseRemoteModels(payload);
  if (ids.length === 0) throw new LocalizedError({ key: 'val.remoteModelsEmpty' });
  const contextSize = providerTemplateFor(probe.type).defaultContextSize;
  return ids.map((id) => ({
    id: '',
    remoteId: id,
    maxContextSize: contextSize,
    displayName: '',
    capabilities: [],
    supportEfforts: [],
    requestIdentityChoice: 'inherit',
    requestIdentityOverridesJson: '',
    imageAcceptedTypes: null,
    imageConvertUnsupported: null,
  }));
}

// ---- models & providers merged entry (settings redesign batch 2) ----

/**
 * The "Models" entry is one navigation leaf with three stable tabs:
 * Connections owns credentials, lifecycle and the models each connection
 * carries (each model has one complete editor, opened from its connection),
 * Defaults owns per-job choices, and Recipes is the package library that used
 * to be a leaf of its own. Tab ids double as the `?tab=` deep-link parameter;
 * the retired `models` tab resolves to `providers`, and `?model=<id>` opens one
 * model's editor there.
 *
 * Request identity was the third tab until it moved to Developer & labs (see
 * `MOVED_SETTINGS_TABS`). `identity` stays in the type only so a page that
 * still names it compiles while it is being rewritten; it is not a tab, and
 * `normalizeAiTab` never returns it.
 */
export const AI_SETTINGS_TABS = ['providers', 'defaults', 'recipes'] as const;
export type AiSettingsTab = (typeof AI_SETTINGS_TABS)[number] | 'identity';

/**
 * Bare `/settings/ai` opens Connections: a model can only be chosen once
 * something reaches it, and the new-session default model is shown and
 * changed from the bar above every tab, so it does not need a tab of its own.
 */
export const AI_SETTINGS_DEFAULT_TAB: AiSettingsTab = 'providers';

const AI_TAB_BY_CARD: Readonly<Record<string, AiSettingsTab>> = {
  'st-card-auth': 'providers',
  'st-card-providers': 'providers',
  'st-card-providers-add': 'providers',
  'st-card-engines': 'providers',
  'st-card-catalog-import': 'providers',
  'st-card-catalog-refresh': 'providers',
  'st-card-model-migration': 'providers',
  'st-card-global-defaults': 'defaults',
  'st-card-decision-judges': 'defaults',
  'st-card-model-switch': 'defaults',
  'st-card-thinking': 'defaults',
  'st-card-auto-compact': 'defaults',
  'st-card-loop-limits': 'defaults',
  'st-card-retry': 'defaults',
  'st-card-token-counting': 'defaults',
  'st-card-concurrency': 'defaults',
  'st-card-exp-ai': 'defaults',
  'st-card-recipes-library': 'recipes',
  'st-card-recipe-import': 'recipes',
  'st-card-recipe-markets': 'recipes',
};

export function aiTabForCard(cardId: string): AiSettingsTab | undefined {
  return AI_TAB_BY_CARD[cardId];
}

/** Parse the `?tab=` query; unknown values fall through to the default tab. */
export function normalizeAiTab(value: string | null | undefined): AiSettingsTab | undefined {
  return AI_SETTINGS_TABS.find((tab) => tab === value);
}

export function aiTabLabelKey(tab: AiSettingsTab): I18nKey {
  if (tab === 'providers') return 'st.ai.tab.connections';
  return `st.ai.tab.${tab}` as I18nKey;
}

/**
 * Sub-pages of Developer & labs. The page itself (the cron readout, the raw
 * engine configuration and the experimental-features index) is the first
 * tab; Engine parameters is where engine internals moved out of the everyday
 * pages live (convention §3.5), and Request identity is the tab that used to
 * sit on Models. The ids double as the `?tab=` deep-link parameter.
 */
export const DEVELOPER_SETTINGS_TABS = ['overview', 'engine', 'identity'] as const;
export type DeveloperSettingsTab = (typeof DEVELOPER_SETTINGS_TABS)[number];
export const DEVELOPER_SETTINGS_DEFAULT_TAB: DeveloperSettingsTab = 'overview';

/** Card → sub-page for the developer leaf, mirroring the page's tab mount table. */
const DEVELOPER_TAB_BY_CARD: Readonly<Record<string, DeveloperSettingsTab>> = {
  'st-card-cron': 'overview',
  'st-card-advanced': 'overview',
  'st-card-labs': 'overview',
  'st-card-exp-developer': 'overview',
  // Engine parameters: what left Sessions and Agents because nobody sees it
  // while working (settings conventions §3.5). Grouped on the page by the
  // area they came from; each keeps its own card, save model and anchor.
  'st-card-task-policy': 'engine',
  'st-card-session-residency': 'engine',
  'st-card-resource-limits': 'engine',
  'st-card-session-title-engine': 'engine',
  'st-card-handoff-notices': 'engine',
  'st-card-subagent-agent-list-fields': 'engine',
  'st-card-agent-runtime': 'engine',
  'st-card-request-identity': 'identity',
  'st-card-identity-profiles': 'identity',
  'st-card-identity-tracks': 'identity',
  'st-card-identity-usage': 'identity',
  'st-card-identity-recent': 'identity',
};

export function developerTabForCard(cardId: string): DeveloperSettingsTab | undefined {
  return DEVELOPER_TAB_BY_CARD[cardId];
}

/** Parse the `?tab=` query; unknown values fall through to the default tab. */
export function normalizeDeveloperTab(value: string | null | undefined): DeveloperSettingsTab | undefined {
  return DEVELOPER_SETTINGS_TABS.find((tab) => tab === value);
}

export function developerTabLabelKey(tab: DeveloperSettingsTab): I18nKey {
  return tab === 'engine' ? 'st.dev.engineParams.title'
    : tab === 'identity' ? 'st.section.identity'
    : 'st.section.developer';
}

export const EXTENSIONS_SETTINGS_TABS = ['plugins', 'skills', 'mcp'] as const;
export type ExtensionsSettingsTab = (typeof EXTENSIONS_SETTINGS_TABS)[number];
export const EXTENSIONS_SETTINGS_DEFAULT_TAB: ExtensionsSettingsTab = 'plugins';

const EXTENSIONS_TAB_BY_CARD: Readonly<Record<string, ExtensionsSettingsTab>> = {
  'st-card-plugins': 'plugins',
  'st-card-caps': 'skills',
  'st-card-mcp': 'mcp',
  'st-card-mcp-timeouts': 'mcp',
};

export function extensionsTabForCard(cardId: string): ExtensionsSettingsTab | undefined {
  return EXTENSIONS_TAB_BY_CARD[cardId];
}

export function normalizeExtensionsTab(value: string | null | undefined): ExtensionsSettingsTab | undefined {
  return EXTENSIONS_SETTINGS_TABS.find((tab) => tab === value);
}

export function extensionsTabLabelKey(tab: ExtensionsSettingsTab): I18nKey {
  return `st.extensions.tab.${tab}` as I18nKey;
}

export const BROWSER_CONTROL_SETTINGS_TABS = ['browser', 'computer'] as const;
export type BrowserControlSettingsTab = (typeof BROWSER_CONTROL_SETTINGS_TABS)[number];
export const BROWSER_CONTROL_SETTINGS_DEFAULT_TAB: BrowserControlSettingsTab = 'browser';

const BROWSER_CONTROL_TAB_BY_CARD: Readonly<Record<string, BrowserControlSettingsTab>> = {
  'st-card-webbridge': 'browser',
  'st-card-browser-enabled': 'browser',
  'st-card-browser-default': 'browser',
  'st-card-browser-setup': 'browser',
  'st-card-browser-connections': 'browser',
  // The page's Experimental rows render at the bottom of the 浏览器 tab
  // (SettingsPage appends them there), so the rows' own anchor lands there too.
  'st-card-exp-browser-control': 'browser',
  'st-card-computer-enabled': 'computer',
  'st-card-computer-machine': 'computer',
  'st-card-computer-setup': 'computer',
  'st-card-computer-mcp': 'computer',
  'st-card-computer-preference': 'computer',
};

export function browserControlTabForCard(cardId: string): BrowserControlSettingsTab | undefined {
  return BROWSER_CONTROL_TAB_BY_CARD[cardId];
}

export function normalizeBrowserControlTab(value: string | null | undefined): BrowserControlSettingsTab | undefined {
  return BROWSER_CONTROL_SETTINGS_TABS.find((tab) => tab === value);
}

export function browserControlTabLabelKey(tab: BrowserControlSettingsTab): I18nKey {
  return `st.browserControl.tab.${tab}` as I18nKey;
}

/**
 * Sub-pages of "Access from elsewhere", split by who connects in: a browser on
 * another device (and the tunnel that gives it an address), another Kiki, or
 * an agent / MCP client calling this Kiki's tools. Inbound only; outbound
 * model providers stay on Models. The ids double as the `?tab=` parameter.
 */
export const CONNECTION_SERVICES_SETTINGS_TABS = ['web', 'kiki', 'clients'] as const;
export type ConnectionServicesSettingsTab = (typeof CONNECTION_SERVICES_SETTINGS_TABS)[number];
export const CONNECTION_SERVICES_SETTINGS_DEFAULT_TAB: ConnectionServicesSettingsTab = 'web';

const CONNECTION_SERVICES_TAB_BY_CARD: Readonly<Record<string, ConnectionServicesSettingsTab>> = {
  'st-card-web-access': 'web',
  'st-card-conn-relay': 'web',
  'st-card-conn-external': 'web',
  'st-card-inbound-connections': 'kiki',
  'st-card-external-clients': 'clients',
  'st-card-host-skill': 'clients',
  'st-card-exp-connection-services': 'clients',
};

export function connectionServicesTabForCard(cardId: string): ConnectionServicesSettingsTab | undefined {
  return CONNECTION_SERVICES_TAB_BY_CARD[cardId];
}

export function normalizeConnectionServicesTab(value: string | null | undefined): ConnectionServicesSettingsTab | undefined {
  return CONNECTION_SERVICES_SETTINGS_TABS.find((tab) => tab === value);
}

export function connectionServicesTabLabelKey(tab: ConnectionServicesSettingsTab): I18nKey {
  return `st.access.tab.${tab}` as I18nKey;
}

/**
 * The "Connection" entry is a single page again: the live server session is
 * its only content after the Cloudflare card moved to Connection services.
 * The remaining tab id doubles as the `?tab=` deep-link parameter; a bare
 * `?tab=external` bookmark follows the moved card.
 */
export const CONNECTION_SETTINGS_TABS = ['current'] as const;
export type ConnectionSettingsTab = (typeof CONNECTION_SETTINGS_TABS)[number];

/** Bare `/settings/connection` opens the live server connection. */
export const CONNECTION_SETTINGS_DEFAULT_TAB: ConnectionSettingsTab = 'current';

/** Card → sub-page for the connection leaf, mirroring the page's tab mount table. */
const CONNECTION_TAB_BY_CARD: Readonly<Record<string, ConnectionSettingsTab>> = {
  'st-card-conn-server': 'current',
  'st-card-conn-timeout': 'current',
  'st-card-conn-owned': 'current',
  'st-card-conn-android': 'current',
  'st-card-conn-disconnect': 'current',
  'st-card-conn-log': 'current',
};

export function connectionTabForCard(cardId: string): ConnectionSettingsTab | undefined {
  return CONNECTION_TAB_BY_CARD[cardId];
}

/** Parse the `?tab=` query; unknown values fall through to the default tab. */
export function normalizeConnectionTab(value: string | null | undefined): ConnectionSettingsTab | undefined {
  return CONNECTION_SETTINGS_TABS.find((tab) => tab === value);
}

export function connectionTabLabelKey(tab: ConnectionSettingsTab): I18nKey {
  return `st.conn.tab.${tab}` as I18nKey;
}

/**
 * Sub-pages of the "Search & retrieval" leaf. The ids double as its `?tab=`
 * deep-link parameter and are the tabs the page itself mounts; the page maps a
 * `#st-card-search-*` anchor to its tab, so a search hit and a card hash stay
 * two spellings of the same target.
 */
export const SEARCH_SETTINGS_TABS = ['overview', 'search', 'fetch', 'advanced'] as const;
export type SearchSettingsTab = (typeof SEARCH_SETTINGS_TABS)[number];

/** Tab id inside a tabbed settings section; `ai`, `extensions`, `browser-control`, `connection`, `connection-services`, `search` and `developer` own tabs. */
export type SettingsTab =
  | AiSettingsTab
  | DeveloperSettingsTab
  | ExtensionsSettingsTab
  | BrowserControlSettingsTab
  | ConnectionSettingsTab
  | ConnectionServicesSettingsTab
  | SearchSettingsTab;

/** Card → sub-page for the search leaf, mirroring the page's tab mount table. */
const SEARCH_TAB_BY_CARD: Readonly<Record<string, SearchSettingsTab>> = {
  'st-card-search-status': 'overview',
  'st-card-search-fetch': 'fetch',
  'st-card-search-providers': 'search',
  'st-card-search-source': 'advanced',
  'st-card-search-execution': 'advanced',
  'st-card-search-index': 'advanced',
  'st-card-search-diagnostics': 'advanced',
  'st-card-exp-search': 'advanced',
};

export function searchTabForCard(cardId: string): SearchSettingsTab | undefined {
  return SEARCH_TAB_BY_CARD[cardId];
}

/** Label key of a tab inside a tabbed section; the section picks the family
 *  (`providers` exists as both an ai and a search tab). */
export function settingsTabLabelKey(section: string, tab: SettingsTab): I18nKey {
  if (section === 'ai') return aiTabLabelKey(tab as AiSettingsTab);
  if (section === 'developer') return developerTabLabelKey(tab as DeveloperSettingsTab);
  if (section === 'extensions') return extensionsTabLabelKey(tab as ExtensionsSettingsTab);
  if (section === 'browser-control') return browserControlTabLabelKey(tab as BrowserControlSettingsTab);
  if (section === 'connection') return connectionTabLabelKey(tab as ConnectionSettingsTab);
  if (section === 'connection-services') return connectionServicesTabLabelKey(tab as ConnectionServicesSettingsTab);
  return `st.nbSearch.tab.${tab}` as I18nKey;
}

// ---- settings search index ----

export interface SettingsSearchSpecEntry {
  readonly section: string;
  /** DOM id the SectionCard renders so a result can scroll + flash it. */
  readonly cardId: string;
  /** Tab inside a tabbed section; hits switch to it first so
   *  the card is mounted when the scroll + flash runs. */
  readonly tab?: SettingsTab;
  readonly titleKey: I18nKey;
  readonly keywordKeys: readonly I18nKey[];
  /**
   * Locale-independent haystack tokens: legacy names and synonyms a user
   * types from habit ("能力", "供应商", "模型目录", "Profiles" — redesign
   * §2.1). They match in both locales because they are indexed verbatim.
   */
  readonly synonyms?: readonly string[];
}

/** Settings section order. Lives here, not in the page, so the quick switcher
 * can label settings hits without importing the whole settings tree. */
export const SETTINGS_SECTIONS: readonly { id: string; labelKey: I18nKey }[] = [
  { id: 'general', labelKey: 'st.section.general' },
  { id: 'appearance', labelKey: 'st.section.appearance' },
  { id: 'shortcuts', labelKey: 'st.section.shortcuts' },
  { id: 'notifications', labelKey: 'st.section.notifications' },
  { id: 'subscriptions', labelKey: 'st.section.subscriptions' },
  { id: 'ai', labelKey: 'st.section.ai' },
  { id: 'agents', labelKey: 'st.section.agents' },
  { id: 'sessions', labelKey: 'st.section.sessions' },
  { id: 'workspaces', labelKey: 'st.section.workspaces' },
  { id: 'memory', labelKey: 'st.section.memory' },
  { id: 'extensions', labelKey: 'st.section.extensions' },
  { id: 'search', labelKey: 'st.section.search' },
  { id: 'browser-control', labelKey: 'st.section.browserControl' },
  { id: 'permissions', labelKey: 'st.section.permissions' },
  { id: 'hooks', labelKey: 'st.section.hooks' },
  { id: 'devices', labelKey: 'st.section.devices' },
  { id: 'spaces', labelKey: 'st.section.spaces' },
  { id: 'connection-services', labelKey: 'st.section.externalAccess' },
  { id: 'connection', labelKey: 'st.section.serverConnection' },
  { id: 'ssh', labelKey: 'st.section.ssh' },
  { id: 'developer', labelKey: 'st.section.developer' },
  { id: 'about', labelKey: 'st.section.about' },
];

// ---- grouped navigation (settings IA: seven purpose groups) ----

export interface SettingsNavGroupSpec {
  readonly kind: 'group';
  readonly id: string;
  readonly labelKey: I18nKey;
  readonly sections: readonly string[];
}

export interface SettingsNavLeafSpec {
  readonly kind: 'leaf';
  readonly section: string;
}

export type SettingsNavNode = SettingsNavGroupSpec | SettingsNavLeafSpec;

/**
 * Group order follows user purpose: app preferences, models and agents,
 * sessions and ongoing work, reaching external tools/capabilities,
 * security permissions and rules, server/space connections, and advanced maintenance.
 */
export const SETTINGS_NAV_TREE: readonly SettingsNavNode[] = [
  { kind: 'group', id: 'device', labelKey: 'st.group.device', sections: ['general', 'appearance', 'shortcuts', 'notifications'] },
  { kind: 'group', id: 'subscriptions', labelKey: 'st.group.subscriptions', sections: ['subscriptions'] },
  // Recipes are a tab of Models (the packages a model can use), not a leaf.
  { kind: 'group', id: 'models-agents', labelKey: 'st.group.modelsAgents', sections: ['ai', 'agents'] },
  { kind: 'group', id: 'sessions-work', labelKey: 'st.group.sessionsWork', sections: ['sessions', 'workspaces', 'memory'] },
  // Hooks are automation, so they sit with the other capabilities the agent
  // gains rather than with permission rules.
  { kind: 'group', id: 'capabilities', labelKey: 'st.group.capabilities', sections: ['extensions', 'search', 'browser-control', 'hooks'] },
  { kind: 'group', id: 'rules', labelKey: 'st.group.permissionsRules', sections: ['permissions'] },
  { kind: 'group', id: 'connection', labelKey: 'st.group.connection', sections: ['devices', 'spaces', 'connection-services', 'connection', 'ssh'] },
  { kind: 'group', id: 'advanced', labelKey: 'st.group.advanced', sections: ['about', 'developer'] },
];

/** Legacy pages keep their URLs while navigation highlights their canonical leaf. */
export const SETTINGS_NAV_SECTION_MAP: Readonly<Record<string, string>> = {
  providers: 'ai',
  models: 'ai',
  recipes: 'ai',
  identity: 'developer',
  subagents: 'agents',
  tasks: 'sessions',
  runtime: 'sessions',
  communication: 'agents',
  skills: 'extensions',
  mcp: 'extensions',
  plugins: 'extensions',
  capabilities: 'extensions',
  'computer-control': 'browser-control',
  'environment-tools': 'search',
  remote: 'connection',
  'external-clients': 'connection-services',
  'external_clients': 'connection-services',
  system: 'developer',
  labs: 'developer',
  experimental: 'developer',
  advanced: 'developer',
  automation: 'permissions',
  theme: 'appearance',
  skins: 'appearance',
  'portable-spaces': 'subscriptions',
  portable: 'subscriptions',
  subscribe: 'subscriptions',
  'personal-sync': 'devices',
  sync: 'devices',
};

export function canonicalNavSection(sectionId: string, _tab?: string | null): string {
  return SETTINGS_NAV_SECTION_MAP[sectionId] ?? sectionId;
}

/** Whether a section writes only to this device (its primary scope is the app). */
export function settingsSectionIsDeviceOnly(sectionId: string): boolean {
  return SETTINGS_SECTION_META[sectionId]?.scopes[0] === 'app';
}

export function settingsSectionSupportsSpace(sectionId: string): boolean {
  return SETTINGS_SECTION_META[sectionId]?.scopes.includes('space') ?? false;
}

export function settingsGroupForSection(
  sectionId: string,
  tree: readonly SettingsNavNode[] = SETTINGS_NAV_TREE,
): SettingsNavGroupSpec | undefined {
  if (!SETTINGS_SECTIONS.some((s) => s.id === sectionId)) return undefined;
  const canonical = SETTINGS_NAV_SECTION_MAP[sectionId] ?? sectionId;
  return tree.find(
    (node): node is SettingsNavGroupSpec =>
      node.kind === 'group' && (node.sections.includes(sectionId) || node.sections.includes(canonical)),
  );
}

/**
 * Who a section's edits apply to. The primary scope sets what a card on the
 * page need not repeat; a card writing elsewhere carries its own quiet tag.
 * `workspace` marks pages whose editors can target one workspace through
 * their own picker.
 */
export type SettingsScope = 'app' | 'server' | 'workspace' | 'space';

export interface SettingsSectionMeta {
  readonly scopes: readonly SettingsScope[];
  /** Orientation line under the title; omitted when a card title already says it. */
  readonly purposeKey?: I18nKey;
}

export const SETTINGS_SECTION_META: Readonly<Record<string, SettingsSectionMeta>> = {
  general: { scopes: ['app', 'space', 'server'], purposeKey: 'st.purpose.general' },
  appearance: { scopes: ['app', 'space'], purposeKey: 'st.purpose.appearance' },
  shortcuts: { scopes: ['app', 'server'], purposeKey: 'st.purpose.shortcuts' },
  providers: { scopes: ['server'], purposeKey: 'st.purpose.providers' },
  models: { scopes: ['server', 'workspace'], purposeKey: 'st.purpose.models' },
  connection: { scopes: ['app'], purposeKey: 'st.purpose.connection' },
  ai: { scopes: ['server'], purposeKey: 'st.purpose.ai' },
  'connection-services': { scopes: ['server', 'workspace'], purposeKey: 'st.purpose.connectionServices' },
  identity: { scopes: ['server'], purposeKey: 'st.purpose.identity' },
  agents: { scopes: ['server', 'workspace'], purposeKey: 'st.purpose.agents' },
  recipes: { scopes: ['server'], purposeKey: 'st.purpose.recipes' },
  subagents: { scopes: ['server', 'workspace'], purposeKey: 'st.purpose.subagents' },
  sessions: { scopes: ['server'], purposeKey: 'st.purpose.sessions' },
  notifications: { scopes: ['server'], purposeKey: 'st.purpose.notifications' },
  memory: { scopes: ['server', 'workspace'], purposeKey: 'st.purpose.memory' },
  permissions: { scopes: ['server'], purposeKey: 'st.purpose.permissions' },
  tasks: { scopes: ['server'] },
  extensions: { scopes: ['server', 'workspace'], purposeKey: 'st.purpose.extensions' },
  skills: { scopes: ['server', 'workspace'], purposeKey: 'st.purpose.skills' },
  mcp: { scopes: ['server', 'workspace'] },
  plugins: { scopes: ['server'] },
  'environment-tools': { scopes: ['server'], purposeKey: 'st.purpose.environmentTools' },
  search: { scopes: ['server'], purposeKey: 'st.purpose.search' },
  'browser-control': { scopes: ['server'], purposeKey: 'st.purpose.browserControl' },
  'computer-control': { scopes: ['server'], purposeKey: 'st.purpose.computerControl' },
  hooks: { scopes: ['server'], purposeKey: 'st.purpose.hooks' },
  workspaces: { scopes: ['server'], purposeKey: 'st.purpose.workspaces' },
  remote: { scopes: ['app', 'server', 'workspace'], purposeKey: 'st.purpose.remote' },
  ssh: { scopes: ['server'], purposeKey: 'st.purpose.ssh' },
  system: { scopes: ['server', 'app'], purposeKey: 'st.purpose.system' },
  developer: { scopes: ['server'], purposeKey: 'st.purpose.developer' },
  labs: { scopes: ['server'], purposeKey: 'st.purpose.labs' },
  about: { scopes: ['server', 'app'], purposeKey: 'st.purpose.about' },
  devices: { scopes: ['server'], purposeKey: 'st.purpose.devices' },
  spaces: { scopes: ['server', 'app'], purposeKey: 'st.purpose.spaces' },
  subscriptions: { scopes: ['server'], purposeKey: 'st.purpose.subscriptions' },
};

// ---- experimental flags, homed with the feature they change ----

/** When a changed experimental flag is felt by a running server. */
export type ExperimentalFlagEffect = 'now' | 'newSessions' | 'restart';

export interface ExperimentalFlagHome {
  readonly id: string;
  /** Settings leaf whose Experimental rows list this flag. */
  readonly section: string;
  readonly labelKey: I18nKey;
  readonly descriptionKey: I18nKey;
  readonly effect: ExperimentalFlagEffect;
  /** Set when a feature card already owns the switch; no separate row renders. */
  readonly cardId?: string;
}

/**
 * Every experimental flag the GUI has copy for, and the page it belongs to.
 * The owning page renders it in its Experimental rows; Labs only indexes
 * this list. A flag the server reports but this table lacks lands on
 * Developer. Effects follow the server consumer: `restart` means turning
 * the flag on needs a server restart, `newSessions` that running sessions
 * keep their current behavior.
 */
export const EXPERIMENTAL_FLAG_HOMES: readonly ExperimentalFlagHome[] = [
  { id: 'agent-profile-routes', section: 'agents', labelKey: 'st.exp.agentRoutes.name', descriptionKey: 'st.exp.agentRoutes.desc', effect: 'restart' },
  { id: 'subagent_release_idle', section: 'agents', labelKey: 'st.exp.subagentIdle.name', descriptionKey: 'st.exp.subagentIdle.desc', effect: 'now' },
  { id: 'auto_session_title', section: 'sessions', labelKey: 'st.exp.sessionTitle.name', descriptionKey: 'st.exp.sessionTitle.desc', effect: 'now', cardId: 'st-card-session-title' },
  { id: 'session_idle_eviction', section: 'sessions', labelKey: 'st.exp.sessionEviction.name', descriptionKey: 'st.exp.sessionEviction.desc', effect: 'restart' },
  { id: 'transcript_resident_window', section: 'sessions', labelKey: 'st.exp.residentWindow.name', descriptionKey: 'st.exp.residentWindow.desc', effect: 'newSessions' },
  { id: 'task_wait', section: 'sessions', labelKey: 'st.exp.taskWait.name', descriptionKey: 'st.exp.taskWait.desc', effect: 'now' },
  { id: 'tool-select', section: 'extensions', labelKey: 'st.exp.toolSelect.name', descriptionKey: 'st.exp.toolSelect.desc', effect: 'now' },
  { id: 'external_delegation_mcp', section: 'extensions', labelKey: 'st.exp.delegation.name', descriptionKey: 'st.exp.delegation.desc', effect: 'restart' },
  { id: 'desktop_search', section: 'search', labelKey: 'st.exp.desktopSearch.name', descriptionKey: 'st.exp.desktopSearch.desc', effect: 'restart' },
  { id: 'image_format_conversion', section: 'ai', labelKey: 'st.exp.imageConversion.name', descriptionKey: 'st.exp.imageConversion.desc', effect: 'now' },
  { id: 'degrade_stale_heavy_media', section: 'ai', labelKey: 'st.exp.degradeStaleHeavyMedia.name', descriptionKey: 'st.exp.degradeStaleHeavyMedia.desc', effect: 'now' },
  { id: 'native_ssh', section: 'ssh', labelKey: 'st.exp.nativeSsh.name', descriptionKey: 'st.exp.nativeSsh.desc', effect: 'restart' },
  // Home is the 浏览器 tab: the flag gates the browser tools a session gets,
  // so its switch sits with the rest of the browser controls.
  { id: 'native_browser', section: 'browser-control', labelKey: 'st.exp.nativeBrowser.name', descriptionKey: 'st.exp.nativeBrowser.desc', effect: 'now' },
  { id: 'persistence_minidb_readmodel', section: 'developer', labelKey: 'st.exp.readModel.name', descriptionKey: 'st.exp.readModel.desc', effect: 'now' },
  { id: 'local_session_resume', section: 'sessions', labelKey: 'st.exp.localSessionResume.name', descriptionKey: 'st.exp.localSessionResume.desc', effect: 'now' },
  { id: 'recipes', section: 'ai', labelKey: 'st.exp.recipes.name', descriptionKey: 'st.exp.recipes.desc', effect: 'now' },
  { id: 'plugin_workspace_usage', section: 'extensions', labelKey: 'st.exp.pluginWorkspaceUsage.name', descriptionKey: 'st.exp.pluginWorkspaceUsage.desc', effect: 'now' },
  { id: 'plugin_app_lifecycle', section: 'extensions', labelKey: 'st.exp.pluginAppLifecycle.name', descriptionKey: 'st.exp.pluginAppLifecycle.desc', effect: 'restart' },
  { id: 'work_presets', section: 'spaces', labelKey: 'st.exp.workPresets.name', descriptionKey: 'st.exp.workPresets.desc', effect: 'now' },
  { id: 'external_clients', section: 'connection-services', labelKey: 'st.exp.externalClients.name', descriptionKey: 'st.exp.externalClients.desc', effect: 'restart' },
];

/** Leaf that hosts flags nobody else claims (server-specific extensions). */
export const EXPERIMENTAL_FALLBACK_SECTION = 'developer';

export function experimentalFlagHome(id: string): ExperimentalFlagHome | undefined {
  return EXPERIMENTAL_FLAG_HOMES.find((home) => home.id === id);
}

/** Page a flag's row lives on; unknown flags fall back to Developer. */
export function experimentalSectionForFlag(id: string): string {
  return experimentalFlagHome(id)?.section ?? EXPERIMENTAL_FALLBACK_SECTION;
}

/** Anchor of a page's Experimental rows; one per hosting leaf. */
export function experimentalCardId(section: string): string {
  return `st-card-exp-${section}`;
}

/** Tab a tabbed page mounts its Experimental rows on (Models → Defaults, Search → Advanced). */
const EXPERIMENTAL_TAB: Readonly<Record<string, SettingsTab>> = { ai: 'defaults', search: 'advanced', 'connection-services': 'clients', 'browser-control': 'browser', developer: 'overview' };

export function experimentalTabForSection(section: string): SettingsTab | undefined {
  return EXPERIMENTAL_TAB[section];
}

/**
 * One search entry per page that hosts Experimental rows. Flags a feature
 * card already switches ride on that card's own entry. Developer is always
 * listed because it takes whatever flags nobody else claims.
 */
const EXPERIMENTAL_SEARCH_ENTRIES: readonly SettingsSearchSpecEntry[] = [
  ...new Set([...EXPERIMENTAL_FLAG_HOMES.filter((home) => home.cardId === undefined).map((home) => home.section), EXPERIMENTAL_FALLBACK_SECTION]),
].map((section) => {
  const homes = EXPERIMENTAL_FLAG_HOMES.filter((home) => home.section === section && home.cardId === undefined);
  const tab = experimentalTabForSection(section);
  return {
    section,
    cardId: experimentalCardId(section),
    ...(tab === undefined ? {} : { tab }),
    titleKey: 'st.exp.rowsTitle' as const,
    keywordKeys: homes.flatMap((home) => [home.labelKey, home.descriptionKey]),
    synonyms: ['experimental', '实验', 'beta', 'flag', ...homes.map((home) => home.id)],
  };
});

export const SETTINGS_SEARCH_SPEC: readonly SettingsSearchSpecEntry[] = [
  { section: 'sessions', cardId: 'st-card-defaults', titleKey: 'st.sessions.card.newSessions', keywordKeys: ['st.sessions.plan.label', 'st.defaults.planMode', 'st.plan.title'], synonyms: ['plan', 'plan mode', '计划', '计划模式'] },
  { section: 'agents', cardId: 'st-card-subagent-default-target', titleKey: 'st.subagentDefault.title', keywordKeys: ['st.subagentDefault.label', 'st.subagentDefault.hint'], synonyms: ['default profile', '默认 profile', '默认子代理', 'general'] },
  { section: 'agents', cardId: 'st-card-subagent-open-mode', titleKey: 'st.subagentOpenMode.title', keywordKeys: ['st.subagentOpenMode.hint', 'st.subagentOpenMode.tab', 'st.subagentOpenMode.fullscreen'], synonyms: ['subagent panel', '子代理面板', '打开方式'] },
  { section: 'agents', cardId: 'st-card-subagent-limits', titleKey: 'st.subagentLimits.title', keywordKeys: ['st.subagentLimits.timeout', 'st.subagentLimits.direct', 'st.subagentLimits.total'], synonyms: ['timeout', '超时', '限额'] },
  { section: 'developer', tab: 'engine', cardId: 'st-card-subagent-agent-list-fields', titleKey: 'st.agentListFields.label', keywordKeys: ['st.agentListFields.help', 'st.agentListFields.reset'], synonyms: ['AgentList', 'agent_list_fields', 'telemetry', '遥测字段', '观测字段'] },
  { section: 'agents', cardId: 'st-card-subagent-tool-defaults', titleKey: 'st.subagentTools.title', keywordKeys: ['st.subagentTools.hint'], synonyms: ['subagent tools', '子代理工具', 'tool defaults', '工具权限', 'board', '看板'] },
  { section: 'general', cardId: 'st-card-language', titleKey: 'st.language.regionTitle', keywordKeys: ['st.language.title'] },
  { section: 'appearance', cardId: 'st-card-appearance', titleKey: 'st.appearance.colorTitle', keywordKeys: ['st.appearance.theme', 'st.appearance.theme.dark', 'st.appearance.theme.light', 'st.appearance.theme.system', 'st.skin.title', 'st.skin.accent'], synonyms: ['skin', '皮肤', '换肤', 'dark mode', '暗色模式', 'accent color', '强调色', 'color', '颜色'] },
  { section: 'appearance', cardId: 'st-card-appearance-background', titleKey: 'st.bg.title', keywordKeys: ['st.bg.hint', 'st.bg.chooseFile', 'st.bg.opacity', 'st.bg.blur', 'st.bg.scrim', 'st.bg.surface', 'st.bg.perTheme'], synonyms: ['wallpaper', '壁纸', '背景', 'background image', '背景图', 'video background', '视频背景', 'anime', '二次元', 'opacity', '不透明度', 'blur', '模糊'] },
  { section: 'appearance', cardId: 'st-card-appearance-type', titleKey: 'st.appearance.typeTitle', keywordKeys: ['st.appearance.zoom', 'st.appearance.zoomHint', 'st.appearance.proseSize', 'st.appearance.proseSizeHint', 'st.appearance.codeSize', 'st.appearance.codeSizeHint', 'st.appearance.chatWidth', 'st.appearance.chatWidth.standard', 'st.appearance.chatWidth.wide', 'st.appearance.chatWidth.full', 'st.skin.font', 'st.skin.fontMono', 'st.appearance.prose'], synonyms: ['font', '字体', 'font size', 'text size', 'chat font', 'code font', 'terminal font', 'column width', 'reading width', 'widescreen', 'zoom', 'scale', 'ui scale', '字号', '字体大小', '文字大小', '聊天字号', '时间线字号', '对话字号', '代码字号', '终端字号', '对话宽度', '阅读宽度', '宽屏', '铺满', '界面缩放', '缩放', '放大', '缩小', 'serif', '衬线', 'typeface'] },
  { section: 'appearance', cardId: 'st-card-appearance-layout', titleKey: 'st.appearance.layoutTitle', keywordKeys: ['st.skin.radius', 'st.skin.density', 'st.appearance.motion'], synonyms: ['radius', '圆角', 'density', '密度', 'animation', '动画', 'reduce motion', '减少动态效果'] },
  { section: 'appearance', cardId: 'st-card-skin-files', titleKey: 'st.skin.filesTitle', keywordKeys: ['st.pack.hint', 'st.pack.import', 'st.pack.export', 'st.pack.use', 'st.skin.folder', 'st.skin.export'], synonyms: ['appearance pack', '外观包', 'theme pack', '主题包', 'skin pack', '皮肤包', 'import theme', '导入主题', 'theme file', '主题文件', 'themes folder', '主题文件夹', 'export skin', '导出皮肤'] },
  { section: 'permissions', cardId: 'st-card-permission-defaults', titleKey: 'st.perm.defaultTitle', keywordKeys: ['st.defaults.permissionMode', 'st.defaults.permission.manual', 'st.defaults.permission.yolo', 'st.perm.dangerousBash', 'st.defaults.planGate', 'st.defaults.planGateTimeout'], synonyms: ['permission defaults', '权限默认值', 'permission mode', '权限模式', 'yolo', 'full access', '完全访问', 'dangerous_bash', '危险命令', 'plan approval', '计划审批'] },
  { section: 'permissions', cardId: 'st-card-permission-rules', titleKey: 'st.perm.rulesTitle', keywordKeys: ['st.perm.pattern', 'st.perm.decision'], synonyms: ['permission rules', '权限规则', 'always allow', '总是允许'] },
  { section: 'permissions', cardId: 'st-card-reviewer', titleKey: 'st.reviewer.title', keywordKeys: ['st.reviewer.model', 'st.reviewer.categories'], synonyms: ['approve for me', '替我审批', 'TypeSafe', 'Jev'] },
  { section: 'sessions', cardId: 'st-card-archived', titleKey: 'st.sessions.card.archive', keywordKeys: ['st.sessions.archivedHint', 'st.sessions.archivedOpen', 'st.sessions.archive.view'], synonyms: ['archive', 'archived', 'archived conversation', 'delete archived', '归档', '归档对话', '删除归档'] },
  { section: 'sessions', cardId: 'st-card-questions', titleKey: 'st.sessions.questionsTitle', keywordKeys: ['st.sessions.ask.label', 'st.composer.questions', 'st.composer.questionsBlock'], synonyms: ['ask user question', 'AskUserQuestion', '提问', '问题'] },
  { section: 'general', cardId: 'st-card-composer', titleKey: 'st.composer.title', keywordKeys: ['st.composer.sendShortcut', 'st.composer.persistDrafts', 'st.communication.appendTimingTitle'], synonyms: ['send shortcut', '发送快捷键', 'draft', '草稿', 'queue', '排队消息'] },
  { section: 'general', cardId: 'st-card-timeline', titleKey: 'st.timeline.title', keywordKeys: ['st.timeline.crossThread', 'st.timeline.roomMessage', 'st.timeline.midTurnProse', 'st.timeline.settledErrors', 'st.timeline.expandActiveSteps', 'st.transcript.foldSteps'], synonyms: ['timeline', '时间线', 'transcript', '会话记录', 'fold', 'fold steps', 'fold reads', '折叠', '工具步骤', '连续读取', 'expand active steps', 'keep active steps expanded', '展开进行中步骤', '展开步骤', 'cross-thread', 'cross thread', '跨线程', 'room', 'group chat', '群聊', '房间', 'mid-turn prose', '过渡话术', '轮中话术', 'errors', 'settled errors', '失败', '报错', '已处理'] },
  { section: 'general', cardId: 'st-card-ui-behavior', titleKey: 'st.uiBehavior.title', keywordKeys: ['st.layout.railOpenByDefault', 'st.composer.worktreeConfirm'], synonyms: ['right panel', 'inspector', '右侧栏', '侧栏', 'worktree'] },
  { section: 'shortcuts', cardId: 'st-card-shortcuts', titleKey: 'st.shortcuts.title', keywordKeys: ['st.shortcuts.intro', 'st.shortcuts.platform', 'st.shortcuts.reset'], synonyms: ['shortcut', 'shortcuts', 'keybinding', 'keyboard', 'hotkey', '快捷键', '键位', '按键', '热键'] },
  { section: 'shortcuts', cardId: 'st-card-shortcuts-fixed', titleKey: 'st.shortcuts.fixedTitle', keywordKeys: ['st.shortcuts.fixedHint'], synonyms: ['esc', 'enter', '固定按键'] },
  { section: 'general', cardId: 'st-card-desktop', titleKey: 'st.desktop.title', keywordKeys: ['st.desktop.tray', 'st.desktop.quit'] },
  { section: 'notifications', cardId: 'st-card-notify-away', titleKey: 'st.away.title', keywordKeys: ['st.away.enabled', 'st.away.completed', 'st.away.failed', 'st.away.question', 'st.away.approval'], synonyms: ['system notification', '系统通知', 'desktop notification', '桌面通知', 'unread', '未读', 'badge', '角标', 'activity', '活动'] },
  { section: 'sessions', cardId: 'st-card-session-title', titleKey: 'st.sessions.titlesTitle', keywordKeys: ['st.sessions.titlesToggle', 'st.sessionTitleModel.model'], synonyms: ['session title', '会话标题', 'title model', '标题模型', 'automatic title', '自动标题'] },
  // When a title is written and what the title model is told: engine internals.
  { section: 'developer', tab: 'engine', cardId: 'st-card-session-title-engine', titleKey: 'st.sessions.titlesTitle', keywordKeys: ['st.sessions.titleMoments', 'st.sessionTitlePrompt.source', 'st.sessionTitlePrompt.customLabel'], synonyms: ['title moment', '标题时机', 'generate when', '生成时机', 'title prompt', '标题提示'] },
  { section: 'ai', tab: 'providers', cardId: 'st-card-catalog-refresh', titleKey: 'st.catalogRefresh.title', keywordKeys: ['st.catalogRefresh.hint', 'st.catalogRefresh.getModels'], synonyms: ['模型目录刷新', 'catalog refresh', '获取模型', 'get models'] },
  { section: 'ai', tab: 'providers', cardId: 'st-card-model-migration', titleKey: 'st.modelMigration.title', keywordKeys: ['st.modelMigration.hint', 'st.modelMigration.preview', 'st.modelMigration.restore'], synonyms: ['model migration', '模型迁移', '旧版模型参数', 'model parameters backup'] },
  { section: 'ai', tab: 'defaults', cardId: 'st-card-global-defaults', titleKey: 'st.defaults.globalTitle', keywordKeys: ['st.models.providerLabel', 'st.defaults.globalHint'] },
  { section: 'ai', tab: 'defaults', cardId: 'st-card-decision-judges', titleKey: 'st.decision.judgesTitle', keywordKeys: ['st.decision.judgesHint', 'st.decision.row.reviewer', 'st.decision.row.memory', 'st.decision.preset.openai_decisions', 'st.decision.preset.jev', 'st.decision.preset.system_one', 'st.decision.preset.pair_score'], synonyms: ['decision model', '决策模型', 'judge', '判断', 'who decides', '谁来做判断', 'reviewer source', '审查来源', 'memory advisor source', '顾问来源', 'decision service', '决策服务', 'OpenAI Decisions', 'decisions', 'Jev', 'TypeSafe', 'System One', 'rerank', 'classifier', '重排', '分类器', 'GLiClass'] },
  { section: 'ai', tab: 'defaults', cardId: 'st-card-model-switch', titleKey: 'st.modelSwitch.title', keywordKeys: ['st.modelSwitch.defaultMode', 'st.modelSwitch.confirm', 'st.modelSwitch.rulesTitle', 'st.modelSwitch.ruleFrom'], synonyms: ['模型切换', 'model switch', 'switch model', '换模型', '切换方式', '全新上下文', 'fresh context', '压缩后切换', 'exception rule', '例外规则'] },
  { section: 'developer', tab: 'identity', cardId: 'st-card-request-identity', titleKey: 'st.requestIdentity.defaultTitle', keywordKeys: ['st.requestIdentity.defaultLabel', 'st.requestIdentity.defaultHint'], synonyms: ['请求身份', 'request identity', 'User-Agent', 'UA', 'header', '请求头', 'fingerprint', '指纹'] },
  { section: 'developer', tab: 'identity', cardId: 'st-card-identity-profiles', titleKey: 'st.identity.listTitle', keywordKeys: ['st.identity.userAgentLabel', 'st.identity.headersLabel', 'st.identity.paramsLabel', 'st.identity.duplicate'], synonyms: ['Codex', 'Claude Code', 'Grok', 'originator', 'X-Stainless'] },
  { section: 'developer', tab: 'identity', cardId: 'st-card-identity-tracks', titleKey: 'st.identity.tracksTitle', keywordKeys: ['st.identity.checkNpm', 'st.identity.checkLocal', 'st.identity.pin', 'st.identity.manifestLabel'], synonyms: ['client version', '客户端版本', 'npm', 'rollback', '回滚'] },
  { section: 'developer', tab: 'identity', cardId: 'st-card-identity-usage', titleKey: 'st.identity.usageTitle', keywordKeys: ['st.identity.usageEffective'] },
  { section: 'developer', tab: 'identity', cardId: 'st-card-identity-recent', titleKey: 'st.identity.recentTitle', keywordKeys: ['st.identity.recentEmpty'] },
  { section: 'ai', tab: 'defaults', cardId: 'st-card-thinking', titleKey: 'st.thinking.title', keywordKeys: ['st.thinking.enable', 'st.thinking.hint', 'st.thinking.keep'], synonyms: ['thinking keep', '保留思考'] },
  { section: 'ai', tab: 'defaults', cardId: 'st-card-auto-compact', titleKey: 'st.compact.globalTitle', keywordKeys: ['st.compact.globalLabel', 'st.compact.reserveLabel'], synonyms: ['auto compact', 'autocompact', 'compaction', '自动压缩', '压缩点', 'context window', '上下文窗口'] },
  { section: 'ai', tab: 'defaults', cardId: 'st-card-loop-limits', titleKey: 'st.loopLimits.title', keywordKeys: ['st.loopLimits.maxSteps', 'st.loopLimits.subagentStrategy', 'st.loopLimits.skipUnstartedTools'], synonyms: ['max steps', 'max_steps_per_turn', 'max_attempts_per_step', 'subagent_context_strategy', 'skip_unstarted_tools_on_input', 'loop control', '步数上限', '尝试次数', '跳过未开始的工具'] },
  { section: 'connection', tab: 'current', cardId: 'st-card-conn-server', titleKey: 'st.conn.connectedTitle', keywordKeys: ['connect.serverUrl', 'connect.token', 'st.conn.version', 'st.conn.reconnect'], synonyms: ['server connection', '服务器连接', 'connection & remote', '连接与远程'] },
  { section: 'connection', tab: 'current', cardId: 'st-card-conn-timeout', titleKey: 'st.conn.timeoutTitle', keywordKeys: ['st.conn.timeoutLabel', 'st.conn.timeoutHint'], synonyms: ['request timeout', '请求超时'] },
  { section: 'connection', tab: 'current', cardId: 'st-card-conn-owned', titleKey: 'st.conn.ownedTitle', keywordKeys: ['st.conn.ownedBody', 'st.conn.restart'] },
  // Mounted only inside the Android app, where the phone's own permissions
  // decide whether Kiki can keep working in the background.
  { section: 'connection', tab: 'current', cardId: 'st-card-conn-android', titleKey: 'st.conn.androidTitle', keywordKeys: ['st.conn.androidAccessibility', 'st.conn.androidOverlay', 'st.conn.androidBattery'], synonyms: ['android', '安卓', 'phone permission', '手机权限', 'accessibility', '无障碍', 'overlay', '悬浮窗', 'battery', '省电', '后台'] },
  { section: 'connection', tab: 'current', cardId: 'st-card-conn-disconnect', titleKey: 'st.conn.disconnectTitle', keywordKeys: ['st.conn.disconnectBody', 'sidebar.disconnect'] },
  { section: 'connection', tab: 'current', cardId: 'st-card-conn-log', titleKey: 'st.conn.logTitle', keywordKeys: ['st.conn.logBody', 'st.conn.logCopy'], synonyms: ['connection log', '连接日志', 'disconnect', '断线', 'heartbeat', '心跳', 'close code'] },
  { section: 'connection-services', cardId: 'st-card-conn-relay', tab: 'web', titleKey: 'st.conn.relay.title', keywordKeys: ['st.conn.relay.intro', 'st.conn.relay.deployTitle'], synonyms: ['relay', 'kiki-relay', 'derp', '中转', '中继', '自建中转'] },
  { section: 'connection-services', cardId: 'st-card-conn-external', tab: 'web', titleKey: 'st.conn.ext.title', keywordKeys: ['st.conn.ext.intro', 'st.conn.ext.notInstalled'], synonyms: ['cloudflare', 'tunnel', '隧道', 'external connection', '外部连接'] },
  { section: 'connection-services', cardId: 'st-card-external-clients', tab: 'clients', titleKey: 'st.section.externalClients', keywordKeys: ['st.xc.localTitle', 'st.xc.remoteTitle', 'st.xc.listenerTitle', 'st.xc.authTitle', 'st.xc.intro', 'st.xc.workspace', 'st.xc.tools'], synonyms: ['external client', '外部客户端', 'mcp client', 'stdio client', 'connection services', '连接服务', 'remote access', '远程接入', 'ChatGPT', 'chatgpt', '客户端', 'client', '连接客户端', 'stdio', '反向', 'reverse mcp', '外部调用'] },
  { section: 'ai', tab: 'providers', cardId: 'st-card-auth', titleKey: 'st.connections.addTitle', keywordKeys: ['st.auth.signIn', 'st.account.signIn', 'st.connect.accountTitle'], synonyms: ['提供商', '供应商', 'provider', '认证', '登录', 'sign in', '账号', 'account', '订阅', 'subscription'] },
  { section: 'ai', tab: 'providers', cardId: 'st-card-providers', titleKey: 'st.providers.title', keywordKeys: ['st.providers.empty', 'st.images.acceptedTypes', 'st.images.convertUnsupported', 'st.quota.intro', 'st.quota.refresh'], synonyms: ['提供商', '供应商', 'provider', 'image policy', '图片策略', '图片类型', '图片转换', 'accepted image types', 'convert unsupported', '额度', '配额', 'quota', 'limit', '限额', 'Kimi Code', '订阅', 'subscription', '模型目录', 'model catalog', '模型列表', 'model editing', '模型编辑', '模型参数', 'model parameters', 'remote id', '远端模型 ID', 'Recipe', '思考强度', 'thinking effort'] },
  { section: 'ai', tab: 'providers', cardId: 'st-card-providers-add', titleKey: 'st.providers.addTitle', keywordKeys: ['st.wizard.chooseTemplate', 'st.fetchModels.button'], synonyms: ['提供商', '供应商', 'provider'] },
  { section: 'ai', tab: 'providers', cardId: 'st-card-catalog-import', titleKey: 'st.catalog.title', keywordKeys: ['st.catalog.intro', 'st.catalog.searchPlaceholder'], synonyms: ['models.dev', '目录', 'catalog', 'directory', '导入', 'import', '提供商', 'provider'] },
  { section: 'ai', tab: 'providers', cardId: 'st-card-engines', titleKey: 'st.engines.title', keywordKeys: ['st.engines.intro', 'st.engines.check'], synonyms: ['外部引擎', 'executor', 'harness', 'Codex', 'Claude Code', 'Grok Build', 'ACP'] },
  { section: 'extensions', tab: 'skills', cardId: 'st-card-caps', titleKey: 'st.caps.title', keywordKeys: ['st.caps.mergeSkills', 'st.caps.extraDirs', 'st.sidecar.builtinSkills'], synonyms: ['能力', 'skills', '技能'] },
  { section: 'connection-services', cardId: 'st-card-host-skill', tab: 'clients', titleKey: 'st.hostSkill.title', keywordKeys: ['st.hostSkill.host.claude', 'st.hostSkill.host.codex', 'st.hostSkill.host.grok'], synonyms: ['kiki-as-subagent', 'subagent', '子智能体', 'Claude Code', 'Codex', 'Grok'] },
  { section: 'developer', tab: 'engine', cardId: 'st-card-task-policy', titleKey: 'st.taskPolicy.title', keywordKeys: ['st.taskPolicy.maxRunningTasks', 'st.taskPolicy.fileToolHints', 'st.taskPolicy.advanced', 'st.taskPolicy.killGrace'], synonyms: ['runtime', '运行时', 'max running tasks', 'kill grace', 'kimi -p'] },
  { section: 'sessions', cardId: 'st-card-background-work', titleKey: 'st.sessions.card.background', keywordKeys: ['st.taskPolicy.autoBackground', 'st.taskPolicy.bashTimeout', 'st.taskPolicy.keepAlive'], synonyms: ['background tasks', '后台任务', 'timeout', '超时'] },
  { section: 'developer', tab: 'overview', cardId: 'st-card-cron', titleKey: 'st.cron.title', keywordKeys: ['st.cron.hint', 'st.cron.poll'], synonyms: ['cron', '定时任务', 'environment diagnostics', '环境诊断'] },
  // The two handoff notices left the messaging card for Engine parameters.
  { section: 'developer', tab: 'engine', cardId: 'st-card-handoff-notices', titleKey: 'st.sessions.messagingTitle', keywordKeys: ['st.sessions.delegationSub', 'st.sessions.delegationIndependent'], synonyms: ['handoff', '交接', 'delegation notice', '交接说明'] },
  { section: 'agents', cardId: 'st-card-agent-messaging', titleKey: 'st.sessions.messagingTitle', keywordKeys: ['st.communication.threadCommunication', 'st.communication.notifyParent'], synonyms: ['thread communication', '线程通信', 'notify parent', '通知父代理', 'AgentNotify', 'agent communication', '智能体通信'] },
  { section: 'ai', tab: 'defaults', cardId: 'st-card-token-counting', titleKey: 'st.communication.tokenCountingTitle', keywordKeys: ['st.communication.tokenCounting', 'st.dev.tokenHint'], synonyms: ['token counting', 'token 计数'] },
  { section: 'ai', tab: 'defaults', cardId: 'st-card-concurrency', titleKey: 'usage.governance.limitsTitle', keywordKeys: ['usage.governance.addRule', 'usage.governance.emptyBody', 'usage.governance.models'], synonyms: ['concurrency', 'concurrency limits', 'concurrency rules', 'queue', 'rate limit', '并发', '并发限制', '并发规则', '排队'] },
  { section: 'general', cardId: 'st-card-append-timing', titleKey: 'st.communication.appendTimingTitle', keywordKeys: ['st.communication.appendTimingHint', 'st.communication.appendTiming'], synonyms: ['append timing', 'queue timing', '排队时机', '追加时机'] },
  { section: 'ai', tab: 'defaults', cardId: 'st-card-retry', titleKey: 'st.retry.title', keywordKeys: ['st.retry.maxAttempts', 'st.retry.partialResponses', 'st.retry.partialResponsesHint', 'st.retry.policies', 'st.retry.backoff'], synonyms: ['retry', 'partial output', 'extra charges', 'backoff', 'rate limit', '限流', '部分输出', '额外计费', '重试策略'] },
  { section: 'developer', tab: 'engine', cardId: 'st-card-session-residency', titleKey: 'st.residency.title', keywordKeys: ['st.residency.maxLive', 'st.residency.idleTtl', 'st.residency.concurrentRestores'], synonyms: ['session_residency', 'eviction', 'unload', '卸载', '常驻'] },
  { section: 'developer', tab: 'engine', cardId: 'st-card-resource-limits', titleKey: 'st.resourceLimits.title', keywordKeys: ['st.resourceLimits.workspaceIdle', 'st.resourceLimits.imageMaxEdge', 'st.resourceLimits.imageBudget'], synonyms: ['image budget', '图片限制', 'idle ttl', '资源限制'] },
  { section: 'developer', tab: 'engine', cardId: 'st-card-agent-runtime', titleKey: 'st.agentIdentity.title', keywordKeys: ['st.agentIdentity.identityName', 'st.agentIdentity.extraAgentDirs', 'st.agentIdentity.disabledProfiles', 'st.agentIdentity.skipBuiltin'], synonyms: ['identity', '身份', 'agent dirs', 'disabled profiles', '禁用 profile'] },
  { section: 'developer', tab: 'overview', cardId: 'st-card-labs', titleKey: 'st.labs.indexTitle', keywordKeys: ['st.exp.tag'], synonyms: ['experimental features', '实验特性', '实验功能', 'flags', 'beta', 'labs'] },
  ...EXPERIMENTAL_SEARCH_ENTRIES,
  { section: 'developer', tab: 'overview', cardId: 'st-card-advanced', titleKey: 'st.advanced.title', keywordKeys: ['st.advanced.hint'], synonyms: ['json', 'config', '配置文件', 'loop_control', 'background'] },
  { section: 'agents', cardId: 'st-card-subagents', titleKey: 'st.subagents.title', keywordKeys: ['st.subagents.denyModels', 'st.subagents.hint'], synonyms: ['子 agent', '子代理'] },
  { section: 'permissions', cardId: 'st-card-tools', titleKey: 'st.tools.title', keywordKeys: ['st.tools.allowlist', 'st.tools.followAgent'], synonyms: ['allowlist', '白名单', 'tool policy', '工具策略', 'disable tool', '禁用工具'] },
  { section: 'agents', cardId: 'st-card-main-agents', titleKey: 'st.agentManager.title', keywordKeys: ['st.agentManager.subagent', 'st.agentManager.new', 'st.agentManager.instructions', 'st.namedAgents.modelPin'], synonyms: ['主 agent', '子 agent', '子智能体', 'profiles', 'profile'] },
  { section: 'agents', cardId: 'st-card-prompt-config', titleKey: 'st.prompt.title', keywordKeys: ['st.prompt.hint', 'st.prompt.variables', 'st.prompt.fields'], synonyms: ['prompt fields', '提示词字段', 'prompt variables', '提示变量'] },
  { section: 'memory', cardId: 'st-card-memory', titleKey: 'st.memory.title', keywordKeys: ['st.memory.hint', 'memory.toggle', 'st.memory.approval', 'st.memory.budget', 'st.memory.open'], synonyms: ['memory', '记忆', 'remember', '长期记忆', 'memory approval', '记忆审批'] },
  { section: 'memory', cardId: 'st-card-memory-advisor', titleKey: 'memory.advisor.title', keywordKeys: ['memory.advisor.switchHint', 'memory.advisor.model', 'memory.advisor.protocol', 'memory.advisor.test', 'memory.advisor.field.timeout_ms', 'memory.advisor.field.judge_input_tokens', 'memory.advisor.children'], synonyms: ['memory advisor', '记忆顾问', 'advisor', '顾问', 'selector', '记忆推荐', 'proactive memory', '主动记忆', 'memory advisor tuning', '记忆顾问调优', 'advisor budget', '顾问参数'] },
  { section: 'memory', cardId: 'st-card-memory-workspaces', titleKey: 'st.memory.workspaces', keywordKeys: ['memory.ws.label', 'memory.ws.follow', 'memory.ws.off'], synonyms: ['memory workspace', '工作区记忆', '记忆覆盖'] },
  { section: 'notifications', cardId: 'st-card-notify-rules', titleKey: 'st.notify.rulesTitle', keywordKeys: ['st.notify.enabled', 'st.notify.quiet', 'st.notify.viewing', 'st.notify.minWork'], synonyms: ['notification', '通知', 'do not disturb', '免打扰', 'quiet hours', 'nb-im', 'nb_im'] },
  { section: 'notifications', cardId: 'st-card-notify-scenes', titleKey: 'st.notify.matrixTitle', keywordKeys: ['st.notify.scene.work_complete', 'st.notify.scene.question_pending', 'st.notify.scenes'], synonyms: ['scene', '场景', '何时提醒', 'when to notify', 'question pending', '等待回答', 'work complete', '工作完成'] },
  { section: 'notifications', cardId: 'st-card-im-session', titleKey: 'st.im.title', keywordKeys: ['st.im.hint', 'st.im.check', 'st.im.busy', 'st.im.actions', 'st.im.tts.mode'], synonyms: ['phone', 'pairing', 'telegram', '手机', '配对', '双向', 'tts', 'voice', '语音', '朗读', 'SendMessage'] },
  { section: 'notifications', cardId: 'st-card-notify-channels', titleKey: 'st.notify.channelsTitle', keywordKeys: ['st.notify.add', 'st.notify.test', 'st.notify.check', 'st.notify.deliveries'], synonyms: ['telegram', 'wecom', '企业微信', '企微', 'dingtalk', '钉钉', 'feishu', '飞书', 'discord', 'slack', 'webhook', 'IM', '推送'] },
  { section: 'notifications', cardId: 'st-card-notify-add', titleKey: 'st.notify.addTitle', keywordKeys: ['st.notify.choose', 'st.notify.provider', 'st.notify.newConnection'], synonyms: ['add channel', '添加通道', 'new channel', '新建通道', 'bot', '机器人'] },
  { section: 'hooks', cardId: 'st-card-hooks', titleKey: 'st.hooks.title', keywordKeys: ['st.hooks.addRule'], synonyms: ['hooks', '钩子'] },
  { section: 'search', tab: 'overview', cardId: 'st-card-search-status', titleKey: 'st.nbSearch.statusTitle', keywordKeys: ['st.nbSearch.statusHint'], synonyms: ['web search', 'fetch', '联网搜索', '网页抓取', 'nb-search', 'nb_search'] },
  { section: 'search', tab: 'advanced', cardId: 'st-card-search-source', titleKey: 'st.nbSearch.source.title', keywordKeys: ['st.nbSearch.source.hint', 'st.nbSearch.source.reuseLocalLabel'], synonyms: ['配置来源', 'config source', 'nb-search config', '本地配置', 'local config'] },
  { section: 'search', tab: 'fetch', cardId: 'st-card-search-fetch', titleKey: 'st.nbSearch.fetch.title', keywordKeys: ['st.nbSearch.fetch.pageHint'], synonyms: ['fetch chain', '抓取链', '网页抓取', 'fallback'] },
  { section: 'search', tab: 'search', cardId: 'st-card-search-providers', titleKey: 'st.nbSearch.providersTitle', keywordKeys: ['st.nbSearch.credentialEnvLabel', 'st.nbSearch.baseUrlLabel'], synonyms: ['exa', 'tavily', 'brave', 'searxng', 'jina', '搜索提供商'] },
  { section: 'search', tab: 'advanced', cardId: 'st-card-search-execution', titleKey: 'st.nbSearch.executionTitle', keywordKeys: ['st.nbSearch.groupBudgets', 'st.nbSearch.groupTimeouts', 'st.nbSearch.groupFetchLimits'], synonyms: ['搜索超时', 'search timeout', 'concurrency', '并发'] },
  { section: 'search', tab: 'advanced', cardId: 'st-card-search-index', titleKey: 'st.searchIndex.title', keywordKeys: ['st.searchIndex.retry'], synonyms: ['full-text index', '全文索引', 'history search', '历史搜索', 'indexer', '索引'] },
  { section: 'search', tab: 'advanced', cardId: 'st-card-search-diagnostics', titleKey: 'st.nbSearch.diagnosticsTitle', keywordKeys: ['st.nbSearch.diagnosticsHint'], synonyms: ['搜索诊断', 'search diagnostics', 'test'] },
  { section: 'extensions', tab: 'mcp', cardId: 'st-card-mcp', titleKey: 'st.mcp.title', keywordKeys: ['st.mcp.configTitle', 'st.mcp.workspace', 'st.mcp.restart', 'st.mcp.toolsCount'], synonyms: ['能力', 'mcp 服务器', 'mcp server', 'mcp 状态', 'mcp status'] },
  { section: 'extensions', tab: 'mcp', cardId: 'st-card-mcp-timeouts', titleKey: 'st.mcp.timeoutsTitle', keywordKeys: ['st.runtime.mcpStartupTimeout', 'st.runtime.mcpToolTimeout'], synonyms: ['mcp 超时', 'mcp timeout'] },
  { section: 'extensions', tab: 'plugins', cardId: 'st-card-plugins', titleKey: 'st.plugins.installedTitle', keywordKeys: ['st.plugins.hint', 'st.skills.catalogTitle', 'st.extensions.openCapabilities'], synonyms: ['插件', 'plugin', '插件管理', 'marketplace', '插件市场', '安装插件', '能力', 'capabilities', '技能目录', 'skill catalog'] },
  // The WebBridge readiness card answers "is browser control working", so it
  // lives on the browser page with the rest of that answer. Its old bookmark
  // follows the card there (LEGACY_CARD_ALIASES).
  { section: 'browser-control', tab: 'browser', cardId: 'st-card-webbridge', titleKey: 'st.plugins.runtimeTitle', keywordKeys: ['st.plugins.browserExtension'], synonyms: ['webbridge', '浏览器扩展', 'browser daemon'] },
  { section: 'browser-control', tab: 'browser', cardId: 'st-card-browser-enabled', titleKey: 'st.browser.title', keywordKeys: ['st.browser.enabledLabel', 'st.browser.enabledHint'], synonyms: ['browser switch', '浏览器开关', '允许浏览器'] },
  { section: 'browser-control', tab: 'computer', cardId: 'st-card-computer-enabled', titleKey: 'st.computer.title', keywordKeys: ['st.computer.enabledLabel', 'st.computer.enabledHint'], synonyms: ['computer switch', '电脑开关', '允许电脑控制'] },
  { section: 'browser-control', tab: 'browser', cardId: 'st-card-browser-setup', titleKey: 'st.browser.setup.title', keywordKeys: ['st.browser.route.blurb.kimi-webbridge', 'st.browser.route.blurb.independent-browser', 'st.browser.route.blurb.ego-lite'], synonyms: ['浏览器组件', 'browser components', '安装浏览器', 'install browser', '驱动', 'driver', 'kimi', 'codex', '扩展', 'extension', 'ego', 'ego lite'] },
  { section: 'browser-control', tab: 'browser', cardId: 'st-card-browser-connections', titleKey: 'st.browser.connectionsTitle', keywordKeys: ['st.browser.add', 'st.browser.fieldType', 'st.browser.fieldEndpoint', 'st.browser.disconnect'], synonyms: ['browser control', '浏览器控制', 'cdp', 'profile', 'chromium', 'chrome', 'agent-browser', '浏览器连接', '调试端口'] },
  { section: 'browser-control', tab: 'computer', cardId: 'st-card-computer-machine', titleKey: 'st.computer.title', keywordKeys: ['st.computer.machineLabel', 'st.computer.statusLabel'], synonyms: ['computer control', '电脑控制', 'desktop control', '桌面控制', 'cua', 'cua-driver', 'mouse', 'keyboard', '屏幕'] },
  { section: 'browser-control', tab: 'computer', cardId: 'st-card-computer-setup', titleKey: 'st.computer.setupTitle', keywordKeys: ['st.computer.statusLabel', 'st.computer.installButton', 'st.computer.recheckButton'], synonyms: ['executor', '执行器', '安装', 'install', '版本'] },
  { section: 'browser-control', tab: 'computer', cardId: 'st-card-computer-mcp', titleKey: 'st.computer.connectionsTitle', keywordKeys: ['st.computer.connectionsHint', 'st.computer.fieldCommand', 'st.computer.stopButton'], synonyms: ['mcp', 'kiki-computer', 'stdio', '配置', 'connect', '连接', '停止'] },
  { section: 'browser-control', tab: 'computer', cardId: 'st-card-computer-preference', titleKey: 'st.computer.preferenceTitle', keywordKeys: ['st.computer.preferenceLabel', 'st.computer.preferenceHint', 'st.computer.preference.avoid', 'st.computer.preference.prefer'], synonyms: ['model usage', '模型使用倾向', 'avoid', 'prefer', 'computer preference'] },
  { section: 'workspaces', cardId: 'st-card-workspaces', titleKey: 'st.workspaces.title', keywordKeys: ['st.workspaces.hint'] },
  // One workspace's own page. Its cards live under this section so a search
  // hit lands on the list, which is where the workspace is chosen from; the
  // query is what turns that hit into the page for a specific workspace.
  { section: 'workspaces', cardId: 'st-card-workspace-detail', titleKey: 'st.workspaces.title', keywordKeys: ['st.workspaces.renameTitle', 'st.workspaces.pin'], synonyms: ['workspace settings', '工作区设置', 'rename workspace', '重命名工作区'] },
  { section: 'workspaces', cardId: 'st-card-workspace-plugins', titleKey: 'st.workspaces.detail.plugins', keywordKeys: ['st.workspaces.detail.pluginsScope', 'st.workspaces.detail.pluginsEmpty', 'rail.plugins.restore', 'cap.install.scope.workspace'], synonyms: ['workspace plugins', '工作区插件', 'plugin scope', '插件范围'] },
  { section: 'workspaces', cardId: 'st-card-workspace-trust', titleKey: 'st.workspaces.detail.trust', keywordKeys: ['st.workspaces.detail.trustOn', 'st.workspaces.detail.trustOff'], synonyms: ['trusted workspace', '受信任的工作区', 'workspace trust', '工作区信任'] },
  { section: 'workspaces', cardId: 'st-card-workspace-memory', titleKey: 'st.workspaces.detail.inherit', keywordKeys: ['st.memory.workspaces'], synonyms: ['workspace memory', '工作区记忆', 'memory override', '记忆覆盖'] },
  { section: 'workspaces', cardId: 'st-card-workspace-resources', titleKey: 'st.workspaces.detail.resources', keywordKeys: ['st.workspaces.detail.profiles', 'st.workspaces.detail.mcp', 'st.workspaces.detail.skills'], synonyms: ['agent profiles', '智能体配置', 'mcp servers', 'MCP 服务器'] },
  { section: 'workspaces', cardId: 'st-card-worktrees', titleKey: 'st.worktrees.title', keywordKeys: ['st.worktrees.hint', 'st.worktrees.cleanup', 'st.worktreePolicy.prefix', 'st.worktreePolicy.base', 'st.worktreePolicy.autoCleanup'], synonyms: ['branch prefix', '分支前缀', 'worktree policy', 'worktree 策略'] },
  { section: 'ssh', cardId: 'st-card-ssh-hosts', titleKey: 'st.ssh.hostsTitle', keywordKeys: ['st.ssh.addHost', 'st.ssh.writeBack'], synonyms: ['ssh', 'ssh config', '~/.ssh/config', 'remote host', '远程主机', '主机'] },
  { section: 'ssh', cardId: 'st-card-ssh-connection', titleKey: 'st.ssh.connectionTitle', keywordKeys: ['st.ssh.syncToggle', 'st.ssh.approvalToggle', 'st.ssh.approvalHint'], synonyms: ['connection approval', '连接审批', 'host key', '主机密钥', 'known_hosts'] },
  { section: 'about', cardId: 'st-card-desktop-log', titleKey: 'st.desktopLog.title', keywordKeys: ['st.desktopLog.levelLabel', 'st.desktopLog.openFolder'], synonyms: ['log', 'logs', 'logging', 'debug', 'trace', '日志', '诊断', 'desktop-backend.log'] },
  { section: 'about', cardId: 'st-card-about', titleKey: 'st.about.title', keywordKeys: ['st.about.serverVersion', 'st.about.serverId'] },
  { section: 'devices', cardId: 'st-card-devices-overview', titleKey: 'st.devices.overviewTitle', keywordKeys: ['st.devices.syncNow', 'st.devices.addDevice', 'st.devices.statusSynced', 'st.devices.enableSyncTitle', 'st.devices.joinExistingTitle'], synonyms: ['my devices', 'personal sync', 'auto sync', 'multi-device', 'sync', '我的设备', '个人同步', '自动同步', '多设备同步', '同步'] },
  { section: 'devices', cardId: 'st-card-devices-list', titleKey: 'st.devices.listTitle', keywordKeys: ['st.devices.removeAction', 'st.devices.joinRequestsTitle'], synonyms: ['device list', 'remove device', 'invite', '设备列表', '添加设备', '移除设备', '加入请求'] },
  { section: 'devices', cardId: 'st-card-devices-credentials', titleKey: 'st.devices.credentialsTitle', keywordKeys: ['st.devices.credentialsHint', 'st.devices.credentialGrant', 'st.devices.credentialRevoke'], synonyms: ['api key sync', 'credential share', '已授权密钥', '密钥共享', '凭据授权'] },
  { section: 'spaces', cardId: 'st-card-space-window', titleKey: 'st.spaces.windowTitle', keywordKeys: ['st.spaces.windowSwitch', 'st.spaces.windowWindows', 'st.spaces.windowNextLaunch'], synonyms: ['window mode', '窗口模式', 'multi window', '多窗口'] },
  { section: 'spaces', cardId: 'st-card-spaces', titleKey: 'st.spaces.listTitle', keywordKeys: ['st.spaces.new', 'st.spaces.attach', 'st.spaces.removeFromList', 'st.spaces.delete', 'st.spaces.credentials'], synonyms: ['space', 'spaces', '空间', 'home', 'kiki home', 'profile', '多开', '独立空间', 'isolated'] },
  { section: 'subscriptions', cardId: 'st-card-portable-spaces', titleKey: 'st.portable.title', keywordKeys: ['st.portable.addOrImport', 'st.portable.export', 'st.portable.link', 'st.portable.compare', 'st.portable.colabTitle'], synonyms: ['subscription', 'subscriptions', 'subscribe', 'pack', 'portable', 'portable space', 'clone', 'sync', 'export', 'import', 'settings transfer', 'export settings', 'import settings', 'backup', 'age', 'colab', 'git', 'overlay', '订阅', '配置订阅', '配置包', '便携空间', '同步源', '空间迁移', '设置迁移', '导出设置', '导入设置', '导出空间', '导出配置包', '备份', '加密包', '覆盖层'] },
  { section: 'spaces', cardId: 'st-card-remote-connections', titleKey: 'st.remote.outboundTitle', keywordKeys: ['st.remote.addTitle', 'st.remote.way.ssh', 'st.remote.removeTitle'], synonyms: ['remote kiki', 'remote space', 'other kiki', 'connection', 'connection & remote', '远端 kiki', '其他 kiki', '远端空间', '连接与远程', '连接', 'broker', 'over ssh', 'owner (ssh)', '所有者（ssh）'] },
  { section: 'connection-services', cardId: 'st-card-inbound-connections', tab: 'kiki', titleKey: 'st.inbound.title', keywordKeys: ['st.inbound.gate', 'st.inbound.invitationLabel'], synonyms: ['inbound', 'allow', 'invitation', 'access from elsewhere', 'other kiki', 'connection & remote', '入站', '准入', '允许', '邀请', '被连接', '外部接入', '其他 kiki', '连接与远程'] },
  { section: 'spaces', cardId: 'st-card-space-credentials', titleKey: 'st.spaces.credTitle', keywordKeys: ['st.spaces.credShared', 'st.spaces.credIsolated', 'st.spaces.copySsh'], synonyms: ['credentials', '凭据', '账号与密钥', 'ssh password', 'oauth'] },
  { section: 'spaces', cardId: 'st-card-space-overrides', titleKey: 'st.spaces.ownChoices', keywordKeys: ['st.origin.restore', 'st.origin.local', 'st.origin.inherited'], synonyms: ['inherit', '继承', '恢复继承', 'override', '覆盖'] },
  { section: 'connection-services', cardId: 'st-card-web-access', tab: 'web', titleKey: 'st.web.title', keywordKeys: ['st.web.newLink', 'st.web.turnOff', 'st.web.address', 'st.web.signedIn', 'st.web.persistent', 'st.web.temporary'], synonyms: ['web access', 'access from elsewhere', 'connection & remote', 'web 访问', '网页访问', '外部接入', '连接与远程', '浏览器访问', 'browser access', '网页', '临时开启', 'always on', '始终开启', 'entry link', '入口链接', 'web link', '手机', 'phone'] },
  // The import surface has its own sub-route; the hit lands on its entry card.
  { section: 'sessions', cardId: 'st-card-import-history', titleKey: 'cap.import.entry', keywordKeys: ['cap.import.settingsHint', 'cap.import.open'], synonyms: ['import', '导入', '导入历史', '迁移', 'history', '旧对话'] },
  { section: 'ai', tab: 'recipes', cardId: 'st-card-recipes-library', titleKey: 'st.recipes.libraryTitle', keywordKeys: ['st.recipes.checkUpdates', 'st.recipes.usedBy'], synonyms: ['Recipe', '配方', '食谱', '提示包', 'prompt package', 'fork', 'export', '导出', 'update', '更新'] },
  { section: 'ai', tab: 'recipes', cardId: 'st-card-recipe-import', titleKey: 'st.recipes.installFrom', keywordKeys: ['st.recipe.source', 'st.recipe.sha256', 'st.recipe.previewRecipe'], synonyms: ['install', '安装', 'link', '链接', 'zip', 'path', '路径'] },
  { section: 'ai', tab: 'recipes', cardId: 'st-card-recipe-markets', titleKey: 'st.recipe.market', keywordKeys: ['st.recipe.marketAdd', 'st.recipe.marketUrl'], synonyms: ['market', '市场', 'catalog', '目录'] },
];

export interface SettingsSearchEntry {
  readonly section: string;
  readonly cardId: string;
  /** Tab inside a tabbed section; the page switches to it before flashing. */
  readonly tab?: SettingsTab;
  /** Breadcrumb: visual group › leaf section › card title. */
  readonly groupLabel: string;
  readonly sectionLabel: string;
  readonly title: string;
  readonly haystack: string;
}

/** Localized section labels keyed by section id, for the search index. */
export function settingsSectionLabels(
  t: (key: I18nKey) => string,
): Record<string, string> {
  return Object.fromEntries(SETTINGS_SECTIONS.map((section) => [section.id, t(section.labelKey)]));
}

export function buildSettingsSearchIndex(
  sectionLabels: Readonly<Record<string, string>>,
  t: (key: I18nKey) => string,
  navTree: readonly SettingsNavNode[] = SETTINGS_NAV_TREE,
): SettingsSearchEntry[] {
  return SETTINGS_SEARCH_SPEC.map((entry) => {
    const title = t(entry.titleKey);
    const group = settingsGroupForSection(entry.section, navTree);
    const groupLabel = group === undefined ? '' : t(group.labelKey);
    const sectionLabel = sectionLabels[entry.section] ?? entry.section;
    return {
      section: entry.section,
      cardId: entry.cardId,
      tab: entry.tab,
      groupLabel,
      sectionLabel,
      title,
      haystack: [
        title,
        groupLabel,
        sectionLabel,
        ...(entry.tab === undefined ? [] : [t(settingsTabLabelKey(entry.section, entry.tab))]),
        ...entry.keywordKeys.map((key) => t(key)),
        ...(entry.synonyms ?? []),
      ].join('\n').toLowerCase(),
    };
  });
}

export function searchSettings(
  entries: readonly SettingsSearchEntry[],
  query: string,
): SettingsSearchEntry[] {
  const needle = query.trim().toLowerCase();
  if (needle === '') return [];
  return entries.filter((entry) =>
    entry.title.toLowerCase().includes(needle)
    || entry.sectionLabel.toLowerCase().includes(needle)
    || entry.haystack.includes(needle));
}

// ---- legacy / unknown settings route resolution ----

export type SettingsRouteResolution =
  | { readonly status: 'ok'; readonly section: string; readonly cardId?: string; readonly tab?: SettingsTab }
  | { readonly status: 'unknown'; readonly section: string; readonly cardId?: string };

/**
 * Hidden aliases for renamed sections, so an old bookmark still lands on its
 * content instead of the "unknown setting" page.
 */
export const LEGACY_SETTINGS_SECTION_ALIASES: Readonly<Record<string, string>> = {
  models: 'ai',
  providers: 'ai',
  recipes: 'ai',
  identity: 'developer',
  subagents: 'agents',
  tasks: 'sessions',
  runtime: 'sessions',
  communication: 'agents',
  skills: 'extensions',
  mcp: 'extensions',
  plugins: 'extensions',
  capabilities: 'extensions',
  'computer-control': 'browser-control',
  'environment-tools': 'search',
  remote: 'connection',
  'external-clients': 'connection-services',
  'external_clients': 'connection-services',
  system: 'developer',
  labs: 'developer',
  experimental: 'developer',
  advanced: 'developer',
  automation: 'permissions',
  theme: 'appearance',
  skins: 'appearance',
  'portable-spaces': 'subscriptions',
  portable: 'subscriptions',
  subscribe: 'subscriptions',
  'personal-sync': 'devices',
  sync: 'devices',
};

/** Dissolved cards keep a bookmark to their nearest active control. */
export const LEGACY_CARD_ALIASES: Readonly<Record<string, { readonly section: string; readonly cardId: string }>> = {
  // The cross-provider model list retired with the Models tab; each model is
  // edited inside its connection now.
  'st-card-models': { section: 'ai', cardId: 'st-card-providers' },
  // Old decision-connections bookmarks land on Who decides in Defaults.
  'st-card-decision-connections': { section: 'ai', cardId: 'st-card-decision-judges' },
  // Engine tuning sits in the advisor card's Advanced fold on the Memory page.
  'st-card-memory-advisor-tuning': { section: 'memory', cardId: 'st-card-memory-advisor' },
  'st-card-sidecar': { section: 'agents', cardId: 'st-card-subagent-limits' },
  'st-card-subagent-timeout': { section: 'agents', cardId: 'st-card-subagent-limits' },
  'st-card-subagent-profiles': { section: 'agents', cardId: 'st-card-main-agents' },
  'st-card-agent-todo': { section: 'developer', cardId: 'st-card-task-policy' },
  'st-card-agent-board': { section: 'developer', cardId: 'st-card-task-policy' },
  // Experimental flags live with their feature; a multi-flag card from before
  // lands on the Labs index, a single-flag card on its row's new page.
  'st-card-experimental': { section: 'developer', cardId: 'st-card-labs' },
  'st-card-tool-experiments': { section: 'developer', cardId: 'st-card-labs' },
  'st-card-performance-storage': { section: 'developer', cardId: 'st-card-exp-developer' },
  'st-card-task-board': { section: 'sessions', cardId: 'st-card-exp-sessions' },
  'st-card-agent-profile-routes': { section: 'agents', cardId: 'st-card-exp-agents' },
  'st-card-mcp-delegation': { section: 'extensions', cardId: 'st-card-exp-extensions' },
  'st-card-subagent-release-idle': { section: 'agents', cardId: 'st-card-exp-agents' },
  'st-card-exp-subagents': { section: 'agents', cardId: 'st-card-exp-agents' },
  'st-card-exp-tasks': { section: 'sessions', cardId: 'st-card-exp-sessions' },
  'st-card-exp-mcp': { section: 'extensions', cardId: 'st-card-exp-extensions' },
  'st-card-exp-plugins': { section: 'extensions', cardId: 'st-card-exp-extensions' },
  'st-card-runtime': { section: 'developer', cardId: 'st-card-task-policy' },
  'st-card-communication': { section: 'agents', cardId: 'st-card-agent-messaging' },
  'st-card-thread-communication': { section: 'agents', cardId: 'st-card-agent-messaging' },
  'st-card-notify-parent': { section: 'agents', cardId: 'st-card-agent-messaging' },
  // The WebBridge readiness card moved off the Plugins leaf onto the browser
  // page; a bookmark from when it lived there still resolves.
  'st-card-webbridge': { section: 'browser-control', cardId: 'st-card-webbridge' },
  // Recipes became a tab of Models; its flag row joined Models' own rows.
  'st-card-exp-recipes': { section: 'ai', cardId: 'st-card-exp-ai' },
  // Installed skills live on Extensions -> Skills (#st-card-caps).
  'st-card-skill-catalog': { section: 'extensions', cardId: 'st-card-caps' },
};

/** Which tab a legacy section bookmark maps to. */
const LEGACY_SECTION_TABS: Readonly<Record<string, SettingsTab>> = {
  models: 'providers',
  providers: 'providers',
  recipes: 'recipes',
  identity: 'identity',
  skills: 'skills',
  capabilities: 'skills',
  mcp: 'mcp',
  plugins: 'plugins',
  'computer-control': 'computer',
  'external-clients': 'clients',
  external_clients: 'clients',
};

/**
 * Tabs that moved to another page, by the page and `?tab=` value they used to
 * have. Request identity was a tab of Models before it joined Developer & labs.
 */
const MOVED_SETTINGS_TABS: Readonly<Record<string, Readonly<Record<string, { readonly section: string; readonly tab: SettingsTab }>>>> = {
  ai: { identity: { section: 'developer', tab: 'identity' } },
};

/** Which card a legacy section bookmark defaults to when no hash is supplied. */
const LEGACY_SECTION_DEFAULT_CARDS: Readonly<Record<string, string>> = {
  labs: 'st-card-labs',
  experimental: 'st-card-labs',
  subagents: 'st-card-subagent-default-target',
  communication: 'st-card-agent-messaging',
};

/** Canonical section owning a card id; the search spec is the one list that knows every card. */
export function settingsSectionForCard(cardId: string): string | undefined {
  return SETTINGS_SEARCH_SPEC.find((entry) => entry.cardId === cardId)?.section;
}

export function settingsTabForCard(cardId: string): SettingsTab | undefined {
  return aiTabForCard(cardId)
    ?? developerTabForCard(cardId)
    ?? extensionsTabForCard(cardId)
    ?? browserControlTabForCard(cardId)
    ?? searchTabForCard(cardId)
    ?? connectionTabForCard(cardId)
    ?? connectionServicesTabForCard(cardId);
}

/**
 * Resolve `/settings/:section` + `#st-card-*` to the canonical target.
 *
 * - No section → the default page (general), preserving any card hash.
 * - Known section (directly or via a legacy alias) → that section; when the
 *   hash names a card that now lives elsewhere, the card wins, because the
 *   link predates a content move and the card is the precise half of it.
 * - Tabbed entries carry a tab: an explicit card hash picks its owning tab,
 *   otherwise the legacy section's own tab mapping applies (`models → tab=providers`,
 *   `providers → tab=providers`, `recipes → ai, tab=recipes`,
 *   `identity → developer, tab=identity`, `subagents → tab=dispatch`,
 *   `skills → tab=skills`, `mcp → tab=mcp`, `plugins → tab=plugins`,
 *   `computer-control → tab=computer`).
 * - A tab that moved to another page, named by the query (`/settings/ai?tab=identity`),
 *   follows it (`MOVED_SETTINGS_TABS`); a card hash still wins over the query.
 * - Unknown section with a recognizable card → the card's current section.
 * - Unknown section, no usable card → `unknown`; the page shows "this setting
 *   does not exist" with a search instead of silently falling back to general.
 */
export function resolveSettingsRoute(
  sectionParam: string | undefined,
  hash: string,
  search = '',
): SettingsRouteResolution {
  const rawCard = hash.replace(/^#/, '');
  const requestedCard = rawCard.startsWith('st-card-') ? rawCard : undefined;
  // A dissolved card (st-card-sidecar, st-card-runtime) has a hand-written
  // target; anything else follows the search spec's canonical owner.
  const legacyCard = requestedCard === undefined ? undefined : LEGACY_CARD_ALIASES[requestedCard];
  const cardId = legacyCard?.cardId ?? requestedCard;
  const cardSection = cardId === undefined
    ? undefined
    : (legacyCard?.section ?? settingsSectionForCard(cardId));
  const cardTab = cardId === undefined ? undefined : settingsTabForCard(cardId);
  if (sectionParam === undefined || sectionParam === '') {
    return { status: 'ok', section: cardSection ?? 'general', cardId, ...(cardTab === undefined ? {} : { tab: cardTab }) };
  }
  const aliased = LEGACY_SETTINGS_SECTION_ALIASES[sectionParam] ?? sectionParam;
  if (SETTINGS_SECTIONS.some((candidate) => candidate.id === aliased)) {
    if (cardSection !== undefined && cardSection !== aliased) {
      return { status: 'ok', section: cardSection, cardId, tab: cardTab };
    }
    const queryTab = cardId === undefined ? new URLSearchParams(search).get('tab') : null;
    const movedTab = queryTab === null ? undefined : MOVED_SETTINGS_TABS[aliased]?.[queryTab];
    if (movedTab !== undefined) return { status: 'ok', section: movedTab.section, tab: movedTab.tab };
    const resolvedCard = cardId ?? LEGACY_SECTION_DEFAULT_CARDS[sectionParam];
    return {
      status: 'ok',
      section: aliased,
      cardId: resolvedCard,
      tab: cardTab ?? (resolvedCard === undefined ? undefined : settingsTabForCard(resolvedCard)) ?? LEGACY_SECTION_TABS[sectionParam],
    };
  }
  if (cardSection !== undefined) {
    return { status: 'ok', section: cardSection, cardId, tab: cardTab };
  }
  return { status: 'unknown', section: sectionParam, cardId };
}

// ---- installed-plugin settings pages (Settings → Plugins) ----

/**
 * The installed-plugin detail screen is a page of its own, not a card inside
 * the Plugins list: `/settings/plugins?plugin=<id>`. It is one settings
 * section with a query key, the same shape `ai?tab=` already uses, so refresh,
 * a copied link and the browser's back button all land on the same plugin
 * without a new route in the router.
 *
 * The helper is the one owner of that key's spelling. Anything that navigates
 * here — the list, the nav tree, the Capabilities detail — goes through it, so
 * a rename can never leave one surface pointing at a page that no longer
 * resolves.
 */
export const PLUGIN_SETTINGS_QUERY_KEY = 'plugin';

/** The settings route of one installed plugin's own settings page. */
export function pluginSettingsPath(pluginId: string): string {
  return `/settings/plugins?${PLUGIN_SETTINGS_QUERY_KEY}=${encodeURIComponent(pluginId)}`;
}

/** The settings route of the installed list itself. */
export function installedPluginsPath(): string {
  return '/settings/plugins';
}

/**
 * The plugin id a settings query carries, or null on the list page. An empty
 * value is the list, not an unknown plugin: `?plugin=` is what a link built
 * from an unset id resolves to, and showing an empty detail page there would
 * be a dead end.
 */
export function pluginSettingsIdFromQuery(search: string | URLSearchParams): string | null {
  // Accepts a query string (`?plugin=x`), a whole route (`/settings/plugins?…`)
  // or an absolute URL, because a caller reading a location may hold any of the
  // three and passing one where another was meant would silently answer "no
  // plugin" rather than fail loudly.
  const params = typeof search === 'string' ? new URLSearchParams(search.split('?').slice(1).join('?') ?? '') : search;
  const raw = params.get(PLUGIN_SETTINGS_QUERY_KEY);
  return raw === null || raw === '' ? null : raw;
}

/**
 * One Recipe's own page — `/settings/ai?tab=recipes&recipe=<installation id>`.
 * The same query shape `?plugin=` uses, so a copied link, a refresh and Back
 * all land on the same package without a new route in the router. `?view=edit`
 * opens the author workbench directly; every other address opens the package
 * for reading. The old `/settings/recipes?recipe=…` address still resolves:
 * `recipes` is a legacy alias of the Models page's Recipes tab.
 *
 * The helper is the one owner of that key's spelling. Anything that navigates
 * here — the model Recipe field, the library list — goes through it, so a
 * rename can never leave one surface pointing at a page that no longer
 * resolves.
 */
export const RECIPE_SETTINGS_QUERY_KEY = 'recipe';

/** The settings route of the Recipe library, or of one installed Recipe. */
export function recipeSettingsPath(installationId?: string, view?: 'edit'): string {
  const query = new URLSearchParams({ tab: 'recipes' });
  if (installationId === undefined || installationId === '') return `/settings/ai?${query.toString()}`;
  query.set(RECIPE_SETTINGS_QUERY_KEY, installationId.replace(/^installation:/u, ''));
  if (view === 'edit') query.set('view', 'edit');
  return `/settings/ai?${query.toString()}`;
}

/**
 * The installation id a settings query names, or null on the library page. An
 * empty value is the library, not an unknown Recipe: `?recipe=` is what a link
 * built from an unset id resolves to, and showing an empty detail page there
 * would be a dead end.
 */
export function recipeSettingsIdFromQuery(search: string | URLSearchParams): string | null {
  // Accepts a query string, a whole route or an absolute URL, the same shapes
  // `pluginSettingsIdFromQuery` accepts and for the same reason.
  const params = typeof search === 'string' ? new URLSearchParams(search.split('?').slice(1).join('?') ?? '') : search;
  const raw = params.get(RECIPE_SETTINGS_QUERY_KEY);
  return raw === null || raw === '' ? null : raw.replace(/^installation:/u, '');
}

/**
 * One workspace's own page, `/settings/workspaces?workspace=<id>`.
 *
 * A workspace is the unit a reader configures, so it gets a page rather than a
 * dialog: the list stays a list, and the page is where its name, its plugins
 * and everything else scoped to it actually live. It rides the existing
 * `/settings/:section?` route with a query, so it needs no router change and
 * survives Back like any other settings visit.
 */
export const WORKSPACE_SETTINGS_QUERY_KEY = 'workspace';

/** The settings route of one workspace's own page. */
export function workspaceSettingsPath(workspaceId: string): string {
  return `/settings/workspaces?${WORKSPACE_SETTINGS_QUERY_KEY}=${encodeURIComponent(workspaceId)}`;
}

/** The settings route of the workspace list itself. */
export function workspacesSettingsPath(): string {
  return '/settings/workspaces';
}

/**
 * The workspace id a settings query carries, or null on the list page. An
 * empty value is the list, not a blank detail page: `?workspace=` is what a
 * link built from an unset id resolves to.
 */
export function workspaceSettingsIdFromQuery(search: string | URLSearchParams): string | null {
  const params = typeof search === 'string' ? new URLSearchParams(search.split('?').slice(1).join('?') ?? '') : search;
  const raw = params.get(WORKSPACE_SETTINGS_QUERY_KEY);
  return raw === null || raw === '' ? null : raw;
}

/** The settings route of the sessions section itself. */
export function sessionsSettingsPath(): string {
  return '/settings/sessions';
}

/**
 * The built-in import-history surface. Bringing an old conversation in is a
 * way of working with sessions and it ships with Kiki, so it lives on the
 * session route next to the rest of what sessions can do, rather than behind a
 * plugin. The old `/capabilities?view=import` address redirects here, so an
 * old bookmark lands on the same surface rather than on a dead one.
 */
export function importHistoryPath(): string {
  return '/settings/sessions/import';
}

// ---- millisecond humanizing (unit-ed inputs) ----

export type MsUnit = 'ms' | 'seconds' | 'minutes' | 'hours';

export interface HumanizedMs {
  readonly value: number;
  readonly unit: MsUnit;
}

function roundTwo(value: number): number {
  return Math.round(value * 100) / 100;
}

/** 7_200_000 → {value: 2, unit: 'hours'}; 90_000 → {value: 1.5, unit: 'minutes'}. */
export function humanizeMs(ms: number): HumanizedMs {
  if (!Number.isFinite(ms) || ms < 1000) return { value: Math.max(0, Math.round(ms)), unit: 'ms' };
  const seconds = ms / 1000;
  if (seconds < 60) return { value: roundTwo(seconds), unit: 'seconds' };
  const minutes = seconds / 60;
  if (minutes < 60) return { value: roundTwo(minutes), unit: 'minutes' };
  return { value: roundTwo(minutes / 60), unit: 'hours' };
}

export const MS_UNIT_FACTORS: Readonly<Record<MsUnit, number>> = {
  ms: 1,
  seconds: 1_000,
  minutes: 60_000,
  hours: 3_600_000,
};

/** Largest unit whose converted value stays a whole number (unit select default). */
export function msUnitFor(ms: number): MsUnit {
  for (const unit of ['hours', 'minutes', 'seconds'] as const) {
    if (ms >= MS_UNIT_FACTORS[unit] && ms % MS_UNIT_FACTORS[unit] === 0) return unit;
  }
  return 'ms';
}

function isRequestIdentityPreset(value: RequestIdentityChoice): value is RequestIdentityPreset {
  return ['codex_compatible', 'claude_code_compatible', 'grok_build_compatible', 'opencode_compatible', 'kimi_code', 'none'].includes(value);
}

function isPermissionMode(value: unknown): value is DesktopSettings['defaultPermissionMode'] {
  return value === 'manual' || value === 'auto' || value === 'review' || value === 'yolo';
}

function isProviderWireType(value: string): value is ProviderWireType {
  return PROVIDER_WIRE_TYPES.some((candidate) => candidate === value);
}
